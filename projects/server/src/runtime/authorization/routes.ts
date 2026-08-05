import type { AuthorizationStore, CapabilityGrant } from "@faimulus/core";
import type { FastifyInstance } from "fastify";

/** Registers authorization routes with its host application. */
export function registerAuthorizationRoutes(
  app: FastifyInstance,
  store: AuthorizationStore,
): void {
  app.get("/api/authorization/principals", async () => store.principals());
  app.put<{
    Params: { principalId: string };
    Body: { grants: CapabilityGrant[] };
  }>("/api/authorization/principals/:principalId/grants", async (request) => {
    store.setGrants(request.params.principalId, request.body.grants);
    return {
      principalId: request.params.principalId,
      grants: store.grants(request.params.principalId),
    };
  });

  app.get("/api/authorization/api-keys", async () => store.apiKeyPrincipals());
}
