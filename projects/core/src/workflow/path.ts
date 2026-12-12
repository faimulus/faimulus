import type { DiscoveredWorkflow } from "./manifest";

/** Groups all durable run references for a workflow within the same source. */
export function workflowReferencePrefix(workflow: DiscoveredWorkflow): string {
  return `${encodeURIComponent(workflow.origin.sourceId)}:${encodeURIComponent(workflow.manifest.id)}:`;
}

/** Returns the durable, source-qualified key used by queued workflow runs. */
export function workflowReferenceKey(workflow: DiscoveredWorkflow): string {
  const reference = `${workflowReferencePrefix(workflow)}${workflow.sourceRelativeFlowPath}`;
  return workflow.runtimeSnapshotId
    ? `${reference}?snapshot=${encodeURIComponent(workflow.runtimeSnapshotId)}`
    : reference;
}

export interface ParsedWorkflowReference {
  sourceId: string;
  workflowId: string;
  sourceRelativeFlowPath: string;
}

/** Parses the durable workflow reference stored with asynchronous runs. */
export function parseWorkflowReferenceKey(
  reference: string,
): ParsedWorkflowReference | undefined {
  const first = reference.indexOf(":");
  const second = reference.indexOf(":", first + 1);
  if (first <= 0 || second <= first + 1 || second === reference.length - 1)
    return undefined;
  try {
    return {
      sourceId: decodeURIComponent(reference.slice(0, first)),
      workflowId: decodeURIComponent(reference.slice(first + 1, second)),
      sourceRelativeFlowPath: reference
        .slice(second + 1)
        .split("?snapshot=", 1)[0]!,
    };
  } catch {
    return undefined;
  }
}
