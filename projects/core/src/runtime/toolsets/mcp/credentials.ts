import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { FaimulusError } from "../../../errors";

export interface OAuthState {
  verifier: string;
  clientId: string;
  clientSecret?: string;
  tokenEndpoint: string;
  redirectUri: string;
  resource: string;
}
export interface OAuthRegistration {
  clientId: string;
  clientSecret?: string;
  tokenEndpoint: string;
  authorizationEndpoint: string;
  redirectUri: string;
}
export interface OAuthTokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  clientId: string;
  clientSecret?: string;
  tokenEndpoint: string;
  resource: string;
}

export interface McpOAuthConnectionStatus {
  connected: boolean;
  expiresAt?: string;
}

/** Persists encrypted MCP credentials and consumes OAuth state at most once. */
export class McpCredentialStore {
  private readonly db: DatabaseSync;

  constructor(
    filename: string,
    private readonly key: Buffer,
  ) {
    if (filename !== ":memory:")
      fs.mkdirSync(path.dirname(path.resolve(filename)), { recursive: true });
    this.db = new DatabaseSync(filename);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS mcp_oauth_registrations (
        toolset_name TEXT PRIMARY KEY, encrypted_payload TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mcp_oauth_states (
        state TEXT PRIMARY KEY, toolset_name TEXT NOT NULL, principal_id TEXT NOT NULL,
        encrypted_payload TEXT NOT NULL, expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS mcp_oauth_states_expiry ON mcp_oauth_states(expires_at);
      CREATE TABLE IF NOT EXISTS mcp_oauth_connections (
        toolset_name TEXT NOT NULL, principal_id TEXT NOT NULL, encrypted_payload TEXT NOT NULL,
        expires_at INTEGER, updated_at TEXT NOT NULL,
        PRIMARY KEY (toolset_name, principal_id)
      );
      CREATE TABLE IF NOT EXISTS mcp_bearer_connections (
        toolset_name TEXT NOT NULL, principal_id TEXT NOT NULL,
        encrypted_payload TEXT NOT NULL, updated_at TEXT NOT NULL,
        PRIMARY KEY (toolset_name, principal_id)
      );
    `);
  }

  saveState(
    state: string,
    toolsetName: string,
    principalId: string,
    payload: OAuthState,
    expiresAt: number,
  ): void {
    this.db
      .prepare("DELETE FROM mcp_oauth_states WHERE expires_at <= ?")
      .run(Date.now());
    this.db
      .prepare(
        `INSERT INTO mcp_oauth_states
      (state, toolset_name, principal_id, encrypted_payload, expires_at) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        state,
        toolsetName,
        principalId,
        this.encrypt(`state:${state}`, JSON.stringify(payload)),
        expiresAt,
      );
  }

  takeState(state: string) {
    const row = this.db
      .prepare(
        `DELETE FROM mcp_oauth_states
      WHERE state = ? AND expires_at > ?
      RETURNING toolset_name, principal_id, encrypted_payload`,
      )
      .get(state, Date.now()) as
      | {
          toolset_name: string;
          principal_id: string;
          encrypted_payload: string;
        }
      | undefined;
    if (!row) return undefined;
    return {
      toolsetName: row.toolset_name,
      principalId: row.principal_id,
      // Declined and incomplete callbacks still consume state but need no credentials.
      readPayload: () =>
        JSON.parse(
          this.decrypt(`state:${state}`, row.encrypted_payload),
        ) as OAuthState,
    };
  }

  status(toolsetName: string, principalId: string): McpOAuthConnectionStatus {
    requirePrincipal(principalId);
    const row = this.db
      .prepare(
        `SELECT expires_at FROM mcp_oauth_connections
      WHERE toolset_name = ? AND principal_id = ?`,
      )
      .get(toolsetName, principalId) as
      { expires_at: number | null } | undefined;
    return row
      ? {
          connected: true,
          ...(row.expires_at
            ? { expiresAt: new Date(row.expires_at).toISOString() }
            : {}),
        }
      : { connected: false };
  }

  connection(toolsetName: string, principalId: string) {
    requirePrincipal(principalId);
    const row = this.db
      .prepare(
        `SELECT encrypted_payload FROM mcp_oauth_connections
      WHERE toolset_name = ? AND principal_id = ?`,
      )
      .get(toolsetName, principalId) as
      { encrypted_payload: string } | undefined;
    if (!row) return undefined;
    const aad = `connection:${toolsetName}:${principalId}`;
    return {
      tokens: JSON.parse(
        this.decrypt(aad, row.encrypted_payload),
      ) as OAuthTokens,
      revision: row.encrypted_payload,
    };
  }

  disconnect(
    toolsetName: string,
    principalId: string,
    revision?: string,
  ): void {
    requirePrincipal(principalId);
    this.db
      .prepare(
        `DELETE FROM mcp_oauth_connections WHERE toolset_name = ? AND principal_id = ?
         AND (? IS NULL OR encrypted_payload = ?)`,
      )
      .run(toolsetName, principalId, revision ?? null, revision ?? null);
  }

  registration(toolsetName: string): OAuthRegistration | undefined {
    const cached = this.db
      .prepare(
        "SELECT encrypted_payload FROM mcp_oauth_registrations WHERE toolset_name = ?",
      )
      .get(toolsetName) as { encrypted_payload: string } | undefined;
    if (!cached) return undefined;
    return JSON.parse(
      this.decrypt(`registration:${toolsetName}`, cached.encrypted_payload),
    ) as OAuthRegistration;
  }

  saveRegistration(toolsetName: string, registration: OAuthRegistration): void {
    this.db
      .prepare(
        `INSERT INTO mcp_oauth_registrations (toolset_name, encrypted_payload, updated_at)
      VALUES (?, ?, ?) ON CONFLICT(toolset_name) DO UPDATE SET encrypted_payload = excluded.encrypted_payload, updated_at = excluded.updated_at`,
      )
      .run(
        toolsetName,
        this.encrypt(
          `registration:${toolsetName}`,
          JSON.stringify(registration),
        ),
        new Date().toISOString(),
      );
  }

  /** Stores a user-supplied remote MCP bearer token encrypted at rest. */
  saveBearerToken(
    toolsetName: string,
    principalId: string,
    token: string,
  ): McpOAuthConnectionStatus {
    requirePrincipal(principalId);
    const value = token.trim();
    if (!value || value.length > 8192 || /[\r\n]/.test(value))
      throw new FaimulusError(
        "MCP_BEARER_TOKEN_INVALID",
        "MCP connection token must be a non-empty single-line value of at most 8192 characters.",
        "invalid-input",
      );
    const aad = `bearer:${toolsetName}:${principalId}`;
    const encrypted = this.encrypt(aad, JSON.stringify({ token: value }));
    this.db
      .prepare(
        `INSERT INTO mcp_bearer_connections
          (toolset_name, principal_id, encrypted_payload, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(toolset_name, principal_id) DO UPDATE SET
          encrypted_payload = excluded.encrypted_payload,
          updated_at = excluded.updated_at`,
      )
      .run(toolsetName, principalId, encrypted, new Date().toISOString());
    return { connected: true };
  }

  /** Returns whether a principal has a stored bearer connection. */
  bearerStatus(
    toolsetName: string,
    principalId: string,
  ): McpOAuthConnectionStatus {
    requirePrincipal(principalId);
    const row = this.db
      .prepare(
        `SELECT 1 FROM mcp_bearer_connections
         WHERE toolset_name = ? AND principal_id = ?`,
      )
      .get(toolsetName, principalId);
    return { connected: Boolean(row) };
  }

  /** Loads a principal's bearer token from encrypted storage. */
  bearerToken(toolsetName: string, principalId: string): string | undefined {
    requirePrincipal(principalId);
    const row = this.db
      .prepare(
        `SELECT encrypted_payload FROM mcp_bearer_connections
         WHERE toolset_name = ? AND principal_id = ?`,
      )
      .get(toolsetName, principalId) as
      { encrypted_payload: string } | undefined;
    if (!row) return undefined;
    const aad = `bearer:${toolsetName}:${principalId}`;
    const payload = JSON.parse(this.decrypt(aad, row.encrypted_payload)) as {
      token?: unknown;
    };
    return typeof payload.token === "string" ? payload.token : undefined;
  }

  /** Removes a principal's stored bearer connection. */
  disconnectBearer(toolsetName: string, principalId: string): void {
    requirePrincipal(principalId);
    this.db
      .prepare(
        "DELETE FROM mcp_bearer_connections WHERE toolset_name = ? AND principal_id = ?",
      )
      .run(toolsetName, principalId);
  }

  close(): void {
    this.db.close();
  }

  saveTokens(
    toolsetName: string,
    principalId: string,
    tokens: OAuthTokens,
  ): void {
    const aad = `connection:${toolsetName}:${principalId}`;
    this.db
      .prepare(
        `INSERT INTO mcp_oauth_connections
      (toolset_name, principal_id, encrypted_payload, expires_at, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(toolset_name, principal_id) DO UPDATE SET encrypted_payload = excluded.encrypted_payload,
      expires_at = excluded.expires_at, updated_at = excluded.updated_at`,
      )
      .run(
        toolsetName,
        principalId,
        this.encrypt(aad, JSON.stringify(tokens)),
        tokens.expiresAt ?? null,
        new Date().toISOString(),
      );
  }

  /** Refresh must not resurrect a revoked connection or overwrite a reconnect. */
  replaceTokens(
    toolsetName: string,
    principalId: string,
    tokens: OAuthTokens,
    revision: string,
  ): boolean {
    const encrypted = this.encrypt(
      `connection:${toolsetName}:${principalId}`,
      JSON.stringify(tokens),
    );
    return Boolean(
      this.db
        .prepare(
          `UPDATE mcp_oauth_connections SET encrypted_payload = ?, expires_at = ?, updated_at = ?
       WHERE toolset_name = ? AND principal_id = ? AND encrypted_payload = ?`,
        )
        .run(
          encrypted,
          tokens.expiresAt ?? null,
          new Date().toISOString(),
          toolsetName,
          principalId,
          revision,
        ).changes,
    );
  }

  private encrypt(aad: string, value: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(aad));
    const encrypted = Buffer.concat([
      cipher.update(value, "utf8"),
      cipher.final(),
    ]);
    return [iv, cipher.getAuthTag(), encrypted]
      .map((part) => part.toString("base64"))
      .join(".");
  }

  private decrypt(aad: string, value: string): string {
    const [iv, tag, encrypted] = value.split(".");
    if (!iv || !tag || !encrypted)
      throw new Error("Stored OAuth credential is invalid");
    const decipher = createDecipheriv(
      "aes-256-gcm",
      this.key,
      Buffer.from(iv, "base64"),
    );
    decipher.setAAD(Buffer.from(aad));
    decipher.setAuthTag(Buffer.from(tag, "base64"));
    return Buffer.concat([
      decipher.update(Buffer.from(encrypted, "base64")),
      decipher.final(),
    ]).toString("utf8");
  }
}

export function decodeMcpCredentialKey(value: string): Buffer {
  const key = Buffer.from(value, "base64");
  if (key.byteLength !== 32)
    throw new Error(
      "MCP_OAUTH_ENCRYPTION_KEY must be a base64-encoded 32-byte key",
    );
  return key;
}
export function requirePrincipal(value: string): void {
  if (!value.trim()) throw new Error("A trusted user identity is required");
}
