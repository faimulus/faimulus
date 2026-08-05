import { z } from "zod";
import type { WorkflowNodeBase } from "../../workflow/contracts";
import type { NodeTypeDefinition } from "../registry";
import { commonNodeSchema, failure, failureFromError } from "../common";
import { isMemoryTargetError, resolveMemoryTarget } from "../memory-target";

/** Data contract describing memory file write node def. */
export interface MemoryFileWriteNodeDef extends WorkflowNodeBase {
  type: "memory-file-write";
}

/** Runtime definition for memory file write node. */
export const memoryFileWriteNodeDefinition: NodeTypeDefinition<MemoryFileWriteNodeDef> =
  {
    type: "memory-file-write",
    schema: commonNodeSchema.extend({ type: z.literal("memory-file-write") }),
    cycle: "participant",
    validate: (node) =>
      !node.input || !("memory" in node.input) || !("content" in node.input)
        ? [`Node '${node.id}' must declare input.memory and input.content`]
        : [],
    execute: async (_node, { input, runtime }) => {
      const catalog = runtime?.options.memoryCatalog;
      if (!catalog)
        return failure("MEMORY_UNAVAILABLE", "Workflow memory is unavailable");
      if (typeof input.content !== "string")
        return failure(
          "MEMORY_FILE_CONTENT_INVALID",
          "Memory file content must be text",
        );
      const target = resolveMemoryTarget(input, runtime?.options.sessionId);
      if (isMemoryTargetError(target))
        return failure(target.error.code, target.error.message);
      try {
        await catalog.get(target.name, "file").write(target, input.content);
        return { status: "success", output: input.content };
      } catch (error) {
        return failureFromError(
          error,
          "MEMORY_FILE_WRITE_FAILED",
          "The memory file could not be written.",
        );
      }
    },
  };
