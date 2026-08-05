import type {
  NodeExecutionEnvelope,
  WorkflowRunResult,
} from "../workflow/contracts";
import type { PermissionDecision } from "../permissions/contracts";
import type {
  ExternalExecutionBroker,
  ExternalExecutionRequest,
} from "./external";

/** Current HTTP runner wire protocol version. */
export const RUNNER_PROTOCOL_VERSION = 1 as const;

/** Features advertised by an external runner. */
export interface RunnerCapabilities {
  protocolVersion: typeof RUNNER_PROTOCOL_VERSION;
  fullWorkflow: boolean;
  sequential: boolean;
  debugControl: boolean;
  streaming: boolean;
  nodeTypes: string[] | "*";
  runtimeServices: string[];
}

/** Events streamed by a remote runner after accepting an execution. */
export type RunnerStreamEvent =
  | { version: 1; type: "accepted"; executionId: string }
  | { version: 1; type: "node.started"; nodeId: string }
  | {
      version: 1;
      type: "permission.decision";
      decision: PermissionDecision;
      arguments: Record<string, unknown>;
    }
  | {
      version: 1;
      type: "node.completed" | "node.failed" | "node.suspended";
      nodeId: string;
      envelope: NodeExecutionEnvelope;
    }
  | { version: 1; type: "result"; result: WorkflowRunResult }
  | { version: 1; type: "error"; code: string; message: string };

/** Programmatically registered external workflow runner. */
export interface ExternalRunner {
  readonly id: string;
  capabilities(): Promise<RunnerCapabilities>;
  canRun(request: ExternalExecutionRequest): Promise<boolean>;
  run(request: ExternalExecutionRequest): Promise<WorkflowRunResult>;
}

/** Indicates that a runner rejected work before accepting it. */
export class RunnerRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunnerRejectedError";
  }
}

/** Indicates that a failure happened after execution may have started. */
export class RunnerExecutionUnknownError extends Error {
  readonly code = "RUNNER_EXECUTION_UNKNOWN";

  constructor(runnerId: string, cause?: unknown) {
    super(`Execution state on runner '${runnerId}' is unknown`, { cause });
    this.name = "RunnerExecutionUnknownError";
  }
}

/** Mutable registry and external-execution broker. */
export class RunnerRegistry {
  private readonly runners = new Map<string, ExternalRunner>();
  private cursor = 0;

  constructor(runners: readonly ExternalRunner[] = []) {
    for (const runner of runners) this.register(runner);
  }

  register(runner: ExternalRunner): () => void {
    const id = runner.id.trim();
    if (!id) throw new Error("Runner id must be non-empty");
    if (this.runners.has(id))
      throw new Error(`Runner id must be unique: '${id}'`);
    this.runners.set(id, runner);
    return () => this.unregister(id);
  }

  unregister(id: string): boolean {
    return this.runners.delete(id);
  }

  list(): readonly ExternalRunner[] {
    return [...this.runners.values()];
  }

  broker(): ExternalExecutionBroker {
    return { tryRun: (request) => this.tryRun(request) };
  }

  private async candidates(
    request: ExternalExecutionRequest,
  ): Promise<ExternalRunner[]> {
    const compatible: ExternalRunner[] = [];
    for (const runner of this.runners.values()) {
      try {
        if (await runner.canRun(request)) compatible.push(runner);
      } catch (error) {
        if (!(error instanceof RunnerRejectedError)) throw error;
      }
    }
    if (compatible.length < 2) return compatible;
    const offset = this.cursor++ % compatible.length;
    return [...compatible.slice(offset), ...compatible.slice(0, offset)];
  }

  private async tryRun(
    request: ExternalExecutionRequest,
  ): Promise<WorkflowRunResult | undefined> {
    for (const runner of await this.candidates(request)) {
      try {
        return await runner.run(request);
      } catch (error) {
        if (!(error instanceof RunnerRejectedError)) throw error;
      }
    }
    return undefined;
  }
}
