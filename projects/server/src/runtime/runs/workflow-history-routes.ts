import {
  FaimulusError,
  ownsResource,
  toPublicRun,
  workflowReferenceKey,
  workflowReferencePrefix,
  type AsyncRunRecord,
  type AuthorizationStore,
  type DiscoveredWorkflow,
  type RunHistoryCursor,
  type RunStore,
} from "@faimulus/core";
import type { FastifyInstance } from "fastify";
import { errorBody } from "../../http/errors";
import type { ResourceAccess } from "../authorization/access";

/** Registers active and historical runs for the workflows visible at this route prefix. */
export function registerWorkflowHistoryRoutes(
  app: FastifyInstance,
  basePath: string,
  find: (id: string) => DiscoveredWorkflow | undefined,
  dependencies: {
    runStore: RunStore;
    authorizationStore: AuthorizationStore;
    access: ResourceAccess;
  },
): void {
  const { runStore } = dependencies;
  const notFound = () =>
    errorBody("WORKFLOW_NOT_FOUND", "Workflow was not found.");
  const publicRun = (run: AsyncRunRecord) =>
    toPublicRun(run, undefined, {
      includeDiagnostics: process.env.NODE_ENV !== "production",
    });

  app.get<{ Params: { id: string } }>(
    `${basePath}/:id/runs`,
    async (request, reply) => {
      const workflow = find(request.params.id);
      if (!workflow) return reply.status(404).send(notFound());
      const viewer = dependencies.access.viewer(request.headers);
      const runs = await runStore.findActiveByWorkflowReference(
        workflowReferenceKey(workflow),
        true,
        viewer,
      );
      return runs.filter((run) => ownsResource(viewer, run)).map(publicRun);
    },
  );

  app.get<{
    Params: { id: string };
    Querystring: { limit?: number; cursor?: string };
  }>(
    `${basePath}/:id/runs/history`,
    {
      schema: {
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            limit: { type: "integer", minimum: 1, maximum: 500 },
            cursor: { type: "string", minLength: 1, maxLength: 512 },
          },
        },
      },
    },
    async (request, reply) => {
      const workflow = find(request.params.id);
      if (!workflow) return reply.status(404).send(notFound());
      const bearer = request.headers.authorization;
      const token =
        typeof bearer === "string" && bearer.startsWith("Bearer ")
          ? bearer.slice(7)
          : undefined;
      const viewer = dependencies.access.viewer(request.headers);
      if (
        !dependencies.access.enabled &&
        (!token || !dependencies.authorizationStore.authenticateApiKey(token))
      )
        return reply
          .status(401)
          .send(errorBody("API_KEY_REQUIRED", "A valid API key is required."));

      const limit = request.query.limit ?? 100;
      const cursor = request.query.cursor
        ? decodeHistoryCursor(request.query.cursor)
        : undefined;
      const page = (
        await runStore.findTerminalByWorkflowReferencePrefix(
          workflowReferencePrefix(workflow),
          limit + 1,
          cursor,
          viewer,
        )
      ).filter((run) => ownsResource(viewer, run));
      const hasMore = page.length > limit;
      const runs = hasMore ? page.slice(0, limit) : page;
      const last = runs.at(-1);
      return {
        runs: runs.map(publicRun),
        nextCursor:
          hasMore && last
            ? encodeHistoryCursor({ createdAt: last.createdAt, runId: last.id })
            : null,
      };
    },
  );
}

function encodeHistoryCursor(cursor: RunHistoryCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function decodeHistoryCursor(value: string): RunHistoryCursor {
  try {
    const parsed = JSON.parse(
      Buffer.from(value, "base64url").toString("utf8"),
    ) as {
      createdAt?: unknown;
      runId?: unknown;
    };
    if (
      typeof parsed.createdAt !== "string" ||
      !Number.isFinite(Date.parse(parsed.createdAt)) ||
      typeof parsed.runId !== "string" ||
      !parsed.runId
    )
      throw new Error("Invalid run-history cursor");
    return { createdAt: parsed.createdAt, runId: parsed.runId };
  } catch {
    throw new FaimulusError(
      "RUN_HISTORY_CURSOR_INVALID",
      "Run history cursor is invalid.",
      "invalid-input",
    );
  }
}
