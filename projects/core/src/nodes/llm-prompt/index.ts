import { z } from "zod";
import { AI_MODEL_ROLE_PATTERN } from "../../ai/catalog";
import { AI_MODEL_ROLES } from "../../ai/contracts";
import type { AiUsage } from "../../ai/contracts";
import type { WorkflowNodeBase } from "../../workflow/contracts";
import type { NodeTypeDefinition } from "../registry";
import { commonNodeSchema, failureFromError, metadata } from "../common";
import { loadPrompt, promptSchema, toolsetBindings } from "../ai-shared";

/**
 * Sends the resolved node input and an optional prompt template to the model
 * selected by role. Prompt text may be loaded from a bounded external file,
 * and configured toolsets are exposed to the model invocation.
 */
export interface LlmPromptNodeDef extends WorkflowNodeBase {
  type: "llm-prompt";
  model?: { role: string };
  prompt?: { template: string };
  output?: { format?: string };
  toolsetNames?: string[];
}
/** Runtime definition for llm prompt node. */
export const llmPromptNodeDefinition: NodeTypeDefinition<LlmPromptNodeDef> = {
  type: "llm-prompt",
  schema: commonNodeSchema.extend({
    type: z.literal("llm-prompt"),
    model: z
      .object({ role: z.string().trim().regex(AI_MODEL_ROLE_PATTERN) })
      .strict()
      .optional(),
    prompt: promptSchema(z).optional(),
    output: z
      .object({ format: z.string().optional() })
      .passthrough()
      .optional(),
    toolsetNames: z
      .array(z.string().trim().min(1))
      .refine(
        (roles) => new Set(roles).size === roles.length,
        "Toolset names must be unique",
      )
      .optional(),
  }) as z.ZodType<LlmPromptNodeDef>,
  validate: () => [],
  warnings: (node) =>
    !node.outputSchema
      ? [
          {
            code: "AI_NODE_MISSING_OUTPUT_SCHEMA",
            message: `AI node '${node.id}' does not declare outputSchema`,
            nodeId: node.id,
          },
        ]
      : [],
  load: (node, context) => loadPrompt(node, context.readText),
  preflight: (node, context) => {
    context?.modelCatalog.get(node.model?.role ?? AI_MODEL_ROLES.GENERAL);
    for (const name of node.toolsetNames ?? [])
      context?.toolsetCatalog.get(name);
  },
  execute: async (node, { input, context, runtime }) => {
    const started = Date.now();
    let usage: AiUsage | undefined;
    try {
      const role = node.model?.role ?? AI_MODEL_ROLES.GENERAL;
      const output = await runtime!.modelCatalog.get(role).execute({
        input,
        modelRole: role,
        nodeId: node.id,
        prompt: node.prompt,
        toolsets: toolsetBindings(
          node,
          runtime!.toolsetCatalog,
          runtime!.visibleTools?.(context.tools) ?? context.tools,
          runtime!.callTool,
        ),
        onUsage: (reported) => (usage = reported),
      });
      return {
        status: "success",
        output,
        metadata: metadata(started, "llm-prompt", usage),
      };
    } catch (error) {
      if (error instanceof Error && error.name === "RunCancelledError")
        throw error;
      return {
        ...failureFromError(
          error,
          "AI_MODEL_EXECUTION_FAILED",
          "The AI model request failed.",
        ),
        metadata: metadata(started, "llm-prompt", usage),
      };
    }
  },
};
