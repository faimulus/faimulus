import {
  ToolsetCatalog,
  type Toolset,
  type ToolCallRequest,
  type ToolDefinition,
} from "../catalog";

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: number;
  method: string;
  params?: unknown;
}

interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: unknown;
  error?: {
    code?: number;
    message?: string;
    data?: unknown;
  };
}

/** Runtime definition of HTTP MCP toolset. */
export interface HttpMcpToolsetDefinition {
  name: string;
  url: string;
  headers?: Record<string, string>;
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
}

/** Result returned by create HTTP MCP toolset catalog. */
export interface CreateHttpMcpToolsetCatalogResult {
  catalog: ToolsetCatalog;
  close: () => Promise<void>;
}

const DEFAULT_STARTUP_TIMEOUT_MS = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

class HttpMcpClient {
  private nextRequestId = 1;
  private started = false;

  constructor(private readonly definition: HttpMcpToolsetDefinition) {}

  async start(): Promise<void> {
    if (this.started) {
      return;
    }

    await this.request(
      "initialize",
      {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: {
          name: "faimulus",
          version: "0.0.0-dev",
        },
      },
      this.definition.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS,
    );
    await this.notify("notifications/initialized", {});
    this.started = true;
  }

  async listTools(): Promise<readonly ToolDefinition[]> {
    const result = await this.request("tools/list", {});
    const listResult = result as { tools?: unknown };
    if (!Array.isArray(listResult.tools)) {
      throw new Error(
        "MCP response for tools/list must contain an array 'tools'",
      );
    }
    return listResult.tools as readonly ToolDefinition[];
  }

  async callTool(request: ToolCallRequest): Promise<unknown> {
    return this.request("tools/call", {
      name: request.name,
      arguments: request.arguments,
    });
  }

  async close(): Promise<void> {
    this.started = false;
  }

  private async request(
    method: string,
    params: unknown,
    timeoutMs?: number,
  ): Promise<unknown> {
    const id = this.nextRequestId;
    this.nextRequestId += 1;

    const response = await this.send(
      {
        jsonrpc: "2.0",
        id,
        method,
        params,
      },
      method,
      timeoutMs,
    );

    if (typeof response !== "object" || response === null) {
      throw new Error(`MCP response for method '${method}' must be an object`);
    }

    const parsed = response as Partial<JsonRpcResponse>;
    if (parsed.id !== id) {
      throw new Error(
        `MCP response id mismatch for method '${method}': expected ${id}, received ${String(parsed.id)}`,
      );
    }
    if (parsed.error) {
      const code = parsed.error.code ?? "unknown";
      const detail =
        typeof parsed.error.message === "string"
          ? parsed.error.message
          : "MCP request failed";
      throw new Error(`MCP error (${code}): ${detail}`);
    }

    return parsed.result;
  }

  private async notify(method: string, params: unknown): Promise<void> {
    await this.send(
      {
        jsonrpc: "2.0",
        method,
        params,
      },
      method,
      this.definition.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      true,
    );
  }

  private async send(
    payload: JsonRpcRequest | JsonRpcNotification,
    method: string,
    timeoutMs: number | undefined,
    allowEmptyBody = false,
  ): Promise<unknown> {
    const effectiveTimeout =
      timeoutMs ??
      this.definition.requestTimeoutMs ??
      DEFAULT_REQUEST_TIMEOUT_MS;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), effectiveTimeout);

    try {
      const response = await fetch(this.definition.url, {
        method: "POST",
        headers: {
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
          ...(this.definition.headers ?? {}),
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new Error(
          `MCP HTTP request failed for method '${method}' with status ${response.status}`,
        );
      }

      const bodyText = await response.text();
      if (bodyText.trim().length === 0) {
        if (allowEmptyBody) {
          return undefined;
        }
        throw new Error(`MCP response for method '${method}' was empty`);
      }

      if (response.headers.get("content-type")?.includes("text/event-stream")) {
        const messages = parseSseMessages(bodyText);
        if (!("id" in payload)) return undefined;
        const matchingResponse = messages.find(
          (message): message is JsonRpcResponse =>
            isRecord(message) &&
            message.id === payload.id &&
            ("result" in message || "error" in message),
        );
        if (matchingResponse) return matchingResponse;
        throw new Error(
          `MCP SSE response for method '${method}' did not contain a response for request ${payload.id}`,
        );
      }

      try {
        return JSON.parse(bodyText) as unknown;
      } catch (error) {
        throw new Error(
          `Failed to parse MCP JSON-RPC response: ${String(error)}`,
        );
      }
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "name" in error &&
        error.name === "AbortError"
      ) {
        throw new Error(
          `MCP request timed out for method '${method}' after ${effectiveTimeout}ms`,
        );
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}

function parseSseMessages(bodyText: string): unknown[] {
  const messages: unknown[] = [];
  let dataLines: string[] = [];

  const dispatch = () => {
    if (dataLines.length === 0) return;
    const data = dataLines.join("\n");
    dataLines = [];
    try {
      messages.push(JSON.parse(data) as unknown);
    } catch (error) {
      throw new Error(`Failed to parse MCP SSE message: ${String(error)}`);
    }
  };

  for (const line of bodyText.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/)) {
    if (line.length === 0) {
      dispatch();
      continue;
    }
    if (line.startsWith(":")) continue;
    const separator = line.indexOf(":");
    const field = separator < 0 ? line : line.slice(0, separator);
    if (field !== "data") continue;
    const value = separator < 0 ? "" : line.slice(separator + 1);
    dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
  }
  dispatch();
  return messages;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

class HttpMcpToolsetAdapter implements Toolset {
  constructor(private readonly client: HttpMcpClient) {}

  listTools(): Promise<readonly ToolDefinition[]> {
    return this.client.listTools();
  }

  callTool(request: ToolCallRequest): Promise<unknown> {
    return this.client.callTool(request);
  }
}

/** Creates toolset catalog from HTTP MCP. */
export async function createToolsetCatalogFromHttpMcp(
  definitions: readonly HttpMcpToolsetDefinition[],
): Promise<CreateHttpMcpToolsetCatalogResult> {
  const catalog = new ToolsetCatalog();
  const clients: HttpMcpClient[] = [];

  try {
    for (const definition of definitions) {
      const client = new HttpMcpClient(definition);
      await client.start();
      clients.push(client);
      catalog.register(definition.name, new HttpMcpToolsetAdapter(client));
    }
  } catch (error) {
    await Promise.all(clients.map((client) => client.close()));
    throw error;
  }

  return {
    catalog,
    close: async () => {
      await Promise.all(clients.map((client) => client.close()));
    },
  };
}
