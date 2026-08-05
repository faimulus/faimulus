import { z } from "zod";
import type { WorkflowNodeBase } from "../../workflow/contracts";
import type { NodeTypeDefinition } from "../registry";
import { commonNodeSchema, metadata } from "../common";

/**
 * Joins two or more incoming workflow branches. Scheduling waits for the
 * active predecessors, then this node forwards their combined resolved input
 * unchanged.
 */
export interface JoinNodeDef extends WorkflowNodeBase {
  type: "join";
}

/** Runtime definition for join node. */
export const joinNodeDefinition: NodeTypeDefinition<JoinNodeDef> = {
  type: "join",
  schema: commonNodeSchema.extend({ type: z.literal("join") }),
  validateGraph: (node, context) =>
    context.incomingCount < 2
      ? [`Join node '${node.id}' must have at least two incoming connections`]
      : [],
  execute: async (_node, { input }) => ({
    status: "success",
    output: input,
    metadata: metadata(Date.now(), "join"),
  }),
};
