import type { ValidateFunction } from "ajv";
import { FaimulusError } from "../../errors";
import type {
  WorkflowContext,
  WorkflowDocument,
  WorkflowNodeBase,
} from "../../workflow/contracts";
import {
  copyStateValue,
  createStateSchemaValidator,
} from "../../workflow/state";

interface RunState {
  values: Map<string, unknown>;
  validators: Map<string, ValidateFunction>;
}

// Keep declared state separate from the legacy context exposed to expressions,
// node executors and result consumers. Checkpoints carry an explicit snapshot.
const states = new WeakMap<WorkflowContext, RunState>();

export function initializeWorkflowState(
  workflow: WorkflowDocument,
  context: WorkflowContext,
  snapshot?: Record<string, unknown>,
): void {
  if (!workflow.state) {
    states.delete(context);
    return;
  }
  const values = new Map<string, unknown>();
  const validators = new Map<string, ValidateFunction>();
  const compileSchema = createStateSchemaValidator();
  for (const [name, field] of Object.entries(workflow.state)) {
    validators.set(name, compileSchema(field.schema));
    if (snapshot !== undefined) {
      if (Object.hasOwn(snapshot, name))
        values.set(name, copyStateValue(snapshot[name]));
    } else if (Object.hasOwn(field, "initial")) {
      values.set(name, copyStateValue(field.initial));
    }
  }
  states.set(context, { values, validators });
}

export function snapshotWorkflowState(
  context: WorkflowContext,
): Record<string, unknown> | undefined {
  const state = states.get(context);
  return state && structuredClone(Object.fromEntries(state.values));
}

export function readWorkflowState(
  context: WorkflowContext,
  nodeId: string,
  field: string,
  input: string,
): unknown {
  const values = states.get(context)?.values;
  if (!values?.has(field))
    throw new FaimulusError(
      "WORKFLOW_STATE_UNSET",
      `Node '${nodeId}' needs state field '${field}' for input '${input}', but it is unset`,
      "unprocessable",
      { details: { nodeId, field, input } },
    );
  return structuredClone(values.get(field));
}

export function publishWorkflowState(
  context: WorkflowContext,
  node: WorkflowNodeBase,
  output: unknown,
): void {
  const fields = Object.keys(node.writeState ?? {});
  if (fields.length === 0) return;
  const state = states.get(context)!;
  let value: unknown;
  try {
    value = copyStateValue(output);
  } catch (cause) {
    throw new FaimulusError(
      "WORKFLOW_STATE_INVALID",
      `Node '${node.id}' cannot write a non-JSON output to workflow state`,
      "unprocessable",
      { details: { nodeId: node.id, fields }, cause },
    );
  }
  for (const field of fields) {
    const validate = state.validators.get(field)!;
    if (!validate(value))
      throw new FaimulusError(
        "WORKFLOW_STATE_INVALID",
        `Node '${node.id}' produced an invalid value for state field '${field}'`,
        "unprocessable",
        { details: { nodeId: node.id, field, errors: validate.errors } },
      );
  }
  // All fields are validated first. No other executor can interleave here, and
  // unrelated fields written by parallel branches are left intact.
  for (const field of fields) state.values.set(field, value);
}
