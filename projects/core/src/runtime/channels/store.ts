import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type {
  JsonObject,
  JsonValue,
  ScopedChannelSecretStore,
  ScopedChannelStore,
} from "@faimulus/driver-sdk";
import {
  resolveSqliteConnection,
  type SqliteConnection,
  type SqliteDatabaseSource,
} from "../../persistence/sqlite/database";
import { migrateChannelDatabase } from "../../persistence/sqlite/migrations";
import { FaimulusError } from "../../errors";
import {
  SharedPermissionsStore,
  type SharedPermission,
} from "./shared-permissions-store";

export interface ChannelPermissionProfile {
  permissionIds: string[] | null;
  sharedPermissionIds: string[];
  sharedPermissions: SharedPermission[];
  allowWithoutConsent: string[];
}
import { ChannelAccountLinkStore } from "./account-links";

/** Persisted representation of channel instance. */
export interface ChannelInstanceRecord {
  id: string;
  type: string;
  enabled: boolean;
  config: JsonObject;
  createdAt: string;
  updatedAt: string;
}

/** Storage operations required by the channel runtime. */
export interface ChannelStore {
  readonly accountLinks?: ChannelAccountLinkStore;
  instances(): ChannelInstanceRecord[];
  instance(id: string): ChannelInstanceRecord | undefined;
  createInstance(values: {
    id: string;
    type: string;
    enabled: boolean;
    config: JsonObject;
  }): ChannelInstanceRecord;
  updateInstance(
    id: string,
    values: { enabled: boolean; config: JsonObject },
  ): ChannelInstanceRecord | undefined;
  deleteInstance(id: string): boolean;
  readonly sharedPermissions: SharedPermissionsStore;
  permissionSelections(
    instanceId: string,
    workflowId: string,
  ): ChannelPermissionProfile;
  permissionProfile(
    instanceId: string,
    workflowId: string,
  ): string[] | undefined;
  setPermissionProfile(
    instanceId: string,
    workflowId: string,
    permissionIds: readonly string[] | null,
    sharedPermissionIds?: readonly string[],
    allowWithoutConsent?: readonly string[],
  ): void;
  deletePermissionProfile(
    instanceId: string,
    workflowId: string,
    allowProtectedReset?: boolean,
  ): void;
  scopedStore(instanceId: string): ScopedChannelStore;
  scopedSecrets(instanceId: string): ScopedChannelSecretStore;
  hasCompletion(instanceId: string, runId: string): boolean;
  recordCompletion(instanceId: string, runId: string): void;
  hasEvent(instanceId: string, eventId: string): boolean;
  recordEvent(instanceId: string, eventId: string): void;
  outboundReceipt<T>(instanceId: string, requestId: string): T | undefined;
  recordOutboundReceipt(
    instanceId: string,
    requestId: string,
    receipt: JsonValue,
  ): void;
}

interface InstanceRow {
  id: string;
  driver_type: string;
  enabled: number;
  config_json: string;
  created_at: string;
  updated_at: string;
}

/** Persists and retrieves SQLite channel data. */
export class SqliteChannelStore implements ChannelStore {
  readonly accountLinks: ChannelAccountLinkStore;
  private readonly db;
  private readonly connection: SqliteConnection;
  private readonly key: Buffer;
  readonly sharedPermissions: SharedPermissionsStore;

  constructor(source: SqliteDatabaseSource, encryptionKey: string) {
    this.key = decodeEncryptionKey(encryptionKey);
    this.connection = resolveSqliteConnection(source);
    this.db = this.connection.database;
    migrateChannelDatabase(this.db);
    this.sharedPermissions = new SharedPermissionsStore(this.db);
    this.accountLinks = new ChannelAccountLinkStore(this.db, this.key);
  }

  /** Returns channel instances visible to the SQLite channel store. */
  instances(): ChannelInstanceRecord[] {
    return (
      this.db
        .prepare("SELECT * FROM channel_instances ORDER BY id")
        .all() as unknown as InstanceRow[]
    ).map(fromRow);
  }

  /** Performs the instance operation for the SQLite channel store. */
  instance(id: string): ChannelInstanceRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM channel_instances WHERE id = ?")
      .get(id) as unknown as InstanceRow | undefined;
    return row && fromRow(row);
  }

  /** Creates instance through the SQLite channel store. */
  createInstance(values: {
    id: string;
    type: string;
    enabled: boolean;
    config: JsonObject;
  }): ChannelInstanceRecord {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO channel_instances
         (id, driver_type, enabled, config_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        values.id,
        values.type,
        values.enabled ? 1 : 0,
        JSON.stringify(values.config),
        now,
        now,
      );
    return this.instance(values.id)!;
  }

  /** Updates instance through the SQLite channel store. */
  updateInstance(
    id: string,
    values: { enabled: boolean; config: JsonObject },
  ): ChannelInstanceRecord | undefined {
    this.db
      .prepare(
        `UPDATE channel_instances SET enabled = ?, config_json = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        values.enabled ? 1 : 0,
        JSON.stringify(values.config),
        new Date().toISOString(),
        id,
      );
    return this.instance(id);
  }

  /** Deletes instance from the SQLite channel store. */
  deleteInstance(id: string): boolean {
    return !!this.db
      .prepare("DELETE FROM channel_instances WHERE id = ?")
      .run(id).changes;
  }

  permissionProfile(
    instanceId: string,
    workflowId: string,
  ): string[] | undefined {
    const row = this.db
      .prepare(
        `SELECT permission_ids_json FROM channel_permission_profiles
         WHERE instance_id = ? AND workflow_id = ?`,
      )
      .get(instanceId, workflowId) as
      { permission_ids_json: string } | undefined;
    return row ? (JSON.parse(row.permission_ids_json) as string[]) : undefined;
  }

  setPermissionProfile(
    instanceId: string,
    workflowId: string,
    permissionIds: readonly string[] | null,
    sharedPermissionIds?: readonly string[],
    allowWithoutConsent?: readonly string[],
  ): void {
    if (
      allowWithoutConsent?.some(
        (tool) => tool.trim() !== tool || !/^[^/*]+\/[^/*]+$/.test(tool),
      )
    )
      throw new FaimulusError(
        "INVALID_CHANNEL_CONSENT_TOOL",
        "Tool consent rules require exact, fully qualified tool names.",
        "invalid-input",
      );
    this.profileTransaction("BEGIN IMMEDIATE", () => {
      if (sharedPermissionIds !== undefined)
        this.sharedPermissions.select(
          instanceId,
          workflowId,
          sharedPermissionIds,
        );
      if (allowWithoutConsent?.length) {
        this.db
          .prepare(
            `INSERT INTO channel_tool_consent_profiles
               (instance_id, workflow_id, allow_without_consent_json)
             VALUES (?, ?, ?)
             ON CONFLICT(instance_id, workflow_id) DO UPDATE SET
               allow_without_consent_json = excluded.allow_without_consent_json`,
          )
          .run(
            instanceId,
            workflowId,
            JSON.stringify([...new Set(allowWithoutConsent)]),
          );
      } else if (allowWithoutConsent !== undefined) {
        this.clearConsentSelection(instanceId, workflowId);
      }
      if (permissionIds === null) {
        this.clearManifestSelection(instanceId, workflowId);
      } else {
        this.db
          .prepare(
            `INSERT INTO channel_permission_profiles (instance_id, workflow_id, permission_ids_json)
             VALUES (?, ?, ?)
             ON CONFLICT(instance_id, workflow_id) DO UPDATE SET
               permission_ids_json = excluded.permission_ids_json`,
          )
          .run(instanceId, workflowId, JSON.stringify(permissionIds));
      }
    });
  }

  permissionSelections(
    instanceId: string,
    workflowId: string,
  ): ChannelPermissionProfile {
    return this.profileTransaction("BEGIN", () => {
      const shared = this.sharedPermissions.forProfile(instanceId, workflowId);
      const consent = this.db
        .prepare(
          `SELECT allow_without_consent_json FROM channel_tool_consent_profiles
           WHERE instance_id = ? AND workflow_id = ?`,
        )
        .get(instanceId, workflowId) as
        { allow_without_consent_json: string } | undefined;
      return {
        permissionIds: this.permissionProfile(instanceId, workflowId) ?? null,
        sharedPermissionIds: shared
          .filter(({ selected }) => selected)
          .map(({ permission }) => permission.id),
        sharedPermissions: shared.map(({ permission }) => permission),
        allowWithoutConsent: consent
          ? (JSON.parse(consent.allow_without_consent_json) as string[])
          : [],
      };
    });
  }

  deletePermissionProfile(
    instanceId: string,
    workflowId: string,
    allowProtectedReset = true,
  ): void {
    this.profileTransaction("BEGIN IMMEDIATE", () => {
      const clearedShared = this.sharedPermissions.clear(
        instanceId,
        workflowId,
      );
      const clearedConsent = this.clearConsentSelection(instanceId, workflowId);
      if (!allowProtectedReset && (clearedShared || clearedConsent))
        throw new FaimulusError(
          "CHANNEL_PERMISSION_ADMIN_REQUIRED",
          "An administrator key is required to reset shared selections or tool consent rules.",
          "forbidden",
        );
      this.clearManifestSelection(instanceId, workflowId);
    });
  }

  private clearConsentSelection(
    instanceId: string,
    workflowId: string,
  ): boolean {
    return !!this.db
      .prepare(
        `DELETE FROM channel_tool_consent_profiles
         WHERE instance_id = ? AND workflow_id = ?`,
      )
      .run(instanceId, workflowId).changes;
  }

  private profileTransaction<T>(
    begin: "BEGIN" | "BEGIN IMMEDIATE",
    operation: () => T,
  ): T {
    this.db.exec(begin);
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private clearManifestSelection(instanceId: string, workflowId: string): void {
    this.db
      .prepare(
        `DELETE FROM channel_permission_profiles
         WHERE instance_id = ? AND workflow_id = ?`,
      )
      .run(instanceId, workflowId);
  }

  /** Performs the scoped store operation for the SQLite channel store. */
  scopedStore(instanceId: string): ScopedChannelStore {
    return {
      get: async <T extends JsonValue = JsonValue>(key: string) => {
        const row = this.db
          .prepare(
            "SELECT value_json FROM channel_values WHERE instance_id = ? AND key = ?",
          )
          .get(instanceId, key) as { value_json: string } | undefined;
        return row ? (JSON.parse(row.value_json) as T) : undefined;
      },
      set: async (key, value) => {
        this.db
          .prepare(
            `INSERT INTO channel_values (instance_id, key, value_json, updated_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(instance_id, key) DO UPDATE SET
               value_json = excluded.value_json, updated_at = excluded.updated_at`,
          )
          .run(
            instanceId,
            key,
            JSON.stringify(value),
            new Date().toISOString(),
          );
      },
      delete: async (key) => {
        this.db
          .prepare(
            "DELETE FROM channel_values WHERE instance_id = ? AND key = ?",
          )
          .run(instanceId, key);
      },
      list: async (prefix = "") =>
        (
          this.db
            .prepare(
              "SELECT key FROM channel_values WHERE instance_id = ? AND key LIKE ? ORDER BY key",
            )
            .all(instanceId, `${escapeLike(prefix)}%`) as Array<{ key: string }>
        ).map(({ key }) => key),
    };
  }

  /** Performs the scoped secrets operation for the SQLite channel store. */
  scopedSecrets(instanceId: string): ScopedChannelSecretStore {
    return {
      get: async (key) => {
        const row = this.db
          .prepare(
            "SELECT encrypted_value FROM channel_secrets WHERE instance_id = ? AND key = ?",
          )
          .get(instanceId, key) as { encrypted_value: string } | undefined;
        return row && this.decrypt(instanceId, key, row.encrypted_value);
      },
      set: async (key, value) => {
        this.db
          .prepare(
            `INSERT INTO channel_secrets (instance_id, key, encrypted_value, updated_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(instance_id, key) DO UPDATE SET
               encrypted_value = excluded.encrypted_value,
               updated_at = excluded.updated_at`,
          )
          .run(
            instanceId,
            key,
            this.encrypt(instanceId, key, value),
            new Date().toISOString(),
          );
      },
      delete: async (key) => {
        this.db
          .prepare(
            "DELETE FROM channel_secrets WHERE instance_id = ? AND key = ?",
          )
          .run(instanceId, key);
      },
      list: async (prefix = "") =>
        (
          this.db
            .prepare(
              "SELECT key FROM channel_secrets WHERE instance_id = ? AND key LIKE ? ORDER BY key",
            )
            .all(instanceId, `${escapeLike(prefix)}%`) as Array<{ key: string }>
        ).map(({ key }) => key),
    };
  }

  /** Returns whether the SQLite channel store contains completion. */
  hasCompletion(instanceId: string, runId: string): boolean {
    return !!this.db
      .prepare(
        "SELECT 1 FROM channel_completions WHERE instance_id = ? AND run_id = ?",
      )
      .get(instanceId, runId);
  }

  /** Records completion through the SQLite channel store. */
  recordCompletion(instanceId: string, runId: string): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO channel_completions
         (instance_id, run_id, completed_at) VALUES (?, ?, ?)`,
      )
      .run(instanceId, runId, new Date().toISOString());
  }

  /** Returns whether the SQLite channel store contains event. */
  hasEvent(instanceId: string, eventId: string): boolean {
    return !!this.db
      .prepare(
        "SELECT 1 FROM channel_events WHERE instance_id = ? AND event_id = ?",
      )
      .get(instanceId, eventId);
  }

  /** Records event through the SQLite channel store. */
  recordEvent(instanceId: string, eventId: string): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO channel_events
        (instance_id, event_id, handled_at) VALUES (?, ?, ?)`,
      )
      .run(instanceId, eventId, new Date().toISOString());
  }

  /** Performs the outbound receipt operation for the SQLite channel store. */
  outboundReceipt<T>(instanceId: string, requestId: string): T | undefined {
    const row = this.db
      .prepare(
        "SELECT receipt_json FROM channel_outbound_requests WHERE instance_id = ? AND request_id = ?",
      )
      .get(instanceId, requestId) as { receipt_json: string } | undefined;
    return row ? (JSON.parse(row.receipt_json) as T) : undefined;
  }

  /** Records outbound receipt through the SQLite channel store. */
  recordOutboundReceipt(
    instanceId: string,
    requestId: string,
    receipt: JsonValue,
  ): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO channel_outbound_requests
        (instance_id, request_id, receipt_json, created_at) VALUES (?, ?, ?, ?)`,
      )
      .run(
        instanceId,
        requestId,
        JSON.stringify(receipt),
        new Date().toISOString(),
      );
  }

  /** Releases resources owned by the SQLite channel store. */
  close(): void {
    this.connection.close();
  }

  private encrypt(instanceId: string, key: string, value: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(`${instanceId}:${key}`));
    const encrypted = Buffer.concat([
      cipher.update(value, "utf8"),
      cipher.final(),
    ]);
    return [iv, cipher.getAuthTag(), encrypted]
      .map((item) => item.toString("base64"))
      .join(".");
  }

  private decrypt(instanceId: string, key: string, value: string): string {
    const [iv, tag, encrypted] = value.split(".");
    if (!iv || !tag || !encrypted)
      throw new Error("Stored channel secret is invalid");
    const decipher = createDecipheriv(
      "aes-256-gcm",
      this.key,
      Buffer.from(iv, "base64"),
    );
    decipher.setAAD(Buffer.from(`${instanceId}:${key}`));
    decipher.setAuthTag(Buffer.from(tag, "base64"));
    return Buffer.concat([
      decipher.update(Buffer.from(encrypted, "base64")),
      decipher.final(),
    ]).toString("utf8");
  }
}

function decodeEncryptionKey(value: string): Buffer {
  const key = Buffer.from(value, "base64");
  if (key.byteLength !== 32)
    throw new Error("CHANNEL_SECRET_KEY must be a base64-encoded 32-byte key");
  return key;
}

function fromRow(row: InstanceRow): ChannelInstanceRecord {
  return {
    id: row.id,
    type: row.driver_type,
    enabled: !!row.enabled,
    config: JSON.parse(row.config_json) as JsonObject,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function escapeLike(value: string): string {
  return value.replaceAll("%", "\\%").replaceAll("_", "\\_");
}
