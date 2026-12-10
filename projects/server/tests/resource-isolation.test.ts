import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  ChannelIntegrationRegistry,
  DEFAULT_SCHEDULE_INTERACTION_REQUEST_SETTINGS,
  MemoryCatalog,
  SqliteRunStore,
  SqliteScheduleStore,
  launchAuthorization,
} from "@faimulus/core";
import type { WorkflowMemoryTarget } from "@faimulus/driver-sdk";
import type { CreateFaimulusApplicationOptions } from "@faimulus/core/application";
import { buildApp } from "./test-app";

const apps: Array<Awaited<ReturnType<typeof buildApp>>> = [];
const resources: Array<{ close(): void }> = [];
const roots: string[] = [];
const proxy = { authorization: "Bearer application-test-key" };
const alice = { ...proxy, "x-faimy-user-id": "alice" };
const bob = { ...proxy, "x-faimy-user-id": "bob" };
const service = { authorization: "Bearer independent-service-key" };
const options = {
  isolateResources: true,
  trustedIdentityHeader: "X-Faimy-User-Id",
  apiKeys: [
    {
      principalId: "alice",
      name: "Automation",
      envVar: "TEST_SERVICE_KEY",
      token: "independent-service-key",
    },
  ],
};
const timing = {
  type: "once",
  runAtLocal: "2099-01-01T00:00",
  timeZone: "UTC",
} as const;

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const resource of resources.splice(0)) resource.close();
  for (const root of roots.splice(0))
    await fs.rm(root, { recursive: true, force: true });
});

async function workflowRoot() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "faimulus-isolation-"));
  roots.push(root);
  return root;
}

async function workflow(
  root: string,
  id: string,
  manifest: string,
  flow: string,
) {
  const directory = path.join(root, id);
  await fs.mkdir(directory);
  await fs.writeFile(
    path.join(directory, "manifest.yaml"),
    `schemaVersion: 1
id: ${id}
name: Test
description: Isolation regression fixture
flow: flow.yaml
${manifest}
`,
  );
  await fs.writeFile(path.join(directory, "flow.yaml"), flow);
}

const approvalFlow = `start: approve
nodes:
  - id: approve
    type: interaction-input
    input:
      kind: { value: approval }
      prompt: { value: Continue? }
connections: []
`;
const successFlow = `start: result
nodes:
  - id: result
    type: map
    mapping: { mode: replace, template: { ok: true } }
connections: []
`;

it("separates users and service identities across run controls, history, and interactions", async () => {
  const root = await workflowRoot();
  await workflow(
    root,
    "approval",
    "webhook:\n  endpoints: { base: async }\n  request: { type: json }",
    approvalFlow,
  );
  const runs = new SqliteRunStore(":memory:");
  resources.push(runs);
  const app = await buildApp({
    ...options,
    workflowRoot: root,
    runStore: runs,
    checkpointStore: runs,
  });
  apps.push(app);

  expect(
    (await app.inject({ url: "/api/interaction-requests", headers: proxy }))
      .statusCode,
  ).toBe(401);
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/runs/async",
        headers: { "x-faimy-user-id": "alice" },
        payload: { workflowId: "approval" },
      })
    ).statusCode,
  ).toBe(401);
  const legacy = await runs.enqueue({
    workflowReference: "legacy",
    input: {},
    requestId: "legacy",
    authorization: launchAuthorization({
      trigger: "manual",
      principal: { id: "alice", type: "user" },
      capabilities: [],
    }),
  });
  expect(
    (await app.inject({ url: `/api/runs/${legacy.id}`, headers: alice }))
      .statusCode,
  ).toBe(404);

  const first = await app.inject({
    method: "POST",
    url: "/api/webhooks/approval",
    headers: {
      ...alice,
      "x-faimulus-interaction-private": "true",
      "x-faimulus-interaction-broadcasted": "true",
    },
    payload: {},
  });
  expect(first.statusCode).toBe(202);
  const { runId } = first.json<{ runId: string }>();
  const runUrl = `/api/runs/${runId}`;
  const requests =
    "/api/interaction-requests?withPrivate=true&broadcasted=true";
  const requestId = await vi.waitFor(async () => {
    const list = (await app.inject({ url: requests, headers: alice })).json();
    expect(list).toHaveLength(1);
    return list[0].requestId as string;
  });
  for (const headers of [bob, service]) {
    expect((await app.inject({ url: runUrl, headers })).statusCode).toBe(404);
    expect(
      (await app.inject({ url: `${runUrl}/export`, headers })).statusCode,
    ).toBe(404);
    for (const operation of ["cancel", "continue"])
      expect(
        (
          await app.inject({
            method: "POST",
            url: `${runUrl}/${operation}`,
            headers,
          })
        ).statusCode,
      ).toBe(404);
    expect(
      (
        await app.inject({ url: "/api/webhooks/approval/runs", headers })
      ).json(),
    ).toEqual([]);
    expect(
      (
        await app.inject({ url: "/api/workflows/approval/runs", headers })
      ).json(),
    ).toEqual([]);
    expect((await app.inject({ url: requests, headers })).json()).toEqual([]);
    expect(
      (
        await app.inject({
          url: `/api/interaction-requests/${requestId}`,
          headers,
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/interaction-requests/${requestId}/resolve`,
          headers,
          payload: { response: true },
        })
      ).statusCode,
    ).toBe(404);
  }
  expect(
    (
      await app.inject({ url: "/api/workflows/approval/runs", headers: alice })
    ).json(),
  ).toHaveLength(1);
  expect(
    (
      await app.inject({
        method: "POST",
        url: `/api/interaction-requests/${requestId}/resolve`,
        headers: alice,
        payload: { response: true },
      })
    ).statusCode,
  ).toBe(200);
  expect(
    (await app.inject({ url: `${runUrl}/export`, headers: alice })).statusCode,
  ).toBe(200);

  const other = await app.inject({
    method: "POST",
    url: "/api/runs/async",
    headers: service,
    payload: { workflowId: "approval" },
  });
  expect(other.statusCode).toBe(202);
  const otherUrl = `/api/runs/${other.json().runId}`;
  expect((await app.inject({ url: otherUrl, headers: alice })).statusCode).toBe(
    404,
  );
  await vi.waitFor(async () =>
    expect(
      (await app.inject({ url: otherUrl, headers: service })).json().status,
    ).toBe("suspended"),
  );
  expect(
    (
      await app.inject({
        method: "POST",
        url: `${otherUrl}/cancel`,
        headers: service,
      })
    ).statusCode,
  ).toBe(202);
  for (const catalog of ["workflows", "webhooks"]) {
    const historyUrl = `/api/${catalog}/approval/runs/history?limit=1`;
    const history = (
      await app.inject({ url: historyUrl, headers: alice })
    ).json();
    expect(history.runs.map((run: { runId: string }) => run.runId)).toEqual([
      runId,
    ]);
    expect(history.nextCursor).toBeNull();
    expect(
      (await app.inject({ url: historyUrl, headers: bob })).json().runs,
    ).toEqual([]);
  }
});

it("checks schedule account activity, workflow access and grants again without a user request", async () => {
  const root = await workflowRoot();
  await workflow(
    root,
    "scheduled",
    `permissions:
  tools:
    - { id: required-tool, tool: mock/action, required: true }
schedule:
  authorization: { grants: [required-tool] }`,
    successFlow,
  );
  const schedules = new SqliteScheduleStore(":memory:");
  const runs = new SqliteRunStore(":memory:");
  resources.push(schedules, runs);
  const grant = { capabilityId: "required-tool", tool: "mock/action" };
  const lookup = vi.fn<
    NonNullable<CreateFaimulusApplicationOptions["scheduleAuthorizationSource"]>
  >(async () => ({ active: true, allowed: true, grants: [grant] }));
  const app = await buildApp({
    ...options,
    workflowRoot: root,
    scheduleStore: schedules,
    runStore: runs,
    checkpointStore: runs,
    scheduleAuthorizationSource: lookup,
  });
  apps.push(app);
  const legacy = schedules.create({
    workflowId: "scheduled",
    input: {},
    timing,
    enabled: true,
    nextRunAt: "2000-01-01T00:00:00.000Z",
    interactionRequest: DEFAULT_SCHEDULE_INTERACTION_REQUEST_SETTINGS,
    authorization: launchAuthorization({
      trigger: "schedule",
      principal: { id: "alice", type: "user" },
      capabilities: [],
    }),
  });
  const create = async (headers: Record<string, string>) => {
    const result = await app.inject({
      method: "POST",
      url: "/api/schedules",
      headers,
      payload: { workflowId: "scheduled", timing, enabled: false },
    });
    expect(result.statusCode).toBe(201);
    return result.json<{ id: string }>().id;
  };
  const denied = await create(alice);
  const revoked = await create(alice);
  const unavailable = await create(alice);
  const serviceId = await create(service);
  expect(
    (await app.inject({ url: "/api/schedules", headers: alice }))
      .json()
      .map((item: { id: string }) => item.id),
  ).toEqual(expect.arrayContaining([denied, revoked, unavailable]));
  const deniedUrl = `/api/schedules/${denied}`;
  for (const method of ["GET", "PATCH", "DELETE"] as const) {
    expect(
      (
        await app.inject({
          method,
          url: deniedUrl,
          headers: bob,
          ...(method === "PATCH" ? { payload: { enabled: false } } : {}),
        })
      ).statusCode,
    ).toBe(404);
  }
  expect(
    (await app.inject({ url: `/api/schedules/${legacy.id}`, headers: alice }))
      .statusCode,
  ).toBe(404);
  expect(
    (await app.inject({ url: `/api/schedules/${serviceId}`, headers: alice }))
      .statusCode,
  ).toBe(404);
  lookup.mockClear();
  lookup.mockResolvedValueOnce({
    active: false,
    allowed: true,
    grants: [grant],
  });
  lookup.mockResolvedValueOnce({ active: true, allowed: true, grants: [] });
  lookup.mockRejectedValueOnce(new Error("Cannot contact membership service"));
  for (const [index, id] of [denied, revoked, unavailable, serviceId].entries())
    schedules.update(id, {
      timing,
      input: {},
      enabled: true,
      nextRunAt: new Date(Date.UTC(2000, 0, index + 1)).toISOString(),
      interactionRequest: DEFAULT_SCHEDULE_INTERACTION_REQUEST_SETTINGS,
    });

  await vi.waitFor(
    () => expect(schedules.find(serviceId)?.lastRunId).toBeDefined(),
    { timeout: 3000 },
  );
  expect(lookup).toHaveBeenCalledTimes(4);
  expect(lookup.mock.calls.map((call) => call[0])).toEqual([
    { type: "user", id: "alice" },
    { type: "user", id: "alice" },
    { type: "user", id: "alice" },
    { type: "service", id: "alice" },
  ]);
  for (const [id, code] of [
    [denied, "SCHEDULE_EXECUTION_DENIED"],
    [revoked, "SCHEDULE_CAPABILITY_DENIED"],
    [unavailable, "SCHEDULE_AUTHORITY_UNAVAILABLE"],
  ]) {
    const result = await app.inject({
      url: `/api/schedules/${id}`,
      headers: alice,
    });
    expect(result.json()).toMatchObject({ enabled: false, error: { code } });
    expect(result.json()).not.toHaveProperty("lastRunId");
  }
  const [run] = await runs.list();
  expect(await runs.list()).toHaveLength(1);
  expect(run.authorization).toMatchObject({
    principal: { type: "service", id: "alice" },
    grants: [grant],
  });
  expect(
    (await app.inject({ url: `/api/runs/${run.id}`, headers: alice }))
      .statusCode,
  ).toBe(404);
  expect(
    (await app.inject({ url: `/api/runs/${run.id}`, headers: service }))
      .statusCode,
  ).toBeLessThan(400);
});

it("binds a channel run to the authenticated integration, not the submitted instance ID", async () => {
  const root = await workflowRoot();
  await workflow(root, "approval", "", approvalFlow);
  const integrations = new ChannelIntegrationRegistry([
    {
      id: "first",
      secret: "first-integration-key",
      callbackUrl: "https://first.example/callback",
    },
    {
      id: "second",
      secret: "second-integration-key",
      callbackUrl: "https://second.example/callback",
    },
  ]);
  const app = await buildApp({
    ...options,
    workflowRoot: root,
    channelIntegrationRegistry: integrations,
    callbackFetch: async () => new Response(null, { status: 204 }),
  });
  apps.push(app);
  const channel = (id: string) => ({
    authorization: `Bearer ${id}-integration-key`,
    "x-faimulus-channel-id": id,
  });
  const launch = async (id: string) => {
    const response = await app.inject({
      method: "POST",
      url: `/api/channel-integrations/${id}/runs`,
      headers: channel(id),
      payload: {
        workflowId: "approval",
        channelInstanceId: "alice",
        messageId: "same-message",
        input: {},
      },
    });
    expect(response.statusCode).toBe(202);
    return response.json<{ runId: string }>().runId;
  };
  const first = await launch("first");
  const second = await launch("second");
  expect(first).not.toBe(second);
  const runUrl = `/api/runs/${first}`;
  expect((await app.inject({ url: runUrl, headers: alice })).statusCode).toBe(
    404,
  );
  expect(
    (await app.inject({ url: runUrl, headers: channel("second") })).statusCode,
  ).toBe(404);
  const requestId = await vi.waitFor(async () => {
    const response = await app.inject({
      url: "/api/interaction-requests?withPrivate=true",
      headers: channel("first"),
    });
    expect(response.json()).toHaveLength(1);
    return response.json()[0].requestId as string;
  });
  for (const [id, status] of [
    ["second", 404],
    ["first", 200],
  ] as const) {
    const response = await app.inject({
      method: "POST",
      url: `/api/channel-integrations/${id}/interaction-requests/${requestId}/resolve`,
      headers: channel(id),
      payload: { channelInstanceId: "alice", response: true },
    });
    expect(response.statusCode).toBe(status);
  }
});

it("partitions private memory even with identical caller session IDs and leaves shared memory intact", async () => {
  const root = await workflowRoot();
  for (const [id, type] of [
    ["read", "memory-file-read"],
    ["write", "memory-file-write"],
  ])
    await workflow(
      root,
      id,
      "",
      `start: memory
nodes:
  - id: memory
    type: ${type}
    input:
      memory: { expr: flow.input.memory }
      scope: { expr: flow.input.scope }
      content: { value: owner-only }
connections: []`,
    );
  const data = new Map<string, string>();
  const key = (target: WorkflowMemoryTarget) =>
    JSON.stringify([target.name, target.owner, target.scope, target.sessionId]);
  const driver = {
    kind: "file" as const,
    readonly: false,
    read: vi.fn(async (target: WorkflowMemoryTarget) => data.get(key(target))),
    write: vi.fn(async (target: WorkflowMemoryTarget, value: string) => {
      data.set(key(target), value);
    }),
  };
  const catalog = new MemoryCatalog()
    .register("private", driver, { supportsPrivateScope: true })
    .register("unsupported", driver)
    .register("shared", driver, { shared: true });
  const app = await buildApp({
    ...options,
    workflowRoot: root,
    memoryRegistryStore: {
      catalog: () => catalog,
      list: async () => [],
      close: () => undefined,
    },
  });
  apps.push(app);
  const run = async (
    workflowId: string,
    memory: string,
    scope: string,
    headers: Record<string, string>,
  ) => {
    const response = await app.inject({
      method: "POST",
      url: "/api/runs",
      headers,
      payload: {
        workflowId,
        input: { memory, scope },
        ...(scope === "session" ? { sessionId: "same-client-session" } : {}),
      },
    });
    expect(response.statusCode).toBe(200);
    return response.json();
  };
  for (const scope of ["named", "session"]) {
    expect((await run("write", "private", scope, alice)).status).toBe(
      "success",
    );
    expect((await run("read", "private", scope, bob)).status).toBe("failure");
    expect((await run("read", "private", scope, alice)).status).toBe("success");
  }
  expect(
    (
      await app.inject({ url: "/api/memories/private/content", headers: bob })
    ).json().content,
  ).toBeNull();
  expect(
    (
      await app.inject({ url: "/api/memories/private/content", headers: alice })
    ).json().content,
  ).toBe("owner-only");
  const writeCount = driver.write.mock.calls.length;
  expect((await run("write", "unsupported", "named", alice)).status).toBe(
    "failure",
  );
  expect(driver.write).toHaveBeenCalledTimes(writeCount);
  expect((await run("write", "shared", "named", alice)).status).toBe("success");
  expect((await run("read", "shared", "named", bob)).status).toBe("success");
});
