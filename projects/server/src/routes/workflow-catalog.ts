import {
  toPublicRun,
  ownsResource,
  workflowReferenceKey,
  type AsyncRunRecord,
  type AuthorizationStore,
  type DiscoveredWorkflow,
  type RunStore,
} from "@faimulus/core";
import type { FastifyInstance } from "fastify";
import {
  decodeHistoryCursor,
  encodeHistoryCursor,
} from "../communication/webhooks/routes";
import {
  webhookDescriptor,
  workflowGraphDescriptor,
} from "../communication/webhooks/descriptors";
import { errorBody } from "../http/errors";
import type { ResourceAccess } from "../runtime/authorization/access";

/** Data contract describing workflow catalog route dependencies. */
export interface WorkflowCatalogDependencies {
  workflows: () => readonly DiscoveredWorkflow[];
  runStore: RunStore;
  authorizationStore: AuthorizationStore;
  access: ResourceAccess;
  environment?: Record<string, string | undefined>;
}

/** Registers trigger-independent workflow listing, graph and run-history routes. */
export function registerWorkflowCatalogRoutes(
  app: FastifyInstance,
  dependencies: WorkflowCatalogDependencies,
): void {
  const { runStore } = dependencies;
  const find = (id: string) =>
    dependencies.workflows().find((item) => item.manifest.id === id);
  const notFound = () =>
    errorBody("WORKFLOW_NOT_FOUND", "Workflow was not found.");
  const publicRun = (run: AsyncRunRecord) =>
    toPublicRun(run, undefined, {
      includeDiagnostics: process.env.NODE_ENV !== "production",
    });

  app.get("/api/workflows", async () =>
    dependencies.workflows().map((workflow) => ({
      id: workflow.manifest.id,
      name: workflow.manifest.name,
      description: workflow.manifest.description,
      origin: workflow.origin,
      toolName: workflow.manifest.tool?.name,
      triggers: {
        webhook: workflow.manifest.webhook !== undefined,
        schedule: workflow.manifest.schedule !== undefined,
        tool: workflow.manifest.tool !== undefined,
      },
      webhook: workflow.manifest.webhook
        ? webhookDescriptor(workflow)
        : undefined,
    })),
  );

  app.get<{ Params: { id: string } }>(
    "/api/workflows/:id/graph",
    async (request, reply) => {
      const workflow = find(request.params.id);
      if (!workflow) return reply.status(404).send(notFound());
      return workflowGraphDescriptor(
        workflow.manifest.id,
        workflow.workflow,
        workflow.manifest.webhook?.request,
        dependencies.environment ?? process.env,
        workflow.manifest.schedule?.inputSchema,
      );
    },
  );

  app.get<{ Params: { id: string } }>(
    "/api/workflows/:id/runs",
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
    "/api/workflows/:id/runs/history",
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
      const prefix = `${encodeURIComponent(workflow.origin.sourceId)}:${encodeURIComponent(workflow.manifest.id)}:`;
      const page = (
        await runStore.findTerminalByWorkflowReferencePrefix(
          prefix,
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
