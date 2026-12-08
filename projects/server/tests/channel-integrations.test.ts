import { createHmac, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ChannelDriverDefinition } from "@faimulus/driver-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "./test-app";
import { SqliteRunStore } from "@faimulus/core";
import { ChannelIntegrationRegistry } from "@faimulus/core";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

async function workflowRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "faimulus-channel-"));
  directories.push(root);
  const directory = path.join(root, "echo");
  await fs.mkdir(directory);
  await fs.writeFile(
    path.join(directory, "manifest.yaml"),
    "schemaVersion: 1\nid: echo\nname: Echo\ndescription: Echo input.\nflow: flow.yaml\n",
  );
  await fs.writeFile(
    path.join(directory, "flow.yaml"),
    'start: echo\nnodes:\n  - id: echo\n    type: script\n    input:\n      value: { expr: flow.input.value }\n    script:\n      source:\n        content: "export async function main(value) { return value; }"\nconnections: []\n',
  );
  return root;
}

async function externalWorkflowRoot(): Promise<string> {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "faimulus-channel-external-"),
  );
  directories.push(root);
  const directory = path.join(root, "ask");
  await fs.mkdir(directory);
  await fs.writeFile(
    path.join(directory, "manifest.yaml"),
    "schemaVersion: 1\nid: ask\nname: Ask\ndescription: Ask a question.\nflow: flow.yaml\n",
  );
  await fs.writeFile(
    path.join(directory, "flow.yaml"),
    "start: ask\nnodes:\n  - id: ask\n    type: interaction-input\n    input:\n      prompt: { value: Continue? }\nconnections: []\n",
  );
  return root;
}

describe("channel integration API", () => {
  it("hosts channel driver and instance management routes in the server", async () => {
    const starts: string[] = [];
    const stops: string[] = [];
    const driver: ChannelDriverDefinition = {
      type: "test-driver",
      displayName: "Test Driver",
      configSchema: {
        type: "object",
        additionalProperties: false,
        required: ["label"],
        properties: { label: { type: "string" } },
      },
      actions: [{ id: "ping", label: "Ping" }],
      createChannel: ({ instanceId }) => ({
        async start() {
          starts.push(instanceId);
        },
        async stop() {
          stops.push(instanceId);
        },
        async status() {
          return { state: "ready", updatedAt: new Date().toISOString() };
        },
        async executeAction(action) {
          return { action, instanceId };
        },
      }),
    };
    const app = await buildApp({
      workflowRoot: await workflowRoot(),
      channelDrivers: [driver],
      channelSecretKey: randomBytes(32).toString("base64"),
      channelDataFile: ":memory:",
    });

    const drivers = await app.inject("/api/channels/host/drivers");
    expect(drivers.json()).toEqual([
      {
        type: "test-driver",
        displayName: "Test Driver",
        configSchema: driver.configSchema,
        actions: [{ id: "ping", label: "Ping" }],
      },
    ]);
    const workflows = await app.inject("/api/channels/host/workflows");
    expect(workflows.json()).toEqual([
      {
        id: "echo",
        name: "Echo",
        description: "Echo input.",
        origin: { sourceId: "application", readonly: false },
      },
    ]);
    const created = await app.inject({
      method: "POST",
      url: "/api/channels/host/instances",
      payload: {
        id: "support",
        type: "test-driver",
        enabled: true,
        config: { label: "Support" },
      },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({
      id: "support",
      type: "test-driver",
      enabled: true,
      status: { state: "ready" },
    });
    expect(starts).toEqual(["support"]);

    const action = await app.inject({
      method: "POST",
      url: "/api/channels/host/instances/support/actions/ping",
      payload: {},
    });
    expect(action.json()).toEqual({ action: "ping", instanceId: "support" });

    const url =
      "/api/channels/host/instances/support/workflows/echo/permission-profile";
    const headers = { authorization: "Bearer application-test-key" };
    expect((await app.inject({ method: "DELETE", url })).statusCode).toBe(401);
    expect((await app.inject({ url, headers })).json()).toEqual({
      permissionIds: null,
    });
    const saved = await app.inject({
      method: "PUT",
      url,
      headers,
      payload: { permissionIds: [] },
    });
    expect(saved.statusCode).toBe(200);
    expect((await app.inject({ url, headers })).json()).toEqual({
      permissionIds: [],
    });
    const invalid = await app.inject({
      method: "PUT",
      url,
      headers,
      payload: { permissionIds: ["not-declared"] },
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toMatchObject({
      error: { code: "INVALID_PERMISSION_SELECTION" },
    });
    expect((await app.inject({ url, headers })).json()).toEqual({
      permissionIds: [],
    });
    expect(
      (await app.inject({ method: "DELETE", url, headers })).statusCode,
    ).toBe(204);
    expect((await app.inject({ url, headers })).json()).toEqual({
      permissionIds: null,
    });
    expect(starts).toEqual(["support"]);
    await app.close();
    expect(stops).toEqual(["support"]);
  });

  it("persists channel callback correlation across store restarts", async () => {
    const directory = await fs.mkdtemp(
      path.join(os.tmpdir(), "faimulus-channel-store-"),
    );
    directories.push(directory);
    const filename = path.join(directory, "runs.sqlite");
    const first = new SqliteRunStore(filename);
    const run = await first.enqueue({
      workflowReference: "application:echo:echo/flow.yaml",
      input: {},
      requestId: "request-1",
      callbackUrl: "http://whatsapp-server/callback",
      sourceKey: "channel:support-whatsapp:message-1",
      integrationId: "external-channel",
      channelInstanceId: "support-whatsapp",
      messageId: "message-1",
    });
    first.close();
    const reopened = new SqliteRunStore(filename);
    await expect(reopened.find(run.id)).resolves.toMatchObject({
      integrationId: "external-channel",
      channelInstanceId: "support-whatsapp",
      messageId: "message-1",
      callbackUrl: "http://whatsapp-server/callback",
    });
    reopened.close();
  });

  it("authenticates external channel integrations, resolves workflow ids, deduplicates, and signs callbacks", async () => {
    const secret = "channel-secret-at-least-16";
    const callbacks: Array<{ body: string; headers: Headers }> = [];
    const app = await buildApp({
      workflowRoot: await workflowRoot(),
      channelIntegrationRegistry: new ChannelIntegrationRegistry([
        {
          id: "external-channel",
          secret,
          callbackUrl: "http://external-channel.local/callbacks",
        },
      ]),
      callbackFetch: async (_url, init) => {
        callbacks.push({
          body: String(init?.body),
          headers: new Headers(init?.headers),
        });
        return new Response(null, { status: 204 });
      },
    });

    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/channel-integrations/external-channel/workflows",
        })
      ).statusCode,
    ).toBe(401);

    const authorization = `Bearer ${secret}`;
    const workflows = await app.inject({
      method: "GET",
      url: "/api/channel-integrations/external-channel/workflows",
      headers: { authorization },
    });
    expect(workflows.json()).toEqual([
      {
        id: "echo",
        name: "Echo",
        description: "Echo input.",
        origin: { sourceId: "application", readonly: false },
      },
    ]);

    const request = {
      method: "POST" as const,
      url: "/api/channel-integrations/external-channel/runs",
      headers: { authorization },
      payload: {
        channelInstanceId: "support-whatsapp",
        workflowId: "echo",
        messageId: "message-1",
        input: { value: "hello" },
      },
    };
    const first = await app.inject(request);
    const duplicate = await app.inject(request);
    expect(first.statusCode).toBe(202);
    expect(duplicate.json().runId).toBe(first.json().runId);

    await app.ready();
    await expect.poll(() => callbacks.length).toBe(1);
    const callback = callbacks[0];
    const payload = JSON.parse(callback.body) as Record<string, unknown>;
    expect(payload).toMatchObject({
      event: "workflow.run.completed",
      channelId: "external-channel",
      channelInstanceId: "support-whatsapp",
      messageId: "message-1",
      runId: first.json().runId,
      status: "success",
    });
    expect(callback.headers.get("x-faimulus-signature")).toBe(
      `sha256=${createHmac("sha256", secret).update(callback.body).digest("hex")}`,
    );
    await app.close();
  });

  it("delivers and resolves channel interaction requests", async () => {
    const secret = "channel-secret-at-least-16";
    const callbacks: Array<Record<string, unknown>> = [];
    const app = await buildApp({
      workflowRoot: await externalWorkflowRoot(),
      channelIntegrationRegistry: new ChannelIntegrationRegistry([
        {
          id: "external-channel",
          secret,
          callbackUrl: "http://external-channel.local/callbacks",
        },
      ]),
      callbackFetch: async (_url, init) => {
        callbacks.push(
          JSON.parse(String(init?.body)) as Record<string, unknown>,
        );
        return new Response(null, { status: 204 });
      },
    });
    await app.ready();
    const authorization = `Bearer ${secret}`;
    const accepted = await app.inject({
      method: "POST",
      url: "/api/channel-integrations/external-channel/runs",
      headers: { authorization },
      payload: {
        channelInstanceId: "support",
        workflowId: "ask",
        messageId: "message-1",
        input: {},
      },
    });
    expect(accepted.statusCode).toBe(202);
    await expect
      .poll(() =>
        callbacks.find(
          (item) => item.event === "workflow.interaction-request.required",
        ),
      )
      .toBeTruthy();
    const interaction = callbacks.find(
      (item) => item.event === "workflow.interaction-request.required",
    )!;
    expect(interaction).toMatchObject({
      private: true,
      broadcasted: false,
    });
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
          url: "/api/interaction-requests?status=pending&withPrivate=true",
        })
      ).json(),
    ).toEqual([expect.objectContaining({ requestId: interaction.requestId })]);
    const question = (interaction.questions as Array<{ id: string }>)[0];
    const [channelResolution, batchResolution] = await Promise.all([
      app.inject({
        method: "POST",
        url: `/api/channel-integrations/external-channel/interaction-requests/${interaction.requestId}/resolve`,
        headers: { authorization },
        payload: {
          channelInstanceId: "support",
          response: { [question.id]: "yes" },
        },
      }),
      app.inject({
        method: "POST",
        url: `/api/interaction-requests/${interaction.requestId}/resolve`,
        payload: { response: { [question.id]: "yes" } },
      }),
    ]);
    expect(
      [channelResolution.statusCode, batchResolution.statusCode].sort(),
    ).toEqual([200, 409]);
    const winner = [channelResolution, batchResolution].find(
      (response) => response.statusCode === 200,
    )!;
    expect(winner.json()).toMatchObject({ status: "success" });
    await expect
      .poll(() =>
        callbacks.some((item) => item.event === "workflow.run.completed"),
      )
      .toBe(true);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/interaction-requests?status=pending",
        })
      ).json(),
    ).toEqual([]);
    await app.close();
  });
});
