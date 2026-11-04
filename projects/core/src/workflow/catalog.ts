import type { WorkflowDocument, WorkflowToolManifest } from "./contracts";
import type { WorkflowCapability } from "../permissions/contracts";
import { NamedRegistry } from "../workspace/registry";

/** Data contract describing workflow catalog entry. */
export interface WorkflowCatalogEntry {
  name: string;
  description: string;
  inputSchema: unknown;
  outputSchema?: unknown;
  workflow: WorkflowDocument;
  permissions: WorkflowCapability[];
  authorization?: { grants: string[] };
}

/** Thrown when a named workflow is not present in the catalog. */
export class MissingWorkflowError extends Error {
  constructor(public readonly workflowName: string) {
    super(`No composable workflow is registered with name '${workflowName}'`);
    this.name = "MissingWorkflowError";
  }
}

/** Thrown when a workflow name is registered more than once. */
export class DuplicateWorkflowNameError extends Error {
  constructor(public readonly workflowName: string) {
    super(`Workflow tool name '${workflowName}' is already registered`);
    this.name = "DuplicateWorkflowNameError";
  }
}

/** Registers and resolves workflow definitions. */
export class WorkflowCatalog {
  private workflows = new NamedRegistry<WorkflowCatalogEntry>({
    createDuplicateError: (name) => new DuplicateWorkflowNameError(name),
    createMissingError: (name) => new MissingWorkflowError(name),
  });

  constructor(
    entries: Iterable<
      readonly [WorkflowToolManifest, WorkflowDocument, WorkflowCapability[]?]
    > = [],
  ) {
    for (const [tool, workflow, permissions] of entries)
      this.register(tool, workflow, permissions);
  }

  /** Atomically replaces all registered workflow definitions. */
  replace(
    entries: Iterable<
      readonly [WorkflowToolManifest, WorkflowDocument, WorkflowCapability[]?]
    >,
  ): this {
    const next = new WorkflowCatalog(entries);
    this.workflows = next.workflows;
    return this;
  }

  /** Registers an entry with the workflow catalog. */
  register(
    tool: WorkflowToolManifest,
    workflow: WorkflowDocument,
    permissions: WorkflowCapability[] = [],
  ): this {
    this.workflows.register(tool.name, { ...tool, workflow, permissions });
    return this;
  }

  /** Returns whether the workflow catalog contains a matching entry. */
  has(name: string): boolean {
    return this.workflows.has(name);
  }

  /** Returns the requested entry from the workflow catalog. */
  get(name: string): WorkflowCatalogEntry {
    return this.workflows.get(name);
  }

  /** Returns a snapshot of entries held by the workflow catalog. */
  entries(): IterableIterator<readonly [string, WorkflowCatalogEntry]> {
    return this.workflows.entries();
  }
}
