import {
  type AuthorizationStore,
  type DiscoveredWorkflow,
  type RunStore,
} from "@faimulus/core";
import type { FastifyInstance } from "fastify";
import { registerWorkflowHistoryRoutes } from "../runtime/runs/workflow-history-routes";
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
  const find = (id: string) =>
    dependencies.workflows().find((item) => item.manifest.id === id);
  const notFound = () =>
    errorBody("WORKFLOW_NOT_FOUND", "Workflow was not found.");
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

  registerWorkflowHistoryRoutes(app, "/api/workflows", find, dependencies);
}
