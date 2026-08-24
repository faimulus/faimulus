import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AiModelCatalog } from "@faimulus/core";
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
});
