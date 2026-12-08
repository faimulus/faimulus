import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type {
  ChannelDriverContext,
  ChannelDriverDefinition,
  ChannelInteractionRequest,
} from "@faimulus/driver-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFaimulusApplication } from "../src/application";
import {
  AiModelCatalog,
  InMemoryWorkflowCheckpointStore,
  SqliteChannelStore,
  SqliteRunStore,
  ToolsetCatalog,
} from "../src";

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
      workflowReference: "application:echo:echo/flow.yaml",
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
