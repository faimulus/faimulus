import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AiModelCatalog,
  createExecutionToolsetCatalog,
  ToolsetCatalog,
  type ToolsetRegistryStore,
} from "@faimulus/core";
import { buildApp } from "./test-app";

const temporaryDirectories: string[] = [];
const activeClosers: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(activeClosers.splice(0).map((close) => close()));
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

async function makeRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "faimulus-mcp-reg-"));
  temporaryDirectories.push(root);
  return root;
}

async function writeFlow(root: string, content: string): Promise<void> {
  await fs.writeFile(path.join(root, "flow.yaml"), content, "utf8");
}

async function makeWorkspace(toolsetsYaml: string): Promise<string> {
  const root = await makeRoot();
  const workflowsRoot = path.join(root, "workflows");
  const configRoot = path.join(root, "config");
  await fs.mkdir(workflowsRoot, { recursive: true });
  await fs.mkdir(configRoot, { recursive: true });
  await Promise.all([
    fs.writeFile(
      path.join(configRoot, "providers.yaml"),
      "version: 1\nproviders: {}\n",
      "utf8",
    ),
    fs.writeFile(
      path.join(configRoot, "models.yaml"),
      "version: 1\nmodels: {}\n",
      "utf8",
    ),
    fs.writeFile(path.join(configRoot, "toolsets.yaml"), toolsetsYaml, "utf8"),
    fs.writeFile(
      path.join(configRoot, "memories.yaml"),
      "version: 1\nmemories: {}\n",
      "utf8",
    ),
  ]);
  return root;
}

async function startFakeHttpMcpServer(secret: string) {
  const server = http.createServer(async (request, response) => {
    if (request.headers.authorization !== `Bearer ${secret}`) {
      response.writeHead(401, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      id?: number;
      method: string;
      params?: { arguments?: unknown };
    };

    if (payload.method === "notifications/initialized") {
      response.writeHead(202).end();
      return;
    }

    const result =
      payload.method === "initialize"
        ? {
            protocolVersion: "2025-06-18",
            capabilities: {},
            serverInfo: { name: "fake-filesystem", version: "1.0.0" },
          }
        : payload.method === "tools/list"
          ? { tools: [{ name: "fs_info", description: "Return metadata" }] }
          : { ok: true, args: payload.params?.arguments };

    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ jsonrpc: "2.0", id: payload.id, result }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Failed to bind fake MCP server");
  }
  activeClosers.push(
    () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      }),
  );

  return `http://127.0.0.1:${address.port}/mcp`;
}

describe("toolset registry", () => {
  it("reads toolsets from workspace config and exposes a read-only admin API", async () => {
    process.env.FILESYSTEM_MCP_API_SECRET = "secret-token";
    const workspaceRoot = await makeWorkspace(`version: 1
toolsets:
  filesystem:
    label: Filesystem MCP
    enabled: true
    provider:
      type: mcp-streamable-http
      endpointUrl: http://filesystem-mcp:8000/mcp
      authToken: \${FILESYSTEM_MCP_API_SECRET}
    policies:
      fs_info: deny
`);
    const dataDir = await makeRoot();
    const app = await buildApp({ workspaceRoot, runDataDir: dataDir });

    const listResponse = await app.inject({
      method: "GET",
      url: "/api/toolsets",
    });

    expect(listResponse.statusCode).toBe(200);
    expect(listResponse.json()).toEqual([
      {
        name: "filesystem",
        label: "Filesystem MCP",
        provider: {
          type: "mcp-streamable-http",
          endpointUrl: "http://filesystem-mcp:8000/mcp",
          authTokenConfigured: true,
        },
        enabled: true,
        origin: { sourceId: "application", readonly: false },
      },
    ]);
    expect(
      (await app.inject({ method: "GET", url: "/api/mcp-servers" })).statusCode,
    ).toBe(404);
    expect(
      (await app.inject({ method: "POST", url: "/api/toolsets" })).statusCode,
    ).toBe(404);
    expect(
      (await app.inject({ method: "PATCH", url: "/api/toolsets/filesystem" }))
        .statusCode,
    ).toBe(404);
    expect(
      (await app.inject({ method: "DELETE", url: "/api/toolsets/filesystem" }))
        .statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: "/api/toolsets/filesystem/tools/fs_info/policy",
          payload: { action: "allow" },
        })
      ).statusCode,
    ).toBe(404);

    await app.close();
  });

  it("keeps per-user bearer tokens private and refuses discovery before connection", async () => {
    const workspaceRoot = await makeWorkspace(`version: 1
toolsets:
  zapier_gmail:
    label: Zapier Gmail
    description: Personal Zapier Gmail actions.
    enabled: true
    provider:
      type: mcp-streamable-http
      endpointUrl: https://mcp.zapier.com/api/v1/connect
      requestTimeoutMs: 60000
      auth:
        type: bearer
        scope: user
    policies: {}
`);
    const dataDir = await makeRoot();
    const token = "zapier-connection-token-never-return-this";
    const app = await buildApp({
      workspaceRoot,
      runDataDir: dataDir,
      mcpOAuthEncryptionKey: Buffer.alloc(32, 3).toString("base64"),
      trustedIdentityHeader: "x-test-user",
    });

    const list = await app.inject({ method: "GET", url: "/api/toolsets" });
    expect(list.json()).toEqual([
      {
        name: "zapier_gmail",
        label: "Zapier Gmail",
        description: "Personal Zapier Gmail actions.",
        provider: {
          type: "mcp-streamable-http",
          endpointUrl: "https://mcp.zapier.com/api/v1/connect",
          authTokenConfigured: false,
          requestTimeoutMs: 60000,
          auth: { type: "bearer", scope: "user" },
        },
        enabled: true,
        origin: { sourceId: "application", readonly: false },
      },
    ]);

    const beforeConnect = await app.inject({
      method: "GET",
      url: "/api/toolsets/zapier_gmail/tools",
      headers: { "x-test-user": "alice" },
    });
    expect(beforeConnect.statusCode).toBe(401);
    expect(beforeConnect.body).not.toContain(token);

    const saved = await app.inject({
      method: "PUT",
      url: "/api/toolsets/zapier_gmail/connection",
      headers: { "x-test-user": "alice" },
      payload: { token },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toEqual({ connected: true });
    expect(saved.body).not.toContain(token);

    const alice = await app.inject({
      method: "GET",
      url: "/api/toolsets/zapier_gmail/connection",
      headers: { "x-test-user": "alice" },
    });
    const bob = await app.inject({
      method: "GET",
      url: "/api/toolsets/zapier_gmail/connection",
      headers: { "x-test-user": "bob" },
    });
    expect(alice.json()).toEqual({ connected: true });
    expect(bob.json()).toEqual({ connected: false });

    const disconnected = await app.inject({
      method: "DELETE",
      url: "/api/toolsets/zapier_gmail/connection",
      headers: { "x-test-user": "alice" },
    });
    expect(disconnected.statusCode).toBe(204);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/toolsets/zapier_gmail/connection",
          headers: { "x-test-user": "alice" },
        })
      ).json(),
    ).toEqual({ connected: false });

    await app.close();
  });

  it("injects enabled config-backed MCP toolsets into workflow execution", async () => {
    const dataDir = await makeRoot();
    const secret = "secret-token";
    process.env.FILESYSTEM_MCP_API_SECRET = secret;
    const endpointUrl = await startFakeHttpMcpServer(secret);
    const workspaceRoot = await makeWorkspace(`version: 1
toolsets:
  filesystem:
    label: Filesystem MCP
    enabled: true
    provider:
      type: mcp-streamable-http
      endpointUrl: ${endpointUrl}
      authToken: \${FILESYSTEM_MCP_API_SECRET}
    policies:
      fs_info: allow
`);
    const workflowDirectory = path.join(
      workspaceRoot,
      "workflows",
      "inspect-tools",
    );
    await fs.mkdir(workflowDirectory);
    await writeFlow(
      workflowDirectory,
      `start: inspect
nodes:
  - id: inspect
    type: llm-prompt
    model:
      role: filesystem_assistant
    toolsetNames: [filesystem]
connections: []
`,
    );
    await fs.writeFile(
      path.join(workflowDirectory, "manifest.yaml"),
      `schemaVersion: 1
id: inspect-tools
name: Inspect tools
description: Inspect a registered toolset.
flow: flow.yaml
permissions:
  tools:
    - id: filesystem-info
      tool: filesystem/fs_info
`,
      "utf8",
    );

    const modelCatalog = new AiModelCatalog([
      [
        "filesystem_assistant",
        {
          execute: async ({ toolsets }) => ({
            tools: await toolsets[0].toolset.listTools(),
            result: await toolsets[0].toolset.callTool({
              name: "fs_info",
              arguments: { path: "/data" },
            }),
          }),
        },
      ],
    ]);

    const app = await buildApp({
      workspaceRoot,
      runDataDir: dataDir,
      modelCatalog,
    });

    const toolsResponse = await app.inject({
      method: "GET",
      url: "/api/toolsets/filesystem/tools",
    });
    expect(toolsResponse.statusCode).toBe(200);
    expect(toolsResponse.json()).toEqual([
      { name: "fs_info", description: "Return metadata", policy: "allow" },
    ]);

    const runResponse = await app.inject({
      method: "POST",
      url: "/api/runs",
      payload: { workflowId: "inspect-tools" },
    });

    expect(runResponse.statusCode).toBe(200);
    expect(runResponse.json().finalEnvelope.output).toEqual({
      tools: [{ name: "fs_info", description: "Return metadata" }],
      result: { ok: true, args: { path: "/data" } },
    });

    delete process.env.FILESYSTEM_MCP_API_SECRET;
    await app.close();
  });

  it("uses the trusted user's OAuth token for a declared MCP capability", async () => {
    const accessToken = vi.fn(async () => "oauth-user-token");
    const endpointUrl = await startFakeHttpMcpServer("oauth-user-token");
    const registryStore = {
      list: async () => [
        {
          name: "evernote",
          label: "Evernote",
          enabled: true,
          provider: {
            type: "mcp-streamable-http" as const,
            endpointUrl,
            auth: {
              type: "oauth2" as const,
              dynamicClientRegistration: true,
            },
          },
          origin: { sourceId: "application", readonly: false },
        },
      ],
      get: async () => undefined,
      listPolicies: async () => [],
      close: () => undefined,
    } satisfies ToolsetRegistryStore;

    const executionCatalog = await createExecutionToolsetCatalog(
      new ToolsetCatalog(),
      registryStore,
      {
        permissions: [{ id: "search-notes", tool: "evernote/search_notes" }],
        authorization: {
          trigger: "webhook",
          principal: { id: "faimy-user-42", type: "user" },
          grants: [],
          issuedAt: new Date().toISOString(),
        },
      },
      { accessToken },
    );

    try {
      expect(executionCatalog.definitions[0]?.headers).toEqual({
        Authorization: "Bearer oauth-user-token",
      });
      expect(
        await executionCatalog.catalog.get("evernote").listTools(),
      ).toEqual([{ name: "fs_info", description: "Return metadata" }]);
      expect(accessToken).toHaveBeenCalledWith("evernote", "faimy-user-42");
    } finally {
      await executionCatalog.close();
    }
  });

  it("skips unneeded OAuth toolsets and defers a missing user connection", async () => {
    const accessToken = vi.fn(async () => undefined);
    const endpointUrl = "https://example.invalid/mcp";
    const registryStore = {
      list: async () => [
        {
          name: "evernote",
          label: "Evernote",
          enabled: true,
          provider: {
            type: "mcp-streamable-http" as const,
            endpointUrl,
            auth: {
              type: "oauth2" as const,
              dynamicClientRegistration: true,
            },
          },
          origin: { sourceId: "application", readonly: false },
        },
      ],
      get: async () => undefined,
      listPolicies: async () => [],
      close: () => undefined,
    } satisfies ToolsetRegistryStore;

    const skipped = await createExecutionToolsetCatalog(
      new ToolsetCatalog(),
      registryStore,
      { permissions: [] },
      { accessToken },
    );
    expect(skipped.catalog.has("evernote")).toBe(false);
    expect(accessToken).not.toHaveBeenCalled();

    const deferred = await createExecutionToolsetCatalog(
      new ToolsetCatalog(),
      registryStore,
      {
        permissions: [{ id: "search-notes", tool: "evernote/search_notes" }],
        authorization: {
          trigger: "webhook",
          principal: { id: "faimy-user-42", type: "user" },
          grants: [],
          issuedAt: new Date().toISOString(),
        },
      },
      { accessToken },
    );
    try {
      expect(deferred.catalog.has("evernote")).toBe(true);
      expect(await deferred.catalog.get("evernote").listTools()).toEqual([
        { name: "search_notes", inputSchema: undefined },
      ]);
      await expect(
        deferred.catalog.get("evernote").callTool({
          name: "search_notes",
          arguments: { query: "plan" },
        }),
      ).rejects.toMatchObject({ code: "MCP_OAUTH_NOT_CONNECTED" });
    } finally {
      await deferred.close();
    }
  });

  it("shows the async webhook form before reporting an unconnected OAuth tool", async () => {
    const workspaceRoot = await makeWorkspace(`version: 1
toolsets:
  evernote:
    label: Evernote
    enabled: true
    provider:
      type: mcp-streamable-http
      endpointUrl: https://example.invalid/mcp
      auth:
        type: oauth2
        dynamicClientRegistration: true
    policies:
      search_notes: allow
`);
    const workflowDirectory = path.join(
      workspaceRoot,
      "workflows",
      "search-evernote-notes",
    );
    await fs.mkdir(workflowDirectory);
    await writeFlow(
      workflowDirectory,
      `start: enter-search-phrase
nodes:
  - id: enter-search-phrase
    type: interaction-input
    input:
      kind: { value: question }
      prompt: { value: Enter a phrase to search for. }
  - id: search-notes
    type: tool-call
    input:
      tool: { value: evernote/search_notes }
      arguments:
        value: { query: test }
connections:
  - from: enter-search-phrase
    to: search-notes
`,
    );
    await fs.writeFile(
      path.join(workflowDirectory, "manifest.yaml"),
      `schemaVersion: 1
id: search-evernote-notes
name: Search Evernote notes
description: Search notes after collecting a phrase.
flow: flow.yaml
permissions:
  tools:
    - id: search-notes
      tool: evernote/search_notes
webhook:
  endpoints:
    base: async
  request:
    type: json
`,
      "utf8",
    );

    const app = await buildApp({
      workspaceRoot,
      runDataDir: await makeRoot(),
      trustedIdentityHeader: "x-faimy-user-id",
      mcpOAuthEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
      mcpOAuthRedirectUri: "http://127.0.0.1:3000/oauth/callback",
    });
    try {
      const start = await app.inject({
        method: "POST",
        url: "/api/webhooks/search-evernote-notes",
        headers: {
          authorization: "Bearer application-test-key",
          "x-faimy-user-id": "faimy-user-42",
        },
        payload: { debug: true },
      });
      expect(start.statusCode).toBe(202);

      const getRun = async () => {
        const response = await app.inject({
          method: "GET",
          url: start.json().statusUrl,
        });
        return response.json();
      };
      await expect.poll(getRun).toMatchObject({
        status: "suspended",
        debug: true,
        interactionRequest: {
          questions: [{ prompt: "Enter a phrase to search for." }],
        },
        nodeStates: { "enter-search-phrase": { state: "suspended" } },
      });
      const suspended = await getRun();
      const question = suspended.interactionRequest.questions[0];

      const resolution = app.inject({
        method: "POST",
        url: `/api/interaction-requests/${suspended.interactionRequest.requestId}/resolve`,
        payload: { response: { [question.id]: "test" } },
      });
      await expect.poll(getRun).toMatchObject({
        status: "paused",
        debug: true,
        pauseState: { nodeId: "search-notes", waiting: true },
      });

      await app.inject({
        method: "POST",
        url: `/api/runs/${suspended.runId}/continue`,
      });
      await expect.poll(getRun).toMatchObject({
        status: "failure",
        nodeStates: {
          "search-notes": {
            error: { code: "MCP_OAUTH_NOT_CONNECTED" },
          },
        },
      });
      expect((await resolution).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  }, 15000);
});
