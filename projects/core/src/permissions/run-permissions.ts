import { FaimulusError } from "../errors";
import type { WorkflowCapability } from "./contracts";

/** Selects manifest capabilities for a new run without issuing consent or changing scopes. */
export function resolveRunPermissions(
  capabilities: readonly WorkflowCapability[],
  selectedIds?: readonly string[],
): WorkflowCapability[] {
  if (selectedIds === undefined) return [...capabilities];

  const selected = new Set(selectedIds);
  const declared = new Set(capabilities.map(({ id }) => id));
  const unknown = [...selected].filter((id) => !declared.has(id));
  if (unknown.length)
    throw new FaimulusError(
      "INVALID_PERMISSION_SELECTION",
      `Unknown workflow permission IDs: ${unknown.join(", ")}.`,
      "invalid-input",
      { details: { unknownIds: unknown } },
    );

  return capabilities.filter(
    ({ id, required }) => required !== false || selected.has(id),
  );
}
