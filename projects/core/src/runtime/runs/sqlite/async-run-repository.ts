import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { WorkflowCheckpoint } from "../../../runners";
import type { WorkflowRunResult } from "../../../workflow/contracts";
import type {
  AsyncRunError,
  AsyncRunRecord,
  AsyncRunStatus,
  CallbackStatus,
  CreateAsyncRun,
  InteractionRequestRecord,
  RunHistoryCursor,
} from "../model";
import { DEFAULT_INTERACTION_REQUEST_SETTINGS } from "../interaction-settings";
import { SqliteRunEventRepository } from "./run-event-repository";

interface RunRow {
  id: string;
  flow_path: string;
  input_json: string;
  status: AsyncRunStatus;
  request_id: string;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
  result_json: string | null;
  error_json: string | null;
  continuation_id: string | null;
  callback_url: string | null;
  callback_status: CallbackStatus | null;
  callback_attempts: number;
  callback_next_attempt_at: string | null;
  callback_last_error: string | null;
  debug: number;
  pause_state_json: string | null;
  schedule_id: string | null;
  scheduled_for: string | null;
  source_key: string | null;
  integration_id: string | null;
  channel_instance_id: string | null;
  message_id: string | null;
  interaction_request_json: string;
  permissions_json: string;
  authorization_json: string | null;
  session_id: string | null;
  owner: string | null;
  channel_account_binding_json: string | null;
}

/** Persists and retrieves SQLite async run data. */
export class SqliteAsyncRunRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly eventRepository: SqliteRunEventRepository,
  ) {}

  /** Persists and queues a run for processing. */
  async enqueue(values: CreateAsyncRun): Promise<AsyncRunRecord> {
    const id = values.id ?? randomUUID();
    const now = new Date().toISOString();
    const inserted = this.db
      .prepare(
        `INSERT INTO async_runs
      (id, flow_path, input_json, status, request_id, created_at, updated_at, started_at, callback_url, callback_status, callback_attempts, callback_next_attempt_at, debug, schedule_id, scheduled_for, source_key, integration_id, channel_instance_id, message_id, interaction_request_json, permissions_json, authorization_json, session_id, owner, channel_account_binding_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_key) WHERE source_key IS NOT NULL DO NOTHING`,
      )
      .run(
        id,
        values.workflowReference,
        JSON.stringify(values.input),
        values.startRunning ? "running" : "queued",
        values.requestId,
        now,
        now,
        values.startRunning ? now : null,
        values.callbackUrl ?? null,
        values.callbackUrl ? "pending" : null,
        values.callbackUrl ? now : null,
        values.debug ? 1 : 0,
        values.scheduleId ?? null,
        values.scheduledFor ?? null,
        values.sourceKey ?? null,
        values.integrationId ?? null,
        values.channelInstanceId ?? null,
        values.messageId ?? null,
        JSON.stringify(
          values.interactionRequest ?? DEFAULT_INTERACTION_REQUEST_SETTINGS,
        ),
        JSON.stringify(values.permissions ?? []),
        values.authorization ? JSON.stringify(values.authorization) : null,
        values.sessionId ?? null,
        values.owner ?? null,
        values.channelAccountBinding
          ? JSON.stringify(values.channelAccountBinding)
          : null,
      );
    if (!inserted.changes && values.sourceKey) {
      const existing = await this.findBySourceKey(values.sourceKey);
      if (existing) return existing;
    }
    await this.eventRepository.append(id, "run.queued", {
      status: "queued",
      debug: !!values.debug,
      trigger: values.authorization?.trigger ?? "internal",
      principal: values.authorization?.principal,
      grants: values.authorization?.grants ?? [],
    });
    return (await this.find(id))!;
  }

  /** Finds an entry in the SQLite async run repository by . */
  async find(id: string): Promise<AsyncRunRecord | undefined> {
    const row = this.db
      .prepare("SELECT * FROM async_runs WHERE id = ?")
      .get(id) as unknown as RunRow | undefined;
    return row && this.fromRow(row);
  }

  async findBySourceKey(
    sourceKey: string,
  ): Promise<AsyncRunRecord | undefined> {
    const row = this.db
      .prepare("SELECT * FROM async_runs WHERE source_key = ?")
      .get(sourceKey) as unknown as RunRow | undefined;
    return row && this.fromRow(row);
  }

  /** Lists the most recently created durable runs. */
  async list(limit = 100): Promise<AsyncRunRecord[]> {
    const bounded = Math.max(1, Math.min(Math.trunc(limit), 1000));
    const rows = this.db
      .prepare(
        "SELECT * FROM async_runs ORDER BY created_at DESC, id DESC LIMIT ?",
      )
      .all(bounded) as unknown as RunRow[];
    return rows.map((row) => this.fromRow(row));
  }

  /** Finds active runs for a durable reference, optionally across its snapshots. */
  async findActiveByWorkflowReference(
    workflowReference: string,
    includeSnapshots = false,
    owner?: string,
  ): Promise<AsyncRunRecord[]> {
    const reference = includeSnapshots
      ? workflowReference.split("?snapshot=", 1)[0]
      : workflowReference;
    // The exclusive bound uses the ASCII character after "=" so SQLite can
    // use the flow_path index for snapshot suffixes, as well as exact matches.
    const snapshotStart = includeSnapshots ? `${reference}?snapshot=` : null;
    const snapshotEnd = includeSnapshots ? `${reference}?snapshot>` : null;
    const rows = this.db
      .prepare(
        `SELECT * FROM async_runs
        WHERE (flow_path = ? OR (flow_path >= ? AND flow_path < ?))
        AND (? IS NULL OR owner = ?)
        AND status IN ('queued','running','paused','suspended')
        ORDER BY created_at DESC, id DESC`,
      )
      .all(
        reference,
        snapshotStart,
        snapshotEnd,
        owner ?? null,
        owner ?? null,
      ) as unknown as RunRow[];
    return rows.map((row) => this.fromRow(row));
  }

  /** Finds a page of retained terminal runs for a source-qualified workflow ID. */
  async findTerminalByWorkflowReferencePrefix(
    workflowReferencePrefix: string,
    limit: number,
    before?: RunHistoryCursor,
    owner?: string,
  ): Promise<AsyncRunRecord[]> {
    const prefix = `${workflowReferencePrefix.replace(/[\\%_]/g, "\\$&")}%`;
    const rows = this.db
      .prepare(
        `SELECT * FROM async_runs WHERE flow_path LIKE ? ESCAPE '\\'
        AND status IN ('success','failure','cancelled')
        AND (? IS NULL OR owner = ?)
        AND (? IS NULL OR created_at < ? OR (created_at = ? AND id < ?))
        ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .all(
        prefix,
        owner ?? null,
        owner ?? null,
        before?.createdAt ?? null,
        before?.createdAt ?? null,
        before?.createdAt ?? null,
        before?.runId ?? null,
        Math.max(1, Math.min(Math.trunc(limit), 501)),
      ) as unknown as RunRow[];
    return rows.map((row) => this.fromRow(row));
  }

  /** Finds an entry in the SQLite async run repository by active by schedule ID. */
  async findActiveByScheduleId(scheduleId: string): Promise<AsyncRunRecord[]> {
    const rows = this.db
      .prepare(
        `SELECT * FROM async_runs WHERE schedule_id = ?
        AND status IN ('queued','running','paused','suspended')
        ORDER BY created_at DESC, id DESC`,
      )
      .all(scheduleId) as unknown as RunRow[];
    return rows.map((row) => this.fromRow(row));
  }

  /** Finds an entry in the SQLite async run repository by by continuation. */
  async findByContinuation(id: string): Promise<AsyncRunRecord | undefined> {
    const row = this.db
      .prepare(
        "SELECT * FROM async_runs WHERE continuation_id = ? AND status = 'suspended'",
      )
      .get(id) as unknown as RunRow | undefined;
    return row && this.fromRow(row);
  }

  /** Registers interaction request with the SQLite async run repository. */
  async registerInteractionRequest(
    run: AsyncRunRecord,
  ): Promise<InteractionRequestRecord | undefined> {
    if (run.status !== "suspended" || !run.continuationId) return undefined;
    const now = new Date().toISOString();
    const channel = !!run.integrationId && !!run.callbackUrl;
    this.db
      .prepare(
        `INSERT OR IGNORE INTO interaction_requests
        (id, run_id, private, broadcasted, state, delivery_status, delivery_attempts,
         delivery_next_attempt_at, created_at)
        VALUES (?, ?, ?, ?, 'pending', ?, 0, ?, ?)`,
      )
      .run(
        run.continuationId,
        run.id,
        run.interactionRequest.private ? 1 : 0,
        run.interactionRequest.broadcasted ? 1 : 0,
        channel ? "pending" : null,
        channel ? now : null,
        now,
      );
    return (await this.interactionRequests()).find(
      (item) => item.continuationId === run.continuationId,
    );
  }

  /** Performs the interaction requests operation for the SQLite async run repository. */
  async interactionRequests(
    owner?: string,
  ): Promise<InteractionRequestRecord[]> {
    const rows = this.db
      .prepare(
        `SELECT r.*, c.id AS checkpoint_id, c.checkpoint_json,
          e.private AS interaction_private, e.broadcasted AS interaction_broadcasted,
          e.state AS interaction_state,
          e.delivery_attempts, e.delivery_next_attempt_at, e.delivery_last_error,
          e.created_at AS interaction_created_at
        FROM interaction_requests e
        JOIN async_runs r ON r.id = e.run_id
        JOIN workflow_checkpoints c ON c.id = e.id
        WHERE r.status = 'suspended' AND (? IS NULL OR r.owner = ?) ORDER BY e.created_at, e.id`,
      )
      .all(owner ?? null, owner ?? null) as unknown as Array<
      RunRow & {
        checkpoint_id: string;
        checkpoint_json: string;
        interaction_private: number;
        interaction_broadcasted: number;
        interaction_state: "pending" | "resolving";
        delivery_attempts: number;
        delivery_next_attempt_at: string | null;
        delivery_last_error: string | null;
        interaction_created_at: string;
      }
    >;
    const records = rows.map((row) => ({
      continuationId: row.checkpoint_id,
      run: this.fromRow(row),
      checkpoint: JSON.parse(row.checkpoint_json) as WorkflowCheckpoint,
      private: !!row.interaction_private,
      broadcasted: !!row.interaction_broadcasted,
      state: row.interaction_state,
      createdAt: row.interaction_created_at,
      deliveryAttempts: row.delivery_attempts,
      deliveryNextAttemptAt: row.delivery_next_attempt_at ?? undefined,
      deliveryLastError: row.delivery_last_error ?? undefined,
    }));
    return records;
  }

  /** Atomically claims interaction request for processing. */
  async claimInteractionRequest(
    id: string,
  ): Promise<InteractionRequestRecord | undefined> {
    const result = this.db
      .prepare(
        "UPDATE interaction_requests SET state = 'resolving' WHERE id = ? AND state = 'pending'",
      )
      .run(id);
    if (!result.changes) return undefined;
    return (await this.interactionRequests()).find(
      (item) => item.continuationId === id,
    );
  }

  /** Releases the claim on interaction request. */
  async releaseInteractionRequest(id: string): Promise<void> {
    this.db
      .prepare(
        "UPDATE interaction_requests SET state = 'pending' WHERE id = ? AND state = 'resolving'",
      )
      .run(id);
  }

  /** Deletes interaction request from the SQLite async run repository. */
  async deleteInteractionRequest(id: string): Promise<boolean> {
    return !!this.db
      .prepare("DELETE FROM interaction_requests WHERE id = ?")
      .run(id).changes;
  }

  /** Returns interaction request deliveries that are due for processing. */
  async dueInteractionRequestDeliveries(
    now: string,
    limit: number,
    ownedOnly = false,
  ): Promise<InteractionRequestRecord[]> {
    const ids = (
      this.db
        .prepare(
          `SELECT interaction_requests.id FROM interaction_requests JOIN async_runs ON async_runs.id = run_id
          WHERE delivery_status = 'pending' AND delivery_next_attempt_at <= ?
          AND (? = 0 OR async_runs.owner IS NOT NULL)
          ORDER BY delivery_next_attempt_at LIMIT ?`,
        )
        .all(now, Number(ownedOnly), limit) as Array<{ id: string }>
    ).map(({ id }) => id);
    const records = await this.interactionRequests();
    return records.filter((record) => ids.includes(record.continuationId));
  }

  /** Updates interaction request delivery through the SQLite async run repository. */
  async updateInteractionRequestDelivery(
    id: string,
    values: {
      status: CallbackStatus;
      attempts: number;
      nextAttemptAt?: string;
      error?: import("../model").AsyncRunError;
    },
  ): Promise<void> {
    this.db
      .prepare(
        `UPDATE interaction_requests SET delivery_status = ?, delivery_attempts = ?,
        delivery_next_attempt_at = ?, delivery_last_error = ? WHERE id = ?`,
      )
      .run(
        values.status,
        values.attempts,
        values.nextAttemptAt ?? null,
        values.error ? JSON.stringify(values.error) : null,
        id,
      );
  }

  /** Atomically claims the oldest queued run so another worker cannot execute it. */
  async claimNext(ownedOnly = false): Promise<AsyncRunRecord | undefined> {
    // BEGIN IMMEDIATE obtains the write reservation before selecting. The
    // following status guard is a second line of defense against double claims.
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare(
          "SELECT id FROM async_runs WHERE status = 'queued' AND (? = 0 OR owner IS NOT NULL) ORDER BY created_at LIMIT 1",
        )
        .get(Number(ownedOnly)) as { id: string } | undefined;
      if (!row) {
        this.db.exec("COMMIT");
        return undefined;
      }
      const now = new Date().toISOString();
      this.db
        .prepare(
          "UPDATE async_runs SET status = 'running', started_at = COALESCE(started_at, ?), updated_at = ? WHERE id = ? AND status = 'queued'",
        )
        .run(now, now, row.id);
      this.db.exec("COMMIT");
      return this.find(row.id);
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Marks running in durable state. */
  async markRunning(id: string): Promise<void> {
    const now = new Date().toISOString();
    this.db
      .prepare(
        "UPDATE async_runs SET status = 'running', updated_at = ?, finished_at = NULL WHERE id = ?",
      )
      .run(now, id);
  }

  /** Completes the operation and persists its result. */
  async complete(
    id: string,
    status: "success" | "failure" | "suspended" | "cancelled",
    values: {
      result?: WorkflowRunResult;
      error?: AsyncRunError;
      continuationId?: string;
    },
  ): Promise<void> {
    const now = new Date().toISOString();
    const terminal = status !== "suspended";
    this.db
      .prepare(
        `UPDATE async_runs SET status = ?, result_json = ?, error_json = ?, continuation_id = ?,
      updated_at = ?, finished_at = ?, pause_state_json = NULL WHERE id = ?`,
      )
      .run(
        status,
        stringify(values.result),
        stringify(values.error),
        values.continuationId ?? null,
        now,
        terminal ? now : null,
        id,
      );
    await this.eventRepository.append(id, `run.${status}`, {
      status,
      ...(values.error ? { error: values.error } : {}),
      ...(values.result ? { result: values.result } : {}),
    });
  }

  /** Stores status in the SQLite async run repository. */
  async setStatus(
    id: string,
    status: AsyncRunStatus,
    pauseState?: AsyncRunRecord["pauseState"],
  ): Promise<void> {
    this.db
      .prepare(
        "UPDATE async_runs SET status = ?, pause_state_json = ?, updated_at = ? WHERE id = ?",
      )
      .run(status, stringify(pauseState), new Date().toISOString(), id);
    await this.eventRepository.append(id, `run.${status}`, {
      status,
      ...(pauseState ? { pauseState } : {}),
    });
  }

  /** Requeues runs whose in-memory workers disappeared during process shutdown. */
  async recoverRunning(): Promise<number> {
    // Inline runs belong to a caller that disappeared with the process;
    // replaying them could repeat side effects nobody is waiting for.
    const interrupted = JSON.stringify({
      code: "RUN_INTERRUPTED",
      category: "internal",
      message: "The run was interrupted by a server restart.",
    });
    const finished = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE async_runs SET status = 'failure', error_json = ?, updated_at = ?, finished_at = ?, pause_state_json = NULL
        WHERE status IN ('running','paused') AND request_id LIKE 'inline:%'`,
      )
      .run(interrupted, finished, finished);
    const result = this.db
      .prepare(
        "UPDATE async_runs SET status = 'queued', pause_state_json = NULL, updated_at = ? WHERE status IN ('running','paused')",
      )
      .run(new Date().toISOString());
    return Number(result.changes);
  }

  /** Returns callbacks that are due for processing. */
  async dueCallbacks(
    now: string,
    limit: number,
    ownedOnly = false,
  ): Promise<AsyncRunRecord[]> {
    const rows = this.db
      .prepare(
        `SELECT * FROM async_runs WHERE callback_status = 'pending'
      AND status IN ('success','failure','cancelled') AND callback_next_attempt_at <= ? AND (? = 0 OR owner IS NOT NULL) ORDER BY callback_next_attempt_at LIMIT ?`,
      )
      .all(now, Number(ownedOnly), limit) as unknown as RunRow[];
    return rows.map((row) => this.fromRow(row));
  }

  /** Updates callback through the SQLite async run repository. */
  async updateCallback(
    id: string,
    values: {
      status: CallbackStatus;
      attempts: number;
      nextAttemptAt?: string;
      lastError?: string;
    },
  ): Promise<void> {
    this.db
      .prepare(
        `UPDATE async_runs SET callback_status = ?, callback_attempts = ?, callback_next_attempt_at = ?,
      callback_last_error = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        values.status,
        values.attempts,
        values.nextAttemptAt ?? null,
        values.lastError ?? null,
        new Date().toISOString(),
        id,
      );
  }

  /** Deletes expired from the SQLite async run repository. */
  async deleteExpired(before: string): Promise<number> {
    const result = this.db
      .prepare(
        "DELETE FROM async_runs WHERE status IN ('success','failure','cancelled') AND finished_at < ?",
      )
      .run(before);
    return Number(result.changes);
  }

  private fromRow(row: RunRow): AsyncRunRecord {
    return {
      id: row.id,
      workflowReference: row.flow_path,
      input: JSON.parse(row.input_json),
      status: row.status,
      requestId: row.request_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      startedAt: row.started_at ?? undefined,
      finishedAt: row.finished_at ?? undefined,
      result: parse(row.result_json),
      error: parse(row.error_json),
      continuationId: row.continuation_id ?? undefined,
      callbackUrl: row.callback_url ?? undefined,
      callbackStatus: row.callback_status ?? undefined,
      callbackAttempts: row.callback_attempts,
      callbackNextAttemptAt: row.callback_next_attempt_at ?? undefined,
      callbackError: parse(row.callback_last_error),
      debug: !!row.debug,
      pauseState: parse(row.pause_state_json),
      latestEventSequence: this.eventRepository.latestSequence(row.id),
      nodeStates: this.eventRepository.nodeStates(row.id),
      scheduleId: row.schedule_id ?? undefined,
      scheduledFor: row.scheduled_for ?? undefined,
      sourceKey: row.source_key ?? undefined,
      integrationId: row.integration_id ?? undefined,
      channelInstanceId: row.channel_instance_id ?? undefined,
      messageId: row.message_id ?? undefined,
      interactionRequest: JSON.parse(
        row.interaction_request_json,
      ) as AsyncRunRecord["interactionRequest"],
      permissions: JSON.parse(
        row.permissions_json,
      ) as AsyncRunRecord["permissions"],
      authorization: row.authorization_json
        ? (JSON.parse(
            row.authorization_json,
          ) as AsyncRunRecord["authorization"])
        : undefined,
      sessionId: row.session_id ?? undefined,
      owner: row.owner ?? undefined,
      channelAccountBinding: row.channel_account_binding_json
        ? (JSON.parse(
            row.channel_account_binding_json,
          ) as AsyncRunRecord["channelAccountBinding"])
        : undefined,
    };
  }
}

function parse<T>(value: string | null): T | undefined {
  return value === null ? undefined : (JSON.parse(value) as T);
}

function stringify(value: unknown): string | null {
  return value === undefined ? null : JSON.stringify(value);
}
