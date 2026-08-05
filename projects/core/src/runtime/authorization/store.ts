import { timingSafeEqual } from "node:crypto";
import type { CapabilityGrant } from "../../permissions/contracts";
import {
  resolveSqliteConnection,
  type SqliteConnection,
  type SqliteDatabaseSource,
} from "../../persistence/sqlite/database";
import { migrateAuthorizationDatabase } from "../../persistence/sqlite/migrations";

/** Data contract describing configured api key. */
export interface ConfiguredApiKey {
  principalId: string;
  name: string;
  envVar: string;
  token: string;
}

/** Data contract describing stored api key. */
export interface StoredApiKey {
  principalId: string;
  name: string;
  envVar: string;
  lastUsedAt?: string;
}

/** Storage operations required by authorization services. */
export interface AuthorizationStore {
  principals(): Array<{ principalId: string; grants: CapabilityGrant[] }>;
  grants(principalId: string): CapabilityGrant[];
  setGrants(principalId: string, grants: readonly CapabilityGrant[]): void;
  apiKeyPrincipals(): StoredApiKey[];
  authenticateApiKey(token: string): StoredApiKey | undefined;
}

/** Persists and retrieves SQLite authorization data. */
export class SqliteAuthorizationStore implements AuthorizationStore {
  private readonly db;
  private readonly connection: SqliteConnection;
  private readonly apiKeys: ConfiguredApiKey[];
  private readonly apiKeyUsage = new Map<string, string>();

  constructor(
    source: SqliteDatabaseSource,
    apiKeys: readonly ConfiguredApiKey[],
  ) {
    this.connection = resolveSqliteConnection(source);
    this.db = this.connection.database;
    this.apiKeys = [...apiKeys];
    migrateAuthorizationDatabase(this.db);
  }

  /** Returns principals configured in the SQLite authorization store. */
  principals(): Array<{ principalId: string; grants: CapabilityGrant[] }> {
    const rows = this.db
      .prepare(
        "SELECT principal_id, capability_id, tool, arguments_json FROM principal_grants ORDER BY principal_id, capability_id, tool",
      )
      .all() as unknown as Array<{
      principal_id: string;
      capability_id: string;
      tool: string;
      arguments_json: string | null;
    }>;
    const result = new Map<string, CapabilityGrant[]>();
    for (const row of rows)
      result.set(row.principal_id, [
        ...(result.get(row.principal_id) ?? []),
        {
          capabilityId: row.capability_id,
          tool: row.tool,
          arguments: row.arguments_json
            ? JSON.parse(row.arguments_json)
            : undefined,
        },
      ]);
    return [...result].map(([principalId, grants]) => ({
      principalId,
      grants,
    }));
  }

  /** Returns grants assigned through the SQLite authorization store. */
  grants(principalId: string): CapabilityGrant[] {
    return (
      this.principals().find((item) => item.principalId === principalId)
        ?.grants ?? []
    );
  }

  /** Stores grants in the SQLite authorization store. */
  setGrants(principalId: string, grants: readonly CapabilityGrant[]): void {
    const id = principalId.trim();
    if (!id) throw new Error("Principal id must not be blank");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare("DELETE FROM principal_grants WHERE principal_id = ?")
        .run(id);
      const insert = this.db.prepare(
        "INSERT INTO principal_grants (principal_id, capability_id, tool, arguments_json) VALUES (?, ?, ?, ?)",
      );
      for (const grant of grants)
        insert.run(
          id,
          grant.capabilityId,
          grant.tool,
          grant.arguments === undefined
            ? null
            : JSON.stringify(grant.arguments),
        );
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Performs the api key principals operation for the SQLite authorization store. */
  apiKeyPrincipals(): StoredApiKey[] {
    return this.apiKeys.map((apiKey) => ({
      principalId: apiKey.principalId,
      name: apiKey.name,
      envVar: apiKey.envVar,
      lastUsedAt: this.apiKeyUsage.get(apiKey.principalId),
    }));
  }

  /** Authenticates api key. */
  authenticateApiKey(token: string): StoredApiKey | undefined {
    const supplied = Buffer.from(token);
    const found = this.apiKeys.find((apiKey) => {
      const wanted = Buffer.from(apiKey.token);
      return (
        supplied.length === wanted.length && timingSafeEqual(supplied, wanted)
      );
    });
    if (!found) return undefined;
    const lastUsedAt = new Date().toISOString();
    this.apiKeyUsage.set(found.principalId, lastUsedAt);
    return {
      principalId: found.principalId,
      name: found.name,
      envVar: found.envVar,
      lastUsedAt,
    };
  }

  /** Releases resources owned by the SQLite authorization store. */
  close(): void {
    this.connection.close();
  }
}
