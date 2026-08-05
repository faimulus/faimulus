import { z } from "zod";
import type { WorkflowNodeBase } from "../../workflow/contracts";
import type { NodeTypeDefinition } from "../registry";
import { commonNodeSchema, failure, failureFromError } from "../common";
import { isMemoryTargetError, resolveMemoryTarget } from "../memory-target";

/** Data contract describing memory file read node def. */
export interface MemoryFileReadNodeDef extends WorkflowNodeBase {
  type: "memory-file-read";
}

/** Runtime definition for memory file read node. */
export const memoryFileReadNodeDefinition: NodeTypeDefinition<MemoryFileReadNodeDef> =
  {
    type: "memory-file-read",
    schema: commonNodeSchema.extend({ type: z.literal("memory-file-read") }),
    cycle: "participant",
    validate: (node) =>
      !node.input || !("memory" in node.input)
        ? [`Node '${node.id}' must declare input.memory`]
        : [],
    execute: async (_node, { input, runtime }) => {
      const catalog = runtime?.options.memoryCatalog;
      if (!catalog)
        return failure("MEMORY_UNAVAILABLE", "Workflow memory is unavailable");
      const target = resolveMemoryTarget(input, runtime?.options.sessionId);
      if (isMemoryTargetError(target))
        return failure(target.error.code, target.error.message);
      try {
        const content = await catalog.get(target.name, "file").read(target);
        if (content !== undefined)
          return { status: "success", output: content };
        return failure(
          "MEMORY_FILE_NOT_FOUND",
          typeof input.missingMessage === "string" &&
            input.missingMessage.trim()
            ? input.missingMessage
            : `Memory file '${target.name}' does not exist`,
        );
      } catch (error) {
        return failureFromError(
          error,
          "MEMORY_FILE_READ_FAILED",
          "The memory file could not be read.",
        );
      }
    },
  };
