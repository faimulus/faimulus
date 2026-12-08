import type { WorkflowRunResult } from "../workflow/contracts";
import type { ExternalExecutionRequest } from "./external";
import {
  RUNNER_PROTOCOL_VERSION,
  RunnerExecutionUnknownError,
  RunnerRejectedError,
  type ExternalRunner,
  type RunnerCapabilities,
  type RunnerRegistry,
  type RunnerStreamEvent,
} from "./registry";

export interface HttpWorkflowRunnerOptions {
  id: string;
  url: string;
  token: string;
  fetch?: typeof fetch;
}

/** External runner implemented by the Faimulus HTTP/NDJSON protocol. */
export class HttpWorkflowRunner implements ExternalRunner {
  readonly id: string;
  private readonly url: string;
  private readonly token: string;
  private readonly request: typeof fetch;
  private cachedCapabilities?: RunnerCapabilities;

  constructor(options: HttpWorkflowRunnerOptions) {
    this.id = options.id;
    this.url = options.url.replace(/\/$/, "");
    this.token = options.token;
    this.request = options.fetch ?? fetch;
  }

  private headers(): Record<string, string> {
    return { authorization: `Bearer ${this.token}` };
  }

  async capabilities(): Promise<RunnerCapabilities> {
    if (this.cachedCapabilities) return this.cachedCapabilities;
    let response: Response;
    try {
      response = await this.request(`${this.url}/v1/capabilities`, {
        headers: this.headers(),
      });
    } catch {
      return {
        protocolVersion: RUNNER_PROTOCOL_VERSION,
        fullWorkflow: false,
        sequential: false,
        debugControl: false,
        streaming: false,
        nodeTypes: [],
        runtimeServices: [],
      };
    }
    if (!response.ok)
      throw new RunnerRejectedError(
        `Runner '${this.id}' rejected capability discovery`,
      );
    const capabilities = (await response.json()) as RunnerCapabilities;
    if (capabilities.protocolVersion !== RUNNER_PROTOCOL_VERSION)
      throw new RunnerRejectedError(
        `Runner '${this.id}' uses an unsupported protocol version`,
      );
    this.cachedCapabilities = capabilities;
    return capabilities;
  }

  async canRun({
    workflow,
    options,
  }: ExternalExecutionRequest): Promise<boolean> {
    if (
      options.sequential ||
      options.beforeNode ||
      options.resumeFrom ||
      options.context ||
      options.checkpointParents ||
      options.nestingDepth ||
      options.nodeRegistry ||
      options.httpTransport ||
      !options.remoteConfiguration
    )
      return false;
    const capabilities = await this.capabilities();
    if (!capabilities.fullWorkflow || !capabilities.streaming) return false;
    const configuration = options.remoteConfiguration;
    const documents = [
      workflow,
      ...(configuration.workflows?.map(({ workflow: child }) => child) ?? []),
    ];
    if (
      documents.some((document) => document.state !== undefined) &&
      !capabilities.runtimeServices?.includes("workflow-state")
    )
      return false;
    const unsupported = new Set([
      "interaction-input",
      "memory-value-read",
      "memory-value-save",
      "memory-file-read",
      "memory-file-write",
    ]);
    if (
      documents.some((document) =>
        document.nodes.some((node) => unsupported.has(node.type)),
      )
    )
      return false;
    const modelNodes = new Set(["llm-prompt", "ai-router", "agent-request"]);
    if (
      documents.some((document) =>
        document.nodes.some((node) => modelNodes.has(node.type)),
      ) &&
      !configuration.models?.length
    )
      return false;
    if (
      documents.some((document) =>
        document.nodes.some((node) => node.type === "http-request"),
      ) &&
      !configuration.http
    )
      return false;
    const availableToolsets = new Set(
      configuration.toolsets?.map(({ name }) => name),
    );
    const permissionSets = [
      ...(options.permissions ?? []),
      ...(configuration.workflows?.flatMap(
        ({ permissions }) => permissions ?? [],
      ) ?? []),
    ];
    if (
      permissionSets.some(({ tool }) => {
        const separator = tool.indexOf("/");
        const name = separator < 0 ? tool : tool.slice(0, separator);
        return name !== "workflow" && !availableToolsets.has(name);
      })
    )
      return false;
    return (
      capabilities.nodeTypes === "*" ||
      documents.every((document) =>
        document.nodes.every((node) =>
          capabilities.nodeTypes.includes(node.type),
        ),
      )
    );
  }

  async run(request: ExternalExecutionRequest): Promise<WorkflowRunResult> {
    let response: Response;
    try {
      response = await this.request(`${this.url}/v1/executions`, {
        method: "POST",
        headers: { ...this.headers(), "content-type": "application/json" },
        body: JSON.stringify({
          version: RUNNER_PROTOCOL_VERSION,
          workflow: request.workflow,
          input: request.input,
          trace: request.options.trace,
          runtime: request.options.remoteConfiguration,
          permissions: request.options.permissions,
          authorization: request.options.authorization,
          toolPolicies: request.options.toolPolicies
            ? [...request.options.toolPolicies.values()]
            : undefined,
          consentAvailable: request.options.consentAvailable,
        }),
      });
    } catch (error) {
      throw new RunnerExecutionUnknownError(this.id, error);
    }
    if (!response.ok || !response.body)
      throw new RunnerRejectedError(
        `Runner '${this.id}' rejected execution with HTTP ${response.status}`,
      );

    let accepted = false;
    let result: WorkflowRunResult | undefined;
    const reader = response.body
      .pipeThrough(new TextDecoderStream())
      .getReader();
    let buffer = "";
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += chunk.value;
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const event = JSON.parse(line) as RunnerStreamEvent;
          if (event.type === "accepted") accepted = true;
          else if (event.type === "node.started")
            await request.options.onNodeStart?.(event.nodeId);
          else if (event.type === "permission.decision")
            await request.options.onPermissionDecision?.(
              event.decision,
              event.arguments,
            );
          else if (
            event.type === "node.completed" ||
            event.type === "node.failed" ||
            event.type === "node.suspended"
          )
            await request.options.onNodeEnd?.(event.nodeId, event.envelope);
          else if (event.type === "result") result = event.result;
          else if (event.type === "error")
            throw new Error(`${event.code}: ${event.message}`);
        }
      }
    } catch (error) {
      if (accepted) throw new RunnerExecutionUnknownError(this.id, error);
      throw new RunnerRejectedError(
        `Runner '${this.id}' returned an invalid stream`,
      );
    }
    if (result) return result;
    if (accepted) throw new RunnerExecutionUnknownError(this.id);
    throw new RunnerRejectedError(
      `Runner '${this.id}' closed before accepting execution`,
    );
  }
}

export interface HttpRunnerConfiguration {
  id: string;
  url: string;
  token: string;
}

/** Validates and registers HTTP runners from application configuration. */
export function registerHttpRunners(
  registry: RunnerRegistry,
  values: readonly HttpRunnerConfiguration[],
): void {
  for (const [index, value] of values.entries()) {
    if (!value.id || !value.token)
      throw new Error(`Runner configuration ${index} requires id and token`);
    const url = new URL(value.url);
    if (url.protocol !== "http:" && url.protocol !== "https:")
      throw new Error(`Runner '${value.id}' URL must use HTTP or HTTPS`);
    registry.register(
      new HttpWorkflowRunner({ ...value, url: url.toString() }),
    );
  }
}
