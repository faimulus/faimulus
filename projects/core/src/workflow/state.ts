import Ajv from "ajv";
import { z } from "zod";
import type {
  WorkflowDocument,
  WorkflowNodeBase,
  WorkflowStateField,
  WorkflowValidationWarning,
} from "./contracts";

export const workflowStateSchema = z.record(
  z.string().min(1),
  z
    .object({
      schema: z.union([z.boolean(), z.record(z.string(), z.unknown())]),
      initial: z.unknown().optional(),
    })
    .strict(),
);

export function createStateSchemaValidator() {
  const ajv = new Ajv({
    allErrors: true,
    strict: false,
    addUsedSchema: false,
    ownProperties: true,
  });
  return (schema: WorkflowStateField["schema"]) => {
    const validate = ajv.compile(schema);
    if ("$async" in validate && validate.$async)
      throw new Error("State field schemas must be synchronous");
    return validate;
  };
}

/** Copies JSON data without silently dropping or coercing unsupported values. */
export function copyStateValue(
  value: unknown,
  ancestors = new Set<object>(),
): unknown {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  )
    return value;
  if (typeof value !== "object" || ancestors.has(value))
    throw new Error("Expected a JSON-compatible value");

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      if (Object.keys(value).length !== value.length)
        throw new Error("Expected a dense JSON array");
      return Array.from(value, (item, index) => {
        if (!Object.hasOwn(value, index))
          throw new Error("Expected a dense JSON array");
        return copyStateValue(item, ancestors);
      });
    }
    // Values can originate in a VM realm, so do not compare prototypes to this
    // realm's Object.prototype.
    const prototype = Object.getPrototypeOf(value);
    if (
      (prototype && Object.getPrototypeOf(prototype) !== null) ||
      Object.getOwnPropertySymbols(value).length > 0
    )
      throw new Error("Expected a plain JSON object");
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        copyStateValue(item, ancestors),
      ]),
    );
  } finally {
    ancestors.delete(value);
  }
}

/** Static state access metadata; does not contain run values. */
export function workflowNodeStateAccess(node: WorkflowNodeBase): {
  reads: string[];
  writes: string[];
} {
  const reads = new Set<string>();
  for (const { fromState } of Object.values(node.input ?? {}))
    if (fromState !== undefined) reads.add(fromState);
  return { reads: [...reads], writes: Object.keys(node.writeState ?? {}) };
}

export function validateWorkflowState(
  workflow: WorkflowDocument,
  reachable: ReadonlySet<string>,
  issues: string[],
  warnings: WorkflowValidationWarning[],
): void {
  const parsed = workflowStateSchema.safeParse(
    workflow.state === undefined ? {} : workflow.state,
  );
  if (!parsed.success) {
    issues.push(`Invalid workflow state: ${parsed.error.message}`);
    return;
  }

  const fields = new Map(Object.entries(parsed.data));
  const compileSchema = createStateSchemaValidator();
  for (const [name, field] of fields) {
    try {
      const validate = compileSchema(field.schema);
      if (
        Object.hasOwn(field, "initial") &&
        !validate(copyStateValue(field.initial))
      )
        issues.push(
          `Initial value of state field '${name}' does not match its schema`,
        );
    } catch (error) {
      issues.push(
        `Invalid definition of state field '${name}': ${(error as Error).message}`,
      );
    }
  }

  const writerByField = new Map<string, string>();
  for (const node of workflow.nodes) {
    for (const [field, mapping] of Object.entries(node.writeState ?? {})) {
      if (mapping?.from !== "output" || Object.keys(mapping).length !== 1)
        issues.push(
          `Node '${node.id}' must map state field '${field}' from output`,
        );
      if (!fields.has(field))
        issues.push(
          `Node '${node.id}' writes undeclared state field '${field}'`,
        );
      const writer = writerByField.get(field);
      if (writer !== undefined)
        issues.push(
          `State field '${field}' has multiple writers: '${writer}' and '${node.id}'`,
        );
      writerByField.set(field, node.id);
    }
  }

  const incoming = new Map<string, string[]>();
  for (const { from, to } of workflow.connections) {
    const predecessors = incoming.get(to) ?? [];
    if (reachable.has(from)) predecessors.push(from);
    incoming.set(to, predecessors);
  }

  for (const node of workflow.nodes) {
    const { reads } = workflowNodeStateAccess(node);
    if (!reads.length) continue;
    const predecessors = new Set<string>();
    const pending = [...(incoming.get(node.id) ?? [])];
    while (pending.length) {
      const predecessor = pending.pop()!;
      if (predecessors.has(predecessor)) continue;
      predecessors.add(predecessor);
      pending.push(...(incoming.get(predecessor) ?? []));
    }
    for (const name of reads) {
      const field = fields.get(name);
      const writer = writerByField.get(name);
      if (!field) {
        issues.push(`Node '${node.id}' reads undeclared state field '${name}'`);
      } else if (
        !Object.hasOwn(field, "initial") &&
        (node.id === workflow.start ||
          writer === undefined ||
          writer === node.id ||
          !predecessors.has(writer))
      ) {
        warnings.push({
          code: "STATE_FIELD_MAY_BE_UNSET",
          nodeId: node.id,
          message: `Node '${node.id}' can run before state field '${name}' has been written`,
        });
      }
    }
  }
}
