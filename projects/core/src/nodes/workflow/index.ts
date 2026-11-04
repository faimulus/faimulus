import { z } from "zod";
import type { WorkflowNodeBase } from "../../workflow/contracts";
import type { NodeTypeDefinition } from "../registry";
import { commonNodeSchema, requireNonEmpty } from "../common";

/** Data contract describing workflow node def. */
export interface WorkflowNodeDef extends WorkflowNodeBase {
  type: "workflow";
  workflow: string;
}

/** Runtime definition for workflow node. */
export const workflowNodeDefinition: NodeTypeDefinition<WorkflowNodeDef> = {
  type: "workflow",
  executionMode: "sequential",
  schema: commonNodeSchema.extend({
    type: z.literal("workflow"),
    workflow: z.string().trim().min(1),
  }),
  validate: (node) =>
    requireNonEmpty(
      node.workflow,
      `Node '${node.id}' is missing its workflow name`,
    ),
  preflight: (node, context) => context?.workflowCatalog.get(node.workflow),
  execute: (node, { input, runtime }) =>
    runtime!.callWorkflow(node.workflow, input, node.id),
};
