import { z } from "zod";
import type { WorkflowNodeBase } from "../../workflow/contracts";
import type { NodeTypeDefinition } from "../registry";
import { evaluateSandboxExpression } from "../../workflow/transforms";
import {
  commonNodeSchema,
  failure,
  failureFromError,
  metadata,
} from "../common";

/**
 * Builds an output value from a JSON-like template. `{ $expr: "..." }`
 * entries evaluate against the resolved input; `replace` returns the mapped
 * value and `merge` overlays an object result onto the original input.
 */
export type MapTemplate =
  | null
  | boolean
  | number
  | string
  | { $expr: string }
  | MapTemplate[]
  | { [key: string]: MapTemplate };
/** Data contract describing map node def. */
export interface MapNodeDef extends WorkflowNodeBase {
  type: "map";
  mapping: { mode?: "replace" | "merge"; template: MapTemplate };
}

function evaluateMapTemplate(
  template: MapTemplate,
  input: Record<string, unknown>,
): unknown {
  if (Array.isArray(template))
    return template.map((item) => evaluateMapTemplate(item, input));
  if (typeof template !== "object" || template === null) return template;
  if ("$expr" in template && typeof template.$expr === "string")
    return evaluateSandboxExpression(
      template.$expr,
      { input },
      "mapping expression",
    );
  return Object.fromEntries(
    Object.entries(template).map(([key, value]) => [
      key,
      evaluateMapTemplate(value, input),
    ]),
  );
}

const mapTemplateSchema = z.unknown().superRefine((value, context) => {
  const visit = (candidate: unknown, path: PropertyKey[]): void => {
    if (candidate === undefined) {
      context.addIssue({
        code: "custom",
        message: "Map template is required",
        path,
      });
      return;
    }
    if (
      candidate === null ||
      ["string", "number", "boolean"].includes(typeof candidate)
    )
      return;
    if (Array.isArray(candidate)) {
      candidate.forEach((item, index) => visit(item, [...path, index]));
      return;
    }
    if (typeof candidate !== "object") {
      context.addIssue({
        code: "custom",
        message:
          "Map templates may contain only JSON values and expression objects",
        path,
      });
      return;
    }
    const record = candidate as Record<string, unknown>;
    if ("$expr" in record) {
      if (Object.keys(record).length !== 1)
        context.addIssue({
          code: "custom",
          message: "A map expression object may contain only '$expr'",
          path,
        });
      if (typeof record.$expr !== "string" || record.$expr.trim().length === 0)
        context.addIssue({
          code: "custom",
          message: "Map expression must be a non-empty string",
          path: [...path, "$expr"],
        });
      return;
    }
    Object.entries(record).forEach(([key, item]) =>
      visit(item, [...path, key]),
    );
  };
  visit(value, []);
});

/** Runtime definition for map node. */
export const mapNodeDefinition: NodeTypeDefinition<MapNodeDef> = {
  type: "map",
  schema: commonNodeSchema.extend({
    type: z.literal("map"),
    mapping: z
      .object({
        mode: z.enum(["replace", "merge"]).default("replace"),
        template: mapTemplateSchema,
      })
      .strict(),
  }) as z.ZodType<MapNodeDef>,
  execute: async (node, { input }) => {
    const started = Date.now();
    try {
      const mapped = evaluateMapTemplate(node.mapping.template, input);
      if (node.mapping.mode === "merge") {
        if (
          typeof mapped !== "object" ||
          mapped === null ||
          Array.isArray(mapped)
        )
          return failure(
            "CONFIGURATION_ERROR",
            `Map node '${node.id}' requires an object template in merge mode`,
          );
        return {
          status: "success",
          output: { ...input, ...mapped },
          metadata: metadata(started, "map"),
        };
      }
      return {
        status: "success",
        output: mapped,
        metadata: metadata(started, "map"),
      };
    } catch (error) {
      return {
        ...failureFromError(
          error,
          "MAP_EVALUATION_FAILED",
          "The map expression could not be evaluated.",
        ),
        metadata: metadata(started, "map"),
      };
    }
  },
};
