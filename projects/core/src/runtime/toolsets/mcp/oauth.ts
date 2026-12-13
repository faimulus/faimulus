import { createHash, randomBytes } from "node:crypto";
import {
  McpCredentialStore,
  decodeMcpCredentialKey,
  requirePrincipal,
  type McpOAuthConnectionStatus,
  type OAuthState,
  type OAuthRegistration,
  type OAuthTokens,
} from "./credentials";
export type { McpOAuthConnectionStatus } from "./credentials";
import type { McpOAuthProvider } from "../../../workspace/toolsets/contracts";
import { silentRuntimeLogger, type RuntimeLogger } from "../../logging";

interface OAuthDiagnosticContext {
  requestId?: string;
}

interface OAuthMetadata {
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  issuer?: string;
}
interface ProtectedResourceMetadata {
  authorization_servers?: string[];
}
/** Manages OAuth connections and exposes per-principal MCP credentials. */
export class McpOAuthService {
  private readonly credentials: McpCredentialStore;
  private readonly pendingRefreshes = new Map<
    string,
    Promise<string | undefined>
  >();

  constructor(
    filename: string,
    encryptionKey: string,
    private readonly redirectUri: string | undefined,
    private readonly fetcher: typeof fetch = fetch,
    private readonly logger: RuntimeLogger = silentRuntimeLogger,
  ) {
    const key = decodeMcpCredentialKey(encryptionKey);
    if (redirectUri) secureRedirectUri(redirectUri);
    this.credentials = new McpCredentialStore(filename, key);
  }

  async start(
    toolsetName: string,
    endpointUrl: string,
    provider: McpOAuthProvider,
    principalId: string,
    context: OAuthDiagnosticContext = {},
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
    this.logger.info(
      {
        event: "mcp_oauth_connection_started",
        toolsetName: safeLogValue(toolsetName),
        requestId: safeLogValue(context.requestId),
        authorizationHost: endpointHost(metadata.authorization_endpoint),
        tokenEndpointHost: endpointHost(registration.tokenEndpoint),
        clientIdPresent: Boolean(registration.clientId),
        clientSecretPresent: Boolean(registration.clientSecret),
        clientIdMasked: maskCredential(registration.clientId),
        clientSecretMasked: maskCredential(registration.clientSecret),
        dynamicClientRegistration: provider.dynamicClientRegistration,
      },
      "MCP OAuth connection started",
    );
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
    this.credentials.saveState(
      state,
      toolsetName,
      principalId,
      payload,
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
    context: OAuthDiagnosticContext = {},
  ): Promise<{ toolsetName: string }> {
    const connection = this.credentials.takeState(state);
    if (!connection) throw new Error("OAuth state is invalid or expired");
    if (providerError) throw new Error("OAuth authorization was declined");
    if (!code)
      throw new Error("OAuth callback is missing its authorization code");
    this.logger.info(
      {
        event: "mcp_oauth_callback_received",
        toolsetName: safeLogValue(connection.toolsetName),
        requestId: safeLogValue(context.requestId),
        codePresent: Boolean(code),
        providerErrorPresent: Boolean(providerError),
      },
      "MCP OAuth callback received",
    );
    const flow = connection.readPayload();
    const tokens = await this.tokenRequest(
      flow.tokenEndpoint,
      {
        grant_type: "authorization_code",
        code,
        redirect_uri: flow.redirectUri ?? this.redirectUri,
        client_id: flow.clientId,
        code_verifier: flow.verifier,
        resource: flow.resource,
        ...(flow.clientSecret ? { client_secret: flow.clientSecret } : {}),
      },
      {
        toolsetName: connection.toolsetName,
        requestId: context.requestId,
        state,
      },
    );
    this.credentials.saveTokens(
      connection.toolsetName,
      connection.principalId,
      {
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token,
        expiresAt: tokenExpiry(tokens.expires_in),
        clientId: flow.clientId,
        clientSecret: flow.clientSecret,
        tokenEndpoint: flow.tokenEndpoint,
        resource: flow.resource,
      },
    );
    return { toolsetName: connection.toolsetName };
  }

  status(toolsetName: string, principalId: string): McpOAuthConnectionStatus {
    return this.credentials.status(toolsetName, principalId);
  }

  async accessToken(
    toolsetName: string,
    principalId: string,
    context: OAuthDiagnosticContext = {},
  ): Promise<string | undefined> {
    const connection = this.credentials.connection(toolsetName, principalId);
    if (!connection) return undefined;
    const { tokens, revision } = connection;
    if (!tokens.expiresAt || tokens.expiresAt > Date.now() + 60_000)
      return tokens.accessToken;
    if (!tokens.refreshToken) {
      this.credentials.disconnect(toolsetName, principalId, revision);
      return undefined;
    }
    const key = `${toolsetName}\0${principalId}`;
    const pending = this.pendingRefreshes.get(key);
    if (pending) return pending;
    const refresh = this.refreshTokens(
      toolsetName,
      principalId,
      tokens,
      revision,
      context,
    ).finally(() => {
      this.pendingRefreshes.delete(key);
    });
    this.pendingRefreshes.set(key, refresh);
    return refresh;
  }

  disconnect(toolsetName: string, principalId: string): void {
    this.credentials.disconnect(toolsetName, principalId);
  }

  /** Checks that an asynchronously obtained token still belongs to the current connection. */
  isCurrentAccessToken(
    toolsetName: string,
    principalId: string,
    token: string,
  ): boolean {
    const current = this.credentials.connection(
      toolsetName,
      principalId,
    )?.tokens;
    return (
      current?.accessToken === token &&
      (!current.expiresAt || current.expiresAt > Date.now())
    );
  }

  saveBearerToken(
    toolsetName: string,
    principalId: string,
    token: string,
  ): McpOAuthConnectionStatus {
    return this.credentials.saveBearerToken(toolsetName, principalId, token);
  }

  bearerStatus(
    toolsetName: string,
    principalId: string,
  ): McpOAuthConnectionStatus {
    return this.credentials.bearerStatus(toolsetName, principalId);
  }

  bearerToken(toolsetName: string, principalId: string): string | undefined {
    return this.credentials.bearerToken(toolsetName, principalId);
  }

  disconnectBearer(toolsetName: string, principalId: string): void {
    this.credentials.disconnectBearer(toolsetName, principalId);
  }

  close(): void {
    this.credentials.close();
  }

  private async refreshTokens(
    toolsetName: string,
    principalId: string,
    tokens: OAuthTokens,
    previousPayload: string,
    context: OAuthDiagnosticContext,
  ): Promise<string | undefined> {
    if (!tokens.refreshToken) {
      return undefined;
    }
    try {
      const refreshed = await this.tokenRequest(
        tokens.tokenEndpoint,
        {
          grant_type: "refresh_token",
          refresh_token: tokens.refreshToken,
          client_id: tokens.clientId,
          resource: tokens.resource,
          ...(tokens.clientSecret
            ? { client_secret: tokens.clientSecret }
            : {}),
        },
        { toolsetName, requestId: context.requestId },
      );
      tokens.accessToken = refreshed.access_token;
      tokens.refreshToken = refreshed.refresh_token ?? tokens.refreshToken;
      tokens.expiresAt = tokenExpiry(refreshed.expires_in);
      return this.credentials.replaceTokens(
        toolsetName,
        principalId,
        tokens,
        previousPayload,
      )
        ? tokens.accessToken
        : undefined;
    } catch (error) {
      this.logger.warn(
        {
          event: "mcp_oauth_refresh_failed_disconnecting",
          toolsetName: safeLogValue(toolsetName),
          requestId: safeLogValue(context.requestId),
          tokenEndpointHost: endpointHost(tokens.tokenEndpoint),
          clientIdMasked: maskCredential(tokens.clientId),
          clientSecretMasked: maskCredential(tokens.clientSecret),
          failureType: error instanceof Error ? error.name : "unknown",
        },
        "OAuth token refresh failed; disconnecting connection",
      );
      this.credentials.disconnect(toolsetName, principalId, previousPayload);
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
    const cached = this.credentials.registration(toolsetName);
    if (cached) {
      if (
        cached.tokenEndpoint === metadata.token_endpoint &&
        cached.authorizationEndpoint === metadata.authorization_endpoint &&
        cached.redirectUri === redirectUri
      )
        return cached;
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
    this.credentials.saveRegistration(toolsetName, registration);
    return registration;
  }

  private async tokenRequest(
    endpoint: string,
    body: Record<string, string>,
    context: { toolsetName: string; requestId?: string; state?: string },
  ): Promise<{
    access_token: string;
    refresh_token?: string;
    expires_in?: number;
  }> {
    const tokenEndpoint = secureUrl(endpoint, "OAuth token endpoint");
    const grantType =
      body.grant_type === "authorization_code" ||
      body.grant_type === "refresh_token"
        ? body.grant_type
        : "unknown";
    let response: Response;
    try {
      response = await this.fetcher(tokenEndpoint, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: new URLSearchParams(body),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (error) {
      this.logger.warn(
        {
          event: "mcp_oauth_token_request_failed",
          toolsetName: safeLogValue(context.toolsetName),
          requestId: safeLogValue(context.requestId),
          grantType,
          tokenEndpointHost: tokenEndpoint.host,
          clientIdMasked: maskCredential(body.client_id),
          clientSecretMasked: maskCredential(body.client_secret),
          failureType: error instanceof Error ? error.name : "unknown",
        },
        "OAuth token request failed before receiving a response",
      );
      throw new Error("OAuth token request failed before receiving a response");
    }
    const contentType = response.headers.get("content-type") ?? "-";
    if (!response.ok) {
      let payload: Record<string, unknown> | undefined;
      if (grantType !== "refresh_token" && isJsonContentType(contentType)) {
        try {
          const parsed: unknown = await response.json();
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
            payload = parsed as Record<string, unknown>;
        } catch {
          /* Log status and content type when the provider body is malformed. */
        }
      } else {
        await response.body?.cancel().catch(() => undefined);
      }
      this.logger.warn(
        {
          event: "mcp_oauth_token_request_failed",
          toolsetName: safeLogValue(context.toolsetName),
          requestId: safeLogValue(context.requestId),
          grantType,
          tokenEndpointHost: tokenEndpoint.host,
          clientIdMasked: maskCredential(body.client_id),
          clientSecretMasked: maskCredential(body.client_secret),
          status: response.status,
          contentType: safeLogValue(contentType),
          ...(grantType !== "refresh_token" && {
            providerError: safeProviderCode(payload?.error),
            providerErrorDescription: safeProviderDescription(
              payload?.error_description,
              body,
              context.state,
            ),
          }),
        },
        "OAuth token request failed",
      );
      throw new Error("OAuth token request failed (" + response.status + ")");
    }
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
}

function safeLogValue(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return value.replace(/[\u0000-\u001f\u007f]/g, "?").slice(0, 256);
}

function maskCredential(value: string | undefined): string {
  const credential = value?.trim() ?? "";
  if (!credential) return "[not configured]";
  const sanitized = safeLogValue(credential) ?? "";
  if (sanitized.length <= 8)
    return "*".repeat(sanitized.length) + " (len=" + sanitized.length + ")";
  return (
    sanitized.slice(0, 4) +
    "..." +
    sanitized.slice(-4) +
    " (len=" +
    sanitized.length +
    ")"
  );
}

function endpointHost(value: string): string {
  try {
    return new URL(value).host;
  } catch {
    return "unknown";
  }
}

function isJsonContentType(value: string): boolean {
  const mediaType = value.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return mediaType === "application/json" || mediaType.endsWith("+json");
}

function safeProviderCode(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const code = value.trim();
  return /^[A-Za-z][A-Za-z0-9_.-]{0,99}$/.test(code) ? code : undefined;
}

function safeProviderDescription(
  value: unknown,
  requestBody: Record<string, string>,
  callbackState?: string,
): string | undefined {
  if (typeof value !== "string") return undefined;
  let description = value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  for (const [name, secret] of Object.entries(requestBody)) {
    if (
      !secret ||
      ![
        "client_id",
        "client_secret",
        "code",
        "code_verifier",
        "refresh_token",
        "access_token",
        "id_token",
      ].includes(name)
    )
      continue;
    const encoded = new URLSearchParams({ value: secret })
      .toString()
      .slice("value=".length);
    description = description.split(secret).join("[REDACTED]");
    if (encoded !== secret)
      description = description.split(encoded).join("[REDACTED]");
  }
  if (callbackState) {
    const encodedState = new URLSearchParams({ value: callbackState })
      .toString()
      .slice("value=".length);
    description = description.split(callbackState).join("[REDACTED]");
    if (encodedState !== callbackState)
      description = description.split(encodedState).join("[REDACTED]");
  }
  return description.slice(0, 256);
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
