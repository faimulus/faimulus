import {
  ToolsetCatalog,
  type Toolset,
  type ToolCallRequest,
  type ToolDefinition,
} from "../catalog";
import Ajv, { type AnySchema } from "ajv";
import Ajv2020 from "ajv/dist/2020";
import { FaimulusError } from "../../errors";
import { silentRuntimeLogger, type RuntimeLogger } from "../../runtime/logging";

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
  allowedTools?: string[];
  signal?: AbortSignal;
}

/** Result returned by create HTTP MCP toolset catalog. */
export interface CreateHttpMcpToolsetCatalogResult {
  catalog: ToolsetCatalog;
  close: () => Promise<void>;
}

const DEFAULT_STARTUP_TIMEOUT_MS = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DRAFT_07_SCHEMA_URI = "http://json-schema.org/draft-07/schema";
const DRAFT_2020_12_SCHEMA_URI = "https://json-schema.org/draft/2020-12/schema";

class HttpMcpClient {
  private nextRequestId = 1;
  private started = false;
  private sessionId?: string;
  private protocolVersion?: string;
  private cachedTools?: readonly ToolDefinition[];

  constructor(
    private readonly definition: HttpMcpToolsetDefinition,
    private readonly logger: RuntimeLogger = silentRuntimeLogger,
    private readonly accessToken?: () => Promise<string>,
  ) {}

  async start(): Promise<void> {
    if (this.started) {
      return;
    }

    const startupTimeoutMs =
      this.definition.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    const initialization = await this.request(
      "initialize",
      {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: {
          name: "faimulus",
          version: "0.0.0-dev",
        },
      },
      startupTimeoutMs,
    );
    if (
      isRecord(initialization) &&
      typeof initialization.protocolVersion === "string"
    )
      this.protocolVersion = initialization.protocolVersion;
    await this.send(
      { jsonrpc: "2.0", method: "notifications/initialized", params: {} },
      "notifications/initialized",
      startupTimeoutMs,
      true,
      this.definition.signal,
    );
    this.started = true;
  }

  async listTools(): Promise<readonly ToolDefinition[]> {
    if (this.cachedTools) return this.cachedTools;
    const result = await this.request("tools/list", {});
    const listResult = result as { tools?: unknown };
    if (!Array.isArray(listResult.tools)) {
      throw new FaimulusError(
        "MCP_RESPONSE_INVALID",
        "MCP response for tools/list must contain an array 'tools'.",
        "dependency",
        { details: { method: "tools/list" } },
      );
    }
    const allowed = this.definition.allowedTools;
    this.cachedTools = (listResult.tools as readonly ToolDefinition[]).filter(
      (tool) => !allowed || allowed.includes(tool.name),
    );
    return this.cachedTools;
  }

  async callTool(request: ToolCallRequest): Promise<unknown> {
    const tool = (await this.listTools()).find(
      ({ name }) => name === request.name,
    );
    if (!tool)
      throw new FaimulusError(
        "MCP_TOOL_NOT_FOUND",
        `MCP tool '${request.name}' is not available in this toolset.`,
        "not-found",
      );
    if (tool.inputSchema !== undefined) {
      try {
        const validate = compileMcpInputSchema(tool.inputSchema);
        if (!validate(request.arguments))
          throw new FaimulusError(
            "MCP_TOOL_ARGUMENTS_INVALID",
            `Arguments for MCP tool '${request.name}' do not match its input schema.`,
            "invalid-input",
            this.accessToken ? undefined : { details: validate.errors ?? [] },
          );
      } catch (error) {
        if (error instanceof FaimulusError) throw error;
        if (!this.accessToken)
          this.logger.error(
            {
              toolsetName: this.definition.name,
              toolName: request.name,
              inputSchema: schemaShape(tool.inputSchema),
              validatorError:
                error instanceof Error ? error.message : String(error),
            },
            "MCP tool input schema could not be compiled",
          );
        throw new FaimulusError(
          "MCP_TOOL_SCHEMA_INVALID",
          `MCP tool '${request.name}' supplied an invalid input schema.`,
          "dependency",
          { cause: this.accessToken ? undefined : error },
        );
      }
    }
    const result = await this.request(
      "tools/call",
      {
        name: request.name,
        arguments: request.arguments,
      },
      undefined,
      request.signal ?? this.definition.signal,
    );
    if (isRecord(result) && result.isError === true)
      throw new FaimulusError(
        "MCP_TOOL_EXECUTION_FAILED",
        `MCP tool '${request.name}' reported an execution error.`,
        "unprocessable",
        this.accessToken
          ? undefined
          : {
              details: {
                isError: true,
                ...(result.structuredContent !== undefined
                  ? { structuredContent: result.structuredContent }
                  : {}),
                ...(result.content !== undefined
                  ? { content: result.content }
                  : {}),
              },
            },
      );
    return result;
  }

  async close(): Promise<void> {
    this.started = false;
  }

  private async request(
    method: string,
    params: unknown,
    timeoutMs?: number,
    signal?: AbortSignal,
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
      false,
      signal ?? this.definition.signal,
    );

    if (typeof response !== "object" || response === null) {
      throw new FaimulusError(
        "MCP_RESPONSE_INVALID",
        `MCP response for method '${method}' must be an object.`,
        "dependency",
        { details: { method } },
      );
    }

    const parsed = response as Partial<JsonRpcResponse>;
    if (parsed.id !== id) {
      throw new FaimulusError(
        "MCP_PROTOCOL_ERROR",
        `MCP response id mismatch for method '${method}'.`,
        "dependency",
        {
          details: {
            method,
            expectedId: id,
            ...(this.accessToken ? {} : { receivedId: parsed.id }),
          },
        },
      );
    }
    if (parsed.error) {
      if (this.accessToken)
        throw new FaimulusError(
          "MCP_PROTOCOL_ERROR",
          `MCP request '${method}' failed.`,
          "dependency",
        );
      const code = parsed.error.code ?? "unknown";
      const detail =
        typeof parsed.error.message === "string"
          ? parsed.error.message
          : "MCP request failed";
      throw new FaimulusError(
        "MCP_PROTOCOL_ERROR",
        `MCP request '${method}' failed (${code}): ${detail}`,
        "dependency",
        {
          details: {
            method,
            error: {
              code,
              message: detail,
              ...(parsed.error.data !== undefined
                ? { data: parsed.error.data }
                : {}),
            },
          },
        },
      );
    }

    return parsed.result;
  }

  private async send(
    payload: JsonRpcRequest | JsonRpcNotification,
    method: string,
    timeoutMs: number | undefined,
    allowEmptyBody = false,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const effectiveTimeout =
      timeoutMs ??
      this.definition.requestTimeoutMs ??
      DEFAULT_REQUEST_TIMEOUT_MS;
    if (signal?.aborted) throw cancelledRunError();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), effectiveTimeout);
    const abortFromCaller = () => controller.abort();
    signal?.addEventListener("abort", abortFromCaller, { once: true });

    try {
      const token = await this.accessToken?.();
      if (signal?.aborted) throw cancelledRunError();
      const response = await fetch(this.definition.url, {
        method: "POST",
        headers: {
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
          ...(this.sessionId ? { "Mcp-Session-Id": this.sessionId } : {}),
          ...(this.protocolVersion
            ? { "MCP-Protocol-Version": this.protocolVersion }
            : {}),
          ...(this.definition.headers ?? {}),
          ...(token ? { Authorization: "Bearer " + token } : {}),
        },
        ...(token ? { redirect: "error" as const } : {}),
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const sessionId = response.headers.get("Mcp-Session-Id");
      if (sessionId) this.sessionId = sessionId;

      if (!response.ok) {
        const status = response.status;
        const authenticationFailure = status === 401 || status === 403;
        throw new FaimulusError(
          authenticationFailure
            ? "MCP_AUTHENTICATION_FAILED"
            : status === 503 || status === 429 || status >= 500
              ? "MCP_SERVICE_UNAVAILABLE"
              : "MCP_HTTP_ERROR",
          authenticationFailure
            ? "MCP authentication failed. Check the connection token and reconnect if needed."
            : `MCP HTTP request for method '${method}' failed with status ${status}.`,
          authenticationFailure
            ? "unauthenticated"
            : status >= 400 && status < 500
              ? "unprocessable"
              : "dependency",
          { details: { method, status } },
        );
      }

      if (!("id" in payload) && response.status === 202) {
        // An accepted notification has no JSON-RPC response to consume.
        void response.body?.cancel().catch(() => undefined);
        return undefined;
      }

      const bodyText = await response.text();
      if (bodyText.trim().length === 0) {
        if (allowEmptyBody) {
          return undefined;
        }
        throw new FaimulusError(
          "MCP_RESPONSE_INVALID",
          `MCP response for method '${method}' was empty.`,
          "dependency",
          { details: { method } },
        );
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
        if (matchingResponse)
          return token
            ? redactToken(matchingResponse, token)
            : matchingResponse;
        throw new Error(
          `MCP SSE response for method '${method}' did not contain a response for request ${payload.id}`,
        );
      }

      try {
        const parsed: unknown = JSON.parse(bodyText);
        return token ? redactToken(parsed, token) : parsed;
      } catch (error) {
        throw new FaimulusError(
          "MCP_RESPONSE_INVALID",
          `MCP response for method '${method}' contained invalid JSON.`,
          "dependency",
          { cause: token ? undefined : error, details: { method } },
        );
      }
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "name" in error &&
        error.name === "AbortError"
      ) {
        if (signal?.aborted) throw cancelledRunError();
        throw new FaimulusError(
          "MCP_REQUEST_TIMEOUT",
          `MCP request timed out for method '${method}' after ${effectiveTimeout}ms.`,
          "dependency",
          { details: { method, timeoutMs: effectiveTimeout } },
        );
      }
      if (signal?.aborted) throw cancelledRunError();
      if (error instanceof FaimulusError) throw error;
      throw new FaimulusError(
        "MCP_TRANSPORT_ERROR",
        `Network request to the MCP server failed during '${method}'.`,
        "dependency",
        { cause: this.accessToken ? undefined : error, details: { method } },
      );
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abortFromCaller);
    }
  }
}

function redactToken(value: unknown, token: string): unknown {
  const redact = (text: string) =>
    token.length >= 8 || text === token
      ? text.replaceAll(token, "[redacted]")
      : text.replaceAll(`Bearer ${token}`, "Bearer [redacted]");
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value))
    return value.map((item) => redactToken(item, token));
  if (isRecord(value))
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        redact(key),
        redactToken(item, token),
      ]),
    );
  return value;
}

/** Each operation owns its MCP session and authorizes every outgoing request. */
export function createLocalCredentialedMcpToolset(
  definition: HttpMcpToolsetDefinition,
  authorize: (name?: string) => Promise<string>,
  visible: (name?: string) => boolean,
  logger?: RuntimeLogger,
  onFailure?: (code: string, name?: string) => void,
): Toolset {
  async function withClient<T>(
    name: string | undefined,
    operation: (client: HttpMcpClient) => Promise<T>,
  ): Promise<T> {
    const client = new HttpMcpClient(definition, logger, () => authorize(name));
    try {
      await client.start();
      return await operation(client);
    } catch (error) {
      if (error instanceof FaimulusError) onFailure?.(error.code, name);
      throw error;
    } finally {
      await client.close();
    }
  }
  return {
    async listTools() {
      if (!visible()) return [];
      try {
        return await withClient(undefined, async (client) =>
          (await client.listTools()).filter(({ name }) => visible(name)),
        );
      } catch (error) {
        if (
          error instanceof FaimulusError &&
          error.code === "MCP_PERSONAL_ACCESS_UNAVAILABLE"
        )
          return [];
        throw error;
      }
    },
    callTool(request) {
      return withClient(request.name, (client) => client.callTool(request));
    },
  };
}

function cancelledRunError(): Error {
  const error = new Error("Workflow run cancelled");
  error.name = "RunCancelledError";
  return error;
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

/** Compiles MCP schemas with the validator matching their declared dialect. */
function compileMcpInputSchema(schema: unknown) {
  const dialect = isRecord(schema) ? schema["$schema"] : undefined;
  const options = { allErrors: true, strict: false };

  if (dialect === undefined)
    return new Ajv(options).compile(schema as AnySchema);
  if (typeof dialect !== "string")
    throw new Error("MCP input schema '$schema' must be a string.");

  const normalizedDialect = dialect.replace(/#$/, "");
  if (normalizedDialect === DRAFT_07_SCHEMA_URI)
    return new Ajv(options).compile(schema as AnySchema);
  if (normalizedDialect === DRAFT_2020_12_SCHEMA_URI)
    return new Ajv2020(options).compile(schema as AnySchema);

  throw new Error(
    "Unsupported MCP input schema dialect '" +
      dialect +
      "'. Supported dialects: draft-07, draft-2020-12.",
  );
}

/** Summarizes schema structure without logging descriptions, examples, or enum values. */
function schemaShape(value: unknown, depth = 0): unknown {
  if (Array.isArray(value))
    return {
      kind: "array",
      length: value.length,
      ...(depth < 5
        ? {
            items: value
              .slice(0, 12)
              .map((item) => schemaShape(item, depth + 1)),
          }
        : {}),
    };
  if (!isRecord(value))
    return {
      kind: value === null ? "null" : typeof value,
      ...(typeof value === "boolean" ? { value } : {}),
    };

  const shape: Record<string, unknown> = {
    kind: "object",
    keys: Object.keys(value).slice(0, 60),
  };
  if (typeof value["$schema"] === "string") shape["$schema"] = value["$schema"];
  const schemaType = value["type"];
  if (
    typeof schemaType === "string" ||
    (Array.isArray(schemaType) &&
      schemaType.every((item) => typeof item === "string"))
  )
    shape["type"] = schemaType;
  if (depth >= 5) return shape;

  for (const key of [
    "properties",
    "patternProperties",
    "$defs",
    "definitions",
  ]) {
    const nested = value[key];
    if (!isRecord(nested)) continue;
    const entries = Object.entries(nested).slice(0, 40);
    shape[key] = Object.fromEntries(
      entries.map(([name, child]) => [name, schemaShape(child, depth + 1)]),
    );
    if (Object.keys(nested).length > entries.length)
      shape[key + "Truncated"] = true;
  }
  for (const key of [
    "items",
    "additionalItems",
    "additionalProperties",
    "propertyNames",
    "contains",
    "not",
    "if",
    "then",
    "else",
    "allOf",
    "anyOf",
    "oneOf",
  ]) {
    if (key in value) shape[key] = schemaShape(value[key], depth + 1);
  }
  return shape;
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
  logger: RuntimeLogger = silentRuntimeLogger,
): Promise<CreateHttpMcpToolsetCatalogResult> {
  const catalog = new ToolsetCatalog();
  const clients: HttpMcpClient[] = [];

  try {
    for (const definition of definitions) {
      const client = new HttpMcpClient(
        definition,
        logger.child({ toolsetName: definition.name }),
      );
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
