import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { createToolsetCatalogFromHttpMcp } from "../src";
import { FaimulusError } from "../src/errors";
import type { RuntimeLogger } from "../src/runtime/logging";

const activeClosers: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(activeClosers.splice(0).map((close) => close()));
});

interface FakeServerOptions {
  mode?: "ok" | "slow" | "malformed" | "tool-error";
  requireBearer?: string;
  inputSchema?: unknown;
  leaveNotificationBodyOpen?: boolean;
  notificationDelayMs?: number;
}

async function startFakeHttpMcpServer(options: FakeServerOptions = {}) {
  const calls: Array<{ method: string; headers: http.IncomingHttpHeaders }> =
    [];
  let resolveNotificationClosed: () => void;
  const notificationClosed = new Promise<void>((resolve) => {
    resolveNotificationClosed = resolve;
  });
  const server = http.createServer(async (request, response) => {
    if (request.method !== "POST") {
      response.writeHead(405).end();
      return;
    }

    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }

    if (options.requireBearer) {
      const auth = request.headers.authorization;
      if (auth !== `Bearer ${options.requireBearer}`) {
        response.writeHead(401, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
    }

    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      id?: number;
      method: string;
      params?: unknown;
    };
    calls.push({ method: payload.method, headers: request.headers });

    if (payload.method === "notifications/initialized") {
      if (options.notificationDelayMs !== undefined)
        await new Promise((resolve) =>
          setTimeout(resolve, options.notificationDelayMs),
        );
      if (options.leaveNotificationBodyOpen) {
        response.once("close", resolveNotificationClosed);
        response.writeHead(202).flushHeaders();
      } else {
        response.writeHead(202).end();
      }
      return;
    }

    let result: unknown;
    if (payload.method === "initialize") {
      result = {
        protocolVersion: "2025-06-18",
        capabilities: {},
        serverInfo: { name: "fake-http-mcp", version: "1.0.0" },
      };
    } else if (payload.method === "tools/list") {
      if (options.mode === "slow") {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (options.mode === "malformed") {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end("not-json");
        return;
      }
      result = {
        tools: [
          {
            name: "filesystem_echo",
            description: "Echo args",
            inputSchema: options.inputSchema ?? {
              type: "object",
              additionalProperties: false,
              required: ["path"],
              properties: { path: { type: "string" } },
            },
          },
        ],
      };
    } else if (payload.method === "tools/call") {
      result =
        options.mode === "tool-error"
          ? {
              isError: true,
              content: [{ type: "text", text: "action rejected" }],
            }
          : {
              role: "filesystem",
              tool: "filesystem_echo",
              args: (payload.params as { arguments?: unknown }).arguments,
            };
    } else {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: payload.id,
          error: { code: -32601, message: "Method not found" },
        }),
      );
      return;
    }

    response.writeHead(200, {
      "Content-Type": "application/json",
      ...(payload.method === "initialize"
        ? { "Mcp-Session-Id": "session-123" }
        : {}),
    });
    response.end(JSON.stringify({ jsonrpc: "2.0", id: payload.id, result }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Failed to resolve fake MCP server address");
  }

  const close = async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  };

  activeClosers.push(close);
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    calls,
    notificationClosed,
  };
}

describe("createToolsetCatalogFromHttpMcp", () => {
  it("boots HTTP servers and wires role-scoped tool access", async () => {
    const server = await startFakeHttpMcpServer({ requireBearer: "secret" });
    const setup = await createToolsetCatalogFromHttpMcp([
      {
        name: "filesystem",
        url: server.url,
        headers: { Authorization: "Bearer secret" },
      },
    ]);
    activeClosers.push(setup.close);

    const filesystemServer = setup.catalog.get("filesystem");
    const tools = await filesystemServer.listTools();
    const result = await filesystemServer.callTool({
      name: tools[0].name,
      arguments: { path: "/data/demo.txt" },
    });

    expect(tools).toEqual([
      {
        name: "filesystem_echo",
        description: "Echo args",
        inputSchema: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
          additionalProperties: false,
        },
      },
    ]);
    expect(result).toEqual({
      role: "filesystem",
      tool: "filesystem_echo",
      args: { path: "/data/demo.txt" },
    });
    expect(server.calls.map(({ method }) => method)).toEqual([
      "initialize",
      "notifications/initialized",
      "tools/list",
      "tools/call",
    ]);
    expect(server.calls[0]?.headers.authorization).toBe("Bearer secret");
    expect(server.calls[1]?.headers["mcp-session-id"]).toBe("session-123");
    expect(server.calls[1]?.headers["mcp-protocol-version"]).toBe("2025-06-18");
  });

  it("cancels an open notification acknowledgment body and discovers tools", async () => {
    const server = await startFakeHttpMcpServer({
      leaveNotificationBodyOpen: true,
    });
    const setup = await createToolsetCatalogFromHttpMcp([
      { name: "filesystem", url: server.url, requestTimeoutMs: 1_000 },
    ]);
    activeClosers.push(setup.close);

    expect(await setup.catalog.get("filesystem").listTools()).toEqual([
      expect.objectContaining({ name: "filesystem_echo" }),
    ]);
    await server.notificationClosed;
  });

  it("reports authentication failures without returning the credential", async () => {
    const server = await startFakeHttpMcpServer({ requireBearer: "expected" });
    await expect(
      createToolsetCatalogFromHttpMcp([
        {
          name: "filesystem",
          url: server.url,
          headers: { Authorization: "Bearer wrong-secret" },
        },
      ]),
    ).rejects.toMatchObject({
      code: "MCP_AUTHENTICATION_FAILED",
      category: "unauthenticated",
    });
  });

  it("validates discovered input schemas before making a tool call", async () => {
    const server = await startFakeHttpMcpServer();
    const setup = await createToolsetCatalogFromHttpMcp([
      { name: "filesystem", url: server.url },
    ]);
    activeClosers.push(setup.close);

    await expect(
      setup.catalog.get("filesystem").callTool({
        name: "filesystem_echo",
        arguments: { path: 42 },
      }),
    ).rejects.toMatchObject({
      code: "MCP_TOOL_ARGUMENTS_INVALID",
      category: "invalid-input",
    });
    expect(server.calls.map(({ method }) => method)).not.toContain(
      "tools/call",
    );
  });

  it("validates draft 2020-12 schemas and invokes the selected MCP tool", async () => {
    const inputSchema = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      additionalProperties: false,
      required: ["query"],
      properties: {
        query: {
          anyOf: [{ type: "string" }, { type: "null" }],
        },
      },
    };
    const server = await startFakeHttpMcpServer({ inputSchema });
    const setup = await createToolsetCatalogFromHttpMcp([
      { name: "filesystem", url: server.url },
    ]);
    activeClosers.push(setup.close);

    const result = await setup.catalog.get("filesystem").callTool({
      name: "filesystem_echo",
      arguments: { query: "energetika" },
    });

    expect(result).toMatchObject({ args: { query: "energetika" } });
    expect(server.calls.map(({ method }) => method)).toContain("tools/call");
  });

  it("rejects invalid arguments against draft 2020-12 before calling the tool", async () => {
    const server = await startFakeHttpMcpServer({
      inputSchema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        additionalProperties: false,
        required: ["query"],
        properties: { query: { type: "string" } },
      },
    });
    const setup = await createToolsetCatalogFromHttpMcp([
      { name: "filesystem", url: server.url },
    ]);
    activeClosers.push(setup.close);

    await expect(
      setup.catalog.get("filesystem").callTool({
        name: "filesystem_echo",
        arguments: { query: 42 },
      }),
    ).rejects.toMatchObject({
      code: "MCP_TOOL_ARGUMENTS_INVALID",
      category: "invalid-input",
    });
    expect(server.calls.map(({ method }) => method)).not.toContain(
      "tools/call",
    );
  });

  it("keeps explicit draft-07 schemas supported", async () => {
    const server = await startFakeHttpMcpServer({
      inputSchema: {
        $schema: "http://json-schema.org/draft-07/schema#",
        type: "object",
        properties: { path: { type: "string" } },
      },
    });
    const setup = await createToolsetCatalogFromHttpMcp([
      { name: "filesystem", url: server.url },
    ]);
    activeClosers.push(setup.close);

    await expect(
      setup.catalog.get("filesystem").callTool({
        name: "filesystem_echo",
        arguments: { path: "/data" },
      }),
    ).resolves.toMatchObject({ args: { path: "/data" } });
  });

  it("reports unsupported schema dialects in safe diagnostics", async () => {
    const dialect = "https://json-schema.org/draft/2019-09/schema";
    const diagnostics: Record<string, unknown>[] = [];
    const logger: RuntimeLogger = {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: (context) => diagnostics.push(context),
      child: () => logger,
    };
    const server = await startFakeHttpMcpServer({
      inputSchema: { $schema: dialect, type: "object" },
    });
    const setup = await createToolsetCatalogFromHttpMcp(
      [{ name: "filesystem", url: server.url }],
      logger,
    );
    activeClosers.push(setup.close);

    await expect(
      setup.catalog.get("filesystem").callTool({
        name: "filesystem_echo",
        arguments: { query: "energetika" },
      }),
    ).rejects.toMatchObject({
      code: "MCP_TOOL_SCHEMA_INVALID",
      cause: {
        message:
          "Unsupported MCP input schema dialect '" +
          dialect +
          "'. Supported dialects: draft-07, draft-2020-12.",
      },
    });
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({
      toolsetName: "filesystem",
      toolName: "filesystem_echo",
      inputSchema: { $schema: dialect },
      validatorError:
        "Unsupported MCP input schema dialect '" +
        dialect +
        "'. Supported dialects: draft-07, draft-2020-12.",
    });
    expect(diagnostics[0]).not.toHaveProperty("arguments");
    expect(server.calls.map(({ method }) => method)).not.toContain(
      "tools/call",
    );
  });

  it("turns MCP isError tool results into failures and preserves their content", async () => {
    const server = await startFakeHttpMcpServer({ mode: "tool-error" });
    const setup = await createToolsetCatalogFromHttpMcp([
      { name: "filesystem", url: server.url },
    ]);
    activeClosers.push(setup.close);

    await expect(
      setup.catalog.get("filesystem").callTool({
        name: "filesystem_echo",
        arguments: { path: "/data" },
      }),
    ).rejects.toMatchObject({
      code: "MCP_TOOL_EXECUTION_FAILED",
      details: {
        isError: true,
        content: [{ type: "text", text: "action rejected" }],
      },
    } satisfies Partial<FaimulusError>);
  });

  it("times out slow MCP requests", async () => {
    const server = await startFakeHttpMcpServer({
      mode: "slow",
      notificationDelayMs: 100,
    });
    const setup = await createToolsetCatalogFromHttpMcp([
      {
        name: "filesystem",
        url: server.url,
        startupTimeoutMs: 5_000,
        requestTimeoutMs: 50,
      },
    ]);
    activeClosers.push(setup.close);

    await expect(
      setup.catalog.get("filesystem").listTools(),
    ).rejects.toMatchObject({
      code: "MCP_REQUEST_TIMEOUT",
      details: { method: "tools/list", timeoutMs: 50 },
    });
  });

  it("fails when a server emits malformed JSON", async () => {
    const server = await startFakeHttpMcpServer({ mode: "malformed" });
    const setup = await createToolsetCatalogFromHttpMcp([
      {
        name: "filesystem",
        url: server.url,
      },
    ]);
    activeClosers.push(setup.close);

    await expect(
      setup.catalog.get("filesystem").listTools(),
    ).rejects.toMatchObject({
      code: "MCP_RESPONSE_INVALID",
    });
  });

  it("aborts an active MCP request when its workflow signal is cancelled", async () => {
    const server = await startFakeHttpMcpServer({ mode: "slow" });
    const controller = new AbortController();
    const setup = await createToolsetCatalogFromHttpMcp([
      { name: "filesystem", url: server.url, signal: controller.signal },
    ]);
    activeClosers.push(setup.close);
    setTimeout(() => controller.abort(), 10);

    await expect(
      setup.catalog.get("filesystem").listTools(),
    ).rejects.toMatchObject({
      name: "RunCancelledError",
    });
  });
});
