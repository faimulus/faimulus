import fs from "node:fs/promises";
import path from "node:path";
import { FaimulusError } from "../errors";
import { loadYaml, type Environment } from "../utils/yaml";

const SOURCE_ID_PATTERN = /^[a-z][a-z0-9_-]{0,62}$/;

/** A directory which contributes definitions to the effective workspace. */
export interface WorkspaceSource {
  id: string;
  path: string;
  priority: number;
  readonly: boolean;
  writeTarget?: boolean;
}

/** Public provenance attached to a definition loaded from a workspace source. */
export interface WorkspaceOrigin {
  sourceId: string;
  readonly: boolean;
}

export interface WorkspaceEntry<T> {
  value: T;
  origin: WorkspaceOrigin;
  source: WorkspaceSource;
}

export function workspaceOrigin(source: WorkspaceSource): WorkspaceOrigin {
  return { sourceId: source.id, readonly: source.readonly };
}

/** Parses and validates the process-level workspace source configuration. */
export function resolveWorkspaceSources(
  configured: readonly WorkspaceSource[] | undefined,
  environment: Environment,
): readonly WorkspaceSource[] {
  let values: unknown = configured;
  if (values === undefined && environment["WORKSPACE_SOURCES"] !== undefined) {
    try {
      values = JSON.parse(environment["WORKSPACE_SOURCES"]!);
    } catch (error) {
      throw configurationError("WORKSPACE_SOURCES must be valid JSON.", error);
    }
  }
  if (values === undefined)
    values = [
      {
        id: "application",
        path: process.cwd(),
        priority: 0,
        readonly: false,
        writeTarget: true,
      },
    ];
  if (!Array.isArray(values) || values.length === 0)
    throw configurationError("At least one workspace source is required.");

  const ids = new Set<string>();
  const sources = values.map((raw, index): WorkspaceSource => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
      throw configurationError(
        `Workspace source at index ${index} must be an object.`,
      );
    const value = raw as Record<string, unknown>;
    const allowed = new Set([
      "id",
      "path",
      "priority",
      "readonly",
      "writeTarget",
    ]);
    const extra = Object.keys(value).find((key) => !allowed.has(key));
    if (extra)
      throw configurationError(
        `Workspace source at index ${index} contains unknown property '${extra}'.`,
      );
    if (typeof value.id !== "string" || !SOURCE_ID_PATTERN.test(value.id))
      throw configurationError(
        `Workspace source at index ${index} has an invalid id.`,
      );
    if (ids.has(value.id))
      throw configurationError(
        `Workspace source id '${value.id}' is duplicated.`,
      );
    ids.add(value.id);
    if (typeof value.path !== "string" || !value.path.trim())
      throw configurationError(
        `Workspace source '${value.id}' must have a path.`,
      );
    if (!Number.isSafeInteger(value.priority))
      throw configurationError(
        `Workspace source '${value.id}' priority must be a safe integer.`,
      );
    if (typeof value.readonly !== "boolean")
      throw configurationError(
        `Workspace source '${value.id}' readonly must be a boolean.`,
      );
    if (
      value.writeTarget !== undefined &&
      typeof value.writeTarget !== "boolean"
    )
      throw configurationError(
        `Workspace source '${value.id}' writeTarget must be a boolean.`,
      );
    if (value.writeTarget && value.readonly)
      throw configurationError(
        `Workspace source '${value.id}' cannot be both read-only and the write target.`,
      );
    return {
      id: value.id,
      path: path.resolve(value.path),
      priority: value.priority as number,
      readonly: value.readonly,
      ...(value.writeTarget ? { writeTarget: true } : {}),
    };
  });

  const targets = sources.filter((source) => source.writeTarget);
  if (targets.length > 1)
    throw configurationError(
      "Only one workspace source may be the write target.",
    );
  if (
    targets[0] &&
    sources.some(
      (source) =>
        source.id !== targets[0]!.id && source.priority >= targets[0]!.priority,
    )
  )
    throw configurationError(
      `Workspace write target '${targets[0].id}' must have strictly highest priority.`,
    );
  return sources.sort(
    (left, right) =>
      right.priority - left.priority || left.id.localeCompare(right.id),
  );
}

/** Loads one optional versioned collection from every source and selects winners. */
export async function loadWorkspaceCollection(
  sources: readonly WorkspaceSource[],
  filename: string,
  collection: string,
  environment: Environment,
): Promise<Map<string, WorkspaceEntry<unknown>>> {
  const candidates = new Map<string, WorkspaceEntry<unknown>>();
  for (const source of sources) {
    const configFilename = path.join(source.path, "config", filename);
    try {
      await fs.access(configFilename);
    } catch (error) {
      if (isNotFound(error)) continue;
      throw error;
    }
    const document = await loadYaml(configFilename, environment);
    if (!document || typeof document !== "object" || Array.isArray(document))
      throw configurationError(
        `Invalid workspace configuration '${configFilename}'.`,
      );
    const root = document as Record<string, unknown>;
    const extra = Object.keys(root).find(
      (key) => key !== "version" && key !== collection,
    );
    if (extra)
      throw configurationError(
        `Invalid workspace configuration '${configFilename}' at $.${extra}: is not supported.`,
      );
    if (root.version !== 1)
      throw configurationError(
        `Invalid workspace configuration '${configFilename}': version must equal 1.`,
      );
    const rawCollection = root[collection];
    if (
      !rawCollection ||
      typeof rawCollection !== "object" ||
      Array.isArray(rawCollection)
    )
      throw configurationError(
        `Invalid workspace configuration '${configFilename}': ${collection} must be an object.`,
      );
    for (const [name, value] of Object.entries(rawCollection)) {
      const existing = candidates.get(name);
      if (existing && existing.source.priority === source.priority)
        throw configurationError(
          `Workspace ${collection} entry '${name}' is defined by equal-priority sources '${existing.source.id}' and '${source.id}'.`,
        );
      if (!existing || source.priority > existing.source.priority)
        candidates.set(name, {
          value: structuredClone(value),
          origin: workspaceOrigin(source),
          source,
        });
    }
  }
  return new Map(
    [...candidates.entries()].sort(([left], [right]) =>
      left.localeCompare(right),
    ),
  );
}

export function workspaceDocument(
  collection: string,
  entries: ReadonlyMap<string, WorkspaceEntry<unknown>>,
): Record<string, unknown> {
  return {
    version: 1,
    [collection]: Object.fromEntries(
      [...entries].map(([name, entry]) => [name, structuredClone(entry.value)]),
    ),
  };
}

function isNotFound(error: unknown): boolean {
  return (
    !!error &&
    typeof error === "object" &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function configurationError(message: string, cause?: unknown): FaimulusError {
  return new FaimulusError(
    "WORKSPACE_SOURCES_INVALID",
    message,
    "configuration",
    { cause },
  );
}
