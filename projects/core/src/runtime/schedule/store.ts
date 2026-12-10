import { randomUUID } from "node:crypto";
import type { InteractionRequestSettings } from "../../workflow/contracts";
import type { LaunchAuthorization } from "../../permissions/contracts";
import {
  resolveSqliteConnection,
  type SqliteConnection,
  type SqliteDatabaseSource,
} from "../../persistence/sqlite/database";
import { migrateScheduleDatabase } from "../../persistence/sqlite/migrations";
import type { AsyncRunError } from "../runs/model";

/** Type describing schedule timing. */
export type ScheduleTiming =
  | { type: "once"; runAtLocal: string; timeZone: string }
  | {
      type: "interval";
      startsAtLocal: string;
      timeZone: string;
      every: { value: number; unit: "minutes" | "hours" | "days" };
    };

/** Persisted representation of schedule. */
export interface ScheduleRecord {
  id: string;
  workflowId: string;
  input: unknown;
  timing: ScheduleTiming;
  enabled: boolean;
  nextRunAt?: string;
  lastTriggeredAt?: string;
  lastRunId?: string;
  skippedOccurrences: number;
  error?: AsyncRunError;
  createdAt: string;
  updatedAt: string;
  authorization?: LaunchAuthorization;
  owner?: string;
  interactionRequest: InteractionRequestSettings;
}

/** Persisted representation of create schedule. */
export interface CreateScheduleRecord {
  workflowId: string;
  input: unknown;
  timing: ScheduleTiming;
  enabled: boolean;
  nextRunAt: string;
  authorization?: LaunchAuthorization;
  owner?: string;
  interactionRequest: InteractionRequestSettings;
}

/** Storage operations required by schedule services. */
export interface ScheduleStore {
  list(): ScheduleRecord[];
  find(id: string): ScheduleRecord | undefined;
  create(values: CreateScheduleRecord): ScheduleRecord;
  update(
    id: string,
    values: {
      input: unknown;
      timing: ScheduleTiming;
      enabled: boolean;
      nextRunAt: string;
      interactionRequest: InteractionRequestSettings;
    },
  ): ScheduleRecord | undefined;
  delete(id: string): boolean;
  due(now: string): ScheduleRecord[];
  markTriggered(
    id: string,
    values: {
      nextRunAt?: string;
      runId?: string;
      skipped: boolean;
      error?: AsyncRunError;
    },
  ): void;
  disable(id: string, error: AsyncRunError): void;
  recordError(id: string, error: AsyncRunError): void;
}

interface ScheduleRow {
  id: string;
  workflow_id: string;
  input_json: string;
  timing_json: string;
  enabled: number;
  next_run_at: string | null;
  last_triggered_at: string | null;
  last_run_id: string | null;
  skipped_occurrences: number;
  error: string | null;
  created_at: string;
  updated_at: string;
  authorization_json: string | null;
  owner: string | null;
  interaction_request_json: string;
}

/** Persists and retrieves SQLite schedule data. */
export class SqliteScheduleStore implements ScheduleStore {
  private readonly db;
  private readonly connection: SqliteConnection;

  constructor(source: SqliteDatabaseSource) {
    this.connection = resolveSqliteConnection(source);
    this.db = this.connection.database;
    migrateScheduleDatabase(this.db);
  }

  private fromRow(row: ScheduleRow): ScheduleRecord {
    return {
      id: row.id,
      workflowId: row.workflow_id,
      input: JSON.parse(row.input_json),
      timing: JSON.parse(row.timing_json) as ScheduleTiming,
      enabled: !!row.enabled,
      nextRunAt: row.next_run_at ?? undefined,
      lastTriggeredAt: row.last_triggered_at ?? undefined,
      lastRunId: row.last_run_id ?? undefined,
      skippedOccurrences: row.skipped_occurrences,
      error: row.error ? (JSON.parse(row.error) as AsyncRunError) : undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      owner: row.owner ?? undefined,
      authorization: row.authorization_json
        ? (JSON.parse(row.authorization_json) as LaunchAuthorization)
        : undefined,
      interactionRequest: JSON.parse(
        row.interaction_request_json,
      ) as InteractionRequestSettings,
    };
  }

  /** Returns all entries currently visible to the SQLite schedule store. */
  list(): ScheduleRecord[] {
    return (
      this.db
        .prepare("SELECT * FROM schedules ORDER BY created_at DESC, id DESC")
        .all() as unknown as ScheduleRow[]
    ).map((row) => this.fromRow(row));
  }

  /** Finds an entry in the SQLite schedule store by . */
  find(id: string): ScheduleRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM schedules WHERE id = ?")
      .get(id) as unknown as ScheduleRow | undefined;
    return row && this.fromRow(row);
  }

  /** Creates  through the SQLite schedule store. */
  create(values: CreateScheduleRecord): ScheduleRecord {
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO schedules
        (id, workflow_id, input_json, timing_json, enabled, next_run_at, authorization_json,
         interaction_request_json, created_at, updated_at, owner)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        values.workflowId,
        JSON.stringify(values.input),
        JSON.stringify(values.timing),
        values.enabled ? 1 : 0,
        values.enabled ? values.nextRunAt : null,
        values.authorization ? JSON.stringify(values.authorization) : null,
        JSON.stringify(values.interactionRequest),
        now,
        now,
        values.owner ?? null,
      );
    return this.find(id)!;
  }

  /** Updates  through the SQLite schedule store. */
  update(
    id: string,
    values: {
      input: unknown;
      timing: ScheduleTiming;
      enabled: boolean;
      nextRunAt: string;
      interactionRequest: InteractionRequestSettings;
    },
  ): ScheduleRecord | undefined {
    const result = this.db
      .prepare(
        `UPDATE schedules SET input_json = ?, timing_json = ?, enabled = ?, next_run_at = ?,
        interaction_request_json = ?,
        error = NULL, updated_at = ? WHERE id = ?`,
      )
      .run(
        JSON.stringify(values.input),
        JSON.stringify(values.timing),
        values.enabled ? 1 : 0,
        values.enabled ? values.nextRunAt : null,
        JSON.stringify(values.interactionRequest),
        new Date().toISOString(),
        id,
      );
    return result.changes ? this.find(id) : undefined;
  }

  /** Deletes  from the SQLite schedule store. */
  delete(id: string): boolean {
    return !!this.db.prepare("DELETE FROM schedules WHERE id = ?").run(id)
      .changes;
  }

  /** Returns  that are due for processing. */
  due(now: string): ScheduleRecord[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM schedules WHERE enabled = 1 AND next_run_at IS NOT NULL
          AND next_run_at <= ? ORDER BY next_run_at, id`,
        )
        .all(now) as unknown as ScheduleRow[]
    ).map((row) => this.fromRow(row));
  }

  /** Marks triggered in durable state. */
  markTriggered(
    id: string,
    values: {
      nextRunAt?: string;
      runId?: string;
      skipped: boolean;
      error?: AsyncRunError;
    },
  ): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE schedules SET enabled = CASE WHEN ? IS NULL THEN 0 ELSE enabled END,
        next_run_at = ?, last_triggered_at = ?, last_run_id = COALESCE(?, last_run_id), error = ?,
        skipped_occurrences = skipped_occurrences + ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        values.nextRunAt ?? null,
        values.nextRunAt ?? null,
        now,
        values.runId ?? null,
        values.error ? JSON.stringify(values.error) : null,
        values.skipped ? 1 : 0,
        now,
        id,
      );
  }

  /** Performs the disable operation for the SQLite schedule store. */
  disable(id: string, error: AsyncRunError): void {
    this.db
      .prepare(
        "UPDATE schedules SET enabled = 0, next_run_at = NULL, error = ?, updated_at = ? WHERE id = ?",
      )
      .run(JSON.stringify(error), new Date().toISOString(), id);
  }

  /** Records a trigger failure without disabling future retry attempts. */
  recordError(id: string, error: AsyncRunError): void {
    this.db
      .prepare("UPDATE schedules SET error = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(error), new Date().toISOString(), id);
  }

  /** Releases resources owned by the SQLite schedule store. */
  close(): void {
    this.connection.close();
  }
}
