import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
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

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  timer: NodeJS.Timeout;
}

/** Runtime definition of stdio MCP toolset. */
export interface StdioMcpToolsetDefinition {
  name: string;
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
}

/** Result returned by create stdio MCP toolset catalog. */
export interface CreateStdioMcpToolsetCatalogResult {
  catalog: ToolsetCatalog;
  close: () => Promise<void>;
}

const DEFAULT_STARTUP_TIMEOUT_MS = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

class StdioMcpClient {
  private process: ChildProcessWithoutNullStreams | undefined;
  private stdoutBuffer = Buffer.alloc(0);
  private readonly pending = new Map<number, PendingRequest>();
  private nextRequestId = 1;
  private started = false;
  private closed = false;
  private stderrTail = "";

  constructor(
    private readonly definition: StdioMcpToolsetDefinition,
    private readonly hostEnvironment: NodeJS.ProcessEnv,
  ) {}

  async start(): Promise<void> {
    if (this.started) {
      return;
    }

    this.process = spawn(this.definition.command, this.definition.args ?? [], {
      cwd: this.definition.cwd,
      env: {
        ...this.hostEnvironment,
        ...(this.definition.env ?? {}),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.process.stdout.on("data", (chunk: Buffer) => {
      this.stdoutBuffer = Buffer.concat([this.stdoutBuffer, chunk]);
      this.consumeStdoutBuffer();
    });

    this.process.stderr.on("data", (chunk: Buffer) => {
      this.stderrTail = `${this.stderrTail}${chunk.toString("utf8")}`.slice(
        -4_096,
      );
    });

    this.process.on("error", (error) => {
      this.failPendingRequests(error);
    });

    this.process.on("exit", (code, signal) => {
      if (this.closed) {
        return;
      }
      const context =
        this.stderrTail.trim().length > 0
          ? ` Stderr: ${this.stderrTail.trim()}`
          : "";
      this.failPendingRequests(
        new Error(
          `MCP process exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"}).${context}`,
        ),
      );
    });

    const startupTimeout =
      this.definition.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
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
      startupTimeout,
    );
    this.notify("notifications/initialized", {});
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
    if (!this.process || this.closed) {
      this.closed = true;
      return;
    }

    this.closed = true;
    this.failPendingRequests(new Error("MCP client closed"));

    await new Promise<void>((resolve) => {
      const process = this.process;
      if (!process || process.killed) {
        resolve();
        return;
      }

      const timeout = setTimeout(() => {
        process.kill("SIGKILL");
      }, 1_000);

      process.once("exit", () => {
        clearTimeout(timeout);
        resolve();
      });
      process.kill("SIGTERM");
    });
  }

  private consumeStdoutBuffer(): void {
    while (true) {
      const headerEnd = this.stdoutBuffer.indexOf("\r\n\r\n");
      if (headerEnd < 0) {
        return;
      }

      const headerText = this.stdoutBuffer.slice(0, headerEnd).toString("utf8");
      const lengthLine = headerText
        .split("\r\n")
        .find((line) => line.toLowerCase().startsWith("content-length:"));

      if (!lengthLine) {
        this.failPendingRequests(
          new Error("MCP message missing Content-Length header"),
        );
        return;
      }

      const contentLength = Number(
        lengthLine.slice("content-length:".length).trim(),
      );
      if (!Number.isInteger(contentLength) || contentLength < 0) {
        this.failPendingRequests(
          new Error(`Invalid Content-Length header: ${lengthLine}`),
        );
        return;
      }

      const bodyStart = headerEnd + 4;
      const bodyEnd = bodyStart + contentLength;
      if (this.stdoutBuffer.length < bodyEnd) {
        return;
      }

      const body = this.stdoutBuffer.slice(bodyStart, bodyEnd).toString("utf8");
      this.stdoutBuffer = this.stdoutBuffer.slice(bodyEnd);

      let message: unknown;
      try {
        message = JSON.parse(body);
      } catch (error) {
        this.failPendingRequests(
          new Error(`Failed to parse MCP JSON-RPC response: ${String(error)}`),
        );
        return;
      }

      this.handleMessage(message);
    }
  }

  private handleMessage(message: unknown): void {
    if (typeof message !== "object" || message === null) {
      return;
    }
    const response = message as Partial<JsonRpcResponse>;
    if (typeof response.id !== "number") {
      return;
    }

    const pending = this.pending.get(response.id);
    if (!pending) {
      return;
    }

    clearTimeout(pending.timer);
    this.pending.delete(response.id);

    if (response.error) {
      const code = response.error.code ?? "unknown";
      const detail =
        typeof response.error.message === "string"
          ? response.error.message
          : "MCP request failed";
      pending.reject(new Error(`MCP error (${code}): ${detail}`));
      return;
    }

    pending.resolve(response.result);
  }

  private request(
    method: string,
    params: unknown,
    timeoutMs?: number,
  ): Promise<unknown> {
    if (!this.process?.stdin || this.process.stdin.destroyed) {
      return Promise.reject(
        new Error(`MCP process stdin is not writable for method '${method}'`),
      );
    }

    const id = this.nextRequestId;
    this.nextRequestId += 1;

    const request: JsonRpcRequest = {
      jsonrpc: "2.0",
      id,
      method,
      params,
    };

    const message = JSON.stringify(request);
    const frame = `Content-Length: ${Buffer.byteLength(message, "utf8")}\r\n\r\n${message}`;
    this.process.stdin.write(frame, "utf8");

    const effectiveTimeout =
      timeoutMs ??
      this.definition.requestTimeoutMs ??
      DEFAULT_REQUEST_TIMEOUT_MS;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(
            `MCP request timed out for method '${method}' after ${effectiveTimeout}ms`,
          ),
        );
      }, effectiveTimeout);

      this.pending.set(id, { resolve, reject, timer });
    });
  }

  private notify(method: string, params: unknown): void {
    if (!this.process?.stdin || this.process.stdin.destroyed) {
      throw new Error(
        `MCP process stdin is not writable for notification '${method}'`,
      );
    }
    const notification: JsonRpcNotification = {
      jsonrpc: "2.0",
      method,
      params,
    };
    const message = JSON.stringify(notification);
    const frame = `Content-Length: ${Buffer.byteLength(message, "utf8")}\r\n\r\n${message}`;
    this.process.stdin.write(frame, "utf8");
  }

  private failPendingRequests(error: unknown): void {
    for (const [id, pending] of this.pending.entries()) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(id);
    }
  }
}

class StdioMcpToolsetAdapter implements Toolset {
  constructor(private readonly client: StdioMcpClient) {}

  listTools(): Promise<readonly ToolDefinition[]> {
    return this.client.listTools();
  }

  callTool(request: ToolCallRequest): Promise<unknown> {
    return this.client.callTool(request);
  }
}

/** Creates toolset catalog from stdio MCP. */
export async function createToolsetCatalogFromStdioMcp(
  definitions: readonly StdioMcpToolsetDefinition[],
  hostEnvironment: NodeJS.ProcessEnv = {},
): Promise<CreateStdioMcpToolsetCatalogResult> {
  const catalog = new ToolsetCatalog();
  const clients: StdioMcpClient[] = [];

  try {
    for (const definition of definitions) {
      const client = new StdioMcpClient(definition, hostEnvironment);
      await client.start();
      clients.push(client);
      catalog.register(definition.name, new StdioMcpToolsetAdapter(client));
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
