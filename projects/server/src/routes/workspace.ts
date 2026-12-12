import { FaimulusError } from "@faimulus/core";
import type { FaimulusApplication } from "@faimulus/core/application";
import type { FastifyInstance } from "fastify";
import { errorBody } from "../http/errors";
import type { ResourceAccess } from "../runtime/authorization/access";

/** Reloads the server's configured workspace. */
export function registerWorkspaceRoutes(
  app: FastifyInstance,
  application: FaimulusApplication,
  access: ResourceAccess,
): void {
  app.post("/api/workspace/reload", async (request, reply) => {
    if (access.enabled) {
      access.requireAdmin(request.headers);
    } else {
      const token = request.headers.authorization?.startsWith("Bearer ")
        ? request.headers.authorization.slice(7)
        : undefined;
      const apiKey = token
        ? application.stores.authorization.authenticateApiKey(token)
        : undefined;
      if (apiKey?.envVar !== "APPLICATION_API_KEY")
        return reply
          .status(401)
          .send(
            errorBody(
              "API_KEY_REQUIRED",
              "A valid application API key is required.",
            ),
          );
    }

    try {
      const workflows = await application.workspace.reload();
      return { status: "reloaded", workflowCount: workflows.length };
    } catch (error) {
      const details =
        error instanceof FaimulusError &&
        error.code === "WORKSPACE_RELOAD_FAILED"
          ? error.details
          : undefined;
      request.log.warn({ details }, "workspace reload failed");
      return reply
        .status(503)
        .send(
          errorBody(
            "WORKSPACE_RELOAD_FAILED",
            "Workspace reload failed; the active configuration was not changed.",
            request.id,
            details,
          ),
        );
    }
  });
}
