import {
  resolveSqliteConnection,
  type SqliteConnection,
  type SqliteDatabaseSource,
} from "../persistence/sqlite/database";
import { migrateLeaseDatabase } from "../persistence/sqlite/migrations";

export interface RuntimeLease {
  resourceType: string;
  resourceId: string;
  ownerId: string;
  expiresAt: string;
  renewedAt: string;
}

/** Storage operations required for cross-process runtime leases. */
export interface RuntimeLeaseStore {
  acquire(
    resourceType: string,
    resourceId: string,
    ownerId: string,
    ttlMs?: number,
  ): RuntimeLease | undefined;
  renew(
    resourceType: string,
    resourceId: string,
    ownerId: string,
    ttlMs?: number,
  ): RuntimeLease | undefined;
  get(resourceType: string, resourceId: string): RuntimeLease | undefined;
  release(resourceType: string, resourceId: string, ownerId: string): boolean;
}

/** SQLite-backed cross-process lease store used by local application adapters. */
export class SqliteRuntimeLeaseStore implements RuntimeLeaseStore {
  private readonly db;
  private readonly connection: SqliteConnection;

  constructor(source: SqliteDatabaseSource) {
    this.connection = resolveSqliteConnection(source);
    this.db = this.connection.database;
    migrateLeaseDatabase(this.db);
  }

  acquire(
    resourceType: string,
    resourceId: string,
    ownerId: string,
    ttlMs = 30_000,
  ): RuntimeLease | undefined {
    const now = new Date();
    const renewedAt = now.toISOString();
    const expiresAt = new Date(now.getTime() + ttlMs).toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          "DELETE FROM runtime_leases WHERE resource_type = ? AND resource_id = ? AND expires_at <= ?",
        )
        .run(resourceType, resourceId, renewedAt);
      const existing = this.get(resourceType, resourceId);
      if (existing && existing.ownerId !== ownerId) {
        this.db.exec("ROLLBACK");
        return undefined;
      }
      this.db
        .prepare(
          `INSERT INTO runtime_leases
           (resource_type, resource_id, owner_id, expires_at, renewed_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(resource_type, resource_id) DO UPDATE SET
             owner_id = excluded.owner_id,
             expires_at = excluded.expires_at,
             renewed_at = excluded.renewed_at`,
        )
        .run(resourceType, resourceId, ownerId, expiresAt, renewedAt);
      this.db.exec("COMMIT");
      return { resourceType, resourceId, ownerId, expiresAt, renewedAt };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  renew(
    resourceType: string,
    resourceId: string,
    ownerId: string,
    ttlMs = 30_000,
  ): RuntimeLease | undefined {
    const renewedAt = new Date().toISOString();
    const expiresAt = new Date(Date.now() + ttlMs).toISOString();
    const result = this.db
      .prepare(
        `UPDATE runtime_leases SET expires_at = ?, renewed_at = ?
         WHERE resource_type = ? AND resource_id = ? AND owner_id = ? AND expires_at > ?`,
      )
      .run(expiresAt, renewedAt, resourceType, resourceId, ownerId, renewedAt);
    return result.changes
      ? { resourceType, resourceId, ownerId, expiresAt, renewedAt }
      : undefined;
  }

  get(resourceType: string, resourceId: string): RuntimeLease | undefined {
    const row = this.db
      .prepare(
        `SELECT resource_type, resource_id, owner_id, expires_at, renewed_at
         FROM runtime_leases WHERE resource_type = ? AND resource_id = ?`,
      )
      .get(resourceType, resourceId) as
      | {
          resource_type: string;
          resource_id: string;
          owner_id: string;
          expires_at: string;
          renewed_at: string;
        }
      | undefined;
    return row
      ? {
          resourceType: row.resource_type,
          resourceId: row.resource_id,
          ownerId: row.owner_id,
          expiresAt: row.expires_at,
          renewedAt: row.renewed_at,
        }
      : undefined;
  }

  release(resourceType: string, resourceId: string, ownerId: string): boolean {
    return (
      this.db
        .prepare(
          "DELETE FROM runtime_leases WHERE resource_type = ? AND resource_id = ? AND owner_id = ?",
        )
        .run(resourceType, resourceId, ownerId).changes > 0
    );
  }

  close(): void {
    this.connection.close();
  }
}
