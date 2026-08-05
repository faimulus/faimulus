import type { ToolsetBinding } from "../toolsets/contracts";
import type { ToolsetCatalog } from "../toolsets/catalog";
import type { WorkflowToolDescriptor } from "../workflow/contracts";

/** Minimal configuration shared by model-backed nodes that expose toolsets. */
export interface ModelNode {
  toolsetNames?: string[];
}

/**
 * Resolves configured toolset names eagerly and freezes the bindings so model
 * providers cannot replace an association during execution.
 */
export function toolsetBindings(
  node: ModelNode,
  catalog: ToolsetCatalog,
  visibleTools?: readonly WorkflowToolDescriptor[],
  callTool?: (tool: string, args: Record<string, unknown>) => Promise<unknown>,
): readonly ToolsetBinding[] {
  return Object.freeze(
    (node.toolsetNames ?? []).map((name) => {
      const source = catalog.get(name);
      if (!visibleTools || !callTool)
        return Object.freeze({ name, toolset: source });
      const prefix = `${name}/`;
      const allowed = new Set(
        visibleTools
          .filter((tool) => tool.name.startsWith(prefix))
          .map((tool) => tool.name.slice(prefix.length)),
      );
      return Object.freeze({
        name,
        toolset: {
          listTools: async () =>
            (await source.listTools()).filter((tool) => allowed.has(tool.name)),
          callTool: (
            request: import("../toolsets/contracts").ToolCallRequest,
          ) => callTool(`${name}/${request.name}`, request.arguments),
        },
      });
    }),
  );
}

/** Supports an embedded prompt template or a workflow-relative prompt file. */
export const promptSchema = (z: typeof import("zod").z) =>
  z.union([
    z.object({ template: z.string() }).strict(),
    z.object({ inline: z.string().trim().min(1) }).strict(),
  ]);

/** Replaces an external prompt reference with its safely loaded text. */
export async function loadPrompt<
  T extends { prompt?: { template: string } | { inline: string } },
>(
  node: T,
  readText: (path: string) => Promise<{ content: string }>,
): Promise<T> {
  if (!node.prompt || !("inline" in node.prompt)) return node;
  const loaded = await readText(node.prompt.inline);
  return { ...node, prompt: { template: loaded.content } };
}
