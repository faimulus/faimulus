import type {
  NodeExecutionEnvelope,
  WorkflowContext,
  WorkflowDocument,
  WorkflowRunResult,
} from "../../workflow/contracts";
import {
  resolveNodeInput,
  type NodeInputContext,
} from "../../workflow/transforms";
import type { validateWorkflow } from "../../workflow/validator";
import type { RunWorkflowOptions, WorkflowNodeRunner } from "./contracts";
import {
  buildResult,
  completeNodeOutput,
  failureEnvelopeFromError,
} from "./execution-result";
import { readWorkflowState } from "./state";

/** Follows one selected route at a time, allowing controlled cycles. */
export async function runRoutedWorkflow(
  workflow: WorkflowDocument,
  flowInput: unknown,
  options: RunWorkflowOptions,
  { execute, readResource }: WorkflowNodeRunner,
  warnings: ReturnType<typeof validateWorkflow>,
  context: WorkflowContext,
  startNodeId = workflow.start,
  previous: NodeInputContext["previous"] = null,
): Promise<WorkflowRunResult> {
  const started = Date.now();
  const byId = new Map(workflow.nodes.map((node) => [node.id, node]));
  let current = startNodeId;
  const envelopes: Record<string, NodeExecutionEnvelope> = {};
  while (true) {
    const node = byId.get(current)!;
    await options.beforeNode?.(node.id);
    await options.onNodeStart?.(node.id);
    let input: Record<string, unknown>;
    try {
      ({ input } = await resolveNodeInput(node.input, {
        flow: { input: flowInput },
        nodes: context.nodes,
        previous,
        readResource,
        context,
        readState: (field, name) =>
          readWorkflowState(context, node.id, field, name),
      }));
    } catch (error) {
      const env = failureEnvelopeFromError(
        error,
        "EXPRESSION_EVALUATION_FAILED",
        "Node input could not be evaluated.",
      );
      return buildResult(
        "failure",
        node.id,
        env,
        envelopes,
        started,
        warnings,
        context,
      );
    }
    const executed = await execute(node, input);
    const envelope = completeNodeOutput(context, node, executed);
    envelopes[node.id] = envelope;
    context.history.push({
      sequence: context.history.length,
      nodeId: node.id,
      envelope,
    });
    await options.onNodeEnd?.(node.id, envelope);
    if (envelope.status !== "success")
      return buildResult(
        envelope.status,
        node.id,
        envelope,
        envelopes,
        started,
        warnings,
        context,
      );
    context.nodes[node.id] = {
      output: envelope.output,
      metadata: envelope.metadata,
    };
    previous = { output: envelope.output };
    const route = envelope.route ?? "default";
    const next = workflow.connections.find(
      (edge) => edge.from === node.id && (edge.route ?? "default") === route,
    );
    if (!next)
      // A successful node with no matching route is a valid terminal node.
      return buildResult(
        "success",
        node.id,
        envelope,
        envelopes,
        started,
        warnings,
        context,
      );
    current = next.to;
  }
}
