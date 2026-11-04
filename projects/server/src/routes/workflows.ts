import type { AuthorizationStore } from "@faimulus/core";
import type { FaimulusApplication } from "@faimulus/core/application";
import type { FastifyInstance } from "fastify";
import { errorBody } from "../http/errors";
import { trustedProxyPrincipal } from "../runtime/authorization/http";

/** Registers workflow discovery and reload operations. */
export function registerWorkflowRoutes(
  app: FastifyInstance,
  dependencies: {
    application: FaimulusApplication;
    authorizationStore: AuthorizationStore;
    trustedIdentityHeader?: string;
  },
): void {
  app.post("/api/workflows/reload", async (request, reply) => {
    const principal = trustedProxyPrincipal(
      request.headers,
      dependencies.trustedIdentityHeader,
    );
    const token = request.headers.authorization?.startsWith("Bearer ")
      ? request.headers.authorization.slice(7)
      : undefined;
    const apiKey = token
      ? dependencies.authorizationStore.authenticateApiKey(token)
      : undefined;
    if (!principal && !apiKey)
      return reply
        .status(401)
        .send(
          errorBody(
            "AUTHENTICATION_REQUIRED",
            "A valid API key or trusted identity is required.",
          ),
        );
    try {
      const workflows = await dependencies.application.workflows.reload();
      return {
        count: workflows.length,
        workflows: workflows.map(({ manifest, origin }) => ({
          id: manifest.id,
          name: manifest.name,
          origin,
        })),
      };
    } catch (error) {
      request.log.warn({ err: error }, "workflow reload failed");
      return reply
        .status(503)
        .send(
          errorBody(
            "WORKFLOW_RELOAD_FAILED",
            "Workflow discovery failed; the active workflow set was not changed.",
            request.id,
          ),
        );
    }
  });
}
