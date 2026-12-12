import path from "node:path";
import { z } from "zod";
import type { WorkflowNodeBase } from "../../workflow/contracts";
import type { NodeTypeDefinition } from "../registry";
import { executeScript } from "./executor";
import { commonNodeSchema, failure, requireNonEmpty } from "../common";

/**
 * Executes a TypeScript/JavaScript `main` function with the resolved node
 * inputs. Source may be embedded or loaded from a bounded workflow-relative
 * file, and execution is constrained by the node timeout.
 */
export type ScriptSource =
  | { inline: string; content?: never; path?: never }
  | { content: string; inline?: never; path?: string };
/** Data contract describing script node def. */
export interface ScriptNodeDef extends WorkflowNodeBase {
  type: "script";
  script: { language?: string; source: ScriptSource; permissions?: unknown };
}

const scriptSourceSchema = z.union([
  z.object({ inline: z.string().trim().min(1) }).strict(),
  z.object({ content: z.string(), path: z.string().optional() }).strict(),
]);
/** Runtime definition for script node. */
export const scriptNodeDefinition: NodeTypeDefinition<ScriptNodeDef> = {
  type: "script",
  schema: commonNodeSchema.extend({
    type: z.literal("script"),
    script: z
      .object({
        language: z.string().optional(),
        source: scriptSourceSchema,
        permissions: z.unknown().optional(),
      })
      .passthrough(),
  }),
  validate: (node) =>
    !node.script?.source
      ? [`Node '${node.id}' is missing script.source`]
      : "inline" in node.script.source
        ? requireNonEmpty(
            node.script.source.inline,
            `Node '${node.id}' has an empty script.source.inline`,
          )
        : requireNonEmpty(
            node.script.source.content,
            `Node '${node.id}' has an empty script.source.content`,
          ),
  warnings: (node) =>
    node.script.permissions
      ? [
          {
            code: "SCRIPT_PERMISSIONS_DECLARED",
            message: `Script node '${node.id}' declares permissions that are parsed but not enforced in v1`,
            nodeId: node.id,
          },
        ]
      : [],
  load: async (node, context) => {
    if (!("inline" in node.script.source)) return node;
    const inline = node.script.source.inline;
    if (!inline) return node;
    const loaded = await context.readText(inline);
    return { ...node, script: { ...node.script, source: loaded } };
  },
  execute: async (node, { input, runtime }) => {
    const source = node.script.source;
    if (!("content" in source) || typeof source.content !== "string")
      return failure(
        "CONFIGURATION_ERROR",
        `Script node '${node.id}' source was not resolved`,
      );
    return executeScript(
      source.content,
      source.path ?? path.resolve(process.cwd(), `${node.id}.ts`),
      input,
      node.timeoutMs,
      runtime?.options.signal,
    );
  },
};
