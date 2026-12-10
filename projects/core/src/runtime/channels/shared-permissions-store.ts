import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { FaimulusError } from "../../errors";

interface PermissionSet {
  id: string;
  name: string;
}

export interface PermissionItem {
  id: string;
  tool: string;
}

export interface PermissionAttachment {
  id: string;
  workflowId: string;
}

export interface SharedPermission {
  id: string;
  tool: string;
  set: PermissionSet;
}

/** Stores host-owned sets and the local channel selections for their attachments. */
export class SharedPermissionsStore {
  constructor(private readonly db: DatabaseSync) {}

  list(): Array<
    PermissionSet & {
      items: PermissionItem[];
      attachments: PermissionAttachment[];
    }
  > {
    const rows = this.db
      .prepare(
        `
      SELECT s.id, s.name,
        (SELECT json_group_array(json_object('id', id, 'tool', tool) ORDER BY tool)
          FROM channel_shared_permission_items WHERE set_id = s.id) AS items,
        (SELECT json_group_array(json_object('id', id, 'workflowId', workflow_id)
          ORDER BY workflow_id)
          FROM channel_shared_permission_attachments WHERE set_id = s.id) AS attachments
      FROM channel_shared_permission_sets s ORDER BY s.name, s.id
    `,
      )
      .all() as unknown as Array<
      PermissionSet & { items: string; attachments: string }
    >;
    return rows.map(({ id, name, items, attachments }) => ({
      id,
      name,
      items: JSON.parse(items) as PermissionItem[],
      attachments: JSON.parse(attachments) as PermissionAttachment[],
    }));
  }

  create(name: string): PermissionSet {
    const set = { id: randomUUID(), name: validatedName(name) };
    this.db
      .prepare(
        "INSERT INTO channel_shared_permission_sets (id, name) VALUES (?, ?)",
      )
      .run(set.id, set.name);
    return set;
  }

  rename(id: string, name: string): PermissionSet {
    name = validatedName(name);
    const result = this.db
      .prepare(
        "UPDATE channel_shared_permission_sets SET name = ? WHERE id = ?",
      )
      .run(name, id);
    if (!result.changes) throw setNotFound();
    return { id, name };
  }

  delete(id: string): void {
    this.db
      .prepare("DELETE FROM channel_shared_permission_sets WHERE id = ?")
      .run(id);
  }

  addItem(setId: string, tool: string): PermissionItem {
    const id = randomUUID();
    const row = this.db
      .prepare(
        `
      INSERT INTO channel_shared_permission_items (id, set_id, tool)
      SELECT ?, id, ? FROM channel_shared_permission_sets WHERE id = ?
      ON CONFLICT(set_id, tool) DO NOTHING RETURNING id
    `,
      )
      .get(id, tool, setId);
    if (row) return { id, tool };
    if (
      !this.db
        .prepare("SELECT 1 FROM channel_shared_permission_sets WHERE id = ?")
        .get(setId)
    )
      throw setNotFound();
    throw new FaimulusError(
      "SHARED_PERMISSION_ITEM_EXISTS",
      "This set already contains the tool.",
      "conflict",
    );
  }

  deleteItem(setId: string, itemId: string): void {
    this.db
      .prepare(
        "DELETE FROM channel_shared_permission_items WHERE set_id = ? AND id = ?",
      )
      .run(setId, itemId);
  }

  attach(setId: string, workflowId: string): PermissionAttachment {
    const row = this.db
      .prepare(
        `
      INSERT INTO channel_shared_permission_attachments (id, set_id, workflow_id)
      SELECT ?, id, ? FROM channel_shared_permission_sets WHERE id = ?
      ON CONFLICT(set_id, workflow_id) DO UPDATE SET workflow_id = excluded.workflow_id
      RETURNING id
    `,
      )
      .get(randomUUID(), workflowId, setId) as { id: string } | undefined;
    if (!row) throw setNotFound();
    return { id: row.id, workflowId };
  }

  detach(setId: string, workflowId: string): void {
    this.db
      .prepare(
        "DELETE FROM channel_shared_permission_attachments WHERE set_id = ? AND workflow_id = ?",
      )
      .run(setId, workflowId);
  }

  forInstance(instanceId: string) {
    const rows = this.db
      .prepare(
        `
      SELECT s.id, s.name,
        (SELECT json_group_array(json_object(
          'id', i.id, 'tool', i.tool,
          'approved', json(CASE WHEN p.item_id IS NULL THEN 'false' ELSE 'true' END)
        ) ORDER BY i.tool)
        FROM channel_shared_permission_items i
        LEFT JOIN channel_shared_set_approvals p
          ON p.instance_id = a.instance_id AND p.set_id = i.set_id AND p.item_id = i.id
        WHERE i.set_id = s.id) AS items
      FROM channel_shared_set_assignments a
      JOIN channel_shared_permission_sets s ON s.id = a.set_id
      WHERE a.instance_id = ? ORDER BY s.name, s.id
    `,
      )
      .all(instanceId) as unknown as Array<PermissionSet & { items: string }>;
    return rows.map(({ items, ...set }) => ({
      ...set,
      items: JSON.parse(items) as Array<PermissionItem & { approved: boolean }>,
    }));
  }

  setInstanceSelection(
    instanceId: string,
    setId: string,
    itemIds: readonly string[],
    operation: "attach" | "update",
  ) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (
        !this.db
          .prepare("SELECT 1 FROM channel_instances WHERE id = ?")
          .get(instanceId)
      )
        throw new FaimulusError(
          "CHANNEL_NOT_FOUND",
          "Channel instance was not found.",
          "not-found",
        );
      if (
        !this.db
          .prepare("SELECT 1 FROM channel_shared_permission_sets WHERE id = ?")
          .get(setId)
      )
        throw setNotFound();
      const assigned = this.db
        .prepare(
          "SELECT 1 FROM channel_shared_set_assignments WHERE instance_id = ? AND set_id = ?",
        )
        .get(instanceId, setId);
      if (operation === "attach") {
        if (assigned)
          throw new FaimulusError(
            "CHANNEL_SHARED_SET_EXISTS",
            "This set is already assigned to the channel.",
            "conflict",
          );
        this.db
          .prepare(
            "INSERT INTO channel_shared_set_assignments (instance_id, set_id) VALUES (?, ?)",
          )
          .run(instanceId, setId);
      } else if (!assigned) {
        throw new FaimulusError(
          "CHANNEL_SHARED_SET_NOT_FOUND",
          "This set is not assigned to the channel.",
          "not-found",
        );
      }
      const selected = new Set(itemIds);
      const belongs = this.db.prepare(
        "SELECT 1 FROM channel_shared_permission_items WHERE set_id = ? AND id = ?",
      );
      const unknownIds = [...selected].filter((id) => !belongs.get(setId, id));
      if (unknownIds.length)
        throw new FaimulusError(
          "INVALID_SHARED_PERMISSION_SELECTION",
          "Some item IDs do not belong to this set.",
          "invalid-input",
          { details: { unknownIds } },
        );

      this.db
        .prepare(
          "DELETE FROM channel_shared_set_approvals WHERE instance_id = ? AND set_id = ?",
        )
        .run(instanceId, setId);
      const insert = this.db.prepare(
        "INSERT INTO channel_shared_set_approvals (instance_id, set_id, item_id) VALUES (?, ?, ?)",
      );
      for (const id of selected) insert.run(instanceId, setId, id);
      const assignment = this.forInstance(instanceId).find(
        ({ id }) => id === setId,
      )!;
      this.db.exec("COMMIT");
      return assignment;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  detachFromInstance(instanceId: string, setId: string): void {
    this.db
      .prepare(
        "DELETE FROM channel_shared_set_assignments WHERE instance_id = ? AND set_id = ?",
      )
      .run(instanceId, setId);
  }

  approvedForInstance(instanceId: string): PermissionItem[] {
    return this.db
      .prepare(
        `
      SELECT i.id, i.tool
      FROM channel_shared_set_approvals p
      JOIN channel_shared_permission_items i ON i.set_id = p.set_id AND i.id = p.item_id
      WHERE p.instance_id = ? ORDER BY p.set_id, p.item_id
    `,
      )
      .all(instanceId) as unknown as PermissionItem[];
  }

  forProfile(instanceId: string, workflowId: string) {
    return (
      this.db
        .prepare(
          `
      SELECT a.id AS attachmentId, i.id AS itemId, i.tool, s.id AS setId,
        s.name AS setName, sel.item_id IS NOT NULL AS selected
      FROM channel_shared_permission_attachments a
      JOIN channel_shared_permission_sets s ON a.set_id = s.id
      JOIN channel_shared_permission_items i ON i.set_id = s.id
      LEFT JOIN channel_shared_permission_selections sel
        ON sel.attachment_id = a.id AND sel.item_id = i.id AND sel.instance_id = ?
      WHERE a.workflow_id = ?
      ORDER BY s.id, i.tool
    `,
        )
        .all(instanceId, workflowId) as unknown as Array<{
        attachmentId: string;
        itemId: string;
        tool: string;
        setId: string;
        setName: string;
        selected: number;
      }>
    ).map(({ attachmentId, itemId, tool, setId, setName, selected }) => ({
      attachmentId,
      itemId,
      selected: !!selected,
      permission: {
        id: `${attachmentId}:${itemId}`,
        tool,
        set: { id: setId, name: setName },
      } satisfies SharedPermission,
    }));
  }

  /** Replaces selections inside the profile's write transaction. */
  select(instanceId: string, workflowId: string, ids: readonly string[]): void {
    const available = new Map(
      this.forProfile(instanceId, workflowId).map((row) => [
        row.permission.id,
        row,
      ]),
    );
    const selected = new Set(ids);
    const unknownIds = [...selected].filter((id) => !available.has(id));
    if (unknownIds.length)
      throw new FaimulusError(
        "INVALID_SHARED_PERMISSION_SELECTION",
        "Some shared permission IDs are not attached to this workflow.",
        "invalid-input",
        { details: { unknownIds } },
      );
    this.clear(instanceId, workflowId);
    const insert = this.db.prepare(`
      INSERT INTO channel_shared_permission_selections (instance_id, attachment_id, item_id)
      VALUES (?, ?, ?)
    `);
    for (const id of selected) {
      const { attachmentId, itemId } = available.get(id)!;
      insert.run(instanceId, attachmentId, itemId);
    }
  }

  clear(instanceId: string, workflowId: string): boolean {
    const result = this.db
      .prepare(
        `
      DELETE FROM channel_shared_permission_selections WHERE instance_id = ?
        AND attachment_id IN (
          SELECT id FROM channel_shared_permission_attachments WHERE workflow_id = ?
        )
    `,
      )
      .run(instanceId, workflowId);
    return !!result.changes;
  }
}

function validatedName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed)
    throw new FaimulusError(
      "INVALID_SHARED_PERMISSION_SET_NAME",
      "A permission set name is required.",
      "invalid-input",
    );
  return trimmed;
}

function setNotFound(): FaimulusError {
  return new FaimulusError(
    "SHARED_PERMISSION_SET_NOT_FOUND",
    "Shared permission set was not found.",
    "not-found",
  );
}
