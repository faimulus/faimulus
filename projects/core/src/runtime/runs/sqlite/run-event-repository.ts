import type { DatabaseSync } from "node:sqlite";
import type { RunEvent, RunNodeSnapshot } from "../model";

/** Persists and retrieves SQLite run event data. */
export class SqliteRunEventRepository {
  constructor(private readonly db: DatabaseSync) {}

  /** Appends a monotonically sequenced event to a run's durable event log. */
  async append(
    id: string,
    type: string,
    payload: Record<string, unknown>,
  ): Promise<RunEvent> {
    const timestamp = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare(
          "SELECT COALESCE(MAX(sequence),0)+1 AS sequence FROM run_events WHERE run_id = ?",
        )
        .get(id) as { sequence: number };
      this.db
        .prepare(
          "INSERT INTO run_events (run_id, sequence, type, timestamp, payload_json) VALUES (?, ?, ?, ?, ?)",
        )
        .run(id, row.sequence, type, timestamp, JSON.stringify(payload));
      this.db.exec("COMMIT");
      return {
        version: 1,
        sequence: row.sequence,
        runId: id,
        type,
        timestamp,
        payload,
      };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Returns all entries currently visible to the SQLite run event repository. */
  async list(id: string, after = 0): Promise<RunEvent[]> {
    const rows = this.db
      .prepare(
        "SELECT sequence, type, timestamp, payload_json FROM run_events WHERE run_id = ? AND sequence > ? ORDER BY sequence",
      )
      .all(id, after) as Array<{
      sequence: number;
      type: string;
      timestamp: string;
      payload_json: string;
    }>;
    return rows.map((row) => ({
      version: 1,
      sequence: row.sequence,
      runId: id,
      type: row.type,
      timestamp: row.timestamp,
      payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    }));
  }

  /** Returns the latest sequence. */
  latestSequence(id: string): number {
    return Number(
      (
        this.db
          .prepare(
            "SELECT COALESCE(MAX(sequence),0) AS value FROM run_events WHERE run_id = ?",
          )
          .get(id) as { value: number }
      ).value,
    );
  }

  /** Performs the node states operation for the SQLite run event repository. */
  nodeStates(id: string): Record<string, RunNodeSnapshot> {
    const rows = this.db
      .prepare(
        "SELECT type, timestamp, payload_json FROM run_events WHERE run_id = ? AND type LIKE 'node.%' ORDER BY sequence",
      )
      .all(id) as Array<{
      type: string;
      timestamp: string;
      payload_json: string;
    }>;
    const result: Record<string, RunNodeSnapshot> = {};
    for (const row of rows) {
      const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
      const nodeId = String(payload["nodeId"] ?? "");
      if (!nodeId) continue;
      result[nodeId] = {
        ...result[nodeId],
        ...payload,
        state: row.type.slice(5),
        ...(row.type === "started" ? { startedAt: row.timestamp } : {}),
        ...(row.type === "completed" || row.type === "failed"
          ? { completedAt: row.timestamp }
          : {}),
      };
    }
    return result;
  }
}
