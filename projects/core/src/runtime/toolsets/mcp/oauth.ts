import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { McpOAuthProvider } from "../../../workspace/toolsets/contracts";

interface OAuthMetadata {
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  issuer?: string;
}
interface ProtectedResourceMetadata {
  authorization_servers?: string[];
}
interface OAuthState {
  verifier: string;
  clientId: string;
  clientSecret?: string;
  tokenEndpoint: string;
  redirectUri: string;
  resource: string;
}
interface OAuthRegistration {
  clientId: string;
  clientSecret?: string;
  tokenEndpoint: string;
  authorizationEndpoint: string;
  redirectUri: string;
}
interface OAuthTokens {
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

/** Stores per-principal OAuth credentials for remote MCP toolsets. */
export class McpOAuthService {
  private readonly db: DatabaseSync;
  private readonly key: Buffer;
  private readonly pendingRefreshes = new Map<
    string,
    Promise<string | undefined>
  >();

  constructor(
    filename: string,
    encryptionKey: string,
    private readonly redirectUri: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {
    this.key = decodeKey(encryptionKey);
    secureRedirectUri(redirectUri);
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
    `);
  }

  async start(
    toolsetName: string,
    endpointUrl: string,
    provider: McpOAuthProvider,
    principalId: string,
  ): Promise<{ authorizationUrl: string; expiresAt: string }> {
    requirePrincipal(principalId);
    const resource = secureUrl(endpointUrl, "MCP endpoint").toString();
    const redirectValue =
      provider.redirectUri ??
      (provider.dynamicClientRegistration ? this.redirectUri : undefined);
    if (!redirectValue)
      throw new Error("OAuth redirect URI is not configured for this toolset");
    const redirectUri = secureRedirectUri(redirectValue).toString();
    const metadata = await this.authorizationMetadata(resource, provider);
    const registration = provider.dynamicClientRegistration
      ? await this.registration(toolsetName, metadata, redirectUri)
      : this.staticClient(provider, metadata, redirectUri);
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const state = randomBytes(32).toString("base64url");
    const expiresAt = Date.now() + 10 * 60_000;
    const payload: OAuthState = {
      verifier,
      clientId: registration.clientId,
      clientSecret: registration.clientSecret,
      tokenEndpoint: registration.tokenEndpoint,
      redirectUri,
      resource,
    };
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
    const authorizationUrl = secureUrl(
      metadata.authorization_endpoint,
      "OAuth authorization endpoint",
    );
    for (const [name, value] of Object.entries(
      provider.authorizationParameters ?? {},
    ))
      authorizationUrl.searchParams.set(name, value);
    if (provider.scopes?.length)
      authorizationUrl.searchParams.set("scope", provider.scopes.join(" "));
    authorizationUrl.searchParams.set("response_type", "code");
    authorizationUrl.searchParams.set("client_id", registration.clientId);
    authorizationUrl.searchParams.set("redirect_uri", redirectUri);
    authorizationUrl.searchParams.set("code_challenge", challenge);
    authorizationUrl.searchParams.set("code_challenge_method", "S256");
    authorizationUrl.searchParams.set("state", state);
    authorizationUrl.searchParams.set("resource", resource);
    return {
      authorizationUrl: authorizationUrl.toString(),
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  async complete(
    state: string,
    code?: string,
    providerError?: string,
  ): Promise<{ toolsetName: string }> {
    const row = this.db
      .prepare(
        `DELETE FROM mcp_oauth_states
      WHERE state = ? AND expires_at > ?
      RETURNING toolset_name, principal_id, encrypted_payload, expires_at`,
      )
      .get(state, Date.now()) as
      | {
          toolset_name: string;
          principal_id: string;
          encrypted_payload: string;
          expires_at: number;
        }
      | undefined;
    if (!row) throw new Error("OAuth state is invalid or expired");
    if (providerError) throw new Error("OAuth authorization was declined");
    if (!code)
      throw new Error("OAuth callback is missing its authorization code");
    const flow = JSON.parse(
      this.decrypt(`state:${state}`, row.encrypted_payload),
    ) as OAuthState;
    const tokens = await this.tokenRequest(flow.tokenEndpoint, {
      grant_type: "authorization_code",
      code,
      redirect_uri: flow.redirectUri ?? this.redirectUri,
      client_id: flow.clientId,
      code_verifier: flow.verifier,
      resource: flow.resource,
      ...(flow.clientSecret ? { client_secret: flow.clientSecret } : {}),
    });
    this.saveTokens(row.toolset_name, row.principal_id, {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresAt: tokenExpiry(tokens.expires_in),
      clientId: flow.clientId,
      clientSecret: flow.clientSecret,
      tokenEndpoint: flow.tokenEndpoint,
      resource: flow.resource,
    });
    return { toolsetName: row.toolset_name };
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

  async accessToken(
    toolsetName: string,
    principalId: string,
  ): Promise<string | undefined> {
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
    const tokens = JSON.parse(
      this.decrypt(aad, row.encrypted_payload),
    ) as OAuthTokens;
    if (!tokens.expiresAt || tokens.expiresAt > Date.now() + 60_000)
      return tokens.accessToken;
    if (!tokens.refreshToken) {
      this.disconnect(toolsetName, principalId);
      return undefined;
    }
    const key = `${toolsetName}\0${principalId}`;
    const pending = this.pendingRefreshes.get(key);
    if (pending) return pending;
    const refresh = this.refreshTokens(
      toolsetName,
      principalId,
      tokens,
    ).finally(() => {
      this.pendingRefreshes.delete(key);
    });
    this.pendingRefreshes.set(key, refresh);
    return refresh;
  }

  disconnect(toolsetName: string, principalId: string): void {
    requirePrincipal(principalId);
    this.db
      .prepare(
        "DELETE FROM mcp_oauth_connections WHERE toolset_name = ? AND principal_id = ?",
      )
      .run(toolsetName, principalId);
  }

  close(): void {
    this.db.close();
  }

  private async refreshTokens(
    toolsetName: string,
    principalId: string,
    tokens: OAuthTokens,
  ): Promise<string | undefined> {
    if (!tokens.refreshToken) {
      this.disconnect(toolsetName, principalId);
      return undefined;
    }
    try {
      const refreshed = await this.tokenRequest(tokens.tokenEndpoint, {
        grant_type: "refresh_token",
        refresh_token: tokens.refreshToken,
        client_id: tokens.clientId,
        resource: tokens.resource,
        ...(tokens.clientSecret ? { client_secret: tokens.clientSecret } : {}),
      });
      tokens.accessToken = refreshed.access_token;
      tokens.refreshToken = refreshed.refresh_token ?? tokens.refreshToken;
      tokens.expiresAt = tokenExpiry(refreshed.expires_in);
      this.saveTokens(toolsetName, principalId, tokens);
      return tokens.accessToken;
    } catch {
      this.disconnect(toolsetName, principalId);
      return undefined;
    }
  }

  private async authorizationMetadata(
    resource: string,
    provider: McpOAuthProvider,
  ): Promise<OAuthMetadata> {
    if (provider.authorizationEndpoint && provider.tokenEndpoint)
      return {
        authorization_endpoint: secureUrl(
          provider.authorizationEndpoint,
          "OAuth authorization endpoint",
        ).toString(),
        token_endpoint: secureUrl(
          provider.tokenEndpoint,
          "OAuth token endpoint",
        ).toString(),
      };
    const endpoint = new URL(resource);
    const suffix = endpoint.pathname === "/" ? "" : endpoint.pathname;
    let protectedResource: ProtectedResourceMetadata | undefined;
    for (const url of [
      new URL(
        `/.well-known/oauth-protected-resource${suffix}`,
        endpoint.origin,
      ),
      new URL("/.well-known/oauth-protected-resource", endpoint.origin),
    ]) {
      try {
        protectedResource = await this.jsonRequest(url.toString());
        break;
      } catch {
        /* try fallback */
      }
    }
    const issuer = protectedResource?.authorization_servers?.[0];
    if (!issuer)
      throw new Error("MCP OAuth authorization metadata is unavailable");
    const issuerUrl = secureUrl(issuer, "OAuth issuer");
    const metadataUrls = [
      new URL(
        `/.well-known/oauth-authorization-server${issuerUrl.pathname === "/" ? "" : issuerUrl.pathname}`,
        issuerUrl.origin,
      ),
      new URL(
        `${issuerUrl.pathname === "/" ? "" : issuerUrl.pathname}/.well-known/openid-configuration`,
        issuerUrl.origin,
      ),
    ];
    for (const url of metadataUrls) {
      try {
        const metadata = await this.jsonRequest<OAuthMetadata>(url.toString());
        if (metadata.authorization_endpoint && metadata.token_endpoint)
          return {
            ...metadata,
            authorization_endpoint: secureUrl(
              metadata.authorization_endpoint,
              "OAuth authorization endpoint",
            ).toString(),
            token_endpoint: secureUrl(
              metadata.token_endpoint,
              "OAuth token endpoint",
            ).toString(),
            ...(metadata.registration_endpoint
              ? {
                  registration_endpoint: secureUrl(
                    metadata.registration_endpoint,
                    "OAuth registration endpoint",
                  ).toString(),
                }
              : {}),
          };
      } catch {
        /* try fallback */
      }
    }
    throw new Error("OAuth authorization server metadata is unavailable");
  }

  private staticClient(
    provider: McpOAuthProvider,
    metadata: OAuthMetadata,
    redirectUri: string,
  ): OAuthRegistration {
    const clientId = provider.clientId?.trim();
    if (!clientId)
      throw new Error("OAuth client ID is not configured for this toolset");
    return {
      clientId,
      clientSecret: provider.clientSecret?.trim() || undefined,
      tokenEndpoint: metadata.token_endpoint,
      authorizationEndpoint: metadata.authorization_endpoint,
      redirectUri,
    };
  }

  private async registration(
    toolsetName: string,
    metadata: OAuthMetadata,
    redirectUri: string,
  ): Promise<OAuthRegistration> {
    const cached = this.db
      .prepare(
        "SELECT encrypted_payload FROM mcp_oauth_registrations WHERE toolset_name = ?",
      )
      .get(toolsetName) as { encrypted_payload: string } | undefined;
    if (cached) {
      const registration = JSON.parse(
        this.decrypt(`registration:${toolsetName}`, cached.encrypted_payload),
      ) as OAuthRegistration;
      if (
        registration.tokenEndpoint === metadata.token_endpoint &&
        registration.authorizationEndpoint === metadata.authorization_endpoint &&
        registration.redirectUri === redirectUri
      )
        return registration;
    }
    if (!metadata.registration_endpoint)
      throw new Error(
        "The MCP authorization server does not support registration",
      );
    const registrationEndpoint = secureUrl(
      metadata.registration_endpoint,
      "OAuth registration endpoint",
    );
    const response = await this.fetcher(registrationEndpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        redirect_uris: [redirectUri],
        client_name: `Faimulus ${toolsetName} MCP`,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok)
      throw new Error(`OAuth client registration failed (${response.status})`);
    const result = (await response.json()) as Record<string, unknown>;
    if (typeof result.client_id !== "string" || !result.client_id)
      throw new Error("OAuth registration response is missing client_id");
    const registration: OAuthRegistration = {
      clientId: result.client_id,
      clientSecret:
        typeof result.client_secret === "string"
          ? result.client_secret
          : undefined,
      tokenEndpoint: secureUrl(
        metadata.token_endpoint,
        "OAuth token endpoint",
      ).toString(),
      authorizationEndpoint: secureUrl(
        metadata.authorization_endpoint,
        "OAuth authorization endpoint",
      ).toString(),
      redirectUri,
    };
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
    return registration;
  }

  private async tokenRequest(
    endpoint: string,
    body: Record<string, string>,
  ): Promise<{
    access_token: string;
    refresh_token?: string;
    expires_in?: number;
  }> {
    const response = await this.fetcher(
      secureUrl(endpoint, "OAuth token endpoint"),
      {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: new URLSearchParams(body),
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!response.ok)
      throw new Error(`OAuth token request failed (${response.status})`);
    const tokens = (await response.json()) as Record<string, unknown>;
    if (typeof tokens.access_token !== "string" || !tokens.access_token)
      throw new Error("OAuth token response is missing access_token");
    return {
      access_token: tokens.access_token,
      refresh_token:
        typeof tokens.refresh_token === "string"
          ? tokens.refresh_token
          : undefined,
      expires_in:
        typeof tokens.expires_in === "number" ? tokens.expires_in : undefined,
    };
  }

  private async jsonRequest<T = ProtectedResourceMetadata>(
    url: string,
  ): Promise<T> {
    const response = await this.fetcher(
      secureUrl(url, "OAuth metadata endpoint"),
      {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!response.ok)
      throw new Error(`OAuth discovery failed (${response.status})`);
    return (await response.json()) as T;
  }

  private saveTokens(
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

function decodeKey(value: string): Buffer {
  const key = Buffer.from(value, "base64");
  if (key.byteLength !== 32)
    throw new Error(
      "MCP_OAUTH_ENCRYPTION_KEY must be a base64-encoded 32-byte key",
    );
  return key;
}
function requirePrincipal(value: string): void {
  if (!value.trim()) throw new Error("A trusted user identity is required");
}
function tokenExpiry(seconds?: number): number | undefined {
  return seconds === undefined ? undefined : Date.now() + seconds * 1000;
}

function secureUrl(value: string, label: string): URL {
  const url = new URL(value);
  const loopback = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(
    url.hostname,
  );
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
    throw new Error(`${label} must use HTTPS, except on loopback`);
  return url;
}

function secureRedirectUri(value: string): URL {
  const url = secureUrl(value, "OAuth redirect URI");
  if (url.username || url.password || url.hash)
    throw new Error(
      "OAuth redirect URI cannot include credentials or a fragment",
    );
  return url;
}
