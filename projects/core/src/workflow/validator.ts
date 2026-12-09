import type {
  WorkflowDocument,
  WorkflowNode,
  WorkflowValidationWarning,
} from "./contracts";
import type { NodeRegistry } from "../nodes/registry";
import { createBuiltInNodeRegistry } from "../nodes";
import { FaimulusError } from "../errors";
import { validateWorkflowState } from "./state";
import { workflowResourceSchema } from "../nodes/common";

function definitionFor(registry: NodeRegistry, type: string) {
  return registry.values().find((definition) => definition.type === type);
}

/** Thrown when a workflow graph contains one or more structural errors. */
export class WorkflowValidationError extends FaimulusError {
  constructor(public readonly issues: string[]) {
    super(
      "WORKFLOW_INVALID",
      `Workflow validation failed: ${issues.join("; ")}`,
      "unprocessable",
      { details: { issues }, cause: new Error(issues.join("; ")) },
    );
    this.name = "WorkflowValidationError";
  }
}

function connectionKey(from: string, to: string, route?: string): string {
  return `${from}:${route ?? "default"}:${to}`;
}

function requireNonEmpty(
  value: string | undefined,
  issue: string,
  issues: string[],
): void {
  if (!value || value.trim().length === 0) {
    issues.push(issue);
  }
}

function collectReachable(workflow: WorkflowDocument): Set<string> {
  const outgoing = new Map<string, string[]>();
  for (const connection of workflow.connections) {
    const targets = outgoing.get(connection.from) ?? [];
    targets.push(connection.to);
    outgoing.set(connection.from, targets);
  }

  const reachable = new Set<string>();
  const stack = [workflow.start];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (reachable.has(current)) continue;
    reachable.add(current);
    for (const target of outgoing.get(current) ?? []) {
      stack.push(target);
    }
  }
  return reachable;
}

function invalidCycles(
  workflow: WorkflowDocument,
  nodeRegistry?: NodeRegistry,
): string[] {
  const outgoing = new Map<string, string[]>();
  for (const connection of workflow.connections) {
    const targets = outgoing.get(connection.from) ?? [];
    targets.push(connection.to);
    outgoing.set(connection.from, targets);
  }

  let next = 0;
  const indices = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const invalid: string[] = [];
  const byId = new Map(workflow.nodes.map((node) => [node.id, node]));
  const visit = (id: string): void => {
    indices.set(id, next);
    low.set(id, next++);
    stack.push(id);
    onStack.add(id);
    for (const target of outgoing.get(id) ?? []) {
      if (!indices.has(target)) {
        visit(target);
        low.set(id, Math.min(low.get(id)!, low.get(target)!));
      } else if (onStack.has(target))
        low.set(id, Math.min(low.get(id)!, indices.get(target)!));
    }
    if (low.get(id) !== indices.get(id)) return;
    const component: string[] = [];
    let current: string;
    do {
      current = stack.pop()!;
      onStack.delete(current);
      component.push(current);
    } while (current !== id);
    const cyclic =
      component.length > 1 || (outgoing.get(id) ?? []).includes(id);
    if (!cyclic) return;
    const nodes = component
      .map((nodeId) => byId.get(nodeId))
      .filter((node): node is WorkflowNode => node !== undefined);
    if (nodes.length !== component.length) return;
    if (
      !nodes.some(
        (node) =>
          definitionFor(nodeRegistry!, node.type)?.cycle === "controller",
      ) ||
      nodes.some(
        (node) =>
          !["controller", "participant"].includes(
            definitionFor(nodeRegistry!, node.type)?.cycle ?? "none",
          ),
      )
    )
      invalid.push(component.join(", "));
  };
  for (const node of workflow.nodes) if (!indices.has(node.id)) visit(node.id);
  return invalid;
}

/** Validates graph structure and returns a normalized workflow document. */
export function validateWorkflow(
  workflow: WorkflowDocument,
  nodeRegistry?: NodeRegistry,
): WorkflowValidationWarning[] {
  const registry = nodeRegistry ?? createBuiltInNodeRegistry();
  const issues: string[] = [];
  const warnings: WorkflowValidationWarning[] = [];
  const nodeIds = new Set<string>();
  const duplicateIds = new Set<string>();

  for (const [id, resource] of Object.entries(workflow.resources ?? {})) {
    const parsed = workflowResourceSchema.safeParse(resource);
    if (!id.trim() || !parsed.success) {
      issues.push(
        `Invalid resource '${id}': expected memory-file-read with literal or fromInput arguments`,
      );
      continue;
    }
    if (!Object.hasOwn(resource.input, "memory"))
      issues.push(`Resource '${id}' must declare input.memory`);
    if (!definitionFor(registry, resource.type))
      issues.push(`Resource '${id}' uses unregistered type '${resource.type}'`);
  }

  requireNonEmpty(
    workflow.start,
    "Workflow start must be a non-empty node id",
    issues,
  );

  for (const node of workflow.nodes ?? []) {
    for (const field of Object.values(node.input ?? {})) {
      if (
        field.fromResource !== undefined &&
        !Object.hasOwn(workflow.resources ?? {}, field.fromResource)
      )
        issues.push(
          `Node '${node.id}' references unknown resource '${field.fromResource}'`,
        );
    }
    requireNonEmpty(node.id, "Every node must have a non-empty id", issues);
    if (nodeIds.has(node.id)) {
      duplicateIds.add(node.id);
    }
    nodeIds.add(node.id);
    const definition = definitionFor(registry, node.type);
    if (definition) {
      issues.push(...(definition.validate?.(node) ?? []));
      warnings.push(...(definition.warnings?.(node) ?? []));
    }
  }

  for (const id of duplicateIds) {
    issues.push(`Duplicate node id detected: ${id}`);
  }
  if (!nodeIds.has(workflow.start)) {
    issues.push(`Workflow start references unknown node '${workflow.start}'`);
  }

  const connectionKeys = new Set<string>();
  const incomingCounts = new Map<string, number>();
  for (const connection of workflow.connections ?? []) {
    if (!nodeIds.has(connection.from)) {
      issues.push(
        `Connection references unknown from node '${connection.from}'`,
      );
    }
    if (!nodeIds.has(connection.to)) {
      issues.push(`Connection references unknown to node '${connection.to}'`);
    }
    const key = connectionKey(connection.from, connection.to, connection.route);
    if (connectionKeys.has(key)) {
      issues.push(
        `Duplicate connection from '${connection.from}' to '${connection.to}' via '${connection.route ?? "default"}'`,
      );
    }
    connectionKeys.add(key);
    incomingCounts.set(
      connection.to,
      (incomingCounts.get(connection.to) ?? 0) + 1,
    );
  }

  for (const node of workflow.nodes ?? []) {
    const definition = definitionFor(registry, node.type);
    if (definition)
      issues.push(
        ...(definition.validateGraph?.(node, {
          incomingCount: incomingCounts.get(node.id) ?? 0,
        }) ?? []),
      );
  }

  for (const cycle of invalidCycles(workflow, registry))
    issues.push(`Workflow graph contains an unsupported cycle: ${cycle}`);

  if (issues.length > 0) {
    throw new WorkflowValidationError(issues);
  }

  const reachable = collectReachable(workflow);
  validateWorkflowState(workflow, reachable, issues, warnings);
  for (const node of workflow.nodes) {
    if (!reachable.has(node.id)) {
      warnings.push({
        code: "UNREACHABLE_NODE",
        message: `Node '${node.id}' is not reachable from start`,
        nodeId: node.id,
      });
    }
  }

  if (issues.length > 0) throw new WorkflowValidationError(issues);
  return warnings;
}
