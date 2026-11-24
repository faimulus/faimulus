import type { FastifyInstance } from "fastify";
import { errorBody } from "../http/errors";
import {
  createToolsetCatalogFromHttpMcp,
  FaimulusError,
  ToolsetRegistryStore,
} from "@faimulus/core";
import type { McpOAuthService } from "@faimulus/core";
import { trustedProxyPrincipal } from "../runtime/authorization/http";

/** Registers toolset routes with its host application. */
export function registerToolsetRoutes(
  app: FastifyInstance,
  store: ToolsetRegistryStore,
  options: { oauth?: McpOAuthService; trustedIdentityHeader?: string } = {},
): void {
  app.get("/api/toolsets", async () =>
    (await store.list()).map((record) => ({
      ...record,
      provider: {
        type: record.provider.type,
        endpointUrl: record.provider.endpointUrl,
        ...(record.provider.auth
          ? {
              auth: {
                type: record.provider.auth.type,
                dynamicClientRegistration:
                  record.provider.auth.dynamicClientRegistration,
              },
            }
          : {}),
      },
    })),
  );

  app.get<{ Params: { name: string } }>(
    "/api/toolsets/:name/tools",
    async (request, reply) => {
      const record = await store.get(request.params.name);
      if (!record)
        return reply
          .status(404)
          .send(errorBody("TOOLSET_NOT_FOUND", "Toolset was not found."));
      let token = record.provider.authToken;
      if (record.provider.auth?.type === "oauth2") {
        const principal = trustedProxyPrincipal(
          request.headers,
          options.trustedIdentityHeader,
        );
        if (!principal)
          throw new FaimulusError(
            "PRINCIPAL_REQUIRED",
            "An authenticated user is required to discover this toolset.",
            "unauthenticated",
          );
        if (!options.oauth)
          throw new FaimulusError(
            "MCP_OAUTH_NOT_CONFIGURED",
            "OAuth is not configured for this toolset.",
            "configuration",
          );
        token = await options.oauth.accessToken(record.name, principal.id, {
          requestId: request.id,
        });
        if (!token)
          throw new FaimulusError(
            "MCP_OAUTH_NOT_CONNECTED",
            "Connect your account before discovering this toolset's tools.",
            "unauthenticated",
          );
      }
      const remote = await createToolsetCatalogFromHttpMcp([
        {
          name: record.name,
          url: record.provider.endpointUrl,
          headers: token ? { Authorization: `Bearer ${token}` } : undefined,
        },
      ]);
      try {
        const policies = await store.listPolicies();
        const byName = new Map(
          policies
            .filter(({ toolsetName }) => toolsetName === record.name)
            .map((policy) => [policy.toolName, policy]),
        );
        return (await remote.catalog.get(record.name).listTools()).map(
          (tool) => ({
            ...tool,
            policy: byName.get(tool.name)?.action ?? "ask",
          }),
        );
      } finally {
        await remote.close();
      }
    },
  );

  app.get<{ Params: { name: string } }>(
    "/api/toolsets/:name/oauth/connection",
    async (request) => {
      const record = await oauthToolset(store, request.params.name);
      const principal = requirePrincipal(
        request.headers,
        options.trustedIdentityHeader,
      );
      return requireOAuth(options.oauth).status(record.name, principal.id);
    },
  );

  app.post<{ Params: { name: string } }>(
    "/api/toolsets/:name/oauth/start",
    async (request) => {
      const record = await oauthToolset(store, request.params.name);
      const principal = requirePrincipal(
        request.headers,
        options.trustedIdentityHeader,
      );
      return requireOAuth(options.oauth).start(
        record.name,
        record.provider.endpointUrl,
        record.provider.auth!,
        principal.id,
        { requestId: request.id },
      );
    },
  );

  app.post<{
    Params: { name: string };
    Body: { state: string; code?: string; error?: string };
  }>(
    "/api/toolsets/:name/oauth/callback",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["state"],
          properties: {
            state: { type: "string", minLength: 1 },
            code: { type: "string", minLength: 1 },
            error: { type: "string", minLength: 1 },
          },
        },
      },
    },
    async (request) => {
      await oauthToolset(store, request.params.name);
      return requireOAuth(options.oauth).complete(
        request.body.state,
        request.body.code,
        request.body.error,
        { requestId: request.id },
      );
    },
  );

  app.post<{
    Body: { state: string; code?: string; error?: string };
  }>(
    "/api/oauth/callback",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["state"],
          properties: {
            state: { type: "string", minLength: 1 },
            code: { type: "string", minLength: 1 },
            error: { type: "string", minLength: 1 },
          },
        },
      },
    },
    async (request) =>
      requireOAuth(options.oauth).complete(
        request.body.state,
        request.body.code,
        request.body.error,
        { requestId: request.id },
      ),
  );

  app.delete<{ Params: { name: string } }>(
    "/api/toolsets/:name/oauth/connection",
    async (request, reply) => {
      const record = await oauthToolset(store, request.params.name);
      const principal = requirePrincipal(
        request.headers,
        options.trustedIdentityHeader,
      );
      requireOAuth(options.oauth).disconnect(record.name, principal.id);
      return reply.status(204).send();
    },
  );
}

async function oauthToolset(store: ToolsetRegistryStore, name: string) {
  const record = await store.get(name);
  if (!record)
    throw new FaimulusError(
      "TOOLSET_NOT_FOUND",
      "Toolset was not found.",
      "not-found",
    );
  if (record.provider.auth?.type !== "oauth2")
    throw new FaimulusError(
      "OAUTH_NOT_SUPPORTED",
      "This toolset does not use OAuth.",
      "invalid-input",
    );
  return record;
}

function requirePrincipal(
  headers: Record<string, string | string[] | undefined>,
  identityHeader?: string,
) {
  const principal = trustedProxyPrincipal(headers, identityHeader);
  if (!principal)
    throw new FaimulusError(
      "PRINCIPAL_REQUIRED",
      "A trusted user identity is required.",
      "unauthenticated",
    );
  return principal;
}

function requireOAuth(service?: McpOAuthService): McpOAuthService {
  if (!service)
    throw new FaimulusError(
      "MCP_OAUTH_NOT_CONFIGURED",
      "OAuth is not configured for this toolset.",
      "configuration",
    );
  return service;
}
