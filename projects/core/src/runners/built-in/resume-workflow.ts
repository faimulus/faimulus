import { AiModelCatalog } from "../../ai/catalog";
import { createBuiltInNodeRegistry } from "../../workflow/loader";
import { validateWorkflow } from "../../workflow/validator";
import {
  ToolsetCatalog,
  ToolsetInvocationError,
  ToolsetSuspensionError,
} from "../../toolsets/catalog";
import type {
  NodeExecutionEnvelope,
  WorkflowContext,
  WorkflowDocument,
  WorkflowRunResult,
} from "../../workflow/contracts";
import { WorkflowCatalog } from "../../workflow/catalog";
import { validateInteractionResponse } from "../../workflow/interaction-response";
import type {
  RunWorkflowOptions,
  WorkflowCheckpointStore,
  WorkflowParentFrame,
} from "./contracts";
import {
  WorkflowToolset,
  callContextTool,
  createWorkflowNodeRunner,
  invokeWorkflow,
  runBuiltInWorkflow,
} from "./run-workflow";
import {
  buildResult,
  completeNodeOutput,
  failureEnvelope,
  failureEnvelopeFromError,
  validateJsonSchema,
} from "./execution-result";
import { runRoutedWorkflow } from "./routed-workflow";
import { requiresRoutedTraversal } from "./execution-mode";
import { initializeWorkflowState } from "./state";
import { initializeResourceCache } from "./resources";

/**
 * Consumes a suspended continuation and supplies its interaction response.
 *
 * For approval checkpoints, an affirmative response invokes the pending tool
 * before execution continues. If the checkpoint belongs to a nested workflow,
 * completed results are propagated through the captured parent frames.
 */
export async function resumeWorkflow(
  continuationId: string,
  response: unknown,
  options: RunWorkflowOptions & {
    workflowCheckpointStore: WorkflowCheckpointStore;
  },
): Promise<WorkflowRunResult> {
  // Continuations are single-use to prevent duplicate side effects from retrying
  // the same approval or interaction response.
  const pending =
    await options.workflowCheckpointStore.getWorkflow(continuationId);
  if (pending) {
    const problem = validateInteractionResponse(pending.request, response);
    if (problem) throw new Error(problem);
  }
  const checkpoint =
    await options.workflowCheckpointStore.consumeWorkflow(continuationId);
  if (!checkpoint)
    throw new Error(
      `Workflow checkpoint '${continuationId}' was not found or was already consumed`,
    );
  const { workflow, context, nodeId } = checkpoint;
  initializeWorkflowState(workflow, context, checkpoint.state);
  initializeResourceCache(context, checkpoint.resourceValues);
  const parents = checkpoint.parents ?? [];
  const registry = options.nodeRegistry ?? createBuiltInNodeRegistry();
  const models = options.modelCatalog ?? new AiModelCatalog();
  const workflows = options.workflowCatalog ?? new WorkflowCatalog();
  const baseToolsets = options.toolsetCatalog ?? new ToolsetCatalog();
  const effectiveToolsets = new ToolsetCatalog(baseToolsets.entries());
  effectiveToolsets.register("workflow", new WorkflowToolset(workflows));
  const nestedOptions: RunWorkflowOptions & {
    workflowCheckpointStore: WorkflowCheckpointStore;
  } = {
    ...options,
    workflowCatalog: workflows,
    toolsetCatalog: baseToolsets,
    checkpointParents: parents,
    permissions: checkpoint.permissions ?? options.permissions,
    authorization: checkpoint.authorization ?? options.authorization,
    sessionId: checkpoint.sessionId ?? options.sessionId,
    interactionRequest: {
      private: checkpoint.request.private,
      broadcasted: checkpoint.request.broadcasted,
    },
  };
  let output = response;
  if (checkpoint.pendingToolCall) {
    // Approval responses accept either a bare boolean or the object form used by
    // API clients. Any other response is a rejection.
    const approved =
      response === true ||
      (typeof response === "object" &&
        response !== null &&
        (response as { approved?: unknown }).approved === true);
    if (!approved) {
      const envelope = failureEnvelope(
        "TOOL_CALL_REJECTED",
        `Tool '${checkpoint.pendingToolCall.tool}' was rejected`,
      );
      return unwindWorkflowResult(
        buildResult(
          "failure",
          nodeId,
          envelope,
          { [nodeId]: envelope },
          Date.now(),
          [],
          context,
        ),
        parents,
        nestedOptions,
      );
    }
    const capabilityId = checkpoint.request.questions.find(
      ({ toolCall }) => toolCall?.tool === checkpoint.pendingToolCall?.tool,
    )?.toolCall?.capabilityId;
    const approvedOptions: typeof nestedOptions = capabilityId
      ? {
          ...nestedOptions,
          authorization: {
            ...(nestedOptions.authorization ?? {
              trigger: "internal" as const,
              grants: [],
              issuedAt: new Date().toISOString(),
            }),
            grants: [
              ...(nestedOptions.authorization?.grants ?? []),
              {
                capabilityId,
                tool: checkpoint.pendingToolCall.tool,
                arguments: {
                  type: "object",
                  const: checkpoint.pendingToolCall.arguments,
                },
              },
            ],
          },
        }
      : nestedOptions;
    try {
      // Execute an approved tool only now; it was intentionally not invoked when
      // the checkpoint was created.
      output = await callContextTool(
        checkpoint.pendingToolCall.tool,
        checkpoint.pendingToolCall.arguments,
        workflow,
        effectiveToolsets,
        (name, input) =>
          invokeWorkflow(
            name,
            input,
            nodeId,
            workflow,
            context,
            approvedOptions,
            registry,
            models,
          ),
        approvedOptions,
      );
    } catch (error) {
      if (error instanceof ToolsetSuspensionError)
        return buildResult(
          "suspended",
          nodeId,
          error.envelope,
          { [nodeId]: error.envelope },
          Date.now(),
          [],
          context,
        );
      const policyCodes = new Set([
        "CONSENT_REQUIRED",
        "TOOL_NOT_DECLARED",
        "TOOL_DENIED",
        "GRANT_SCOPE_MISMATCH",
      ]);
      const envelope =
        error instanceof ToolsetInvocationError && policyCodes.has(error.code)
          ? failureEnvelope(error.code, error.message, error.details)
          : failureEnvelopeFromError(
              error,
              error instanceof ToolsetInvocationError
                ? error.code
                : "TOOL_CALL_FAILED",
              "The tool call failed.",
            );
      return unwindWorkflowResult(
        buildResult(
          "failure",
          nodeId,
          envelope,
          { [nodeId]: envelope },
          Date.now(),
          [],
          context,
        ),
        parents,
        approvedOptions,
      );
    }
  }
  // Preserve the literal interaction response for auditing, even when the node output
  // is replaced by the result of an approved tool call.
  for (const question of checkpoint.request.questions)
    context.store[`interaction:${question.id}`] = structuredClone(
      checkpoint.request.questions.length > 1 && isRecord(response)
        ? response[question.id]
        : response,
    );
  const envelope = completeNodeOutput(
    context,
    workflow.nodes.find((node) => node.id === nodeId)!,
    { status: "success", output },
  );
  if (envelope.status !== "success") {
    await nestedOptions.onNodeEnd?.(nodeId, envelope);
    return unwindWorkflowResult(
      buildResult(
        envelope.status,
        nodeId,
        envelope,
        { [nodeId]: envelope },
        Date.now(),
        [],
        context,
      ),
      parents,
      nestedOptions,
    );
  }
  context.nodes[nodeId] = { output };
  context.history.push({ sequence: context.history.length, nodeId, envelope });
  await nestedOptions.onNodeEnd?.(nodeId, envelope);
  const result = await continueWorkflow(
    workflow,
    context,
    nodeId,
    envelope,
    nestedOptions,
  );
  return unwindWorkflowResult(result, parents, nestedOptions);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function continueWorkflow(
  workflow: WorkflowDocument,
  context: WorkflowContext,
  nodeId: string,
  envelope: Extract<NodeExecutionEnvelope, { status: "success" }>,
  options: RunWorkflowOptions,
): Promise<WorkflowRunResult> {
  if (!requiresRoutedTraversal(workflow)) {
    // Restore every completed node and its selected route. This keeps upstream
    // side effects from repeating and activates all branches after the response.
    const nodes: Record<string, NodeExecutionEnvelope> = {};
    for (const entry of context.history)
      if (entry.envelope.status === "success")
        nodes[entry.nodeId] = entry.envelope;
    return runBuiltInWorkflow(workflow, context.input, {
      ...options,
      context,
      resumeFrom: { nodeId, envelope, nodes },
    });
  }
  const next = workflow.connections.find(
    (edge) => edge.from === nodeId && (edge.route ?? "default") === "default",
  );
  if (!next)
    return buildResult(
      "success",
      nodeId,
      envelope,
      { [nodeId]: envelope },
      Date.now(),
      [],
      context,
    );
  const registry = options.nodeRegistry ?? createBuiltInNodeRegistry();
  const workflows = options.workflowCatalog ?? new WorkflowCatalog();
  const toolsets = new ToolsetCatalog(options.toolsetCatalog?.entries());
  toolsets.register("workflow", new WorkflowToolset(workflows));
  const routedOptions = { ...options, context };
  const nodeRunner = createWorkflowNodeRunner(
    workflow,
    context,
    routedOptions,
    registry,
    options.modelCatalog ?? new AiModelCatalog(),
    toolsets,
  );
  return runRoutedWorkflow(
    workflow,
    context.input,
    routedOptions,
    nodeRunner,
    validateWorkflow(workflow, registry),
    context,
    next.to,
    envelope,
  );
}

async function unwindWorkflowResult(
  initial: WorkflowRunResult,
  parentFrames: readonly WorkflowParentFrame[],
  options: RunWorkflowOptions & {
    workflowCheckpointStore: WorkflowCheckpointStore;
  },
): Promise<WorkflowRunResult> {
  // Replay the call stack from the innermost suspended workflow toward the root.
  // Each successful child result becomes the caller node's successful envelope.
  let result = initial;
  const parents = [...parentFrames];
  while (parents.length > 0 && result.status !== "suspended") {
    const frame = parents.pop()!;
    const remaining = [...parents];
    if (result.status === "failure") {
      // Translate a child's internal failure into a failure at the caller node;
      // this preserves abstraction while retaining the original details.
      const childError =
        result.finalEnvelope.status === "failure"
          ? result.finalEnvelope.error
          : { message: "Unknown nested workflow failure" };
      const envelope = failureEnvelope(
        "NESTED_WORKFLOW_FAILED",
        `Workflow '${frame.workflowName}' failed: ${childError.message}`,
        {
          workflow: frame.workflowName,
          finalNodeId: result.finalNodeId,
          error: childError,
        },
      );
      result = buildResult(
        "failure",
        frame.nodeId,
        envelope,
        { [frame.nodeId]: envelope },
        Date.now(),
        [],
        frame.context,
      );
      continue;
    }

    const output = result.finalEnvelope.output;
    const workflowEntry = options.workflowCatalog?.get(frame.workflowName);
    if (workflowEntry?.outputSchema !== undefined) {
      const validation = validateJsonSchema(workflowEntry.outputSchema, output);
      if (!validation.valid) {
        const invalidOutput = failureEnvelope(
          "WORKFLOW_OUTPUT_VALIDATION_FAILED",
          `Output validation failed for workflow '${frame.workflowName}'`,
          validation.details,
        );
        result = buildResult(
          "failure",
          frame.nodeId,
          invalidOutput,
          { [frame.nodeId]: invalidOutput },
          Date.now(),
          [],
          frame.context,
        );
        continue;
      }
    }
    initializeWorkflowState(frame.workflow, frame.context, frame.state);
    initializeResourceCache(frame.context, frame.resourceValues);
    const envelope = completeNodeOutput(
      frame.context,
      frame.workflow.nodes.find((node) => node.id === frame.nodeId)!,
      {
        status: "success",
        output,
        metadata: {
          durationMs: result.metadata.durationMs,
          creditsUsed: result.metadata.creditsUsed,
          workflow: frame.workflowName,
          finalNodeId: result.finalNodeId,
        },
      },
    );
    if (envelope.status !== "success") {
      result = buildResult(
        envelope.status,
        frame.nodeId,
        envelope,
        { [frame.nodeId]: envelope },
        Date.now(),
        [],
        frame.context,
      );
      continue;
    }
    frame.context.nodes[frame.nodeId] = {
      output,
      metadata: envelope.metadata,
    };
    frame.context.history.push({
      sequence: frame.context.history.length,
      nodeId: frame.nodeId,
      envelope,
    });
    result = await continueWorkflow(
      frame.workflow,
      frame.context,
      frame.nodeId,
      envelope,
      {
        ...options,
        checkpointParents: remaining,
        permissions: frame.permissions ?? [],
        authorization: frame.authorization,
      },
    );
  }
  return result;
}
