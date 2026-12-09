import { randomUUID } from "node:crypto";
import { z } from "zod";
import type {
  InteractionQuestion,
  InteractionRequest,
  WorkflowNodeBase,
} from "../../workflow/contracts";
import type { NodeTypeDefinition } from "../registry";
import { commonNodeSchema, failure, failureFromError } from "../common";
import { snapshotWorkflowState } from "../../runners/built-in/state";
import { snapshotResourceCache } from "../../runners/built-in/resources";
import {
  ToolsetInvocationError,
  ToolsetSuspensionError,
} from "../../toolsets/catalog";

/**
 * Invokes an allowed workflow tool using the evaluated tool name and
 * arguments. Tools marked for approval request interaction confirmation and suspend
 * through a checkpoint when the answer is deferred.
 */
export interface ToolCallNodeDef extends WorkflowNodeBase {
  type: "tool-call";
}
/** Runtime definition for tool call node. */
export const toolCallNodeDefinition: NodeTypeDefinition<ToolCallNodeDef> = {
  type: "tool-call",
  schema: commonNodeSchema.extend({ type: z.literal("tool-call") }),
  executionMode: "sequential",
  cycle: "participant",
  execute: async (node, { input, context, runtime }) => {
    const tool = input.tool,
      args = input.arguments,
      callId = input.callId;
    if (
      typeof tool !== "string" ||
      typeof args !== "object" ||
      args === null ||
      Array.isArray(args)
    )
      return failure(
        "TOOL_CALL_INVALID",
        "Tool call is invalid or not allowed",
      );
    const argumentsValue = args as Record<string, unknown>;
    const invoke = async (approvedCapabilityId?: string) => {
      try {
        return {
          status: "success" as const,
          output: await runtime!.callTool(
            tool,
            argumentsValue,
            approvedCapabilityId,
          ),
        };
      } catch (error) {
        if (error instanceof ToolsetSuspensionError) return error.envelope;
        if (error instanceof Error && error.name === "RunCancelledError")
          throw error;
        if (
          error instanceof ToolsetInvocationError &&
          [
            "CONSENT_REQUIRED",
            "TOOL_NOT_DECLARED",
            "TOOL_DENIED",
            "GRANT_SCOPE_MISMATCH",
          ].includes(error.code)
        )
          return failure(error.code, error.message, error.details);
        return failureFromError(
          error,
          error instanceof ToolsetInvocationError
            ? error.code
            : "TOOL_CALL_FAILED",
          "The tool call failed.",
        );
      }
    };
    const decision = await runtime!.authorizeTool(tool, argumentsValue);
    if (decision.action === "deny")
      return failure(
        decision.reason,
        decision.reason === "TOOL_NOT_DECLARED"
          ? "Tool call is invalid or not allowed"
          : `Tool '${tool}' is denied by policy`,
      );
    const descriptor = context.tools.find(
      (candidate) => candidate.name === tool,
    );
    if (!descriptor)
      return failure(
        "TOOL_CALL_INVALID",
        "Tool call is invalid or not available",
      );
    if (decision.action === "allow") return invoke();
    if (runtime?.options.consentAvailable === false)
      return failure(
        "CONSENT_REQUIRED",
        `Tool '${tool}' requires consent but this launch has no consent route`,
        decision,
      );
    const question: InteractionQuestion = {
      id: randomUUID(),
      nodeId: node.id,
      kind: "approval",
      prompt: `Allow tool '${tool}' to run?`,
      toolCall: {
        tool,
        arguments: argumentsValue,
        callId: typeof callId === "string" ? callId : undefined,
        capabilityId: decision.capabilityId,
      },
    };
    const request: InteractionRequest = {
      questions: [question],
      private: runtime?.options.interactionRequest?.private ?? false,
      broadcasted: runtime?.options.interactionRequest?.broadcasted ?? false,
    };
    const response = runtime?.options.interactionCallback
      ? await runtime.options.interactionCallback(request, context)
      : { status: "deferred" as const };
    if (response.status === "answered") {
      const approved =
        response.answer === true ||
        (typeof response.answer === "object" &&
          response.answer !== null &&
          (response.answer as { approved?: unknown }).approved === true);
      return approved
        ? await invoke(decision.capabilityId)
        : failure("TOOL_CALL_REJECTED", `Tool '${tool}' was rejected`);
    }
    if (!runtime?.options.workflowCheckpointStore)
      return failure(
        "INTERACTION_INPUT_UNAVAILABLE",
        "Deferred interaction input requires a workflow checkpoint store",
      );
    const continuationId =
      await runtime.options.workflowCheckpointStore.createWorkflow({
        workflow: runtime.workflow,
        context,
        state: snapshotWorkflowState(context),
        resourceValues: snapshotResourceCache(context),
        nodeId: node.id,
        request,
        pendingToolCall: question.toolCall,
        parents: runtime.options.checkpointParents,
        permissions: [...(runtime.options.permissions ?? [])],
        authorization: runtime.options.authorization,
        sessionId: runtime.options.sessionId,
      });
    return { status: "suspended", continuationId, request };
  },
};
