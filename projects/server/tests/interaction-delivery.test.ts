import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteRunStore, ToolsetCatalog, type RunEvent } from "@faimulus/core";
import { SqliteApplicationEventStore } from "@faimulus/core";
import { buildApp } from "./test-app";

const apps: Array<Awaited<ReturnType<typeof buildApp>>> = [];
const stores: SqliteApplicationEventStore[] = [];
const runStores: SqliteRunStore[] = [];
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  stores.splice(0).forEach((store) => store.close());
  runStores.splice(0).forEach((store) => store.close());
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

async function interactionWorkflowRoot(): Promise<string> {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "faimulus-interaction-delivery-"),
  );
  directories.push(root);
  const workflow = path.join(root, "approval");
  await fs.mkdir(workflow);
  await fs.writeFile(
    path.join(workflow, "manifest.yaml"),
    `schemaVersion: 1
id: approval
name: Approval
description: Wait for approval
flow: flow.yaml
permissions:
  tools: []
webhook:
  endpoints:
    base: async
  request:
    type: json
`,
  );
  await fs.writeFile(
    path.join(workflow, "flow.yaml"),
    `start: approve
nodes:
  - id: approve
    type: interaction-input
    input:
      kind: { value: approval }
      prompt: { value: Continue? }
connections: []
`,
  );
  return root;
}

async function toolApprovalWorkflowRoot(): Promise<string> {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "faimulus-tool-approval-"),
  );
  directories.push(root);
  const workflow = path.join(root, "tool-approval");
  await fs.mkdir(workflow);
  await fs.writeFile(
    path.join(workflow, "manifest.yaml"),
    `schemaVersion: 1
id: tool-approval
name: Tool approval
description: Exercise resumed tool lifecycle events
flow: flow.yaml
permissions:
  tools:
    - id: mock-action
      tool: mock/action
      consent: always-ask
      required: true
webhook:
  endpoints:
    base: async
  request:
    type: json
`,
  );
  await fs.writeFile(
    path.join(workflow, "flow.yaml"),
    `start: first-tool
nodes:
  - id: first-tool
    type: tool-call
    input:
      tool: { value: mock/action }
      arguments:
        value: { step: first }
  - id: second-tool
    type: tool-call
    input:
      tool: { value: mock/action }
      arguments:
        value: { step: second }
  - id: done
    type: script
    script:
      source:
        content: "export async function main() { return 'done'; }"
connections:
  - from: first-tool
    to: second-tool
  - from: second-tool
    to: done
`,
  );
  return root;
}

function mockToolsets() {
  return new ToolsetCatalog([
    [
      "mock",
      {
        listTools: async () => [{ name: "action" }],
        callTool: async ({ arguments: argumentsValue }) => argumentsValue,
      },
    ],
  ]);
}

async function awaitSuspended(
  app: Awaited<ReturnType<typeof buildApp>>,
  runId: string,
) {
  for (let attempt = 0; attempt < 1000; attempt++) {
    const response = await app.inject({
      method: "GET",
      url: `/api/runs/${runId}`,
    });
    const run = response.json();
    if (run.status === "suspended" && run.interactionRequest) return run;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`run ${runId} did not suspend`);
}

describe("caller-controlled interaction delivery", () => {
  it("publishes resumed tool and downstream lifecycle events before run success", async () => {
    const store = new SqliteRunStore(":memory:");
    runStores.push(store);
    const app = await buildApp({
      workflowRoot: await toolApprovalWorkflowRoot(),
      runStore: store,
      checkpointStore: store,
      toolsetCatalog: mockToolsets(),
    });
    apps.push(app);
    await app.ready();

    const start = await app.inject({
      method: "POST",
      url: "/api/webhooks/tool-approval",
      headers: { authorization: "Bearer application-test-key" },
      payload: {},
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const first = await awaitSuspended(app, start.json().runId);
    expect(first.nodeStates["first-tool"].state).toBe("suspended");

    const firstResolution = await app.inject({
      method: "POST",
      url: `/api/interaction-requests/${first.interactionRequest.requestId}/resolve`,
      payload: { response: true },
    });
    expect(firstResolution.statusCode).toBe(202);
    expect(firstResolution.json()).toMatchObject({
      status: "suspended",
      nodeStates: {
        "first-tool": { state: "completed" },
        "second-tool": { state: "suspended" },
      },
    });
    const second = await awaitSuspended(app, first.runId);

    const secondResolution = await app.inject({
      method: "POST",
      url: `/api/interaction-requests/${second.interactionRequest.requestId}/resolve`,
      payload: { response: true },
    });
    expect(secondResolution.statusCode).toBe(200);
    expect(secondResolution.json()).toMatchObject({
      status: "success",
      nodeStates: {
        "first-tool": { state: "completed" },
        "second-tool": { state: "completed" },
        done: { state: "completed" },
      },
    });

    const events = await store.events(first.runId);
    const eventTypes = events.map(({ type }: RunEvent) => type);
    expect(eventTypes.lastIndexOf("node.completed")).toBeLessThan(
      eventTypes.lastIndexOf("run.success"),
    );
    expect(
      events.filter(
        ({ type, payload }: RunEvent) =>
          type === "node.completed" &&
          ["first-tool", "second-tool", "done"].includes(
            String(payload["nodeId"]),
          ),
      ),
    ).toHaveLength(3);
  }, 15000);

  it("marks a rejected suspended tool as failed", async () => {
    const app = await buildApp({
      workflowRoot: await toolApprovalWorkflowRoot(),
      toolsetCatalog: mockToolsets(),
    });
    apps.push(app);
    await app.ready();

    const start = await app.inject({
      method: "POST",
      url: "/api/webhooks/tool-approval",
      headers: { authorization: "Bearer application-test-key" },
      payload: {},
    });
    const suspended = await awaitSuspended(app, start.json().runId);
    const rejected = await app.inject({
      method: "POST",
      url: `/api/interaction-requests/${suspended.interactionRequest.requestId}/resolve`,
      payload: { response: false },
    });

    expect(rejected.statusCode).toBe(200);
    expect(rejected.json()).toMatchObject({
      status: "failure",
      nodeStates: { "first-tool": { state: "failed" } },
    });
  });

  it("returns webhook interactions through run status without publishing websocket events", async () => {
    const events = new SqliteApplicationEventStore(":memory:");
    stores.push(events);
    const app = await buildApp({
      workflowRoot: await interactionWorkflowRoot(),
      applicationEventStore: events,
    });
    apps.push(app);
    await app.ready();

    const start = await app.inject({
      method: "POST",
      url: "/api/webhooks/approval",
      headers: { authorization: "Bearer application-test-key" },
      payload: {},
    });
    expect(start.statusCode).toBe(202);

    const run = await awaitSuspended(app, start.json().runId);
    expect(run.interactionRequest).toMatchObject({
      runId: run.runId,
      private: false,
      broadcasted: false,
      questions: [{ prompt: "Continue?" }],
    });
    expect(
      events
        .events()
        .filter((event) => event.type === "interaction-request.required"),
    ).toHaveLength(0);

    const resolved = await app.inject({
      method: "POST",
      url: `/api/interaction-requests/${run.interactionRequest.requestId}/resolve`,
      payload: { response: true },
    });
    expect(resolved.statusCode).toBe(200);
    expect(resolved.json().interactionRequest).toBeUndefined();
  });

  it("publishes websocket events only when the webhook caller opts in", async () => {
    const events = new SqliteApplicationEventStore(":memory:");
    stores.push(events);
    const app = await buildApp({
      workflowRoot: await interactionWorkflowRoot(),
      applicationEventStore: events,
    });
    apps.push(app);
    await app.ready();

    const start = await app.inject({
      method: "POST",
      url: "/api/webhooks/approval",
      headers: {
        authorization: "Bearer application-test-key",
        "x-faimulus-interaction-broadcasted": "true",
      },
      payload: {},
    });
    const run = await awaitSuspended(app, start.json().runId);
    expect(run.interactionRequest).toMatchObject({
      private: false,
      broadcasted: true,
    });
    expect(
      events
        .events()
        .filter((event) => event.type === "interaction-request.required"),
    ).toHaveLength(1);

    await app.inject({
      method: "POST",
      url: `/api/interaction-requests/${run.interactionRequest.requestId}/resolve`,
      payload: { response: true },
    });
    expect(
      events
        .events()
        .filter((event) => event.type === "interaction-request.resolved"),
    ).toHaveLength(1);
  });

  it("lists only broadcasted requests when requested", async () => {
    const app = await buildApp({
      workflowRoot: await interactionWorkflowRoot(),
    });
    apps.push(app);
    await app.ready();

    const ordinary = await app.inject({
      method: "POST",
      url: "/api/webhooks/approval",
      headers: { authorization: "Bearer application-test-key" },
      payload: {},
    });
    await awaitSuspended(app, ordinary.json().runId);

    const broadcasted = await app.inject({
      method: "POST",
      url: "/api/webhooks/approval",
      headers: {
        authorization: "Bearer application-test-key",
        "x-faimulus-interaction-broadcasted": "true",
      },
      payload: {},
    });
    const broadcastedRun = await awaitSuspended(app, broadcasted.json().runId);

    const listed = (
      await app.inject({
        method: "GET",
        url: "/api/interaction-requests?status=pending&broadcasted=true",
      })
    ).json();
    expect(listed).toEqual([
      expect.objectContaining({
        requestId: broadcastedRun.interactionRequest.requestId,
        broadcasted: true,
      }),
    ]);
  });

  it("hides private requests from discovery but permits direct access", async () => {
    const app = await buildApp({
      workflowRoot: await interactionWorkflowRoot(),
    });
    apps.push(app);
    await app.ready();

    const start = await app.inject({
      method: "POST",
      url: "/api/webhooks/approval",
      headers: {
        authorization: "Bearer application-test-key",
        "x-faimulus-interaction-private": "true",
        "x-faimulus-interaction-broadcasted": "true",
      },
      payload: {},
    });
    const run = await awaitSuspended(app, start.json().runId);
    const requestId = run.interactionRequest.requestId as string;

    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/interaction-requests?status=pending",
        })
      ).json(),
    ).toEqual([]);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/interaction-requests?status=pending&broadcasted=true",
        })
      ).json(),
    ).toEqual([]);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/interaction-requests?status=pending&withPrivate=true&broadcasted=true",
        })
      ).json(),
    ).toEqual([expect.objectContaining({ requestId, private: true })]);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/interaction-requests/${requestId}`,
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/interaction-requests/${requestId}/resolve`,
          payload: { response: true },
        })
      ).statusCode,
    ).toBe(200);
  });

  it.each(["yes", "1", ""])(
    "rejects invalid webhook interaction boolean %j",
    async (value) => {
      const app = await buildApp({
        workflowRoot: await interactionWorkflowRoot(),
      });
      apps.push(app);
      await app.ready();

      const response = await app.inject({
        method: "POST",
        url: "/api/webhooks/approval",
        headers: {
          authorization: "Bearer application-test-key",
          "x-faimulus-interaction-broadcasted": value,
        },
        payload: {},
      });
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe(
        "INTERACTION_REQUEST_SETTINGS_INVALID",
      );
    },
  );
});
