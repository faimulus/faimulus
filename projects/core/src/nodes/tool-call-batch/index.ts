import { z } from "zod";
import type { WorkflowNodeBase } from "../../workflow/contracts";
import type { NodeTypeDefinition } from "../registry";
import {
  ToolsetInvocationError,
  ToolsetSuspensionError,
} from "../../toolsets/catalog";
import type { ToolCallBatchRequest } from "./types";
import { commonNodeSchema, failure, failureFromError } from "../common";

const MAX_BATCH_CALLS = 100;

export interface ToolCallBatchNodeDef extends WorkflowNodeBase {
  type: "tool-call-batch";
  maxCalls?: number;
}

export const toolCallBatchNodeDefinition: NodeTypeDefinition<ToolCallBatchNodeDef> =
  {
    type: "tool-call-batch",
    schema: commonNodeSchema.extend({
      type: z.literal("tool-call-batch"),
      maxCalls: z.number().int().min(1).max(MAX_BATCH_CALLS).optional(),
    }),
    executionMode: "sequential",
    execute: async (node, { input, context, runtime }) => {
      if (!Array.isArray(input.calls))
        return failure(
          "TOOL_CALL_BATCH_INVALID",
          "Tool-call batch input must be an array.",
        );

      const maxCalls = node.maxCalls ?? MAX_BATCH_CALLS;
      if (input.calls.length > maxCalls)
        return failure(
          "TOOL_CALL_BATCH_LIMIT_EXCEEDED",
          "Tool-call batch contains " +
            input.calls.length +
            " calls; the configured limit is " +
            maxCalls +
            ".",
        );
      if (!runtime)
        return failure(
          "CONFIGURATION_ERROR",
          "Tool-call batch runtime services are unavailable.",
        );

      const results: Array<ToolCallBatchRequest & { output: unknown }> = [];
      for (const [index, rawCall] of input.calls.entries()) {
        if (
          typeof rawCall !== "object" ||
          rawCall === null ||
          Array.isArray(rawCall) ||
          typeof (rawCall as Record<string, unknown>).tool !== "string" ||
          typeof (rawCall as Record<string, unknown>).arguments !== "object" ||
          (rawCall as Record<string, unknown>).arguments === null ||
          Array.isArray((rawCall as Record<string, unknown>).arguments)
        )
          return failure(
            "TOOL_CALL_BATCH_INVALID",
            "Tool-call batch item " +
              (index + 1) +
              " must contain a tool name and arguments object.",
          );

        const call = rawCall as ToolCallBatchRequest;
        const descriptor = context.tools.find(
          (tool) => tool.name === call.tool,
        );
        if (!descriptor)
          return failure(
            "TOOL_CALL_INVALID",
            "Tool '" +
              call.tool +
              "' is not declared or available to this workflow.",
          );

        const decision = await runtime.authorizeTool(call.tool, call.arguments);
        if (decision.action === "deny")
          return failure(
            decision.reason,
            "Tool '" + call.tool + "' is denied by workflow or host policy.",
            decision,
          );
        if (decision.action === "ask")
          return failure(
            "CONSENT_REQUIRED",
            "Tool '" +
              call.tool +
              "' requires approval; batch calls run only under an allow policy.",
            decision,
          );

        try {
          const output = await runtime.callTool(call.tool, call.arguments);
          results.push({ ...call, output });
        } catch (error) {
          if (error instanceof Error && error.name === "RunCancelledError")
            throw error;
          if (error instanceof ToolsetSuspensionError) return error.envelope;
          return failureFromError(
            error,
            error instanceof ToolsetInvocationError
              ? error.code
              : "TOOL_CALL_FAILED",
            "Tool-call batch item " + (index + 1) + " failed.",
          );
        }
      }

      return { status: "success", output: { results } };
    },
  };
