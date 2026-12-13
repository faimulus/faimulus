import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import type { FastifyInstance } from "fastify";
import type {
  ChannelDriverContext,
  ChannelInteractionRequest,
  ChannelMessageIdentity,
  ChannelRunCompletion,
} from "@faimulus/driver-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { buildApp } from "./test-app";

const instanceId = "whatsapp-main";
const linkUrl = `/api/channels/whatsapp/${instanceId}/account-link`;
const applicationApiKey = "faimy-test-application-key";
const isolationAdminApiKey = "faimy-test-admin-key";
const alice = {
  "x-faimy-user-id": "alice",
  authorization: `Bearer ${applicationApiKey}`,
};
const bob = { ...alice, "x-faimy-user-id": "bob" };
const admin = { authorization: `Bearer ${isolationAdminApiKey}` };
const sender = {
  senderId: "provider-sender-1",
  conversationType: "private",
} as const;
const stranger = { ...sender, senderId: "provider-sender-2" };
const group = { ...sender, conversationType: "group" } as const;
const tools = [
  "google_calendar/list_calendars",
  "google_calendar/list_events",
  "youtube/list_watches",
];
const googleToken = "private-google-token";
const youtubeToken = "private-youtube-token";

function captureLogs(logLevel: string) {
  const entries: Record<string, unknown>[] = [];
  let output = "";
  const logStream = new Writable({
    write(chunk, _encoding, done) {
      output += String(chunk);
      entries.push(JSON.parse(String(chunk)));
      done();
    },
  });
  return {
    logLevel,
    logStream,
    entries,
    contains: (value: string) => output.includes(value),
  };
}

let root: string | undefined;
let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  vi.unstubAllGlobals();
  if (root) await fs.rm(root, { recursive: true, force: true });
  root = undefined;
  app = undefined;
});

it.each([
  [undefined, "missing"],
  ["", "empty"],
  ["{}", "empty"],
])(
  "logs the startup profile status as %s / %s",
  async (configuration, result) => {
    const logs = captureLogs("info");
    app = await buildApp({
      logLevel: logs.logLevel,
      logStream: logs.logStream,
      channelSecretKey: randomBytes(32).toString("base64"),
      environment: { WHATSAPP_PERSONAL_MCP_PROFILES: configuration },
    });
    expect(logs.entries).toContainEqual(
      expect.objectContaining({
        level: 30,
        msg: "WhatsApp personal MCP configuration",
        result,
      }),
    );
  },
);

it.each([
  ['{"secret-config-marker"', "invalid_json"],
  ['{"whatsapp-main":["secret-config-marker"]}', "invalid_profile"],
])(
  "rejects invalid profiles and logs only a safe reason (%#)",
  async (configuration, reason) => {
    const logs = captureLogs("info");
    await expect(
      buildApp({
        logLevel: logs.logLevel,
        logStream: logs.logStream,
        channelSecretKey: randomBytes(32).toString("base64"),
        environment: { WHATSAPP_PERSONAL_MCP_PROFILES: configuration },
      }),
    ).rejects.toThrow("WHATSAPP_PERSONAL_MCP_PROFILES");
    expect(logs.entries).toContainEqual(
      expect.objectContaining({
        level: 30,
        msg: "WhatsApp personal MCP configuration",
        result: "invalid",
        reason,
      }),
    );
    expect(logs.contains("secret-config-marker")).toBe(false);
  },
);

it("pairs a private sender and gates both user MCP credentials through launch and resume", async () => {
  const logs = captureLogs("debug");
  root = await fs.mkdtemp(path.join(os.tmpdir(), "faimulus-whatsapp-account-"));
  const config = path.join(root, "config");
  await fs.mkdir(config);
  await fs.writeFile(
    path.join(config, "toolsets.yaml"),
    `version: 1
toolsets:
  google_calendar:
    label: Google Calendar
    enabled: true
    provider:
      type: mcp-streamable-http
      endpointUrl: https://calendar.test/mcp
      auth:
        type: oauth2
        dynamicClientRegistration: false
        clientId: google-test-client
        redirectUri: https://faimy.test/api/oauth/callback
        authorizationEndpoint: https://google.test/authorize
        tokenEndpoint: https://google.test/token
    policies:
      list_calendars: allow
      list_events: ask
  youtube:
    label: YouTube
    enabled: true
    provider:
      type: mcp-streamable-http
      endpointUrl: https://youtube.test/mcp
      auth:
        type: bearer
        scope: user
    policies:
      list_watches: allow
      delete_watch: allow
`,
  );
  const workflows = [
    { id: "calendar", tool: tools[0] },
    { id: "events", tool: tools[1], consent: "always-ask" },
    { id: "calendar-from-channel", tool: tools[0], declaration: null },
    { id: "events-from-channel", tool: tools[1], declaration: null },
    { id: "youtube", tool: tools[2], consent: "always-ask" },
    { id: "write-watch", tool: "youtube/delete_watch" },
    { id: "undeclared-watch", tool: tools[2], declaration: tools[0] },
    {
      id: "invalid-arguments",
      tool: tools[0],
      constraints: "arguments: { type: object, required: [scope] }",
    },
  ];
  for (const {
    id,
    tool,
    declaration = tool,
    consent = "inherit",
    constraints = "",
  } of workflows) {
    const directory = path.join(root, "workflows", id);
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(
      path.join(directory, "manifest.yaml"),
      `schemaVersion: 1
id: ${id}
name: ${id}
description: Test personal MCP access
flow: flow.yaml
${
  declaration === null
    ? ""
    : `permissions:
  tools:
    - id: read
      tool: ${declaration}
      required: false
      consent: ${consent}
      ${constraints}
`
}
`,
    );
    await fs.writeFile(
      path.join(directory, "flow.yaml"),
      `start: read
nodes:
  - id: read
    type: tool-call
    input:
      tool: { value: ${tool} }
      arguments: { value: {} }
connections: []
`,
    );
  }

  const calls: { name: string; auth: string | null }[] = [];
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "https://google.test/token")
      return Response.json({ access_token: googleToken, expires_in: 3600 });
    const calendar = url === "https://calendar.test/mcp";
    if (!calendar && url !== "https://youtube.test/mcp")
      throw new Error("Unexpected request");
    const auth = new Headers(init?.headers).get("authorization");
    if (auth !== `Bearer ${calendar ? googleToken : youtubeToken}`)
      return new Response(null, { status: 401 });
    const request = JSON.parse(String(init?.body)) as {
      id?: number;
      method: string;
      params: { name: string };
    };
    if (request.method === "notifications/initialized")
      return new Response(null, { status: 202 });
    let result: unknown = {};
    if (request.method === "tools/list")
      result = {
        tools: (calendar
          ? ["list_calendars", "list_events"]
          : ["list_watches", "delete_watch"]
        ).map((name) => ({ name, inputSchema: { type: "object" } })),
      };
    if (request.method === "tools/call") {
      calls.push({ name: request.params.name, auth });
      result = {
        data: calendar ? "Alice's calendar" : "Alice's subscribed channels",
        echoed: auth,
      };
    }
    return Response.json({ jsonrpc: "2.0", id: request.id, result });
  });

  const contexts = new Map<string, ChannelDriverContext>();
  const completions = new Map<string, ChannelRunCompletion>();
  const interactions = new Map<string, ChannelInteractionRequest>();
  const server = await buildApp({
    logLevel: logs.logLevel,
    logStream: logs.logStream,
    workspaceRoot: root,
    isolateResources: true,
    applicationApiKey,
    isolationAdminApiKey,
    channelSecret: randomBytes(32).toString("base64"),
    runDataDir: root,
    channelSecretKey: randomBytes(32).toString("base64"),
    mcpOAuthEncryptionKey: randomBytes(32).toString("base64"),
    mcpOAuthRedirectUri: "https://faimy.test/api/oauth/callback",
    trustedIdentityHeader: "x-faimy-user-id",
    environment: {
      WHATSAPP_PERSONAL_MCP_PROFILES: JSON.stringify({
        [instanceId]: tools,
        "whatsapp-other": [tools[1]],
        "whatsapp-empty": [],
      }),
    },
    channelDrivers: [
      {
        type: "whatsapp",
        displayName: "Test WhatsApp",
        configSchema: { type: "object" },
        createChannel(context) {
          contexts.set(context.instanceId, context);
          return {
            async start() {},
            async stop() {},
            async status() {
              return { state: "ready" };
            },
            async handleCompletion(completion) {
              completions.set(completion.runId, completion);
            },
            async handleInteractionRequest(request) {
              interactions.set(request.runId, request);
            },
          };
        },
      },
    ],
  });
  app = server;
  for (const id of [
    instanceId,
    "whatsapp-other",
    "whatsapp-unconfigured",
    "whatsapp-empty",
  ]) {
    const created = await server.inject({
      method: "POST",
      url: "/api/channels/host/instances",
      headers: admin,
      payload: { id, type: "whatsapp", enabled: true, config: {} },
    });
    expect(created.statusCode).toBe(201);
  }
  const driver = contexts.get(instanceId)!;
  const otherInstance = contexts.get("whatsapp-other")!;
  expect(logs.entries).toContainEqual(
    expect.objectContaining({
      level: 30,
      msg: "WhatsApp personal MCP configuration",
      result: "loaded",
      profiles: [
        { instanceId, toolCount: 3 },
        { instanceId: "whatsapp-other", toolCount: 1 },
        { instanceId: "whatsapp-empty", toolCount: 0 },
      ],
    }),
  );
  for (const [id, reason] of [
    ["whatsapp-unknown", "instance_not_found"],
    ["whatsapp-unconfigured", "profile_missing"],
    ["whatsapp-empty", "profile_empty"],
  ]) {
    const requestId = `gateway-start-${id}`;
    const response = await server.inject({
      method: "POST",
      url: `/api/channels/whatsapp/${id}/account-link/start`,
      headers: { ...alice, "X-Request-ID": requestId },
    });
    expect(response.statusCode).toBe(404);
    expect(logs.entries).toContainEqual(
      expect.objectContaining({
        instanceId: id,
        operation: "start",
        result: "rejected",
        reason,
        requestId,
      }),
    );
  }
  const auth = await server.inject({
    method: "POST",
    url: "/api/toolsets/google_calendar/oauth/start",
    headers: alice,
  });
  expect(auth.statusCode).toBe(200);
  const state = new URL(auth.json().authorizationUrl).searchParams.get("state");
  const callback = await server.inject({
    method: "POST",
    url: "/api/oauth/callback",
    payload: { state, code: "provider-code" },
  });
  expect(callback.statusCode).toBe(200);
  expect(
    (
      await server.inject({
        method: "PUT",
        url: "/api/toolsets/youtube/connection",
        headers: alice,
        payload: { token: youtubeToken },
      })
    ).statusCode,
  ).toBe(200);

  expect(
    (await server.inject({ method: "POST", url: `${linkUrl}/start` }))
      .statusCode,
  ).toBe(401);
  const pairingCodes: string[] = [];
  async function pairingCode(headers = alice, url = linkUrl) {
    const requestId = `gateway-pairing-${pairingCodes.length}`;
    const response = await server.inject({
      method: "POST",
      url: `${url}/start`,
      headers: { ...headers, "X-Request-ID": requestId },
    });
    expect(response.statusCode).toBe(201);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(logs.entries).toContainEqual(
      expect.objectContaining({
        requestId,
        operation: "start",
        result: "started",
        reason: "code_issued",
      }),
    );
    const { code } = response.json<{ code: string }>();
    pairingCodes.push(code);
    return `/faimy-link ${code}`;
  }
  const command = await pairingCode();
  expect(driver.handleAccountLinkMessage!("/faimy-link", sender)).toBe(
    "rejected",
  );
  expect(driver.handleAccountLinkMessage!(command, group)).toBe("rejected");
  expect(driver.handleAccountLinkMessage!(command)).toBe("rejected");
  expect(otherInstance.handleAccountLinkMessage!(command, sender)).toBe(
    "rejected",
  );
  expect(driver.handleAccountLinkMessage!(command, sender)).toBe("linked");
  expect(driver.handleAccountLinkMessage!(command, stranger)).toBe("rejected");
  const expired = await pairingCode(bob);
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6 * 60_000);
  try {
    expect(driver.handleAccountLinkMessage!(expired, stranger)).toBe(
      "rejected",
    );
  } finally {
    clock.mockRestore();
  }
  expect(driver.handleAccountLinkMessage!(await pairingCode(bob), sender)).toBe(
    "rejected",
  );
  expect(
    (await server.inject({ url: linkUrl, headers: bob })).json(),
  ).toMatchObject({ linked: false });
  expect(
    (
      await server.inject({
        url: linkUrl,
        headers: { ...alice, "X-Request-ID": "poll-check" },
      })
    ).json(),
  ).toMatchObject({
    linked: true,
    allowedTools: [],
    availableTools: tools,
  });
  expect(logs.contains("poll-check")).toBe(false);
  for (const reason of [
    "invalid_command",
    "private_identity_missing",
    "code_rejected",
    "linked",
    "already_linked",
  ]) {
    expect(logs.entries).toContainEqual(
      expect.objectContaining({
        operation: "confirm",
        reason,
      }),
    );
  }

  let messageNumber = 0;
  async function submit(
    workflowId: string,
    identity?: ChannelMessageIdentity,
    context = driver,
  ) {
    return (
      await context.submitMessage(
        {
          workflowId,
          messageId: `message-${++messageNumber}`,
          input: {
            senderId: sender.senderId,
            conversationType: "private",
            userId: "alice",
            channelAccountBinding: { linkId: "fake" },
          },
          interactionRequest: { private: false, broadcasted: true },
        },
        identity,
      )
    ).runId;
  }
  async function completed(runId: string) {
    await expect.poll(() => completions.get(runId)).toBeDefined();
    return completions.get(runId)!;
  }
  async function pending(runId: string) {
    await expect.poll(() => interactions.get(runId)).toBeDefined();
    return interactions.get(runId)!;
  }
  async function setTools(allowedTools: string[]) {
    return server.inject({
      method: "PUT",
      url: linkUrl,
      headers: alice,
      payload: { allowedTools },
    });
  }

  const missingConsent = await submit("calendar", sender);
  expect((await completed(missingConsent)).status).toBe("failure");
  expect(
    logs.entries.filter(
      ({ runId, reason, tool }) =>
        runId === missingConsent &&
        reason === "consent_missing" &&
        tool === tools[0],
    ),
  ).toHaveLength(1);
  const otherLinkUrl = linkUrl.replace(instanceId, "whatsapp-other");
  expect(
    otherInstance.handleAccountLinkMessage!(
      await pairingCode(alice, otherLinkUrl),
      sender,
    ),
  ).toBe("linked");
  const outsideProfile = await submit("calendar", sender, otherInstance);
  expect((await completed(outsideProfile)).status).toBe("failure");
  expect(logs.entries).toContainEqual(
    expect.objectContaining({
      level: 20,
      runId: outsideProfile,
      instanceId: "whatsapp-other",
      tool: tools[0],
      reason: "tool_outside_instance_profile",
    }),
  );
  expect((await setTools(["youtube/*"])).statusCode).toBe(400);
  expect((await setTools(["youtube/delete_watch"])).statusCode).toBe(400);
  expect((await setTools(tools)).json()).toMatchObject({
    linked: true,
    allowedTools: tools,
  });
  const calendarId = await submit("calendar", sender);
  const calendar = await completed(calendarId);
  expect(calendar.result?.finalEnvelope.output).toEqual({
    data: "Alice's calendar",
    echoed: "Bearer [redacted]",
  });
  expect(
    (await server.inject({ url: `/api/runs/${calendarId}`, headers: alice }))
      .statusCode,
  ).toBe(404);
  expect(JSON.stringify(calendar)).not.toContain(googleToken);

  const youtubeId = await submit("youtube", sender);
  const approval = await pending(youtubeId);
  expect(approval).toMatchObject({ private: true, broadcasted: false });
  expect(calls.map(({ name }) => name)).toEqual(["list_calendars"]);
  await expect(
    driver.resolveInteractionRequest(approval.requestId, true, stranger),
  ).rejects.toMatchObject({
    code: "INTERACTION_REQUEST_FORBIDDEN",
  });
  await expect(
    driver.resolveInteractionRequest(approval.requestId, true, group),
  ).rejects.toMatchObject({
    code: "INTERACTION_REQUEST_FORBIDDEN",
  });
  expect(
    (
      await server.inject({
        method: "POST",
        url: `/api/interaction-requests/${approval.requestId}/resolve`,
        headers: alice,
        payload: { response: true },
      })
    ).statusCode,
  ).toBe(404);
  await driver.resolveInteractionRequest(approval.requestId, true, sender);
  expect((await completed(youtubeId)).result?.finalEnvelope.output).toEqual({
    data: "Alice's subscribed channels",
    echoed: "Bearer [redacted]",
  });
  expect(calls).toEqual([
    { name: "list_calendars", auth: `Bearer ${googleToken}` },
    { name: "list_watches", auth: `Bearer ${youtubeToken}` },
  ]);
  for (const identity of [stranger, group, undefined])
    expect((await completed(await submit("calendar", identity))).status).toBe(
      "failure",
    );
  expect(
    (await completed(await submit("calendar", sender, otherInstance))).status,
  ).toBe("failure");
  for (const workflow of [
    "write-watch",
    "undeclared-watch",
    "invalid-arguments",
  ])
    expect((await completed(await submit(workflow, sender))).status).toBe(
      "failure",
    );

  const channelRequest = (
    method: "GET" | "POST" | "PUT",
    url: string,
    payload?: object,
  ) => server.inject({ method, url, headers: admin, payload });
  const setsUrl = "/api/channels/host/shared-permission-sets";
  const set = await channelRequest("POST", setsUrl, { name: "Calendar" });
  expect(set.statusCode).toBe(201);
  const { id: setId } = set.json<{ id: string }>();
  const setUrl = `${setsUrl}/${setId}`;
  const approvedItemIds: string[] = [];
  for (const tool of tools.slice(0, 2)) {
    const item = await channelRequest("POST", `${setUrl}/items`, { tool });
    expect(item.statusCode).toBe(201);
    approvedItemIds.push(item.json<{ id: string }>().id);
  }
  const calendarWorkflow = "calendar-from-channel";
  const attached = await channelRequest(
    "PUT",
    `${setUrl}/workflows/${calendarWorkflow}`,
  );
  expect(attached.statusCode).toBe(200);
  const calendarProfile = `/api/channels/host/instances/${instanceId}/workflows/${calendarWorkflow}/permission-profile`;
  const profile = await channelRequest("GET", calendarProfile);
  expect(profile.statusCode).toBe(200);
  expect(
    (
      await channelRequest("PUT", calendarProfile, {
        permissionIds: null,
        sharedPermissionIds: [profile.json().sharedPermissions[0].id],
      })
    ).statusCode,
  ).toBe(200);
  expect((await completed(await submit(calendarWorkflow, sender))).status).toBe(
    "failure",
  );

  const assignment = `/api/channels/host/instances/${instanceId}/shared-permission-sets/${setId}`;
  expect(
    (await channelRequest("POST", assignment, { approvedItemIds })).statusCode,
  ).toBe(201);
  expect((await completed(await submit(calendarWorkflow, group))).status).toBe(
    "failure",
  );
  expect((await setTools(tools.slice(1))).statusCode).toBe(200);
  expect((await completed(await submit(calendarWorkflow, sender))).status).toBe(
    "failure",
  );
  expect((await setTools(tools)).statusCode).toBe(200);
  const inheritedCalendar = await completed(
    await submit(calendarWorkflow, sender),
  );
  expect(inheritedCalendar.result?.finalEnvelope.output).toEqual(
    calendar.result?.finalEnvelope.output,
  );

  const revokedAssignment = await pending(
    await submit("events-from-channel", sender),
  );
  expect(
    (
      await channelRequest("PUT", `${assignment}/approvals`, {
        approvedItemIds: [approvedItemIds[0]],
      })
    ).statusCode,
  ).toBe(200);
  await driver.resolveInteractionRequest(
    revokedAssignment.requestId,
    true,
    sender,
  );
  expect((await completed(revokedAssignment.runId)).status).toBe("failure");
  expect(
    logs.entries.filter(({ runId }) => runId === revokedAssignment.runId),
  ).toContainEqual(
    expect.objectContaining({
      tool: tools[1],
      reason: "channel_permission_missing",
    }),
  );

  const revokedProfile = await pending(await submit("youtube", sender));
  async function selectYoutubePermissions(permissionIds: string[] | null) {
    const response = await server.inject({
      method: "PUT",
      url: `/api/channels/host/instances/${instanceId}/workflows/youtube/permission-profile`,
      headers: admin,
      payload: { permissionIds },
    });
    expect(response.statusCode).toBe(200);
  }
  await selectYoutubePermissions([]);
  await driver.resolveInteractionRequest(
    revokedProfile.requestId,
    true,
    sender,
  );
  expect((await completed(revokedProfile.runId)).status).toBe("failure");
  expect(
    logs.entries.filter(({ runId }) => runId === revokedProfile.runId),
  ).toContainEqual(
    expect.objectContaining({
      tool: tools[2],
      reason: "workflow_permission_missing",
    }),
  );
  await selectYoutubePermissions(null);

  const revokedConsent = await pending(await submit("youtube", sender));
  expect((await setTools(tools.slice(0, 2))).statusCode).toBe(200);
  await driver.resolveInteractionRequest(
    revokedConsent.requestId,
    true,
    sender,
  );
  expect((await completed(revokedConsent.runId)).status).toBe("failure");
  expect((await setTools(tools)).statusCode).toBe(200);

  const revokedBearer = await pending(await submit("youtube", sender));
  expect(
    (
      await server.inject({
        method: "DELETE",
        url: "/api/toolsets/youtube/connection",
        headers: alice,
      })
    ).statusCode,
  ).toBe(204);
  await driver.resolveInteractionRequest(revokedBearer.requestId, true, sender);
  expect((await completed(revokedBearer.runId)).status).toBe("failure");
  expect(
    logs.entries.filter(({ runId }) => runId === revokedBearer.runId),
  ).toContainEqual(
    expect.objectContaining({
      tool: tools[2],
      reason: "credentials_unavailable",
    }),
  );

  const revokedOAuth = await pending(await submit("events", sender));
  expect(
    (
      await server.inject({
        method: "DELETE",
        url: "/api/toolsets/google_calendar/oauth/connection",
        headers: alice,
      })
    ).statusCode,
  ).toBe(204);
  await driver.resolveInteractionRequest(revokedOAuth.requestId, true, sender);
  expect((await completed(revokedOAuth.runId)).status).toBe("failure");

  expect(
    (
      await server.inject({
        method: "PUT",
        url: "/api/toolsets/youtube/connection",
        headers: alice,
        payload: { token: youtubeToken },
      })
    ).statusCode,
  ).toBe(200);
  const revokedLink = await pending(await submit("youtube", sender));
  expect(
    (await server.inject({ method: "DELETE", url: linkUrl, headers: alice }))
      .statusCode,
  ).toBe(204);
  // Even a new link for the same account and sender does not authorize an old run.
  expect(driver.handleAccountLinkMessage!(await pairingCode(), sender)).toBe(
    "linked",
  );
  expect((await setTools(tools)).statusCode).toBe(200);
  await driver.resolveInteractionRequest(revokedLink.requestId, true, sender);
  expect((await completed(revokedLink.runId)).status).toBe("failure");
  expect(calls.map(({ name }) => name)).toEqual([
    "list_calendars",
    "list_watches",
    "list_calendars",
  ]);
  for (const secret of [
    ...pairingCodes,
    sender.senderId,
    applicationApiKey,
    isolationAdminApiKey,
    googleToken,
    youtubeToken,
  ])
    expect(logs.contains(secret)).toBe(false);
}, 20_000);
