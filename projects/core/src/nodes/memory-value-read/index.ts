import { z } from "zod";
import type { WorkflowNodeBase } from "../../workflow/contracts";
import type { NodeTypeDefinition } from "../registry";
import { commonNodeSchema, failure, failureFromError } from "../common";
import { isMemoryTargetError, resolveMemoryTarget } from "../memory-target";

/** Reads one JSON value from a named or session-scoped memory. */
export interface MemoryValueReadNodeDef extends WorkflowNodeBase {
  type: "memory-value-read";
}

/** Runtime definition for memory value read node. */
export const memoryValueReadNodeDefinition: NodeTypeDefinition<MemoryValueReadNodeDef> =
  {
    type: "memory-value-read",
    schema: commonNodeSchema.extend({ type: z.literal("memory-value-read") }),
    cycle: "participant",
    validate: (node) =>
      !node.input || !("memory" in node.input) || !("key" in node.input)
        ? [`Node '${node.id}' must declare input.memory and input.key`]
        : [],
    execute: async (_node, { input, runtime }) => {
      const catalog = runtime?.options.memoryCatalog;
      if (!catalog)
        return failure("MEMORY_UNAVAILABLE", "Workflow memory is unavailable");
      if (typeof input.key !== "string" || input.key.trim().length === 0)
        return failure(
          "MEMORY_KEY_INVALID",
          "Memory key must be non-empty text",
        );
      const target = resolveMemoryTarget(input, runtime?.options.sessionId);
      if (isMemoryTargetError(target))
        return failure(target.error.code, target.error.message);
      try {
        const value = await catalog
          .get(target.name, "key-value")
          .read(target, input.key);
        if (value !== undefined)
          return { status: "success", output: structuredClone(value) };
        if (Object.hasOwn(input, "default"))
          return { status: "success", output: structuredClone(input.default) };
        return failure(
          "MEMORY_KEY_NOT_FOUND",
          typeof input.missingMessage === "string" &&
            input.missingMessage.trim()
            ? input.missingMessage
            : `Memory key '${input.key}' was not found`,
        );
      } catch (error) {
        return failureFromError(
          error,
          "MEMORY_READ_FAILED",
          "The memory value could not be read.",
        );
      }
    },
  };
