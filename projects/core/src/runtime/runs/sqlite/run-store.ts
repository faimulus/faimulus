import type {
  WorkflowCheckpoint,
  WorkflowCheckpointStore,
} from "../../../runners";
import type { WorkflowRunResult } from "../../../workflow/contracts";
import type {
  AsyncRunError,
  AsyncRunRecord,
  AsyncRunStatus,
  CallbackStatus,
  CreateAsyncRun,
  InteractionRequestRecord,
  RunEvent,
  RunHistoryCursor,
  RunStore,
} from "../model";
import {
  resolveSqliteConnection,
  type SqliteConnection,
  type SqliteDatabaseSource,
} from "../../../persistence/sqlite/database";
import { migrateRunDatabase } from "../../../persistence/sqlite/migrations";
import { SqliteAsyncRunRepository } from "./async-run-repository";
import { SqliteRunEventRepository } from "./run-event-repository";
import { SqliteWorkflowStore } from "./workflow-store";

/** Persists and retrieves SQLite run data. */
export class SqliteRunStore implements RunStore, WorkflowCheckpointStore {
  private readonly db;
  private readonly connection: SqliteConnection;
  private readonly runs: SqliteAsyncRunRepository;
  private readonly runEvents: SqliteRunEventRepository;
  private readonly workflows: SqliteWorkflowStore;

  constructor(source: SqliteDatabaseSource) {
    this.connection = resolveSqliteConnection(source);
    this.db = this.connection.database;
    migrateRunDatabase(this.db);
    this.runEvents = new SqliteRunEventRepository(this.db);
    this.runs = new SqliteAsyncRunRepository(this.db, this.runEvents);
    this.workflows = new SqliteWorkflowStore(this.db);
  }

  /** Persists and queues a run for processing. */
  enqueue(run: CreateAsyncRun): Promise<AsyncRunRecord> {
    return this.runs.enqueue(run);
  }

  /** Lists the most recently created durable runs. */
  list(limit?: number): Promise<AsyncRunRecord[]> {
    return this.runs.list(limit);
  }

  /** Finds an entry in the SQLite run store by . */
  find(id: string): Promise<AsyncRunRecord | undefined> {
    return this.runs.find(id);
  }

  findBySourceKey(sourceKey: string): Promise<AsyncRunRecord | undefined> {
    return this.runs.findBySourceKey(sourceKey);
  }

  /** Finds active runs for a durable workflow reference. */
  findActiveByWorkflowReference(
    workflowReference: string,
    includeSnapshots?: boolean,
    owner?: string,
  ): Promise<AsyncRunRecord[]> {
    return this.runs.findActiveByWorkflowReference(
      workflowReference,
      includeSnapshots,
      owner,
    );
  }

  /** Finds terminal runs for all runtime snapshots of a workflow. */
  findTerminalByWorkflowReferencePrefix(
    workflowReferencePrefix: string,
    limit: number,
    before?: RunHistoryCursor,
    owner?: string,
  ): Promise<AsyncRunRecord[]> {
    return this.runs.findTerminalByWorkflowReferencePrefix(
      workflowReferencePrefix,
      limit,
      before,
      owner,
    );
  }

  /** Finds an entry in the SQLite run store by active by schedule ID. */
  findActiveByScheduleId(scheduleId: string): Promise<AsyncRunRecord[]> {
    return this.runs.findActiveByScheduleId(scheduleId);
  }

  /** Finds an entry in the SQLite run store by by continuation. */
  findByContinuation(id: string): Promise<AsyncRunRecord | undefined> {
    return this.runs.findByContinuation(id);
  }

  /** Registers interaction request with the SQLite run store. */
  registerInteractionRequest(
    run: AsyncRunRecord,
  ): Promise<InteractionRequestRecord | undefined> {
    return this.runs.registerInteractionRequest(run);
  }

  /** Performs the interaction requests operation for the SQLite run store. */
  interactionRequests(owner?: string): Promise<InteractionRequestRecord[]> {
    return this.runs.interactionRequests(owner);
  }

  /** Atomically claims interaction request for processing. */
  claimInteractionRequest(
    id: string,
  ): Promise<InteractionRequestRecord | undefined> {
    return this.runs.claimInteractionRequest(id);
  }

  /** Releases the claim on interaction request. */
  releaseInteractionRequest(id: string): Promise<void> {
    return this.runs.releaseInteractionRequest(id);
  }

  /** Deletes interaction request from the SQLite run store. */
  deleteInteractionRequest(id: string): Promise<boolean> {
    return this.runs.deleteInteractionRequest(id);
  }

  /** Returns interaction request deliveries that are due for processing. */
  dueInteractionRequestDeliveries(
    now: string,
    limit: number,
    ownedOnly?: boolean,
  ): Promise<InteractionRequestRecord[]> {
    return this.runs.dueInteractionRequestDeliveries(now, limit, ownedOnly);
  }

  /** Updates interaction request delivery through the SQLite run store. */
  updateInteractionRequestDelivery(
    id: string,
    values: {
      status: CallbackStatus;
      attempts: number;
      nextAttemptAt?: string;
      lastError?: string;
    },
  ): Promise<void> {
    return this.runs.updateInteractionRequestDelivery(id, values);
  }

  /** Atomically claims next for processing. */
  claimNext(ownedOnly?: boolean): Promise<AsyncRunRecord | undefined> {
    return this.runs.claimNext(ownedOnly);
  }

  /** Marks running in durable state. */
  markRunning(id: string): Promise<void> {
    return this.runs.markRunning(id);
  }

  /** Completes the operation and persists its result. */
  complete(
    id: string,
    status: "success" | "failure" | "suspended" | "cancelled",
    values: {
      result?: WorkflowRunResult;
      error?: AsyncRunError;
      continuationId?: string;
    },
  ): Promise<void> {
    return this.runs.complete(id, status, values);
  }

  /** Stores status in the SQLite run store. */
  setStatus(
    id: string,
    status: AsyncRunStatus,
    pauseState?: AsyncRunRecord["pauseState"],
  ): Promise<void> {
    return this.runs.setStatus(id, status, pauseState);
  }

  /** Appends event to durable state. */
  appendEvent(
    id: string,
    type: string,
    payload: Record<string, unknown>,
  ): Promise<RunEvent> {
    return this.runEvents.append(id, type, payload);
  }

  /** Performs the events operation for the SQLite run store. */
  events(id: string, after = 0): Promise<RunEvent[]> {
    return this.runEvents.list(id, after);
  }

  /** Recovers running left incomplete by an earlier process. */
  recoverRunning(): Promise<number> {
    return this.runs.recoverRunning();
  }

  /** Returns callbacks that are due for processing. */
  dueCallbacks(
    now: string,
    limit: number,
    ownedOnly?: boolean,
  ): Promise<AsyncRunRecord[]> {
    return this.runs.dueCallbacks(now, limit, ownedOnly);
  }

  /** Updates callback through the SQLite run store. */
  updateCallback(
    id: string,
    values: {
      status: CallbackStatus;
      attempts: number;
      nextAttemptAt?: string;
      lastError?: string;
    },
  ): Promise<void> {
    return this.runs.updateCallback(id, values);
  }

  /** Deletes expired from the SQLite run store. */
  deleteExpired(before: string): Promise<number> {
    return this.runs.deleteExpired(before);
  }

  /** Creates workflow through the SQLite run store. */
  createWorkflow(checkpoint: WorkflowCheckpoint): Promise<string> {
    return this.workflows.createWorkflow(checkpoint);
  }

  /** Returns workflow from the SQLite run store. */
  getWorkflow(id: string): Promise<WorkflowCheckpoint | undefined> {
    return this.workflows.getWorkflow(id);
  }

  /** Consumes workflow. */
  consumeWorkflow(id: string): Promise<WorkflowCheckpoint | undefined> {
    return this.workflows.consumeWorkflow(id);
  }

  /** Releases resources owned by the SQLite run store. */
  close(): void {
    this.connection.close();
  }
}
