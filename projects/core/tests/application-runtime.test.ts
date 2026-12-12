import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type {
  ChannelDriverContext,
  ChannelDriverDefinition,
  ChannelInteractionRequest,
} from "@faimulus/driver-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFaimulusApplication } from "../src/application";
import { createToolsetCatalogFromStdioMcp } from "../src/toolsets/mcp/stdio";
import {
  AiModelCatalog,
  InMemoryWorkflowCheckpointStore,
  MemoryDriverRegistry,
  SqliteChannelStore,
  SqliteRunStore,
  ToolsetCatalog,
  workflowReferenceKey,
} from "../src";

it.each([
  ["ASYNC_RUN_CONCURRENCY", "not-a-number"],
  ["ASYNC_RUN_CONCURRENCY", "0"],
  ["ASYNC_RUN_CONCURRENCY", "1.5"],
  ["ASYNC_RUN_RETENTION_DAYS", ""],
  ["ASYNC_RUN_RETENTION_DAYS", "-1"],
  ["ASYNC_RUN_RETENTION_DAYS", "Infinity"],
])("rejects invalid %s at application creation (%s)", async (name, value) => {
  await expect(
    createFaimulusApplication({ environment: { [name]: value } }),
  ).rejects.toMatchObject({
    code: `${name}_INVALID`,
    category: "configuration",
  });
});

const source = (sourcePath: string) => ({
  id: "application",
  path: sourcePath,
  priority: 0,
  readonly: false,
  writeTarget: true,
});

const roots: string[] = [];

async function workspace(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "faimulus-runtime-"));
  roots.push(root);
  await fs.mkdir(path.join(root, "workflows", "echo"), { recursive: true });
  await fs.mkdir(path.join(root, "config"), { recursive: true });
  await Promise.all([
    fs.writeFile(
      path.join(root, "config", "providers.yaml"),
      "version: 1\nproviders: {}\n",
    ),
    fs.writeFile(
      path.join(root, "config", "models.yaml"),
      "version: 1\nmodels: {}\n",
    ),
    fs.writeFile(
      path.join(root, "config", "toolsets.yaml"),
      "version: 1\ntoolsets: {}\n",
    ),
    fs.writeFile(
      path.join(root, "config", "memories.yaml"),
      "version: 1\nmemories: {}\n",
    ),
    fs.writeFile(
      path.join(root, "workflows", "echo", "manifest.yaml"),
      "schemaVersion: 1\nid: echo\nname: Echo\ndescription: Echo input.\nflow: flow.yaml\n",
    ),
    fs.writeFile(
      path.join(root, "workflows", "echo", "flow.yaml"),
      'start: echo\nnodes:\n  - id: echo\n    type: script\n    input:\n      value: { expr: flow.input.value }\n    script:\n      source:\n        content: "export async function main(value) { return value; }"\nconnections: []\n',
    ),
  ]);
  return root;
}

afterEach(async () => {
  await Promise.all(
    roots
      .splice(0)
      .map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});

describe("complete core application runtime", () => {
  it("requires checkpoint storage with an injected run store", async () => {
    const root = await workspace();
    const runs = new SqliteRunStore(":memory:");

    await expect(
      createFaimulusApplication({
        workspaceSources: [source(root)],
        runStore: runs,
        configDatabaseFile: ":memory:",
      }),
    ).rejects.toMatchObject({ code: "CHECKPOINT_STORE_NOT_CONFIGURED" });

    runs.close();
  });

  it("uses independently supplied run and checkpoint stores", async () => {
    const root = await workspace();
    const runs = new SqliteRunStore(":memory:");
    const checkpoints = new InMemoryWorkflowCheckpointStore();
    const app = await createFaimulusApplication({
      workspaceSources: [source(root)],
      runStore: runs,
      checkpointStore: checkpoints,
      runDatabaseFile: ":memory:",
      configDatabaseFile: ":memory:",
    });

    expect(app.stores.runs).toBe(runs);
    expect(app.stores.checkpoints).toBe(checkpoints);

    await app.close();
    runs.close();
  });

  it("uses the shared launch and async services for direct callers", async () => {
    const root = await workspace();
    const app = await createFaimulusApplication({
      workspaceSources: [source(root)],
      runDatabaseFile: ":memory:",
      configDatabaseFile: ":memory:",
      applicationEventStore: {
        appendEvent: (type, payload) => ({
          version: 1,
          sequence: 1,
          type,
          timestamp: new Date().toISOString(),
          payload,
        }),
        events: () => [],
        latestSequence: () => 0,
      },
    });

    expect(app.launches.get("echo").manifest.id).toBe("echo");
    const result = await app.workflows.run("echo", { value: "hello" });
    expect(result.finalEnvelope).toMatchObject({
      status: "success",
      output: "hello",
    });
    const queued = (await app.workflows.enqueue("echo", {
      value: "queued",
    })) as { workflowReference: string; status: string };
    expect(queued).toMatchObject({
      workflowReference: workflowReferenceKey(app.workflows.get("echo")),
      status: "queued",
    });
    expect(app.scheduler).toBeDefined();
    await app.close();
  });

  it("reloads workflows atomically for new runs and keeps previous run snapshots", async () => {
    const root = await workspace();
    const app = await createFaimulusApplication({
      workspaceSources: [source(root)],
      runDatabaseFile: ":memory:",
      configDatabaseFile: ":memory:",
    });
    try {
      await fs.mkdir(path.join(root, "workflows", "added"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(root, "workflows", "added", "manifest.yaml"),
        "schemaVersion: 1\nid: added\nname: Added\ndescription: Added workflow.\nflow: flow.yaml\n",
      );
      await fs.writeFile(
        path.join(root, "workflows", "added", "flow.yaml"),
        'start: echo\nnodes:\n  - id: echo\n    type: script\n    input:\n      value: { expr: flow.input.value }\n    script:\n      source:\n        content: "export async function main(value) { return value; }"\nconnections: []\n',
      );

      const reloaded = await app.workflows.reload();
      expect(reloaded.map(({ manifest }) => manifest.id)).toEqual([
        "added",
        "echo",
      ]);
      expect(app.launches.get("added").manifest.id).toBe("added");
      expect(
        (await app.workflows.run("added", { value: "fresh" })).finalEnvelope,
      ).toMatchObject({ output: "fresh" });

      await fs.writeFile(
        path.join(root, "workflows", "added", "manifest.yaml"),
        "not: [valid",
      );
      await expect(app.workflows.reload()).rejects.toThrow();
      expect(app.workflows.list().map(({ manifest }) => manifest.id)).toEqual([
        "added",
        "echo",
      ]);
      expect(app.launches.get("added").manifest.id).toBe("added");
    } finally {
      await app.close();
    }
  });

  it("retains the selected generation while an enqueue is waiting to become durable", async () => {
    const root = await workspace();
    const app = await createFaimulusApplication({
      workspaceSources: [source(root)],
      runDatabaseFile: ":memory:",
      configDatabaseFile: ":memory:",
    });
    let markEnqueueStarted!: () => void;
    let releaseEnqueue!: () => void;
    const enqueueStarted = new Promise<void>((resolve) => {
      markEnqueueStarted = resolve;
    });
    const enqueueBlocked = new Promise<void>((resolve) => {
      releaseEnqueue = resolve;
    });
    const persist = app.stores.runs.enqueue.bind(app.stores.runs);
    vi.spyOn(app.stores.runs, "enqueue").mockImplementationOnce(
      async (values) => {
        markEnqueueStarted();
        await enqueueBlocked;
        return persist(values);
      },
    );
    const enqueued = app.launches.enqueue(
      "echo",
      { value: "original" },
      {
        requestId: "enqueue-during-reload",
        interactionRequest: { private: false, broadcasted: false },
      },
    );
    try {
      await enqueueStarted;
      const flow = path.join(root, "workflows", "echo", "flow.yaml");
      const originalFlow = await fs.readFile(flow, "utf8");
      await fs.writeFile(
        flow,
        originalFlow.replace("return value;", "return 'new';"),
      );
      await app.workflows.reload();
      // The next reload waits for the retirement pass from the first one.
      await app.workflows.reload();
      releaseEnqueue();
      const queued = await enqueued;
      await app.start();
      await expect
        .poll(() => app.stores.runs.find(queued.id))
        .toMatchObject({
          status: "success",
          result: { finalEnvelope: { output: "original" } },
        });
    } finally {
      releaseEnqueue();
      await enqueued.catch(() => undefined);
      await app.close();
    }
  });

  it("keeps memory and child workflow versions for queued and suspended runs across both reloads", async () => {
    const root = await workspace();
    const childDirectory = path.join(root, "workflows", "read-memory");
    const memoryFile = path.join(root, "config", "memories.yaml");
    const memoryConfig = (content: string) => `version: 1
memories:
  document: { type: test, config: { content: "${content}" } }
`;
    const childFlow = (prefix: string) => `start: read
nodes:
  - id: read
    type: memory-file-read
    input: { memory: { value: document } }
  - id: format
    type: script
    input: { content: { expr: nodes.read.output } }
    script:
      source:
        content: "export async function main(content) { return '${prefix}:' + content; }"
connections:
  - { from: read, to: format }
`;
    await fs.mkdir(childDirectory);
    await Promise.all([
      fs.writeFile(memoryFile, memoryConfig("old-memory")),
      fs.writeFile(
        path.join(childDirectory, "manifest.yaml"),
        `schemaVersion: 1
id: read-memory
name: Read memory
description: Read a configured memory.
flow: flow.yaml
tool: { name: read-memory, description: Read a memory, inputSchema: { type: object } }
`,
      ),
      fs.writeFile(
        path.join(childDirectory, "flow.yaml"),
        childFlow("old-child"),
      ),
      fs.writeFile(
        path.join(root, "workflows", "echo", "flow.yaml"),
        `start: ask
nodes:
  - id: ask
    type: interaction-input
    input: { prompt: { value: Continue? } }
  - { id: child, type: workflow, workflow: read-memory }
connections:
  - { from: ask, to: child }
`,
      ),
    ]);

    const app = await createFaimulusApplication({
      workspaceSources: [source(root)],
      runDatabaseFile: ":memory:",
      configDatabaseFile: ":memory:",
      memoryDriverRegistry: new MemoryDriverRegistry([
        {
          type: "test",
          displayName: "Test file",
          kind: "file",
          supportedScopes: ["named"],
          configSchema: {
            type: "object",
            properties: { content: { type: "string" } },
          },
          async createMemory(config) {
            return {
              kind: "file",
              readonly: true,
              async read() {
                return (config as { content: string }).content;
              },
              async write() {},
            };
          },
        },
      ]),
    });
    try {
      const closeOldMemoryRegistry = vi.spyOn(app.stores.memories, "close");
      const { finalEnvelope: direct } = await app.workflows.run("echo", {});
      if (direct.status !== "suspended")
        throw new Error("Expected direct execution to suspend");
      await app.workflows.reload();

      const suspended = await app.launches.executeRecorded(
        "echo",
        {},
        {
          requestId: "suspended",
        },
      );
      expect(suspended.status).toBe("suspended");
      const queued = await app.stores.runs.enqueue({
        workflowReference: workflowReferenceKey(
          app.workflows.get("read-memory"),
        ),
        requestId: "queued",
        input: {},
      });
      expect(queued.status).toBe("queued");

      await Promise.all([
        fs.writeFile(memoryFile, memoryConfig("new-memory")),
        fs.writeFile(
          path.join(childDirectory, "flow.yaml"),
          childFlow("new-child"),
        ),
      ]);
      const full = app.workspace.reload();
      const workflowsOnly = app.workflows.reload();
      const [fullWorkflows, refreshedWorkflows] = await Promise.all([
        full,
        workflowsOnly,
      ]);
      expect(refreshedWorkflows[0].runtimeSnapshotId).not.toBe(
        fullWorkflows[0].runtimeSnapshotId,
      );
      expect(
        (await app.workflows.run("read-memory", {})).finalEnvelope,
      ).toMatchObject({ status: "success", output: "new-child:new-memory" });
      const currentMemory = app.stores.memories.catalog().get("document");
      await app.workspace.reload();
      expect(app.stores.memories.catalog().get("document")).toBe(currentMemory);
      expect(
        await app.stores.runs.findActiveByWorkflowReference(
          workflowReferenceKey(app.workflows.get("echo")),
          true,
        ),
      ).toMatchObject([{ id: suspended.id }]);
      expect(
        (await app.execution.resume(direct.continuationId, "yes"))
          .finalEnvelope,
      ).toMatchObject({ status: "success", output: "old-child:old-memory" });

      const expectOriginalResult = async (run: {
        id: string;
        requestId: string;
      }) => {
        const find = () => app.stores.runs.find(run.id);
        await expect
          .poll(async () => (await find())?.status)
          .toMatch(/success|failure/);
        const finished = await find();
        expect(
          finished,
          `${run.requestId}: ${JSON.stringify(finished?.error)}`,
        ).toMatchObject({
          status: "success",
          result: { finalEnvelope: { output: "old-child:old-memory" } },
        });
      };
      await app.start();
      await expectOriginalResult(queued);
      expect(closeOldMemoryRegistry).not.toHaveBeenCalled();
      await app.interactions.respond(suspended.continuationId!, "yes");
      await expectOriginalResult(suspended);
      await vi.waitFor(() =>
        expect(closeOldMemoryRegistry).toHaveBeenCalledOnce(),
      );
      await expect(
        app.asyncRuns.enqueueWithValidatedCallback({
          workflowReference: suspended.workflowReference,
          requestId: "retired-generation",
          input: {},
        }),
      ).rejects.toMatchObject({ code: "WORKFLOW_GENERATION_UNAVAILABLE" });
    } finally {
      await app.close();
    }
  });

  it("persists profile presence separately per channel instance and workflow", async () => {
    const root = await workspace();
    const database = path.join(root, "channels.sqlite");
    const key = randomBytes(32).toString("base64");
    const store = new SqliteChannelStore(database, key);
    for (const id of ["support", "sales"])
      store.createInstance({ id, type: "test", enabled: true, config: {} });
    store.setPermissionProfile("support", "echo", []);
    store.setPermissionProfile("support", "other", ["other-read"]);
    store.setPermissionProfile("sales", "echo", ["sales-read"]);
    store.close();

    const reopened = new SqliteChannelStore(database, key);
    try {
      expect(reopened.permissionProfile("support", "echo")).toEqual([]);
      expect(reopened.permissionProfile("support", "other")).toEqual([
        "other-read",
      ]);
      expect(reopened.permissionProfile("sales", "echo")).toEqual([
        "sales-read",
      ]);
      expect(reopened.permissionProfile("sales", "other")).toBeUndefined();
      reopened.deletePermissionProfile("support", "echo");
      expect(reopened.permissionProfile("support", "echo")).toBeUndefined();
      reopened.deleteInstance("sales");
      expect(reopened.permissionProfile("sales", "echo")).toBeUndefined();
    } finally {
      reopened.close();
    }
  });

  it("migrates existing channel profiles without creating shared selections", async () => {
    const root = await workspace();
    const filename = path.join(root, "legacy-channels.sqlite");
    const key = randomBytes(32).toString("base64");
    const legacy = new DatabaseSync(filename);
    legacy.exec(`
      CREATE TABLE channel_instances (
        id TEXT PRIMARY KEY, driver_type TEXT NOT NULL, enabled INTEGER NOT NULL,
        config_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE channel_permission_profiles (
        instance_id TEXT NOT NULL REFERENCES channel_instances(id) ON DELETE CASCADE,
        workflow_id TEXT NOT NULL, permission_ids_json TEXT NOT NULL,
        PRIMARY KEY (instance_id, workflow_id)
      );
      INSERT INTO channel_instances VALUES ('support', 'test', 1, '{}', 'old', 'old');
      INSERT INTO channel_permission_profiles VALUES ('support', 'echo', '["read"]');
      INSERT INTO channel_permission_profiles VALUES ('support', 'other', '[]');
    `);
    legacy.close();

    const migrated = new SqliteChannelStore(filename, key);
    try {
      expect(migrated.permissionSelections("support", "echo")).toEqual({
        permissionIds: ["read"],
        sharedPermissionIds: [],
        sharedPermissions: [],
        allowWithoutConsent: [],
      });
      expect(
        migrated.permissionSelections("support", "other").permissionIds,
      ).toEqual([]);
      expect(
        migrated.permissionSelections("support", "missing").permissionIds,
      ).toBeNull();

      const set = migrated.sharedPermissions.create("Calendar");
      migrated.sharedPermissions.attach(set.id, "echo");
      const directItem = migrated.sharedPermissions.addItem(
        set.id,
        "calendar/read",
      );
      expect(migrated.sharedPermissions.forInstance("support")).toEqual([]);
      migrated.sharedPermissions.setInstanceSelection(
        "support",
        set.id,
        [directItem.id],
        "attach",
      );
      const {
        sharedPermissions: [item],
      } = migrated.permissionSelections("support", "echo");
      migrated.setPermissionProfile(
        "support",
        "echo",
        null,
        [item.id],
        ["calendar/read"],
      );
      migrated.close();

      const reopened = new SqliteChannelStore(filename, key);
      try {
        expect(reopened.permissionSelections("support", "echo")).toEqual({
          permissionIds: null,
          sharedPermissionIds: [item.id],
          sharedPermissions: [item],
          allowWithoutConsent: ["calendar/read"],
        });
        expect(
          reopened.sharedPermissions.approvedForInstance("support"),
        ).toEqual([directItem]);
        reopened.deleteInstance("support");
        reopened.createInstance({
          id: "support",
          type: "test",
          enabled: true,
          config: {},
        });
        expect(
          reopened.permissionSelections("support", "echo").sharedPermissionIds,
        ).toEqual([]);
        expect(
          reopened.permissionSelections("support", "echo").allowWithoutConsent,
        ).toEqual([]);
        expect(reopened.sharedPermissions.forInstance("support")).toEqual([]);
        expect(
          reopened.sharedPermissions.approvedForInstance("support"),
        ).toEqual([]);
      } finally {
        reopened.close();
      }
    } finally {
      migrated.close();
    }
  });

  it("skips consent only for the selected local channel and workflow, and rechecks after resume", async () => {
    const root = await workspace();
    const workflows = path.join(root, "workflows");
    const clock = "workflow/current-date-time";
    const reader = "example/example_echo";
    const callNodes = `  - id: invoke
    type: tool-call
    input:
      tool: { expr: flow.input.tool }
      arguments: { expr: flow.input.arguments }
`;
    const echoManifest = await fs.readFile(
      path.join(workflows, "echo", "manifest.yaml"),
      "utf8",
    );
    const manifest =
      echoManifest +
      `permissions:
  tools:
    - id: time
      tool: ${clock}
`;
    const echoFlow = `start: invoke\nnodes:\n${callNodes}connections: []\n`;
    for (const id of ["echo", "other", "paused", "current-date-time"]) {
      if (id !== "echo") await fs.mkdir(path.join(workflows, id));
      const base =
        id === "current-date-time"
          ? echoManifest
          : id === "echo"
            ? manifest + "    - id: nested\n      tool: workflow/other\n"
            : manifest;
      const tool =
        id === "other" || id === "current-date-time"
          ? `tool:\n  name: ${id}\n  description: Test tool.\n  inputSchema: { type: object }\n`
          : "";
      const flow =
        id === "current-date-time"
          ? `start: now
nodes:
  - id: now
    type: script
    input: {}
    script:
      source:
        content: "export async function main() { return new Date().toISOString(); }"
connections: []
`
          : id === "paused"
            ? `start: ask
nodes:
  - id: ask
    type: interaction-input
    input:
      prompt: { value: Continue? }
${callNodes}connections:
  - from: ask
    to: invoke
`
            : echoFlow;
      await fs.writeFile(
        path.join(workflows, id, "manifest.yaml"),
        base.replace("id: echo", `id: ${id}`) + tool,
      );
      await fs.writeFile(path.join(workflows, id, "flow.yaml"), flow);
    }
    const mcp = await createToolsetCatalogFromStdioMcp([
      {
        name: "example",
        command: process.execPath,
        args: [
          path.resolve(__dirname, "fixtures/mcp/fake-stdio-server.js"),
          "example",
        ],
      },
    ]);
    const requests: ChannelInteractionRequest[] = [];
    const contexts = new Map<string, ChannelDriverContext>();
    try {
      const app = await createFaimulusApplication({
        workspaceSources: [source(root)],
        runDataDir: path.join(root, "data"),
        runDatabaseFile: ":memory:",
        configDatabaseFile: ":memory:",
        channelDataFile: ":memory:",
        channelSecretKey: randomBytes(32).toString("base64"),
        toolsetCatalog: mcp.catalog,
        channelDrivers: [
          {
            type: "test",
            displayName: "Test",
            configSchema: { type: "object" },
            createChannel(context) {
              contexts.set(context.instanceId, context);
              return {
                async start() {},
                async stop() {},
                async status() {
                  return {
                    state: "ready",
                    updatedAt: new Date().toISOString(),
                  };
                },
                async handleInteractionRequest(request) {
                  requests.push(request);
                },
              };
            },
          },
        ],
      });
      try {
        await app.start();
        for (const id of ["support", "sales"])
          await app.channelRuntime!.create({
            id,
            type: "test",
            enabled: true,
            config: {},
          });
        const client = app.channelClient!;
        const set = client.sharedPermissionSets.create("MCP read");
        await client.addSharedPermissionItem(set.id, reader);
        client.attachSharedPermissionSet(set.id, "echo");
        const {
          sharedPermissions: [read],
        } = client.permissionSelections("support", "echo");
        client.setPermissionProfile(
          "support",
          "echo",
          null,
          [read.id],
          [clock, reader, "workflow/other"],
        );
        let message = 0;
        const submit = (
          channel: string,
          workflowId: string,
          tool: string,
          args = {},
        ) =>
          contexts.get(channel)!.submitMessage({
            messageId: String(++message),
            workflowId,
            input: { tool, arguments: args },
          });
        const output = async (runId: string, value: unknown) =>
          expect
            .poll(() => app.stores.runs.find(runId))
            .toMatchObject({
              status: "success",
              result: { finalEnvelope: { output: value } },
            });
        const questionFor = async (runId: string, index = 0) => {
          const find = () =>
            requests.filter((request) => request.runId === runId)[index];
          await expect.poll(find).toBeDefined();
          return find()!;
        };
        const expectApproval = async (runId: string) =>
          expect((await questionFor(runId)).questions).toMatchObject([
            { kind: "approval", toolCall: { tool: clock } },
          ]);

        await output(
          (await submit("support", "echo", clock)).runId,
          expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        );
        await output(
          (await submit("support", "echo", reader, { value: "MCP" })).runId,
          {
            role: "example",
            tool: "example_echo",
            args: { value: "MCP" },
          },
        );
        expect(requests).toEqual([]);
        await expectApproval((await submit("sales", "echo", clock)).runId);
        await expectApproval((await submit("support", "other", clock)).runId);
        await expectApproval(
          (
            await submit("support", "echo", "workflow/other", {
              tool: clock,
              arguments: {},
            })
          ).runId,
        );
        const nonChannel = await app.launches.enqueue(
          "echo",
          { tool: clock, arguments: {} },
          {
            authorization: {
              trigger: "manual",
              grants: [],
              issuedAt: new Date().toISOString(),
            },
            requestId: "web-chat",
            interactionRequest: { private: false, broadcasted: false },
          },
        );
        await expect
          .poll(() => app.stores.runs.find(nonChannel.id))
          .toMatchObject({
            status: "suspended",
            result: {
              finalEnvelope: {
                request: {
                  questions: [{ kind: "approval", toolCall: { tool: clock } }],
                },
              },
            },
          });

        client.setPermissionProfile("support", "paused", null, undefined, [
          clock,
        ]);
        const resolve = (request: ChannelInteractionRequest) =>
          contexts
            .get("support")!
            .resolveInteractionRequest(request.requestId, "yes");
        const stillAllowed = await submit("support", "paused", clock);
        await expect(
          resolve(await questionFor(stillAllowed.runId)),
        ).resolves.toMatchObject({ status: "success" });
        const paused = await submit("support", "paused", clock);
        const prompt = await questionFor(paused.runId);
        client.deletePermissionProfile("support", "paused");
        await expect(resolve(prompt)).resolves.toMatchObject({
          status: "suspended",
        });
        expect((await questionFor(paused.runId, 1)).questions).toMatchObject([
          { kind: "approval", toolCall: { tool: clock } },
        ]);
      } finally {
        await app.close();
      }
    } finally {
      await mcp.close();
    }
  });

  it("enforces shared selections in discovery and direct calls without changing suspended runs or host policy", async () => {
    const root = await workspace();
    const manifestPath = path.join(root, "workflows", "echo", "manifest.yaml");
    await fs.appendFile(
      manifestPath,
      `permissions:
  tools:
    - id: scoped
      tool: test/scoped
      required: false
      consent: always-ask
      arguments: { type: object, required: [value], properties: { value: { const: safe } } }
    - id: wildcard
      tool: wild/*
      required: false
`,
    );
    await fs.writeFile(
      path.join(root, "workflows", "echo", "flow.yaml"),
      `start: inspect
nodes:
  - id: inspect
    type: llm-prompt
    model: { role: test_model }
    toolsetNames: [test, wild]
  - id: invoke
    type: tool-call
    input:
      tool: { expr: flow.input.tool }
      arguments: { expr: flow.input.arguments }
connections:
  - from: inspect
    to: invoke
`,
    );
    await fs.writeFile(
      path.join(root, "config", "toolsets.yaml"),
      `version: 1
toolsets:
  test:
    label: Test
    enabled: false
    provider: { type: mcp-streamable-http, endpointUrl: "https://example.invalid/mcp" }
    policies: { read: ask, denied: deny, scoped: ask }
  calendar:
    label: Calendar
    enabled: true
    provider:
      type: mcp-streamable-http
      endpointUrl: "https://example.invalid/mcp"
      auth: { type: oauth2, dynamicClientRegistration: true }
      allowedTools: [list_events]
    policies: {}
`,
    );
    let driverContext!: ChannelDriverContext;
    const requests: ChannelInteractionRequest[] = [];
    const callTool = vi.fn(async () => "read result");
    const app = await createFaimulusApplication({
      workspaceSources: [source(root)],
      runDataDir: path.join(root, "data"),
      runDatabaseFile: ":memory:",
      configDatabaseFile: ":memory:",
      channelDataFile: ":memory:",
      channelSecretKey: randomBytes(32).toString("base64"),
      mcpOAuthDatabaseFile: ":memory:",
      mcpOAuthEncryptionKey: randomBytes(32).toString("base64"),
      mcpOAuthRedirectUri: "https://example.invalid/api/oauth/callback",
      channelDrivers: [
        {
          type: "test",
          displayName: "Test",
          configSchema: { type: "object" },
          createChannel(context) {
            driverContext = context;
            return {
              async start() {},
              async stop() {},
              async status() {
                return { state: "ready", updatedAt: new Date().toISOString() };
              },
              async handleInteractionRequest(request) {
                requests.push(request);
              },
              async handleCompletion() {},
            };
          },
        },
      ],
      modelCatalog: new AiModelCatalog([
        [
          "test_model",
          {
            execute: async ({ toolsets }) =>
              (
                await Promise.all(
                  toolsets.map(async ({ name, toolset }) =>
                    (await toolset.listTools()).map(
                      (tool) => `${name}/${tool.name}`,
                    ),
                  ),
                )
              ).flat(),
          },
        ],
      ]),
      toolsetCatalog: new ToolsetCatalog([
        [
          "test",
          {
            listTools: async () =>
              ["read", "denied", "scoped", "late"].map((name) => ({ name })),
            callTool,
          },
        ],
        ["wild", { listTools: async () => [{ name: "read" }], callTool }],
      ]),
    });
    try {
      await app.start();
      await app.channelRuntime!.create({
        id: "support",
        type: "test",
        enabled: true,
        config: {},
      });
      const client = app.channelClient!;
      const set = client.sharedPermissionSets.create("Read tools");
      for (const tool of [
        "test/read",
        "test/denied",
        "test/scoped",
        "wild/read",
        "calendar/list_events",
      ])
        await client.addSharedPermissionItem(set.id, tool);
      await expect(
        client.addSharedPermissionItem(set.id, "calendar/not_registered"),
      ).rejects.toMatchObject({
        code: "INVALID_SHARED_PERMISSION_TOOL",
      });
      client.attachSharedPermissionSet(set.id, "echo");
      const profile = () => client.permissionSelections("support", "echo");
      const ids = profile()
        .sharedPermissions.filter(({ tool }) => tool !== "calendar/list_events")
        .map(({ id }) => id);
      const submit = (messageId: string, tool = "test/read", args = {}) =>
        driverContext.submitMessage({
          messageId,
          workflowId: "echo",
          input: { tool, arguments: args },
        });
      const failed = async (runId: string, code: string, offered: string[]) =>
        expect
          .poll(() => app.stores.runs.find(runId))
          .toMatchObject({
            status: "failure",
            result: {
              nodes: { inspect: { status: "success", output: offered } },
              finalEnvelope: { status: "failure", error: { code } },
            },
          });
      const approvalFor = async (runId: string) => {
        const find = () => requests.find((request) => request.runId === runId);
        await expect.poll(find).toBeDefined();
        return find()!;
      };

      const unselected = await submit("unselected");
      await failed(unselected.runId, "TOOL_NOT_DECLARED", [
        "test/scoped",
        "wild/read",
      ]);
      client.setPermissionProfile("support", "echo", [], ids, [
        "test/denied",
        "test/scoped",
        "wild/read",
      ]);
      const allowed = await submit("selected");
      const approval = await approvalFor(allowed.runId);
      expect(approval.questions).toMatchObject([
        { kind: "approval", toolCall: { tool: "test/read" } },
      ]);
      expect(await app.stores.runs.find(allowed.runId)).toMatchObject({
        authorization: {
          trigger: "channel",
          principal: { id: "support", type: "channel" },
          grants: [],
        },
        result: { nodes: { inspect: { output: ["test/read"] } } },
      });
      await failed(
        (await submit("denied", "test/denied")).runId,
        "TOOL_DENIED",
        ["test/read"],
      );
      await failed(
        (await submit("exact-disabled", "test/scoped")).runId,
        "TOOL_NOT_DECLARED",
        ["test/read"],
      );
      await failed(
        (await submit("wildcard-disabled", "wild/read")).runId,
        "TOOL_NOT_DECLARED",
        ["test/read"],
      );

      client.setPermissionProfile("support", "echo", ["scoped"], ids);
      await failed(
        (await submit("out-of-scope", "test/scoped", { value: "unsafe" }))
          .runId,
        "TOOL_NOT_DECLARED",
        ["test/read", "test/scoped"],
      );
      const scoped = await submit("manifest-consent", "test/scoped", {
        value: "safe",
      });
      expect((await approvalFor(scoped.runId)).questions).toMatchObject([
        { kind: "approval", toolCall: { capabilityId: "scoped" } },
      ]);

      client.setPermissionProfile("support", "echo", [], []);
      await failed((await submit("disabled")).runId, "TOOL_NOT_DECLARED", []);
      expect(callTool).not.toHaveBeenCalled();
      await expect(submit("selected")).resolves.toEqual({
        runId: allowed.runId,
        status: "suspended",
      });
      await expect(
        driverContext.resolveInteractionRequest(approval.requestId, true),
      ).resolves.toMatchObject({ status: "success" });
      expect(callTool).toHaveBeenCalledTimes(1);

      client.setPermissionProfile("support", "echo", [], ids);
      client.sharedPermissionSets.detach(set.id, "echo");
      await failed((await submit("detached")).runId, "TOOL_NOT_DECLARED", []);
      const sets = client.sharedPermissionSets;
      const readItem = sets
        .list()
        .find(({ id }) => id === set.id)!
        .items.find(({ tool }) => tool === "test/read")!;
      const supportContext = driverContext;
      await app.channelRuntime!.create({
        id: "sales",
        type: "test",
        enabled: true,
        config: {},
      });
      const salesContext = driverContext;
      driverContext = supportContext;
      sets.setInstanceSelection("support", set.id, [readItem.id], "attach");
      const salesRun = await salesContext.submitMessage({
        messageId: "sales-direct",
        workflowId: "echo",
        input: { tool: "test/read", arguments: {} },
      });
      await failed(salesRun.runId, "TOOL_NOT_DECLARED", [
        "test/scoped",
        "wild/read",
      ]);
      const nonChannel = await app.workflows.run("echo", {
        tool: "test/read",
        arguments: {},
      });
      expect(nonChannel.finalEnvelope).toMatchObject({
        status: "failure",
        error: { code: "TOOL_NOT_DECLARED" },
      });

      const addedPath = path.join(root, "workflows", "added");
      await fs.cp(path.dirname(manifestPath), addedPath, { recursive: true });
      const addedManifest = path.join(addedPath, "manifest.yaml");
      await fs.writeFile(
        addedManifest,
        (await fs.readFile(addedManifest, "utf8")).replace(
          "id: echo",
          "id: added",
        ),
      );
      await app.workflows.reload();
      const added = await supportContext.submitMessage({
        messageId: "added-direct",
        workflowId: "added",
        input: { tool: "test/read", arguments: {} },
      });
      await approvalFor(added.runId);
      expect(sets.list().find(({ id }) => id === set.id)!.attachments).toEqual(
        [],
      );

      const late = await client.addSharedPermissionItem(set.id, "test/late");
      await failed(
        (await submit("late-unapproved", late.tool)).runId,
        "TOOL_NOT_DECLARED",
        ["test/read"],
      );
      const blocked = sets
        .list()
        .find(({ id }) => id === set.id)!
        .items.filter(({ tool }) =>
          ["test/denied", "test/scoped", "wild/read"].includes(tool),
        );
      sets.setInstanceSelection(
        "support",
        set.id,
        [readItem.id, late.id, ...blocked.map(({ id }) => id)],
        "update",
      );
      await failed(
        (await submit("direct-host-denial", "test/denied")).runId,
        "TOOL_DENIED",
        ["test/read", "test/late"],
      );
      await failed(
        (await submit("direct-profile-denial", "test/scoped")).runId,
        "TOOL_NOT_DECLARED",
        ["test/read", "test/late"],
      );
      await approvalFor((await submit("late-approved", late.tool)).runId);
      sets.setInstanceSelection("support", set.id, [readItem.id], "update");

      const pending = await approvalFor((await submit("direct")).runId);
      sets.deleteItem(set.id, readItem.id);
      const replacement = await client.addSharedPermissionItem(
        set.id,
        "test/read",
      );
      expect(replacement.id).not.toBe(readItem.id);
      await failed(
        (await submit("not-reapproved")).runId,
        "TOOL_NOT_DECLARED",
        [],
      );
      await expect(
        supportContext.resolveInteractionRequest(pending.requestId, true),
      ).resolves.toMatchObject({ status: "failure" });
      expect(callTool).toHaveBeenCalledTimes(1);

      sets.setInstanceSelection("support", set.id, [replacement.id], "update");
      const alternative = sets.create("Alternative");
      const duplicate = await client.addSharedPermissionItem(
        alternative.id,
        "test/read",
      );
      sets.setInstanceSelection(
        "support",
        alternative.id,
        [duplicate.id],
        "attach",
      );
      const duplicateRun = await submit("duplicate");
      await approvalFor(duplicateRun.runId);
      expect(await app.stores.runs.find(duplicateRun.runId)).toMatchObject({
        result: { nodes: { inspect: { output: ["test/read"] } } },
      });
      sets.detachFromInstance("support", set.id);
      await approvalFor((await submit("alternative")).runId);
      sets.delete(alternative.id);
      await failed(
        (await submit("no-alternative")).runId,
        "TOOL_NOT_DECLARED",
        [],
      );
    } finally {
      await app.close();
    }
  });

  it("applies local channel profiles to new runs, not suspended or redelivered runs", async () => {
    const root = await workspace();
    const manifestPath = path.join(root, "workflows", "echo", "manifest.yaml");
    const manifest = await fs.readFile(manifestPath, "utf8");
    const manifestWithTool = `${manifest}permissions:
  tools:
    - id: test-read
      tool: test/read
      required: false
`;
    await fs.writeFile(manifestPath, manifestWithTool);
    await fs.writeFile(
      path.join(root, "workflows", "echo", "flow.yaml"),
      `start: inspect
nodes:
  - id: inspect
    type: llm-prompt
    model: { role: test_model }
    toolsetNames: [test]
  - id: invoke
    type: tool-call
    input:
      tool: { value: test/read }
      arguments: { value: {} }
connections:
  - from: inspect
    to: invoke
`,
    );

    let driverContext!: ChannelDriverContext;
    const requests: ChannelInteractionRequest[] = [];
    const driver: ChannelDriverDefinition = {
      type: "test",
      displayName: "Test",
      configSchema: { type: "object" },
      createChannel(context) {
        driverContext = context;
        return {
          async start() {},
          async stop() {},
          async status() {
            return { state: "ready", updatedAt: new Date().toISOString() };
          },
          async handleInteractionRequest(request) {
            requests.push(request);
          },
          async handleCompletion() {},
        };
      },
    };
    const callTool = vi.fn(async () => "read result");
    const app = await createFaimulusApplication({
      workspaceSources: [source(root)],
      runDataDir: path.join(root, "data"),
      runDatabaseFile: ":memory:",
      configDatabaseFile: ":memory:",
      channelDataFile: ":memory:",
      channelSecretKey: randomBytes(32).toString("base64"),
      channelDrivers: [driver],
      modelCatalog: new AiModelCatalog([
        [
          "test_model",
          {
            execute: async ({ toolsets }) =>
              (await toolsets[0].toolset.listTools()).map(({ name }) => name),
          },
        ],
      ]),
      toolsetCatalog: new ToolsetCatalog([
        ["test", { listTools: async () => [{ name: "read" }], callTool }],
      ]),
    });
    try {
      await app.start();
      await app.channelRuntime!.create({
        id: "support",
        type: "test",
        enabled: true,
        config: {},
      });
      const client = app.channelClient!;
      const submit = (messageId: string) =>
        driverContext.submitMessage({
          messageId,
          workflowId: "echo",
          input: {},
        });
      const findRun = (id: string) => app.stores.runs.find(id);
      const waitForApproval = async (runId: string) => {
        const findRequest = () =>
          requests.find((request) => request.runId === runId);
        await expect.poll(findRequest).toBeDefined();
        return findRequest()!;
      };

      const defaultRun = await submit("no-profile");
      await waitForApproval(defaultRun.runId);
      expect((await findRun(defaultRun.runId))?.permissions).toMatchObject([
        { id: "test-read" },
      ]);

      client.setPermissionProfile("support", "echo", ["test-read"]);
      const selected = await submit("selected");
      const approval = await waitForApproval(selected.runId);
      expect(approval.questions).toMatchObject([
        { kind: "approval", toolCall: { capabilityId: "test-read" } },
      ]);
      expect(callTool).not.toHaveBeenCalled();

      client.setPermissionProfile("support", "echo", []);
      const [disabled, duplicate] = await Promise.all([
        submit("disabled"),
        submit("disabled"),
      ]);
      expect(duplicate.runId).toBe(disabled.runId);
      await expect
        .poll(() => findRun(disabled.runId))
        .toMatchObject({
          status: "failure",
          permissions: [],
          result: {
            nodes: { inspect: { status: "success", output: [] } },
            finalEnvelope: {
              status: "failure",
              error: { code: "TOOL_NOT_DECLARED" },
            },
          },
        });
      expect(callTool).not.toHaveBeenCalled();
      await expect(submit("selected")).resolves.toEqual({
        runId: selected.runId,
        status: "suspended",
      });
      await expect(
        driverContext.resolveInteractionRequest(approval.requestId, true),
      ).resolves.toMatchObject({ status: "success" });
      expect(await findRun(selected.runId)).toMatchObject({
        permissions: [{ id: "test-read" }],
        result: {
          nodes: { inspect: { status: "success", output: ["read"] } },
          finalEnvelope: { status: "success", output: "read result" },
        },
      });
      expect(callTool).toHaveBeenCalledTimes(1);

      client.deletePermissionProfile("support", "echo");
      expect(client.permissionProfile("support", "echo")).toBeUndefined();
      const restored = await submit("restored");
      await waitForApproval(restored.runId);

      client.setPermissionProfile("support", "echo", ["test-read"]);
      await fs.writeFile(
        manifestPath,
        manifestWithTool.replace("test-read", "replacement"),
      );
      await app.workflows.reload();
      await expect(submit("stale-selection")).rejects.toMatchObject({
        code: "INVALID_PERMISSION_SELECTION",
        details: { unknownIds: ["test-read"] },
      });
      await expect(submit("selected")).resolves.toMatchObject({
        runId: selected.runId,
      });
      expect(await app.stores.runs.list()).toHaveLength(4);

      const direct = await app.launches.execute(
        "echo",
        {},
        { permissionIds: [] },
      );
      expect(direct.finalEnvelope).toMatchObject({
        status: "failure",
        error: { code: "TOOL_NOT_DECLARED" },
      });
      const recorded = await app.launches.executeRecorded(
        "echo",
        {},
        {
          requestId: "recorded",
          permissionIds: [],
        },
      );
      expect(recorded).toMatchObject({ permissions: [], status: "failure" });
    } finally {
      await app.close();
    }
  });
});
