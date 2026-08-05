import { z } from "zod";
import type { WorkflowNodeBase } from "../../workflow/contracts";
import type { NodeTypeDefinition } from "../registry";
import { commonNodeSchema, failure, failureFromError } from "../common";
import { isMemoryTargetError, resolveMemoryTarget } from "../memory-target";

/** Saves one JSON value to a named or session-scoped memory. */
export interface MemoryValueSaveNodeDef extends WorkflowNodeBase {
  type: "memory-value-save";
}

/** Runtime definition for memory value save node. */
export const memoryValueSaveNodeDefinition: NodeTypeDefinition<MemoryValueSaveNodeDef> =
  {
    type: "memory-value-save",
    schema: commonNodeSchema.extend({ type: z.literal("memory-value-save") }),
    cycle: "participant",
    validate: (node) =>
      !node.input ||
      !("memory" in node.input) ||
      !("key" in node.input) ||
      !("value" in node.input)
        ? [
            `Node '${node.id}' must declare input.memory, input.key and input.value`,
          ]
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
        await catalog
          .get(target.name, "key-value")
          .write(target, input.key, input.value);
        return { status: "success", output: structuredClone(input.value) };
      } catch (error) {
        return failureFromError(
          error,
          "MEMORY_VALUE_SAVE_FAILED",
          "The memory value could not be saved.",
        );
      }
    },
  };
