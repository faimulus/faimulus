import {
  interactionQuestions,
  ownsResource,
  toPublicRun,
  type AsyncRunService,
  type DiscoveredWorkflow,
  type InteractionRequestRecord,
  type RunStore,
  workflowReferenceKey,
  parseWorkflowReferenceKey,
} from "@faimulus/core";
import type { FastifyInstance } from "fastify";
import type { ResourceAccess } from "../runtime/authorization/access";

function descriptor(
  item: InteractionRequestRecord,
  workflows: readonly DiscoveredWorkflow[],
) {
  const workflow = workflows.find(
    (candidate) =>
      workflowReferenceKey(candidate) === item.run.workflowReference,
  );
  return {
    requestId: item.continuationId,
    runId: item.run.id,
    workflowId:
      workflow?.manifest.id ??
      parseWorkflowReferenceKey(item.run.workflowReference)?.workflowId,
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
    workflows: () => readonly DiscoveredWorkflow[];
    runStore: RunStore;
    asyncRuns: AsyncRunService;
    access: ResourceAccess;
  },
): void {
  const list = async (
    viewer: string | undefined,
    withPrivate: boolean,
    broadcastedOnly: boolean,
  ) =>
    (await dependencies.runStore.interactionRequests(viewer))
      .filter((item) => ownsResource(viewer, item.run))
      .filter((item: InteractionRequestRecord) => withPrivate || !item.private)
      .filter(
        (item: InteractionRequestRecord) =>
          !broadcastedOnly || item.broadcasted,
      )
      .map((item: InteractionRequestRecord) =>
        descriptor(item, dependencies.workflows()),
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
      dependencies.access.viewer(request.headers),
      request.query.withPrivate === "true",
      request.query.broadcasted === "true",
    );
  });

  app.get<{ Params: { id: string } }>(
    "/api/interaction-requests/:id",
    async (request, reply) => {
      const viewer = dependencies.access.viewer(request.headers);
      const record = (
        await dependencies.runStore.interactionRequests(viewer)
      ).find(
        (candidate: InteractionRequestRecord) =>
          candidate.continuationId === request.params.id &&
          ownsResource(viewer, candidate.run),
      );
      const item = record && descriptor(record, dependencies.workflows());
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
        undefined,
        dependencies.access.viewer(request.headers),
      );
      return reply.status(run.status === "suspended" ? 202 : 200).send(
        toPublicRun(run, undefined, {
          includeDiagnostics: process.env.NODE_ENV !== "production",
        }),
      );
    },
  );
}
