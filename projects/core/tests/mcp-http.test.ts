import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { createToolsetCatalogFromHttpMcp } from "../src";

const activeClosers: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(activeClosers.splice(0).map((close) => close()));
});

interface FakeServerOptions {
  mode?: "ok" | "slow" | "malformed";
  requireBearer?: string;
}

async function startFakeHttpMcpServer(options: FakeServerOptions = {}) {
  const calls: Array<{ method: string; headers: http.IncomingHttpHeaders }> =
    [];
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
      response.writeHead(202).end();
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
        tools: [{ name: "filesystem_echo", description: "Echo args" }],
      };
    } else if (payload.method === "tools/call") {
      result = {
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

    response.writeHead(200, { "Content-Type": "application/json" });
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
      { name: "filesystem_echo", description: "Echo args" },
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
  });

  it("times out slow MCP requests", async () => {
    const server = await startFakeHttpMcpServer({ mode: "slow" });
    const setup = await createToolsetCatalogFromHttpMcp([
      {
        name: "filesystem",
        url: server.url,
        requestTimeoutMs: 50,
      },
    ]);
    activeClosers.push(setup.close);

    await expect(setup.catalog.get("filesystem").listTools()).rejects.toThrow(
      "MCP request timed out for method 'tools/list'",
    );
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

    await expect(setup.catalog.get("filesystem").listTools()).rejects.toThrow(
      "Failed to parse MCP JSON-RPC response",
    );
  });
});
