import path from "node:path";
import type { DiscoveredWorkflow } from "./manifest";

/** Returns a portable workflow path relative to the configured workflow root. */
export function workflowRelativePath(
  workflowRoot: string,
  workflow: DiscoveredWorkflow,
): string {
  return path
    .relative(workflowRoot, workflow.flowPath)
    .split(path.sep)
    .join("/");
}
