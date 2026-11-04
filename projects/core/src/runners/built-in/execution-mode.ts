import type { WorkflowDocument } from "../../workflow/contracts";

/** Controlled cycles need routed traversal; acyclic graphs use the scheduler. */
export function requiresRoutedTraversal(workflow: WorkflowDocument): boolean {
  const outgoing = new Map<string, string[]>();
  for (const { from, to } of workflow.connections) {
    const targets = outgoing.get(from) ?? [];
    targets.push(to);
    outgoing.set(from, targets);
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): boolean => {
    if (visiting.has(id)) return true;
    if (visited.has(id)) return false;
    visiting.add(id);
    for (const target of outgoing.get(id) ?? []) if (visit(target)) return true;
    visiting.delete(id);
    visited.add(id);
    return false;
  };
  return workflow.nodes.some((node) => visit(node.id));
}
