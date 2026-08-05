import {
  runBuiltInWorkflow,
  resumeWorkflow,
  InMemoryWorkflowCheckpointStore,
} from "./built-in";
import type { RunWorkflowOptions } from "./built-in";
import type {
  WorkflowDocument,
  WorkflowRunResult,
} from "../workflow/contracts";

export * from "./built-in";
export * from "./external";
export * from "./http";
export * from "./registry";

export { resumeWorkflow, InMemoryWorkflowCheckpointStore };

/** Dispatches a workflow to an eligible runner, defaulting to the built-in runtime. */
export async function runWorkflow(
  workflow: WorkflowDocument,
  input: unknown,
  options: RunWorkflowOptions = {},
): Promise<WorkflowRunResult> {
  const request = { workflow, input, options };
  const external = await options.externalExecutionBroker?.tryRun(request);
  if (external) return external;
  return runBuiltInWorkflow(workflow, input, options);
}
