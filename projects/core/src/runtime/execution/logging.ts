import type {
  NodeExecutionEnvelope,
  WorkflowDocument,
  WorkflowRunResult,
} from "../../workflow/contracts";
import type { RuntimeLogger } from "../logging";

/** Returns diagnostic metadata without serializing workflow payload contents. */
export function valueSummary(value: unknown): Record<string, unknown> {
  if (value === null) return { outputType: "null" };
  if (Array.isArray(value))
    return { outputType: "array", outputItemCount: value.length };
  if (typeof value === "object")
    return {
      outputType: "object",
      outputKeys: Object.keys(value as object).slice(0, 20),
    };
  if (typeof value === "string")
    return { outputType: "string", outputLength: value.length };
  return { outputType: typeof value };
}

/** Returns the success route selected by a node execution envelope. */
export function envelopeRoute(
  envelope: NodeExecutionEnvelope,
): string | undefined {
  return "route" in envelope ? envelope.route : undefined;
}

/** Extracts a stable error code from a failed node execution envelope. */
export function envelopeErrorCode(
  envelope: NodeExecutionEnvelope,
): string | undefined {
  return envelope.status === "failure" ? envelope.error.code : undefined;
}

/** Extracts a log-safe error message from a failed node execution envelope. */
export function envelopeErrorMessage(
  envelope: NodeExecutionEnvelope,
): string | undefined {
  return envelope.status === "failure" ? envelope.error.message : undefined;
}

/** Emits the common structured log entry for workflow execution start. */
export function logWorkflowStart(
  log: RuntimeLogger,
  workflowPath: string,
  workflow: WorkflowDocument,
): void {
  log.info(
    {
      workflowPath,
      startNodeId: workflow.start,
      nodeCount: workflow.nodes.length,
      connectionCount: workflow.connections.length,
    },
    "workflow execution started",
  );
}

/** Creates node lifecycle hooks that emit consistent structured execution logs. */
export function workflowHooks(
  log: RuntimeLogger,
  workflow: WorkflowDocument,
  options: { includeDiagnostics?: boolean } = {},
) {
  const nodeTypes = new Map(workflow.nodes.map((node) => [node.id, node.type]));
  return {
    onNodeStart(nodeId: string): void {
      log.debug(
        { nodeId, nodeType: nodeTypes.get(nodeId) },
        "workflow node started",
      );
    },
    onNodeEnd(nodeId: string, envelope: NodeExecutionEnvelope): void {
      const payload = {
        nodeId,
        nodeType: nodeTypes.get(nodeId),
        status: envelope.status,
        ...valueSummary(envelope.output),
        route: envelopeRoute(envelope),
        durationMs: envelope.metadata?.durationMs,
        attempts: envelope.metadata?.attempts,
        executor: envelope.metadata?.executor,
        errorCode: envelopeErrorCode(envelope),
        errorMessage: envelopeErrorMessage(envelope),
        ...(options.includeDiagnostics &&
        envelope.status === "failure" &&
        envelope.error.diagnosticMessage !== undefined
          ? { diagnosticMessage: envelope.error.diagnosticMessage }
          : {}),
      };
      if (envelope.status === "failure")
        log.warn(payload, "workflow node failed");
      else log.debug(payload, "workflow node completed");
    },
  };
}

/** Emits terminal workflow status and timing using the common log schema. */
export function logWorkflowFinish(
  log: RuntimeLogger,
  workflowPath: string,
  result: WorkflowRunResult,
): void {
  const payload = {
    workflowPath,
    status: result.status,
    finalNodeId: result.finalNodeId,
    durationMs: result.metadata.durationMs,
    validationWarningCount: result.metadata.validationWarnings?.length ?? 0,
    errorCode: envelopeErrorCode(result.finalEnvelope),
    errorMessage: envelopeErrorMessage(result.finalEnvelope),
  };
  if (result.status === "failure")
    log.warn(payload, "workflow execution failed");
  else log.info(payload, "workflow execution completed");
}
