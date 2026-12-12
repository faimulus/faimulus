import type { NodeRegistry } from "../../nodes/registry";
import type {
  NodeExecutionEnvelope,
  WorkflowConnection,
  WorkflowContext,
  WorkflowDocument,
  WorkflowNode,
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
  failureEnvelope,
  failureEnvelopeFromError,
  validateJsonSchema,
} from "./execution-result";
import { readWorkflowState } from "./state";

/** Schedules ready nodes of an acyclic graph and tracks completion of their routes. */
export async function runScheduledWorkflow(
  workflow: WorkflowDocument,
  flowInput: unknown,
  options: RunWorkflowOptions,
  nodeRegistry: NodeRegistry,
  { execute, readResource }: WorkflowNodeRunner,
  validationWarnings: ReturnType<typeof validateWorkflow>,
  workflowContext: WorkflowContext,
  workflowStartedAtMs: number,
): Promise<WorkflowRunResult> {
  const incoming = new Map<string, WorkflowConnection[]>();
  const outgoing = new Map<string, WorkflowConnection[]>();
  for (const connection of workflow.connections) {
    incoming.set(connection.to, [
      ...(incoming.get(connection.to) ?? []),
      connection,
    ]);
    outgoing.set(connection.from, [
      ...(outgoing.get(connection.from) ?? []),
      connection,
    ]);
  }

  // Node state tracks execution eligibility and outcome. Edge state is separate
  // because a successful node activates only the edge matching its chosen route.
  type NodeState =
    "pending" | "running" | "success" | "failure" | "suspended" | "inactive";
  type EdgeState = "active" | "inactive";
  const states = new Map(
    workflow.nodes.map((node) => [node.id, "pending" as NodeState]),
  );
  const edgeStates = new Map<WorkflowConnection, EdgeState>();
  const envelopes: Record<string, NodeExecutionEnvelope> = {};
  const completedNodes: NodeInputContext["nodes"] = {};
  let failureSeen = false;
  let suspensionSeen = false;

  if (options.resumeFrom) {
    // Reconstruct both node and edge state. Merely marking nodes successful is
    // insufficient because readiness depends on the route each node selected.
    for (const [nodeId, envelope] of Object.entries(options.resumeFrom.nodes)) {
      if (envelope.status !== "success") continue;
      envelopes[nodeId] = envelope;
      states.set(nodeId, "success");
      completedNodes[nodeId] = {
        output: envelope.output,
        metadata: envelope.metadata,
      };
    }
    envelopes[options.resumeFrom.nodeId] = options.resumeFrom.envelope;
    states.set(options.resumeFrom.nodeId, "success");
    completedNodes[options.resumeFrom.nodeId] = {
      output: options.resumeFrom.envelope.output,
      metadata: options.resumeFrom.envelope.metadata,
    };
    for (const [nodeId, envelope] of Object.entries(envelopes)) {
      if (envelope.status !== "success") continue;
      const route = envelope.route ?? "default";
      for (const edge of outgoing.get(nodeId) ?? [])
        edgeStates.set(
          edge,
          (edge.route ?? "default") === route ? "active" : "inactive",
        );
    }
  }

  const resolveInactiveNodes = (): void => {
    // Inactivity propagates transitively: when every incoming route is known
    // inactive, the node cannot run and none of its outgoing edges can activate.
    let changed = true;
    while (changed) {
      changed = false;
      for (const node of workflow.nodes) {
        if (node.id === workflow.start || states.get(node.id) !== "pending")
          continue;
        const edges = incoming.get(node.id) ?? [];
        if (
          edges.length > 0 &&
          edges.every((edge) => edgeStates.has(edge)) &&
          edges.every((edge) => edgeStates.get(edge) === "inactive")
        ) {
          states.set(node.id, "inactive");
          for (const edge of outgoing.get(node.id) ?? [])
            edgeStates.set(edge, "inactive");
          changed = true;
        }
      }
    }
  };

  const readyNodes = (): WorkflowNode[] =>
    workflow.nodes.filter((node) => {
      if (states.get(node.id) !== "pending") return false;
      if (node.id === workflow.start) return true;
      const edges = incoming.get(node.id) ?? [];
      return (
        // Wait until every predecessor has resolved its route. At joins this
        // prevents a fast branch from starting the node before slower branches
        // have either activated or deactivated their incoming edges.
        edges.length > 0 &&
        edges.every((edge) => edgeStates.has(edge)) &&
        edges.some((edge) => edgeStates.get(edge) === "active")
      );
    });

  const runNode = async (node: WorkflowNode): Promise<void> => {
    states.set(node.id, "running");
    await options.beforeNode?.(node.id);
    await options.onNodeStart?.(node.id);
    let evaluatedInput: Record<string, unknown>;
    try {
      const activeIncoming = (incoming.get(node.id) ?? []).filter(
        (edge) => edgeStates.get(edge) === "active",
      );
      const previousNode =
        // `$previous` is intentionally defined only for a single active parent;
        // joins must address predecessor outputs explicitly by node ID.
        activeIncoming.length === 1
          ? completedNodes[activeIncoming[0].from]
          : undefined;
      ({ input: evaluatedInput } = await resolveNodeInput(node.input, {
        flow: { input: flowInput },
        nodes: completedNodes,
        previous: previousNode ? { output: previousNode.output } : null,
        readResource,
        context: workflowContext,
        readState: (field, name) =>
          readWorkflowState(workflowContext, node.id, field, name),
      }));
    } catch (error) {
      const envelope = failureEnvelopeFromError(
        error,
        "EXPRESSION_EVALUATION_FAILED",
        "Node input could not be evaluated.",
      );
      envelopes[node.id] = envelope;
      states.set(node.id, "failure");
      failureSeen = true;
      for (const edge of outgoing.get(node.id) ?? [])
        edgeStates.set(edge, "inactive");
      await options.onNodeEnd?.(node.id, envelope);
      return;
    }

    if (node.inputSchema) {
      // Validate after expressions are resolved so the schema sees the exact
      // value that will be passed to the executor.
      const validation = validateJsonSchema(node.inputSchema, evaluatedInput);
      if (!validation.valid) {
        const envelope = failureEnvelope(
          "INPUT_VALIDATION_FAILED",
          `Input validation failed for node '${node.id}'`,
          validation.details,
        );
        envelopes[node.id] = envelope;
        states.set(node.id, "failure");
        failureSeen = true;
        for (const edge of outgoing.get(node.id) ?? [])
          edgeStates.set(edge, "inactive");
        await options.onNodeEnd?.(node.id, envelope);
        return;
      }
    }

    const executed = await execute(node, evaluatedInput);
    const envelope = completeNodeOutput(workflowContext, node, executed, true);

    envelopes[node.id] = envelope;
    await options.onNodeEnd?.(node.id, envelope);

    if (envelope.status === "failure") {
      // A failed or suspended node cannot activate downstream routes. Already
      // running siblings are allowed to settle, but no new work is scheduled.
      states.set(node.id, "failure");
      failureSeen = true;
      for (const edge of outgoing.get(node.id) ?? [])
        edgeStates.set(edge, "inactive");
      return;
    }
    if (envelope.status === "suspended") {
      states.set(node.id, "suspended");
      suspensionSeen = true;
      for (const edge of outgoing.get(node.id) ?? [])
        edgeStates.set(edge, "inactive");
      return;
    }

    states.set(node.id, "success");
    completedNodes[node.id] = {
      output: envelope.output,
      metadata: envelope.metadata,
    };
    workflowContext.nodes[node.id] = completedNodes[node.id];
    workflowContext.history.push({
      sequence: workflowContext.history.length,
      nodeId: node.id,
      envelope,
    });
    const selectedRoute = envelope.route ?? "default";
    for (const edge of outgoing.get(node.id) ?? []) {
      edgeStates.set(
        edge,
        (edge.route ?? "default") === selectedRoute ? "active" : "inactive",
      );
    }
  };

  const running = new Map<string, Promise<void>>();
  while (true) {
    resolveInactiveNodes();
    if (!failureSeen && !suspensionSeen) {
      const ready = readyNodes();
      const parallel = ready.filter(
        (node) => nodeRegistry.get(node.type).executionMode !== "sequential",
      );
      // Sequential nodes can checkpoint shared context. Drain parallel work
      // first and run one such node at a time so snapshots lose no completions.
      const scheduled = options.sequential
        ? ready.slice(0, 1)
        : parallel.length > 0
          ? parallel
          : running.size === 0
            ? ready.slice(0, 1)
            : [];
      for (const node of scheduled) {
        running.set(node.id, runNode(node));
        if (options.sequential) break;
      }
    }
    if (running.size === 0) break;
    const completedId = await Promise.race(
      // Remove tasks as they settle, then recompute readiness. This permits
      // independent branches to run concurrently without waiting for a batch.
      [...running].map(([nodeId, execution]) => execution.then(() => nodeId)),
    );
    running.delete(completedId);
  }

  resolveInactiveNodes();
  if (failureSeen) {
    const failedNode = workflow.nodes.find(
      (node) => states.get(node.id) === "failure",
    )!;
    return buildResult(
      "failure",
      failedNode.id,
      envelopes[failedNode.id],
      envelopes,
      workflowStartedAtMs,
      validationWarnings,
      workflowContext,
    );
  }
  if (suspensionSeen) {
    const suspendedNode = workflow.nodes.find(
      (node) => states.get(node.id) === "suspended",
    )!;
    return buildResult(
      "suspended",
      suspendedNode.id,
      envelopes[suspendedNode.id],
      envelopes,
      workflowStartedAtMs,
      validationWarnings,
      workflowContext,
    );
  }

  const successful = workflow.nodes.filter(
    (node) => states.get(node.id) === "success",
  );
  const terminal = successful.filter((node) =>
    (outgoing.get(node.id) ?? []).every(
      (edge) => edgeStates.get(edge) !== "active",
    ),
  );
  // Document order is the stable tie-breaker when multiple successful branches
  // terminate independently.
  const finalNode = terminal.at(-1) ?? successful.at(-1);
  if (!finalNode) throw new Error("Workflow did not execute any nodes");
  return buildResult(
    "success",
    finalNode.id,
    envelopes[finalNode.id],
    envelopes,
    workflowStartedAtMs,
    validationWarnings,
    workflowContext,
  );
}
