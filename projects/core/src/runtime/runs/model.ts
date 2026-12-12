import { interactionQuestions } from "../../workflow/interaction-response";
import type { WorkflowCheckpoint } from "../../runners";
import type {
  InteractionRequestSettings,
  NodeExecutionEnvelope,
  WorkflowRunResult,
} from "../../workflow/contracts";
import type {
  LaunchAuthorization,
  WorkflowCapability,
} from "../../permissions/contracts";

/** Lifecycle states supported by async run. */
export type AsyncRunStatus =
  | "queued"
  | "running"
  | "paused"
  | "suspended"
  | "cancelled"
  | "success"
  | "failure";

/** Lifecycle states supported by callback. */
export type CallbackStatus = "pending" | "delivered" | "failed";

/** Structured error details for async run. */
export interface AsyncRunError {
  code: string;
  category?: import("../../errors").FaimulusErrorCategory;
  message: string;
  details?: unknown;
  diagnosticMessage?: string;
}

/** Data contract describing run node snapshot. */
export interface RunNodeSnapshot {
  state: string;
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
  route?: string;
  output?: unknown;
  error?: unknown;
  metadata?: { creditsUsed?: number; [key: string]: unknown };
}

/** Persisted representation of async run. */
export interface AsyncRunRecord {
  id: string;
  workflowReference: string;
  input: unknown;
  status: AsyncRunStatus;
  requestId: string;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  finishedAt?: string;
  result?: WorkflowRunResult;
  error?: AsyncRunError;
  continuationId?: string;
  callbackUrl?: string;
  callbackStatus?: CallbackStatus;
  callbackAttempts: number;
  callbackNextAttemptAt?: string;
  callbackError?: AsyncRunError;
  debug: boolean;
  pauseState?: { nodeId?: string; waiting: boolean };
  latestEventSequence: number;
  nodeStates: Record<string, RunNodeSnapshot>;
  scheduleId?: string;
  scheduledFor?: string;
  sourceKey?: string;
  integrationId?: string;
  channelInstanceId?: string;
  messageId?: string;
  interactionRequest: InteractionRequestSettings;
  permissions: WorkflowCapability[];
  authorization?: LaunchAuthorization;
  owner?: string;
  sessionId?: string;
  channelAccountBinding?: import("../channels/account-links").ChannelAccountBinding;
}

/** Data contract describing run event. */
export interface RunEvent {
  version: 1;
  sequence: number;
  runId: string;
  type: string;
  timestamp: string;
  payload: Record<string, unknown>;
}

/** Cursor used to page through retained terminal workflow runs. */
export interface RunHistoryCursor {
  createdAt: string;
  runId: string;
}

/** Data contract describing create async run. */
export interface CreateAsyncRun {
  id?: string;
  workflowReference: string;
  input: unknown;
  requestId: string;
  callbackUrl?: string;
  debug?: boolean;
  scheduleId?: string;
  scheduledFor?: string;
  sourceKey?: string;
  integrationId?: string;
  channelInstanceId?: string;
  messageId?: string;
  interactionRequest?: InteractionRequestSettings;
  permissions?: WorkflowCapability[];
  authorization?: LaunchAuthorization;
  owner?: string;
  sessionId?: string;
  channelAccountBinding?: import("../channels/account-links").ChannelAccountBinding;
  /** Creates the run already claimed so only the caller executes it. */
  startRunning?: boolean;
}

/** Request ID prefix for runs executed inline for a waiting synchronous caller. */
export const INLINE_RUN_REQUEST_PREFIX = "inline:";

/**
 * Persisted representation and lifecycle of an interaction request
 * (Question or request for permission to use the tool).
 *
 * An interaction-producing node stamps the run's inherited privacy and
 * broadcasting settings onto the request, writes a workflow checkpoint, and
 * suspends its run. Once the suspended run is durable, the server registers
 * this record. Channel-originated requests are retried to their channel,
 * broadcasted requests are published to WebSocket clients, and non-private
 * requests are discoverable through the default pending list.
 *
 * Resolution validates and atomically claims the record before consuming its
 * checkpoint and resuming execution. A resumed workflow may suspend again and
 * register a new request. Successful resolution or cancellation removes the
 * old record; failed resolution releases its claim, while channel delivery
 * failures retain persisted retry state across restarts.
 */
export interface InteractionRequestRecord {
  continuationId: string;
  run: AsyncRunRecord;
  checkpoint: WorkflowCheckpoint;
  private: boolean;
  broadcasted: boolean;
  state: "pending" | "resolving";
  createdAt: string;
  deliveryAttempts: number;
  deliveryNextAttemptAt?: string;
  deliveryLastError?: string;
}

/** Persistence contract for run. */
export interface RunStore {
  enqueue(run: CreateAsyncRun): Promise<AsyncRunRecord>;
  list(limit?: number): Promise<AsyncRunRecord[]>;
  find(id: string): Promise<AsyncRunRecord | undefined>;
  findBySourceKey(sourceKey: string): Promise<AsyncRunRecord | undefined>;
  findActiveByWorkflowReference(
    workflowReference: string,
    includeSnapshots?: boolean,
    owner?: string,
  ): Promise<AsyncRunRecord[]>;
  findTerminalByWorkflowReferencePrefix(
    workflowReferencePrefix: string,
    limit: number,
    before?: RunHistoryCursor,
    owner?: string,
  ): Promise<AsyncRunRecord[]>;
  findActiveByScheduleId(scheduleId: string): Promise<AsyncRunRecord[]>;
  findByContinuation(id: string): Promise<AsyncRunRecord | undefined>;
  claimNext(ownedOnly?: boolean): Promise<AsyncRunRecord | undefined>;
  complete(
    id: string,
    status: "success" | "failure" | "suspended" | "cancelled",
    values: {
      result?: WorkflowRunResult;
      error?: AsyncRunError;
      continuationId?: string;
    },
  ): Promise<void>;
  setStatus(
    id: string,
    status: AsyncRunStatus,
    pauseState?: AsyncRunRecord["pauseState"],
  ): Promise<void>;
  appendEvent(
    id: string,
    type: string,
    payload: Record<string, unknown>,
  ): Promise<RunEvent>;
  events(id: string, after?: number): Promise<RunEvent[]>;
  markRunning(id: string): Promise<void>;
  recoverRunning(): Promise<number>;
  dueCallbacks(
    now: string,
    limit: number,
    ownedOnly?: boolean,
  ): Promise<AsyncRunRecord[]>;
  updateCallback(
    id: string,
    values: {
      status: CallbackStatus;
      attempts: number;
      nextAttemptAt?: string;
      error?: AsyncRunError;
    },
  ): Promise<void>;
  deleteExpired(before: string): Promise<number>;
  close(): void;
  registerInteractionRequest(
    run: AsyncRunRecord,
  ): Promise<InteractionRequestRecord | undefined>;
  interactionRequests(owner?: string): Promise<InteractionRequestRecord[]>;
  claimInteractionRequest(
    id: string,
  ): Promise<InteractionRequestRecord | undefined>;
  releaseInteractionRequest(id: string): Promise<void>;
  deleteInteractionRequest(id: string): Promise<boolean>;
  dueInteractionRequestDeliveries(
    now: string,
    limit: number,
    ownedOnly?: boolean,
  ): Promise<InteractionRequestRecord[]>;
  updateInteractionRequestDelivery(
    id: string,
    values: {
      status: CallbackStatus;
      attempts: number;
      nextAttemptAt?: string;
      lastError?: string;
    },
  ): Promise<void>;
}

/** Removes private diagnostics from a workflow result unless explicitly enabled. */
export function toPublicWorkflowResult(
  result: WorkflowRunResult,
  options: { includeDiagnostics?: boolean } = {},
): WorkflowRunResult {
  const present = (envelope: NodeExecutionEnvelope): NodeExecutionEnvelope => {
    if (envelope.status !== "failure") return envelope;
    const { diagnosticMessage, ...safeError } = envelope.error;
    return {
      ...envelope,
      error: {
        ...safeError,
        ...(options.includeDiagnostics && diagnosticMessage
          ? { diagnosticMessage }
          : {}),
      },
    };
  };
  return {
    ...result,
    finalEnvelope: present(result.finalEnvelope),
    nodes: Object.fromEntries(
      Object.entries(result.nodes).map(([id, envelope]) => [
        id,
        present(envelope),
      ]),
    ),
  };
}

/** Projects an internal run record into the stable public API representation. */
export function toPublicRun(
  run: AsyncRunRecord,
  interactionRequest?: InteractionRequestRecord,
  options: { includeDiagnostics?: boolean } = {},
) {
  const result = run.result
    ? toPublicWorkflowResult(run.result, options)
    : undefined;
  const publicError = run.error
    ? {
        ...run.error,
        ...(!options.includeDiagnostics
          ? { diagnosticMessage: undefined }
          : {}),
      }
    : undefined;
  return {
    runId: run.id,
    status: run.status,
    statusUrl: `/api/runs/${run.id}`,
    createdAt: run.createdAt,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    result,
    error: publicError,
    continuationId: run.continuationId,
    interactionRequest: interactionRequest
      ? {
          requestId: interactionRequest.continuationId,
          runId: run.id,
          questions: interactionQuestions(
            interactionRequest.checkpoint.request,
          ),
          private: interactionRequest.private,
          broadcasted: interactionRequest.broadcasted,
          createdAt: interactionRequest.createdAt,
        }
      : undefined,
    callback: run.callbackUrl
      ? {
          status: run.callbackStatus,
          attempts: run.callbackAttempts,
          nextAttemptAt: run.callbackNextAttemptAt,
          error: run.callbackError
            ? {
                ...run.callbackError,
                ...(!options.includeDiagnostics
                  ? { diagnosticMessage: undefined }
                  : {}),
              }
            : undefined,
        }
      : undefined,
    debug: run.debug,
    pauseState: run.pauseState,
    latestEventSequence: run.latestEventSequence,
    nodeStates: run.nodeStates,
    scheduleId: run.scheduleId,
    scheduledFor: run.scheduledFor,
    sessionId: run.sessionId,
  };
}
