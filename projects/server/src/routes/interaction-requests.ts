import path from "node:path";
import {
  interactionQuestions,
  toPublicRun,
  type AsyncRunService,
  type DiscoveredWorkflow,
  type InteractionRequestRecord,
  type RunStore,
} from "@faimulus/core";
import type { FastifyInstance } from "fastify";

function descriptor(
  item: InteractionRequestRecord,
  workflowRoot: string,
  workflows: readonly DiscoveredWorkflow[],
) {
  const flowPath = path.resolve(workflowRoot, item.run.flowPath);
  const workflow = workflows.find(
    (candidate) => path.resolve(candidate.flowPath) === flowPath,
  );
  return {
    requestId: item.continuationId,
    runId: item.run.id,
    workflowId: workflow?.manifest.id,
    scheduleId: item.run.scheduleId,
    questions: interactionQuestions(item.checkpoint.request),
    private: item.private,
    broadcasted: item.broadcasted,
    createdAt: item.createdAt,
  };
}

/** Registers interaction request routes with its host application. */
export function registerInteractionRequestRoutes(
  app: FastifyInstance,
  dependencies: {
    workflowRoot: string;
    workflows: readonly DiscoveredWorkflow[];
    runStore: RunStore;
    asyncRuns: AsyncRunService;
  },
): void {
  const list = async (withPrivate: boolean, broadcastedOnly: boolean) =>
    (await dependencies.runStore.interactionRequests())
      .filter((item: InteractionRequestRecord) => withPrivate || !item.private)
      .filter(
        (item: InteractionRequestRecord) =>
          !broadcastedOnly || item.broadcasted,
      )
      .map((item: InteractionRequestRecord) =>
        descriptor(item, dependencies.workflowRoot, dependencies.workflows),
      );

  app.get<{
    Querystring: {
      status?: string;
      withPrivate?: string;
      broadcasted?: string;
    };
  }>("/api/interaction-requests", async (request, reply) => {
    if (request.query.status && request.query.status !== "pending")
      return reply.status(400).send({
        error: {
          code: "INTERACTION_REQUEST_STATUS_INVALID",
          message: "Only pending interaction requests can be listed.",
        },
      });
    return list(
      request.query.withPrivate === "true",
      request.query.broadcasted === "true",
    );
  });

  app.get<{ Params: { id: string } }>(
    "/api/interaction-requests/:id",
    async (request, reply) => {
      const record = (await dependencies.runStore.interactionRequests()).find(
        (candidate: InteractionRequestRecord) =>
          candidate.continuationId === request.params.id,
      );
      const item =
        record &&
        descriptor(record, dependencies.workflowRoot, dependencies.workflows);
      return (
        item ??
        reply.status(404).send({
          error: {
            code: "INTERACTION_REQUEST_NOT_FOUND",
            message: "Pending interaction request was not found.",
          },
        })
      );
    },
  );

  app.post<{ Params: { id: string }; Body: { response: unknown } }>(
    "/api/interaction-requests/:id/resolve",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["response"],
          properties: { response: {} },
        },
      },
    },
    async (request, reply) => {
      const run = await dependencies.asyncRuns.resolveInteractionRequest(
        request.params.id,
        request.body.response,
      );
      return reply.status(run.status === "suspended" ? 202 : 200).send(
        toPublicRun(run, undefined, {
          includeDiagnostics: process.env.NODE_ENV !== "production",
        }),
      );
    },
  );
}
