import { createHmac, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ChannelDriverDefinition } from "@faimulus/driver-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "./test-app";
import {
  ChannelIntegrationRegistry,
  SqliteRunStore,
  ToolsetCatalog,
} from "@faimulus/core";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

async function workflowRoot(permissions = ""): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "faimulus-channel-"));
  directories.push(root);
  const directory = path.join(root, "echo");
  await fs.mkdir(directory);
  await fs.writeFile(
    path.join(directory, "manifest.yaml"),
    "schemaVersion: 1\nid: echo\nname: Echo\ndescription: Echo input.\nflow: flow.yaml\n" +
      permissions,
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
      workflowRoot: await workflowRoot(`permissions:
  tools:
    - id: read-optional
      tool: example/read
      required: false
    - id: read-fixed
      tool: example/status
`),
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
        permissions: [
          { id: "read-optional", tool: "example/read", optional: true },
          { id: "read-fixed", tool: "example/status", optional: false },
        ],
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
      sharedPermissionIds: [],
      sharedPermissions: [],
      allowWithoutConsent: [],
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
      sharedPermissionIds: [],
      sharedPermissions: [],
      allowWithoutConsent: [],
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
      sharedPermissionIds: [],
      sharedPermissions: [],
      allowWithoutConsent: [],
    });
    expect(
      (await app.inject({ method: "DELETE", url, headers })).statusCode,
    ).toBe(204);
    expect((await app.inject({ url, headers })).json()).toEqual({
      permissionIds: null,
      sharedPermissionIds: [],
      sharedPermissions: [],
      allowWithoutConsent: [],
    });
    expect(starts).toEqual(["support"]);
    await app.close();
    expect(stops).toEqual(["support"]);
  });

  it("administrates shared sets and keeps each channel-workflow selection independent", async () => {
    const root = await workflowRoot();
    await fs.cp(path.join(root, "echo"), path.join(root, "calendar-today"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(root, "calendar-today", "manifest.yaml"),
      `schemaVersion: 1
id: calendar-today
name: Today's calendar
description: An independently published workflow.
flow: flow.yaml
tool:
  name: list_today_events
  description: Look up a value.
  inputSchema: { type: object }
`,
    );
    const app = await buildApp({
      workflowRoot: root,
      channelPermissionAdminKey: "admin-test-key",
      channelSecretKey: randomBytes(32).toString("base64"),
      channelDataFile: ":memory:",
      channelDrivers: [
        {
          type: "test-driver",
          displayName: "Test driver",
          configSchema: { type: "object" },
          createChannel: () => {
            throw new Error("Disabled channels must not be started");
          },
        },
      ],
      toolsetCatalog: new ToolsetCatalog([
        [
          "calendar",
          {
            listTools: async () => [{ name: "read" }, { name: "agenda" }],
            callTool: async () => undefined,
          },
        ],
      ]),
    });
    try {
      const catalog = await app.inject({ url: "/api/workflows" });
      expect(catalog.statusCode).toBe(200);
      const workflows = catalog.json<Array<{ id: string }>>();
      expect(workflows.find(({ id }) => id === "calendar-today")).toMatchObject(
        {
          name: "Today's calendar",
          triggers: { tool: true },
          toolName: "list_today_events",
        },
      );
      const plainWorkflow = workflows.find(({ id }) => id === "echo");
      expect(plainWorkflow).toMatchObject({ triggers: { tool: false } });
      expect(plainWorkflow).not.toHaveProperty("toolName");

      const admin = { authorization: "Bearer admin-test-key" };
      const webhook = { authorization: "Bearer application-test-key" };
      const base = "/api/channels/host/shared-permission-sets";
      const request = (
        method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
        url: string,
        payload?: object,
        headers: Record<string, string> = admin,
      ) => app.inject({ method, url, payload, headers });
      for (const headers of [
        {},
        webhook,
        { authorization: "Bearer wrong-test-key" },
      ]) {
        expect(
          (await request("GET", base, undefined, headers)).statusCode,
        ).toBe(401);
        expect(
          (await request("POST", base, { name: "Calendar" }, headers))
            .statusCode,
        ).toBe(401);
      }
      expect((await request("GET", base)).json()).toEqual([]);
      const created = await request("POST", base, { name: "Calendar" });
      expect(created.statusCode).toBe(201);
      const set = created.json<{ id: string; name: string }>();
      const setUrl = `${base}/${set.id}`;
      const items = `${setUrl}/items`;
      for (const tool of [
        "calendar",
        "calendar/*",
        "calendar/r*",
        "calendar/missing",
        "unknown/read",
        "workflow/missing",
      ]) {
        expect((await request("POST", items, { tool })).json()).toMatchObject({
          error: { code: "INVALID_SHARED_PERMISSION_TOOL" },
        });
      }
      expect(
        (await request("POST", items, { tool: "workflow/list_today_events" }))
          .statusCode,
      ).toBe(201);
      const read = (
        await request("POST", items, { tool: "calendar/read" })
      ).json<{ id: string; tool: string }>();
      expect(
        (await request("POST", items, { tool: "calendar/read" })).statusCode,
      ).toBe(409);

      const attach = (workflowId: string) =>
        `${setUrl}/workflows/${workflowId}`;
      expect(
        (await request("PUT", attach("echo"), undefined, webhook)).statusCode,
      ).toBe(401);
      expect((await request("PUT", attach("unknown"))).statusCode).toBe(404);
      const echo = (await request("PUT", attach("echo"))).json<{
        id: string;
      }>();
      expect((await request("PUT", attach("echo"))).json()).toEqual(echo);
      expect((await request("PUT", attach("calendar-today"))).statusCode).toBe(
        200,
      );
      expect((await request("GET", base)).json()).toMatchObject([
        {
          ...set,
          items: expect.arrayContaining([read]),
          attachments: [
            { workflowId: "calendar-today" },
            { id: echo.id, workflowId: "echo" },
          ],
        },
      ]);

      for (const id of ["support", "sales"]) {
        expect(
          (
            await request("POST", "/api/channels/host/instances", {
              id,
              type: "test-driver",
              enabled: false,
              config: {},
            })
          ).statusCode,
        ).toBe(201);
      }
      const assignments =
        "/api/channels/host/instances/support/shared-permission-sets";
      const assignment = `${assignments}/${set.id}`;
      const approvals = `${assignment}/approvals`;
      const selection = { approvedItemIds: [read.id] };
      expect((await request("GET", assignments)).json()).toEqual([]);
      expect(
        (await request("GET", assignments, undefined, webhook)).statusCode,
      ).toBe(401);
      expect(
        (await request("POST", assignment, selection, webhook)).statusCode,
      ).toBe(401);
      expect(
        (
          await request(
            "POST",
            assignment.replace("/support/", "/missing/"),
            selection,
          )
        ).statusCode,
      ).toBe(404);
      expect((await request("PUT", approvals, selection)).statusCode).toBe(404);
      expect(
        (await request("POST", assignment, { approvedItemIds: ["unknown"] }))
          .statusCode,
      ).toBe(400);
      expect((await request("GET", assignments)).json()).toEqual([]);
      expect((await request("POST", assignment, selection)).statusCode).toBe(
        201,
      );
      expect((await request("POST", assignment, selection)).statusCode).toBe(
        409,
      );
      expect(
        (await request("PUT", approvals, { approvedItemIds: [] }, webhook))
          .statusCode,
      ).toBe(401);
      expect(
        (await request("DELETE", assignment, undefined, webhook)).statusCode,
      ).toBe(401);
      const listing = (await request("GET", assignments)).json();
      expect(listing).toMatchObject([
        {
          ...set,
          items: [
            { ...read, approved: true },
            { tool: "workflow/list_today_events", approved: false },
          ],
        },
      ]);
      expect(
        (
          await request("GET", assignments.replace("/support/", "/sales/"))
        ).json(),
      ).toEqual([]);
      expect(
        (await request("PUT", approvals, { approvedItemIds: ["unknown"] }))
          .statusCode,
      ).toBe(400);
      expect((await request("GET", assignments)).json()).toEqual(listing);
      expect(
        (await request("PUT", approvals, { approvedItemIds: [] })).json(),
      ).toMatchObject({
        items: [{ ...read, approved: false }, { approved: false }],
      });
      expect((await request("DELETE", assignment)).statusCode).toBe(204);
      expect((await request("GET", assignments)).json()).toEqual([]);

      const profile = (instanceId: string, workflowId = "echo") =>
        `/api/channels/host/instances/${instanceId}/workflows/${workflowId}/permission-profile`;
      const support = profile("support");
      const sales = profile("sales");
      const other = profile("support", "calendar-today");
      const getProfile = async (url: string) =>
        (await request("GET", url)).json<{
          permissionIds: string[] | null;
          sharedPermissionIds: string[];
          sharedPermissions: { id: string; tool: string; set: typeof set }[];
          allowWithoutConsent: string[];
        }>();
      const readId = async (url: string) =>
        (await getProfile(url)).sharedPermissions.find(
          ({ tool }) => tool === "calendar/read",
        )!.id;
      const id = await readId(support);
      const otherId = await readId(other);
      expect(otherId).not.toBe(id);
      expect((await getProfile(sales)).sharedPermissionIds).toEqual([]);
      expect(
        (
          await request(
            "PUT",
            support,
            { permissionIds: [], sharedPermissionIds: [id] },
            webhook,
          )
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await request("PUT", support, {
            permissionIds: null,
            sharedPermissionIds: [id],
          })
        ).json(),
      ).toEqual({
        permissionIds: null,
        sharedPermissionIds: [id],
      });
      expect((await getProfile(support)).permissionIds).toBeNull();
      expect((await getProfile(sales)).sharedPermissionIds).toEqual([]);
      expect((await getProfile(other)).sharedPermissionIds).toEqual([]);
      expect(
        (
          await request("PUT", other, {
            permissionIds: [],
            sharedPermissionIds: [otherId],
          })
        ).statusCode,
      ).toBe(200);

      expect(
        (await request("PUT", support, { permissionIds: [] }, webhook)).json(),
      ).toEqual({ permissionIds: [] });
      const previous = await getProfile(support);
      expect(previous.sharedPermissionIds).toEqual([id]);
      const invalid = await request("PUT", support, {
        permissionIds: null,
        sharedPermissionIds: [id, otherId],
      });
      expect(invalid.statusCode).toBe(400);
      expect(invalid.json()).toMatchObject({
        error: { code: "INVALID_SHARED_PERMISSION_SELECTION" },
      });
      expect(await getProfile(support)).toEqual(previous);
      expect(
        (await request("DELETE", support, undefined, webhook)).statusCode,
      ).toBe(403);
      expect(await getProfile(support)).toEqual(previous);

      expect(
        (await request("PATCH", setUrl, { name: "Calendar read-only" }))
          .statusCode,
      ).toBe(200);
      expect(
        (await request("POST", items, { tool: "calendar/agenda" })).statusCode,
      ).toBe(201);
      expect(await getProfile(support)).toMatchObject({
        sharedPermissionIds: [id],
        sharedPermissions: expect.arrayContaining([
          {
            id,
            tool: "calendar/read",
            set: { id: set.id, name: "Calendar read-only" },
          },
          expect.objectContaining({ tool: "calendar/agenda" }),
        ]),
      });

      expect((await request("DELETE", `${items}/${read.id}`)).statusCode).toBe(
        204,
      );
      const replacement = await request("POST", items, {
        tool: "calendar/read",
      });
      expect(replacement.statusCode).toBe(201);
      expect(replacement.json().id).not.toBe(read.id);
      const replacementId = await readId(support);
      expect(replacementId).not.toBe(id);
      expect((await getProfile(support)).sharedPermissionIds).toEqual([]);
      expect((await getProfile(other)).sharedPermissionIds).toEqual([]);
      const selectRead = () =>
        request("PUT", support, {
          permissionIds: [],
          sharedPermissionIds: [replacementId],
        });
      expect((await selectRead()).statusCode).toBe(200);
      expect(
        (
          await request("PUT", support, {
            permissionIds: [],
            sharedPermissionIds: [],
          })
        ).statusCode,
      ).toBe(200);
      expect((await getProfile(support)).sharedPermissionIds).toEqual([]);
      expect((await selectRead()).statusCode).toBe(200);
      expect((await request("DELETE", attach("echo"))).statusCode).toBe(204);
      expect((await request("PUT", attach("echo"))).json().id).not.toBe(
        echo.id,
      );
      const reattachedId = await readId(support);
      expect(reattachedId).not.toBe(replacementId);
      expect((await getProfile(support)).sharedPermissionIds).toEqual([]);
      expect(
        (
          await request("PUT", support, {
            permissionIds: [],
            sharedPermissionIds: [reattachedId],
          })
        ).statusCode,
      ).toBe(200);
      expect((await request("DELETE", support)).statusCode).toBe(204);
      expect(await getProfile(support)).toMatchObject({
        permissionIds: null,
        sharedPermissionIds: [],
      });
      expect((await request("DELETE", setUrl)).statusCode).toBe(204);
      expect((await getProfile(other)).sharedPermissions).toEqual([]);

      const rule = {
        permissionIds: [],
        allowWithoutConsent: ["workflow/list_today_events"],
      };
      expect((await request("PUT", support, rule, webhook)).statusCode).toBe(
        403,
      );
      expect((await request("PUT", support, rule)).json()).toEqual(rule);
      expect(
        (
          await request("PUT", support, { permissionIds: null }, webhook)
        ).json(),
      ).toEqual({
        permissionIds: null,
      });
      expect((await getProfile(support)).allowWithoutConsent).toEqual(
        rule.allowWithoutConsent,
      );
      expect((await getProfile(sales)).allowWithoutConsent).toEqual([]);
      expect((await getProfile(other)).allowWithoutConsent).toEqual([]);
      for (const tool of [
        "workflow/*",
        "*/list_today_events",
        "workflow",
        "workflow/a*b",
      ]) {
        const invalidRule = await request("PUT", support, {
          permissionIds: [],
          allowWithoutConsent: [tool],
        });
        expect(invalidRule.statusCode).toBe(400);
        expect(invalidRule.json()).toMatchObject({
          error: { code: "INVALID_CHANNEL_CONSENT_TOOL" },
        });
      }
      expect((await getProfile(support)).permissionIds).toBeNull();
      expect(
        (await request("DELETE", support, undefined, webhook)).statusCode,
      ).toBe(403);
      expect((await getProfile(support)).allowWithoutConsent).toEqual(
        rule.allowWithoutConsent,
      );

      const removeRule = { permissionIds: null, allowWithoutConsent: [] };
      expect(
        (await request("PUT", support, removeRule, webhook)).statusCode,
      ).toBe(403);
      expect((await request("PUT", support, removeRule)).json()).toEqual(
        removeRule,
      );
      expect((await getProfile(support)).allowWithoutConsent).toEqual([]);
      expect((await request("PUT", support, rule)).statusCode).toBe(200);
      expect((await request("DELETE", support)).statusCode).toBe(204);
      expect((await getProfile(support)).allowWithoutConsent).toEqual([]);
    } finally {
      await app.close();
    }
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
