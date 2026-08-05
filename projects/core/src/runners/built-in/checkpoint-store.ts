import { randomUUID } from "node:crypto";
import type { WorkflowCheckpoint, WorkflowCheckpointStore } from "./contracts";

/** Process-local checkpoint store intended for tests and ephemeral runtimes. */
export class InMemoryWorkflowCheckpointStore implements WorkflowCheckpointStore {
  private readonly values = new Map<string, WorkflowCheckpoint>();

  /** Creates workflow through the in memory workflow checkpoint store. */
  async createWorkflow(value: WorkflowCheckpoint): Promise<string> {
    const id = `workflow-${randomUUID()}`;
    this.values.set(id, structuredClone(value));
    return id;
  }

  /** Returns workflow from the in memory workflow checkpoint store. */
  async getWorkflow(id: string): Promise<WorkflowCheckpoint | undefined> {
    const value = this.values.get(id);
    return value && structuredClone(value);
  }

  /** Consumes workflow. */
  async consumeWorkflow(id: string): Promise<WorkflowCheckpoint | undefined> {
    const value = this.values.get(id);
    if (value) this.values.delete(id);
    return value && structuredClone(value);
  }
}
