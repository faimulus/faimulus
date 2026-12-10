import { z } from "zod";
import { AI_MODEL_ROLES } from "../../ai/contracts";
import type { AiUsage } from "../../ai/contracts";
import type { WorkflowNodeBase } from "../../workflow/contracts";
import type { NodeTypeDefinition } from "../registry";
import { commonNodeSchema, failureFromError, metadata } from "../common";
import { toolsetBindings } from "../ai-shared";

/**
 * Asks a model to select one of the configured routes. The model may return
 * the route as a string or as `{ route: string }`; unknown routes fail the
 * node so the workflow never follows an undeclared branch.
 */
export interface AiRouterNodeDef extends WorkflowNodeBase {
  type: "ai-router";
  model?: { role: "router" };
  routes: Record<string, { description?: string }>;
  toolsetNames?: string[];
}
function extractRoute(output: unknown): string | undefined {
  if (typeof output === "string") return output;
  if (typeof output === "object" && output !== null && "route" in output) {
    const route = (output as { route?: unknown }).route;
    return typeof route === "string" ? route : undefined;
  }
  return undefined;
}
/** Runtime definition for AI router node. */
export const aiRouterNodeDefinition: NodeTypeDefinition<AiRouterNodeDef> = {
  type: "ai-router",
  schema: commonNodeSchema.extend({
    type: z.literal("ai-router"),
    model: z
      .object({ role: z.literal(AI_MODEL_ROLES.ROUTER) })
      .strict()
      .optional(),
    routes: z.record(
      z.string().trim().min(1),
      z.object({ description: z.string().optional() }).passthrough(),
    ),
    toolsetNames: z
      .array(z.string().trim().min(1))
      .refine(
        (roles) => new Set(roles).size === roles.length,
        "Toolset names must be unique",
      )
      .optional(),
  }),
  validate: (node) => [
    ...(!node.routes || Object.keys(node.routes).length === 0
      ? [`Node '${node.id}' must declare at least one route`]
      : []),
  ],
  warnings: (node) => [
    ...(!node.outputSchema
      ? [
          {
            code: "AI_NODE_MISSING_OUTPUT_SCHEMA",
            message: `AI node '${node.id}' does not declare outputSchema`,
            nodeId: node.id,
          },
        ]
      : []),
    ...(!("unknown" in node.routes)
      ? [
          {
            code: "AI_ROUTER_MISSING_UNKNOWN_ROUTE",
            message: `AI router '${node.id}' does not declare an 'unknown' route`,
            nodeId: node.id,
          },
        ]
      : []),
  ],
  preflight: (node, context) => {
    context?.modelCatalog.get(AI_MODEL_ROLES.ROUTER);
    for (const name of node.toolsetNames ?? [])
      context?.toolsetCatalog.get(name);
  },
  execute: async (node, { input, context, runtime }) => {
    const started = Date.now();
    let usage: AiUsage | undefined;
    try {
      const output = await runtime!.modelCatalog
        .get(AI_MODEL_ROLES.ROUTER)
        .execute({
          input,
          modelRole: AI_MODEL_ROLES.ROUTER,
          nodeId: node.id,
          routes: node.routes,
          toolsets: toolsetBindings(
            node,
            runtime!.toolsetCatalog,
            runtime!.visibleTools?.(context.tools) ?? context.tools,
            runtime!.callTool,
          ),
          onUsage: (reported) => (usage = reported),
        });
      const route = extractRoute(output);
      if (!route || !(route in node.routes))
        return {
          status: "failure",
          output,
          error: {
            code: "ROUTE_NOT_FOUND",
            message: `AI router '${node.id}' returned an unknown route`,
            details: { route },
          },
          metadata: metadata(started, "ai-router", usage),
        };
      return {
        status: "success",
        output,
        route,
        metadata: metadata(started, "ai-router", usage),
      };
    } catch (error) {
      if (error instanceof Error && error.name === "RunCancelledError")
        throw error;
      return {
        ...failureFromError(
          error,
          "AI_ROUTER_EXECUTION_FAILED",
          "The AI routing request failed.",
        ),
        metadata: metadata(started, "ai-router", usage),
      };
    }
  },
};
