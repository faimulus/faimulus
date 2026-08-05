import { z } from "zod";
import type { WorkflowNodeBase } from "../../workflow/contracts";
import type { NodeTypeDefinition } from "../registry";
import { commonNodeSchema, failure } from "../common";

/**
 * Reads a value from the current run's in-memory workflow context. The node
 * returns the evaluated `default` input when the key is absent, or fails when
 * neither a stored value nor a default exists.
 */
export interface StoreReadNodeDef extends WorkflowNodeBase {
  type: "store-read";
}

/** Runtime definition for store read node. */
export const storeReadNodeDefinition: NodeTypeDefinition<StoreReadNodeDef> = {
  type: "store-read",
  schema: commonNodeSchema.extend({ type: z.literal("store-read") }),
  cycle: "participant",
  validate: (node) =>
    !node.input || !("key" in node.input)
      ? [`Node '${node.id}' must declare input.key`]
      : [],
  execute: async (_node, { input, context }) => {
    if (typeof input.key !== "string")
      return failure("STORE_KEY_INVALID", "Store key must be a string");
    if (Object.prototype.hasOwnProperty.call(context.store, input.key))
      return { status: "success", output: context.store[input.key] };
    if (Object.prototype.hasOwnProperty.call(input, "default"))
      return { status: "success", output: input.default };
    return failure(
      "STORE_KEY_NOT_FOUND",
      `Store key '${input.key}' was not found`,
    );
  },
};
