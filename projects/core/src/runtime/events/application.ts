import {
  resolveSqliteConnection,
  type SqliteConnection,
  type SqliteDatabaseSource,
} from "../../persistence/sqlite/database";
import { migrateApplicationEventDatabase } from "../../persistence/sqlite/migrations";
import { silentRuntimeLogger, type RuntimeLogger } from "../logging";

export type ApplicationEventType =
  "interaction-request.required" | "interaction-request.resolved";

export interface ApplicationEvent {
  version: 1;
  sequence: number;
  type: ApplicationEventType;
  timestamp: string;
  payload: Record<string, unknown>;
}

export interface ApplicationEventStore {
  appendEvent(
    type: ApplicationEventType,
    payload: Record<string, unknown>,
  ): ApplicationEvent;
  events(after?: number, owner?: string): ApplicationEvent[];
  latestSequence(): number;
}

export class SqliteApplicationEventStore implements ApplicationEventStore {
  private readonly db;
  private readonly connection: SqliteConnection;

  constructor(source: SqliteDatabaseSource) {
    this.connection = resolveSqliteConnection(source);
    this.db = this.connection.database;
    migrateApplicationEventDatabase(this.db);
  }

  appendEvent(
    type: ApplicationEventType,
    payload: Record<string, unknown>,
  ): ApplicationEvent {
    const timestamp = new Date().toISOString();
    const result = this.db
      .prepare(
        "INSERT INTO application_events (type, timestamp, payload_json) VALUES (?, ?, ?)",
      )
      .run(type, timestamp, JSON.stringify(payload));
    return {
      version: 1,
      sequence: Number(result.lastInsertRowid),
      type,
      timestamp,
      payload,
    };
  }

  events(after = 0, owner?: string): ApplicationEvent[] {
    const rows = this.db
      .prepare(
        `SELECT sequence, type, timestamp, payload_json FROM application_events
        WHERE sequence > ? AND type IN ('interaction-request.required', 'interaction-request.resolved')
        AND (? IS NULL OR json_extract(payload_json, '$.owner') = ?)
        ORDER BY sequence`,
      )
      .all(after, owner ?? null, owner ?? null) as Array<{
      sequence: number;
      type: string;
      timestamp: string;
      payload_json: string;
    }>;
    return rows.map((row) => ({
      version: 1,
      sequence: row.sequence,
      type: row.type as ApplicationEventType,
      timestamp: row.timestamp,
      payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    }));
  }

  latestSequence(): number {
    return Number(
      (
        this.db
          .prepare(
            `SELECT COALESCE(MAX(sequence), 0) AS value FROM application_events
            WHERE type IN ('interaction-request.required', 'interaction-request.resolved')`,
          )
          .get() as { value: number }
      ).value,
    );
  }

  close(): void {
    this.connection.close();
  }
}

/** Persists and publishes application-level events. */
export class ApplicationEventJournal {
  private readonly listeners = new Set<(event: ApplicationEvent) => void>();

  constructor(
    readonly store: ApplicationEventStore,
    private readonly log: RuntimeLogger = silentRuntimeLogger,
  ) {}

  publish(
    type: ApplicationEventType,
    payload: Record<string, unknown>,
  ): ApplicationEvent {
    const event = this.store.appendEvent(type, payload);
    for (const listener of this.listeners)
      try {
        const result = listener(event) as unknown;
        if (result instanceof Promise)
          void result.catch((error) => this.logFailure(error, event));
      } catch (error) {
        this.logFailure(error, event);
      }
    return event;
  }

  events(after = 0, owner?: string): ApplicationEvent[] {
    return this.store.events(after, owner);
  }

  latestSequence(): number {
    return this.store.latestSequence();
  }

  subscribe(listener: (event: ApplicationEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private logFailure(error: unknown, event: ApplicationEvent): void {
    this.log.error(
      {
        err: error,
        component: "application-events",
        eventSequence: event.sequence,
        eventType: event.type,
      },
      "application event subscriber failed",
    );
  }
}
