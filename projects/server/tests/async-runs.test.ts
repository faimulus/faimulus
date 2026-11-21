import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHmac } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AsyncDispatcher,
  AiModelCatalog,
  MissingToolsetError,
  SqliteRunStore,
  toPublicRun,
} from "@faimulus/core";
import { buildApp } from "./test-app";

const apps: Array<Awaited<ReturnType<typeof buildApp>>> = [];
const stores: SqliteRunStore[] = [];
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  stores.splice(0).forEach((store) => store.close());
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

async function rootWithEcho(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "faimulus-async-"));
  directories.push(root);
  await fs.writeFile(
    path.join(root, "flow.yaml"),
    `start: echo
nodes:
  - id: echo
    type: script
    input:
      value: { expr: flow.input }
    script:
      source:
        content: "export async function main(value) { return value; }"
connections: []
`,
    "utf8",
  );
  return root;
}

async function rootWithDebugSteps(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "faimulus-debug-"));
  directories.push(root);
  await fs.writeFile(
    path.join(root, "flow.yaml"),
    `start: one
nodes:
  - id: one
    type: script
    script:
      source:
        content: "export async function main() { return 1; }"
  - id: two
    type: script
    script:
      source:
        content: "export async function main() { return 2; }"
  - id: three
    type: script
    script:
      source:
        content: "export async function main() { return 3; }"
connections:
  - from: one
    to: two
  - from: two
    to: three
`,
    "utf8",
  );
  return root;
}

async function rootWithDebugApproval(): Promise<string> {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "faimulus-debug-approval-"),
  );
  directories.push(root);
  await fs.writeFile(
    path.join(root, "flow.yaml"),
    `start: one
nodes:
  - id: one
    type: script
    script:
      source:
        content: "export async function main() { return 1; }"
  - id: approve
    type: interaction-input
    input:
      kind: { value: approval }
      prompt: { value: Continue? }
  - id: three
    type: script
    script:
      source:
        content: "export async function main() { return 3; }"
connections:
  - from: one
    to: approve
  - from: approve
    to: three
`,
    "utf8",
  );
  return root;
}

async function awaitTerminal(
  app: Awaited<ReturnType<typeof buildApp>>,
  url: string,
) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const response = await app.inject({ method: "GET", url });
    if (response.statusCode === 200) return response;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("run did not finish");
}

function readZipEntries(value: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  let offset = 0;
  while (value.readUInt32LE(offset) === 0x04034b50) {
    const method = value.readUInt16LE(offset + 8);
    const compressedSize = value.readUInt32LE(offset + 18);
    const nameLength = value.readUInt16LE(offset + 26);
    const extraLength = value.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const name = value.toString("utf8", nameStart, nameStart + nameLength);
    const dataStart = nameStart + nameLength + extraLength;
    const data = value.subarray(dataStart, dataStart + compressedSize);
    entries.set(name, method === 8 ? inflateRawSync(data) : Buffer.from(data));
    offset = dataStart + compressedSize;
  }
  return entries;
}

async function awaitPauseAt(
  app: Awaited<ReturnType<typeof buildApp>>,
  runId: string,
  nodeId: string,
) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const response = await app.inject({
      method: "GET",
      url: `/api/runs/${runId}`,
    });
    const run = response.json();
    if (
      run.status === "paused" &&
      run.pauseState?.nodeId === nodeId &&
      run.pauseState?.waiting
    )
      return run;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`run ${runId} did not pause at ${nodeId}`);
}

describe("durable asynchronous runs", () => {
  it("preserves actionable workflow configuration errors", async () => {
    const store = new SqliteRunStore(":memory:");
    const log = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const dispatcher = new AsyncDispatcher({
      store,
      log,
      pollIntervalMs: 5,
      execute: async () => {
        throw new MissingToolsetError("filesystem");
      },
    });
    const run = await store.enqueue({
      workflowReference: "flow.yaml",
      input: {},
      requestId: "request",
    });
    await dispatcher.start();
    let completed = await store.find(run.id);
    for (
      let attempt = 0;
      attempt < 50 && completed?.status !== "failure";
      attempt++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      completed = await store.find(run.id);
    }
    expect(completed?.error).toEqual({
      code: "TOOLSET_NOT_CONFIGURED",
      category: "configuration",
      message: "No toolset is registered with name 'filesystem'",
    });
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ asyncRunId: run.id, err: expect.any(Error) }),
      "async run execution failed unexpectedly",
    );
    await dispatcher.stop();
    store.close();
  });

  it("accepts, polls, and completes a generic workflow without changing the synchronous endpoint", async () => {
    const app = await buildApp({ workflowRoot: await rootWithEcho() });
    apps.push(app);
    const accepted = await app.inject({
      method: "POST",
      url: "/api/runs/async",
      payload: { workflowId: "flow", input: { value: 4 } },
    });
    expect(accepted.statusCode).toBe(202);
    expect(accepted.headers.location).toBe(accepted.json().statusUrl);
    const completed = await awaitTerminal(app, accepted.json().statusUrl);
    expect(completed.json()).toMatchObject({
      status: "success",
      result: { finalEnvelope: { output: { value: 4 } } },
      nodeStates: { echo: { state: "completed" } },
    });
    expect(completed.json().nodeStates.echo.metadata).toBeUndefined();

    const synchronous = await app.inject({
      method: "POST",
      url: "/api/runs",
      payload: { workflowId: "flow", input: 5 },
    });
    expect(synchronous.statusCode).toBe(200);
    expect(synchronous.json().finalEnvelope.output).toBe(5);
  });

  it("exports failed run inputs, node failures, and ordered events with secret redaction", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "faimulus-export-failure-"),
    );
    directories.push(root);
    await fs.writeFile(
      path.join(root, "flow.yaml"),
      `start: broken
nodes:
  - id: broken
    type: script
    input:
      value: { expr: flow.input.value }
    script:
      source:
        content: "export async function main(value) { throw new Error('expected failure'); }"
connections: []
`,
      "utf8",
    );
    const app = await buildApp({ workflowRoot: root });
    apps.push(app);
    const accepted = await app.inject({
      method: "POST",
      url: "/api/runs/async",
      payload: {
        workflowId: "flow",
        input: { value: "bank statement", password: "private-value" },
      },
    });
    const runId = accepted.json().runId as string;
    const completed = await awaitTerminal(app, accepted.json().statusUrl);
    expect(completed.json().status).toBe("failure");

    const response = await app.inject({
      method: "GET",
      url: `/api/runs/${runId}/export?format=json`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("application/json");
    expect(response.headers["content-disposition"]).toContain(`${runId}.json`);
    expect(response.json()).toMatchObject({
      schemaVersion: 1,
      runId,
      run: {
        status: "failure",
        nodeStates: { broken: { state: "failed" } },
      },
      inputs: { password: "[REDACTED]", value: "bank statement" },
      coverage: {
        inputs: { available: true },
        eventHistory: { available: true },
      },
    });
    expect(
      response
        .json()
        .events.some((event: { type: string }) => event.type === "node.failed"),
    ).toBe(true);
    expect(response.body).not.toContain("private-value");
  });

  it("exports run-owned file bytes in ZIP and rejects active or missing runs", async () => {
    const app = await buildApp({ workflowRoot: await rootWithEcho() });
    apps.push(app);
    const fileBytes = Buffer.from("statement text", "utf8");
    const accepted = await app.inject({
      method: "POST",
      url: "/api/runs/async",
      payload: {
        workflowId: "flow",
        input: {
          document: {
            filename: "statement.txt",
            mimeType: "text/plain",
            size: fileBytes.length,
            data: fileBytes.toString("base64"),
          },
        },
      },
    });
    const runId = accepted.json().runId as string;
    await awaitTerminal(app, accepted.json().statusUrl);
    const zip = await app.inject({
      method: "GET",
      url: `/api/runs/${runId}/export?format=zip`,
    });
    const entries = readZipEntries(zip.rawPayload);

    expect(zip.statusCode).toBe(200);
    expect(zip.headers["content-type"]).toContain("application/zip");
    expect(entries.get("run.json")?.toString("utf8")).toContain(
      "statement.txt",
    );
    expect(entries.get("inputs/statement.txt")).toEqual(fileBytes);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/runs/missing/export?format=json",
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/runs/${runId}/export?format=tar`,
        })
      ).statusCode,
    ).toBe(400);
  });

  it("returns per-agent credits in node snapshots and keeps the run aggregate", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "faimulus-agent-usage-"),
    );
    directories.push(root);
    await fs.writeFile(
      path.join(root, "flow.yaml"),
      `start: first
nodes:
  - id: first
    type: agent-request
    maxSteps: 1
  - id: second
    type: agent-request
    maxSteps: 1
connections:
  - from: first
    to: second
    route: final
`,
      "utf8",
    );
    let call = 0;
    const app = await buildApp({
      workflowRoot: root,
      modelCatalog: new AiModelCatalog([
        [
          "general",
          {
            execute: vi.fn(),
            executeAgentTurn: vi.fn(async () => ({
              type: "final" as const,
              output: "ok",
              usage: { creditsUsed: [1.25, 2.5][call++] },
            })),
          } as import("@faimulus/driver-sdk").AgentCapableModel,
        ],
      ]),
    });
    apps.push(app);

    const accepted = await app.inject({
      method: "POST",
      url: "/api/runs/async",
      payload: { workflowId: "flow" },
    });
    const completed = await awaitTerminal(app, accepted.json().statusUrl);

    expect(completed.json().nodeStates).toMatchObject({
      first: { state: "completed", metadata: { creditsUsed: 1.25 } },
      second: { state: "completed", metadata: { creditsUsed: 2.5 } },
    });
    expect(completed.json().result.metadata.creditsUsed).toBe(3.75);
  });

  it("returns not-found and rejects malformed or disallowed callback requests", async () => {
    const app = await buildApp({
      workflowRoot: await rootWithEcho(),
      callbackAllowedHosts: ["hooks.example.com"],
      callbackSecret: "secret",
      callbackResolveHostname: async () => ["127.0.0.1"],
    });
    apps.push(app);
    expect(
      (await app.inject({ method: "GET", url: "/api/runs/missing" }))
        .statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/runs/async",
          payload: {},
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/runs/async",
          payload: {
            workflowId: "flow",
            interactionRequest: { private: false },
          },
        })
      ).statusCode,
    ).toBe(400);
    const callback = await app.inject({
      method: "POST",
      url: "/api/runs/async",
      payload: {
        workflowId: "flow",
        callbackUrl: "https://hooks.example.com/result",
      },
    });
    expect(callback.statusCode).toBe(400);
  });

  it("recovers running records", async () => {
    const store = new SqliteRunStore(":memory:");
    const run = await store.enqueue({
      workflowReference: "flow.yaml",
      input: { file: "payload" },
      requestId: "request",
    });
    expect((await store.claimNext())?.status).toBe("running");
    expect(await store.recoverRunning()).toBe(1);
    expect((await store.find(run.id))?.status).toBe("queued");
    store.close();
  });

  it("serializes run records consistently without exposing private input", async () => {
    const store = new SqliteRunStore(":memory:");
    const run = await store.enqueue({
      workflowReference: "private-flow.yaml",
      input: { private: "payload" },
      requestId: "request",
      callbackUrl: "https://hooks.example.com/result",
    });

    const serialized = toPublicRun(run);

    expect(serialized).toMatchObject({
      runId: run.id,
      statusUrl: `/api/runs/${run.id}`,
      status: "queued",
    });
    expect(serialized).not.toHaveProperty("id");
    expect(serialized).not.toHaveProperty("input");
    expect(serialized).not.toHaveProperty("flowPath");
    expect(serialized).not.toHaveProperty("workflowReference");
    expect(serialized).not.toHaveProperty("callbackUrl");
    store.close();
  });

  it("lists active runs for an exact workflow path newest first", async () => {
    const store = new SqliteRunStore(":memory:");
    const first = await store.enqueue({
      id: "run-a",
      workflowReference: "book-document/flow.yaml",
      input: { private: "first" },
      requestId: "request-a",
    });
    await store.enqueue({
      id: "run-b",
      workflowReference: "other-workflow/flow.yaml",
      input: {},
      requestId: "request-b",
    });
    const latest = await store.enqueue({
      id: "run-c",
      workflowReference: "book-document/flow.yaml",
      input: { private: "latest" },
      requestId: "request-c",
    });
    await new Promise((resolve) => setTimeout(resolve, 2));
    const newest = await store.enqueue({
      id: "run-d",
      workflowReference: "book-document/flow.yaml",
      input: {},
      requestId: "request-d",
    });
    await store.complete(first.id, "success", {});

    const runs = await store.findActiveByWorkflowReference(
      "book-document/flow.yaml",
    );

    expect(runs.map(({ id }: { id: string }) => id)).toEqual([
      newest.id,
      latest.id,
    ]);
    store.close();
  });

  it("lets multiple debug runs pause with concurrency one and reacquire slots", async () => {
    const app = await buildApp({
      workflowRoot: await rootWithDebugSteps(),
      asyncConcurrency: 1,
    });
    apps.push(app);
    const start = async () =>
      (
        await app.inject({
          method: "POST",
          url: "/api/runs/async",
          payload: { workflowId: "flow", debug: true },
        })
      ).json().runId as string;

    const first = await start();
    await awaitPauseAt(app, first, "two");
    const second = await start();
    await awaitPauseAt(app, second, "two");

    expect(
      (await app.inject({ method: "GET", url: `/api/runs/${first}` }))
        .statusCode,
    ).toBe(202);
    expect(
      (await app.inject({ method: "GET", url: `/api/runs/${second}` }))
        .statusCode,
    ).toBe(202);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/runs/${first}/continue`,
        })
      ).statusCode,
    ).toBe(202);
    await awaitPauseAt(app, first, "three");
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/runs/${second}/continue`,
        })
      ).statusCode,
    ).toBe(202);
    await awaitPauseAt(app, second, "three");
  });

  it("keeps a debug run paused after resolving an interaction", async () => {
    const app = await buildApp({
      workflowRoot: await rootWithDebugApproval(),
    });
    apps.push(app);
    const accepted = await app.inject({
      method: "POST",
      url: "/api/runs/async",
      payload: {
        workflowId: "flow",
        debug: true,
      },
    });
    const runId = accepted.json().runId as string;
    await awaitPauseAt(app, runId, "approve");
    await app.inject({
      method: "POST",
      url: `/api/runs/${runId}/continue`,
    });
    await expect
      .poll(async () => {
        const response = await app.inject({
          method: "GET",
          url: `/api/runs/${runId}`,
        });
        return response.json();
      })
      .toMatchObject({ status: "suspended" });
    const interaction = (
      await app.inject({
        method: "GET",
        url: "/api/interaction-requests?status=pending",
      })
    ).json()[0];

    const resolution = app.inject({
      method: "POST",
      url: `/api/interaction-requests/${interaction.requestId}/resolve`,
      payload: { response: { [interaction.questions[0].id]: true } },
    });

    await awaitPauseAt(app, runId, "three");
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/runs/${runId}`,
        })
      ).json(),
    ).toMatchObject({
      status: "paused",
      debug: true,
      pauseState: { nodeId: "three", waiting: true },
      nodeStates: { approve: { state: "completed" } },
    });
    await app.inject({
      method: "POST",
      url: `/api/runs/${runId}/continue`,
    });
    expect((await resolution).json()).toMatchObject({
      status: "success",
      debug: true,
    });
  });

  it("delivers a signed terminal callback without changing the run result", async () => {
    const store = new SqliteRunStore(":memory:");
    let deliveredBody = "";
    let deliveredSignature = "";
    const log = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const dispatcher = new AsyncDispatcher({
      store,
      log,
      pollIntervalMs: 5,
      callbackAllowedHosts: ["hooks.example.com"],
      callbackSecret: "secret",
      resolveHostname: async () => ["203.0.114.10"],
      fetch: async (_url: RequestInfo | URL, init?: RequestInit) => {
        deliveredBody = String(init?.body);
        deliveredSignature =
          new Headers(init?.headers).get("x-faimulus-signature") ?? "";
        return new Response(null, { status: 204 });
      },
      execute: async () => ({
        status: "success",
        result: {
          status: "success",
          finalNodeId: "done",
          finalEnvelope: { status: "success", output: { done: true } },
          nodes: {},
          metadata: { durationMs: 1 },
        },
      }),
    });
    const run = await store.enqueue({
      workflowReference: "flow.yaml",
      input: {},
      requestId: "request",
      callbackUrl: "https://hooks.example.com/result",
    });
    await dispatcher.start();
    for (
      let attempt = 0;
      attempt < 50 &&
      (await store.find(run.id))?.callbackStatus !== "delivered";
      attempt++
    )
      await new Promise((resolve) => setTimeout(resolve, 5));
    const completed = await store.find(run.id);
    expect(completed).toMatchObject({
      status: "success",
      callbackStatus: "delivered",
      callbackAttempts: 1,
    });
    expect(deliveredSignature).toBe(
      `sha256=${createHmac("sha256", "secret").update(deliveredBody).digest("hex")}`,
    );
    expect(JSON.parse(deliveredBody)).toMatchObject({
      event: "workflow.run.completed",
      runId: run.id,
      status: "success",
    });
    expect(log.info).toHaveBeenCalledWith(
      expect.objectContaining({
        asyncRunId: run.id,
        attempt: 1,
        callbackHost: "hooks.example.com",
      }),
      "async run callback delivered",
    );
    await dispatcher.stop();
    store.close();
  });
});
