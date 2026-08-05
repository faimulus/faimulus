import { z } from "zod";
import type { WorkflowNodeBase } from "../../workflow/contracts";
import type { NodeTypeDefinition } from "../registry";
import { commonNodeSchema, failure } from "../common";

/**
 * Stores a structured clone of the evaluated `value` under `key` for the
 * lifetime of the current workflow run, then returns the value as output.
 */
export interface StoreSaveNodeDef extends WorkflowNodeBase {
  type: "store-save";
}

/** Runtime definition for store save node. */
export const storeSaveNodeDefinition: NodeTypeDefinition<StoreSaveNodeDef> = {
  type: "store-save",
  schema: commonNodeSchema.extend({ type: z.literal("store-save") }),
  cycle: "participant",
  validate: (node) =>
    !node.input || !("key" in node.input) || !("value" in node.input)
      ? [`Node '${node.id}' must declare input.key and input.value`]
      : [],
  execute: async (_node, { input, context }) => {
    if (typeof input.key !== "string")
      return failure("STORE_KEY_INVALID", "Store key must be a string");
    context.store[input.key] = structuredClone(input.value);
    return { status: "success", output: input.value };
  },
};
