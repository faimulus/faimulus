import { afterEach, describe, expect, it, vi } from "vitest";
import { McpOAuthService } from "../src/runtime/toolsets/mcp/oauth";
import type { McpOAuthProvider } from "../src/workspace/toolsets/contracts";
import type { RuntimeLogger } from "../src/runtime/logging";

const encryptionKey = Buffer.alloc(32, 7).toString("base64");
const redirectUri = "http://localhost:18084/api/integrations/google/callback";
const authorizationCode = "authorization-code-secret";
const clientId = "oauth-client-id";
const clientSecret = "oauth-client-secret";

const provider: McpOAuthProvider = {
  type: "oauth2",
  dynamicClientRegistration: false,
  clientId,
  clientSecret,
  redirectUri,
  authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
  tokenEndpoint: "https://oauth2.googleapis.com/token",
};

type LogEntry = {
  level: string;
  context: Record<string, unknown>;
  message: string;
};

function captureLogger(): { logger: RuntimeLogger; entries: LogEntry[] } {
  const entries: LogEntry[] = [];
  const logger: RuntimeLogger = {
    debug: (context, message) =>
      entries.push({ level: "debug", context, message }),
    info: (context, message) =>
      entries.push({ level: "info", context, message }),
    warn: (context, message) =>
      entries.push({ level: "warn", context, message }),
    error: (context, message) =>
      entries.push({ level: "error", context, message }),
    child: () => logger,
  };
  return { logger, entries };
}

async function beginConnection(service: McpOAuthService): Promise<string> {
  const started = await service.start(
    "google-workspace",
    "https://mcp.example.test/mcp",
    provider,
    "principal-1",
    { requestId: "request-42" },
  );
  return new URL(started.authorizationUrl).searchParams.get("state")!;
}

describe("MCP OAuth diagnostics", () => {
  const services: McpOAuthService[] = [];

  afterEach(() => {
    for (const service of services.splice(0)) service.close();
  });

  it("does not restore a connection disconnected during refresh", async () => {
    let resolveRefresh!: (response: Response) => void;
    const refresh = new Promise<Response>((resolve) => {
      resolveRefresh = resolve;
    });
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          access_token: "expired-token",
          refresh_token: "refresh-token",
          expires_in: 0,
        }),
      )
      .mockReturnValueOnce(refresh);
    const service = new McpOAuthService(
      ":memory:",
      encryptionKey,
      redirectUri,
      fetcher,
    );
    services.push(service);
    await service.complete(await beginConnection(service), authorizationCode);

    const lookup = service.accessToken("google-workspace", "principal-1");
    expect(fetcher).toHaveBeenCalledTimes(2);
    service.disconnect("google-workspace", "principal-1");
    resolveRefresh(
      Response.json({ access_token: "late-token", expires_in: 3600 }),
    );

    await expect(lookup).resolves.toBeUndefined();
    expect(service.status("google-workspace", "principal-1")).toEqual({
      connected: false,
    });
  });

  it("logs safe provider details for a token exchange failure", async () => {
    const { logger, entries } = captureLogger();
    let authorizationState = "";
    const service = new McpOAuthService(
      ":memory:",
      encryptionKey,
      redirectUri,
      async () =>
        new Response(
          JSON.stringify({
            error: "invalid_client",
            error_description:
              "Invalid client " +
              clientSecret +
              " and authorization code " +
              authorizationCode +
              " and state " +
              authorizationState,
          }),
          { status: 401, headers: { "content-type": "application/json" } },
        ),
      logger,
    );
    services.push(service);
    const state = await beginConnection(service);
    authorizationState = state;

    await expect(
      service.complete(state, authorizationCode, undefined, {
        requestId: "request-42",
      }),
    ).rejects.toThrow("OAuth token request failed (401)");

    const start = entries.find(
      (entry) => entry.context.event === "mcp_oauth_connection_started",
    );
    expect(start?.context).toMatchObject({
      requestId: "request-42",
      authorizationHost: "accounts.google.com",
      tokenEndpointHost: "oauth2.googleapis.com",
      clientIdPresent: true,
      clientSecretPresent: true,
      clientIdMasked: "oaut...t-id (len=15)",
      clientSecretMasked: "oaut...cret (len=19)",
    });
    const failure = entries.find(
      (entry) => entry.context.event === "mcp_oauth_token_request_failed",
    );
    expect(failure?.context).toMatchObject({
      requestId: "request-42",
      grantType: "authorization_code",
      tokenEndpointHost: "oauth2.googleapis.com",
      clientIdMasked: "oaut...t-id (len=15)",
      clientSecretMasked: "oaut...cret (len=19)",
      status: 401,
      providerError: "invalid_client",
      providerErrorDescription:
        "Invalid client [REDACTED] and authorization code [REDACTED] and state [REDACTED]",
    });
    const logs = JSON.stringify(entries);
    expect(logs).not.toContain(clientId);
    expect(logs).not.toContain(clientSecret);
    expect(logs).not.toContain(authorizationCode);
    expect(logs).not.toContain(state);
  });

  it("omits malformed and non-JSON provider response bodies", async () => {
    const { logger, entries } = captureLogger();
    const privateBody = "private provider response body";
    const service = new McpOAuthService(
      ":memory:",
      encryptionKey,
      redirectUri,
      async () =>
        new Response(privateBody, {
          status: 502,
          headers: { "content-type": "text/plain" },
        }),
      logger,
    );
    services.push(service);
    const state = await beginConnection(service);

    await expect(
      service.complete(state, authorizationCode, undefined, {
        requestId: "request-43",
      }),
    ).rejects.toThrow("OAuth token request failed (502)");

    const failure = entries.find(
      (entry) => entry.context.event === "mcp_oauth_token_request_failed",
    );
    expect(failure?.context).toMatchObject({
      requestId: "request-43",
      status: 502,
      contentType: "text/plain",
    });
    expect(JSON.stringify(entries)).not.toContain(privateBody);
  });

  it("logs refresh failure before disconnecting the stored connection", async () => {
    const { logger, entries } = captureLogger();
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            access_token: "access-token-secret",
            refresh_token: "refresh-token-secret",
            expires_in: 0,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "invalid_grant" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        }),
      );
    const service = new McpOAuthService(
      ":memory:",
      encryptionKey,
      redirectUri,
      fetcher,
      logger,
    );
    services.push(service);
    const state = await beginConnection(service);
    await service.complete(state, authorizationCode, undefined, {
      requestId: "request-44",
    });

    await expect(
      service.accessToken("google-workspace", "principal-1", {
        requestId: "request-45",
      }),
    ).resolves.toBeUndefined();

    expect(service.status("google-workspace", "principal-1").connected).toBe(
      false,
    );
    expect(
      entries.find(
        (entry) =>
          entry.context.event === "mcp_oauth_refresh_failed_disconnecting",
      )?.context,
    ).toMatchObject({
      requestId: "request-45",
      tokenEndpointHost: "oauth2.googleapis.com",
    });
    const logs = JSON.stringify(entries);
    expect(logs).not.toContain("access-token-secret");
    expect(logs).not.toContain("refresh-token-secret");
  });
});
