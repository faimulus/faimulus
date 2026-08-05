import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { WorkflowCheckpoint } from "../../../runners";

/** Persists and retrieves SQLite workflow data. */
export class SqliteWorkflowStore {
  constructor(private readonly db: DatabaseSync) {}

  /** Creates workflow through the SQLite workflow store. */
  async createWorkflow(checkpoint: WorkflowCheckpoint): Promise<string> {
    const id = `workflow-${randomUUID()}`;
    this.db
      .prepare(
        "INSERT INTO workflow_checkpoints (id, checkpoint_json, created_at) VALUES (?, ?, ?)",
      )
      .run(id, JSON.stringify(checkpoint), new Date().toISOString());
    return id;
  }

  /** Returns workflow from the SQLite workflow store. */
  async getWorkflow(id: string): Promise<WorkflowCheckpoint | undefined> {
    const row = this.db
      .prepare("SELECT checkpoint_json FROM workflow_checkpoints WHERE id = ?")
      .get(id) as { checkpoint_json: string } | undefined;
    return row && (JSON.parse(row.checkpoint_json) as WorkflowCheckpoint);
  }

  /** Consumes workflow. */
  async consumeWorkflow(id: string): Promise<WorkflowCheckpoint | undefined> {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const checkpoint = await this.getWorkflow(id);
      if (checkpoint)
        this.db
          .prepare("DELETE FROM workflow_checkpoints WHERE id = ?")
          .run(id);
      this.db.exec("COMMIT");
      return checkpoint;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
