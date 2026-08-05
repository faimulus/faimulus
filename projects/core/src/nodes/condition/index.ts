import { z } from "zod";
import type { WorkflowNodeBase } from "../../workflow/contracts";
import type { NodeTypeDefinition } from "../registry";
import { evaluateSandboxExpression } from "../../workflow/transforms";
import {
  commonNodeSchema,
  failureFromError,
  metadata,
  requireNonEmpty,
} from "../common";

/**
 * Evaluates conditions in declaration order against the resolved node input.
 * The first truthy expression selects its route; `defaultRoute` is used when
 * no expression matches, otherwise execution fails with `ROUTE_NOT_FOUND`.
 */
export interface ConditionNodeDef extends WorkflowNodeBase {
  type: "condition";
  conditions: Array<{ route: string; expression: string }>;
  defaultRoute?: string;
}

function evaluateConditionExpression(
  expression: string,
  input: Record<string, unknown>,
): boolean {
  return Boolean(evaluateSandboxExpression(expression, { input }, "condition"));
}

/** Runtime definition for condition node. */
export const conditionNodeDefinition: NodeTypeDefinition<ConditionNodeDef> = {
  type: "condition",
  schema: commonNodeSchema.extend({
    type: z.literal("condition"),
    conditions: z
      .array(
        z
          .object({
            route: z.string().trim().min(1),
            expression: z.string().trim().min(1),
          })
          .strict(),
      )
      .min(1),
    defaultRoute: z.string().trim().min(1).optional(),
  }),
  validate: (node) => [
    ...(!Array.isArray(node.conditions) || node.conditions.length === 0
      ? [`Node '${node.id}' must declare at least one condition`]
      : []),
    ...(node.conditions ?? []).flatMap((condition) => [
      ...requireNonEmpty(
        condition.route,
        `Node '${node.id}' has a condition with an empty route`,
      ),
      ...requireNonEmpty(
        condition.expression,
        `Node '${node.id}' has a condition with an empty expression`,
      ),
    ]),
  ],
  execute: async (node, { input }) => {
    const started = Date.now();
    try {
      for (const condition of node.conditions)
        if (evaluateConditionExpression(condition.expression, input))
          return {
            status: "success",
            output: input,
            route: condition.route,
            metadata: metadata(started, "condition"),
          };
      if (node.defaultRoute)
        return {
          status: "success",
          output: input,
          route: node.defaultRoute,
          metadata: metadata(started, "condition"),
        };
      return {
        status: "failure",
        error: {
          code: "ROUTE_NOT_FOUND",
          message: `Condition node '${node.id}' did not match any route`,
        },
        metadata: metadata(started, "condition"),
      };
    } catch (error) {
      return {
        ...failureFromError(
          error,
          "CONDITION_EVALUATION_FAILED",
          "The condition could not be evaluated.",
        ),
        metadata: metadata(started, "condition"),
      };
    }
  },
};
