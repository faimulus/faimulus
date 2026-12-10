import Ajv from "ajv";
import { isDeepStrictEqual } from "node:util";
import { MemoryCatalog } from "../../memory/catalog";
import type { MemoryDriverRegistry } from "../../memory/driver";
import type { Memory } from "@faimulus/driver-sdk";
import type { MemoryRecord, MemoryRegistryStore } from "./contracts";
import type { Environment } from "../../utils/yaml";
import {
  loadWorkspaceCollection,
  workspaceDocument,
  type WorkspaceSource,
} from "../sources";

interface MemoryConfiguration {
  type: string;
  description?: string;
  visibility?: "private" | "shared";
  config: Record<string, unknown>;
}

interface LoadedMemory {
  driver: ReturnType<MemoryDriverRegistry["get"]>;
  workspaceRoot: string;
  config: Record<string, unknown>;
  memory: Memory;
}

const NAME_PATTERN = /^[a-z][a-z0-9_-]{0,62}$/;

/** Persists and retrieves workspace memory registry data. */
export class WorkspaceMemoryRegistryStore implements MemoryRegistryStore {
  private constructor(
    private readonly records: readonly MemoryRecord[],
    private readonly memoryCatalog: MemoryCatalog,
    private readonly instances: ReadonlyMap<string, LoadedMemory>,
  ) {}

  /** Performs the load operation for the workspace memory registry store. */
  static async load(
    workspaceSources: readonly WorkspaceSource[],
    drivers: MemoryDriverRegistry,
    environment: Environment = {},
    previous?: WorkspaceMemoryRegistryStore,
  ): Promise<WorkspaceMemoryRegistryStore> {
    const filename = "memories.yaml";
    const configurationEntries = await loadWorkspaceCollection(
      workspaceSources,
      filename,
      "memories",
      environment,
    );
    const configurations = parseMemories(
      workspaceDocument("memories", configurationEntries),
      filename,
    );
    const ajv = new Ajv({ allErrors: true, strict: false, useDefaults: true });
    const records: MemoryRecord[] = [];
    const instances = new Map<string, LoadedMemory>();
    const catalog = new MemoryCatalog();
    for (const [name, configuration] of configurations) {
      let driver;
      try {
        driver = drivers.get(configuration.type);
      } catch (error) {
        invalid(filename, `$.memories.${name}.type`, errorMessage(error));
      }
      const effectiveConfig = structuredClone(configuration.config);
      const validate = ajv.compile(driver.configSchema);
      if (!validate(effectiveConfig))
        invalid(
          filename,
          `$.memories.${name}.config`,
          ajv.errorsText(validate.errors, { dataVar: "config" }),
        );
      let memory: Memory;
      const workspaceRoot = configurationEntries.get(name)!.source.path;
      const existing = previous?.instances.get(name);
      try {
        // An unchanged memory may hold process-local state. Reuse its
        // instance rather than reopening it on unrelated workspace edits.
        memory =
          existing?.driver === driver &&
          existing.workspaceRoot === workspaceRoot &&
          isDeepStrictEqual(existing.config, effectiveConfig)
            ? existing.memory
            : await driver.createMemory(structuredClone(effectiveConfig), {
                workspaceRoot,
              });
        if (memory.kind !== driver.kind)
          throw new Error(
            `Driver returned ${memory.kind} memory instead of ${driver.kind}`,
          );
      } catch (error) {
        throw new Error(
          `Unable to initialize workspace memory '${name}': ${redactConfigurationValues(errorMessage(error), effectiveConfig)}`,
        );
      }
      instances.set(name, {
        driver,
        workspaceRoot,
        config: effectiveConfig,
        memory,
      });
      catalog.register(name, memory, {
        shared: configuration.visibility === "shared",
        supportsPrivateScope: driver.supportsPrivateScope === true,
      });
      records.push({
        name,
        type: driver.type,
        kind: driver.kind,
        supportedScopes: [...driver.supportedScopes],
        ...(configuration.visibility
          ? { visibility: configuration.visibility }
          : {}),
        ...(configuration.description
          ? { description: configuration.description }
          : {}),
        config: publicConfig(effectiveConfig, driver.configSchema),
        origin: configurationEntries.get(name)!.origin,
      });
    }
    return new WorkspaceMemoryRegistryStore(records, catalog, instances);
  }

  /** Returns all entries currently visible to the workspace memory registry store. */
  async list(): Promise<MemoryRecord[]> {
    return this.records.map((record) => structuredClone(record));
  }

  /** Returns the catalog managed by the workspace memory registry store. */
  catalog(): MemoryCatalog {
    return this.memoryCatalog;
  }

  /** Releases resources owned by the workspace memory registry store. */
  close(): void {}
}

function parseMemories(
  value: unknown,
  filename: string,
): Map<string, MemoryConfiguration> {
  const root = requireObject(value, filename, "$", "must be an object");
  requireKeys(root, ["version", "memories"], filename, "$");
  if (root.version !== 1) invalid(filename, "$.version", "must equal 1");
  const memories = requireObject(
    root.memories,
    filename,
    "$.memories",
    "must be an object",
  );
  const result = new Map<string, MemoryConfiguration>();
  for (const [name, raw] of Object.entries(memories)) {
    if (!NAME_PATTERN.test(name))
      invalid(filename, `$.memories.${name}`, "memory name is invalid");
    const entry = requireObject(
      raw,
      filename,
      `$.memories.${name}`,
      "must be an object",
    );
    requireAllowedKeys(
      entry,
      ["type", "description", "config", "visibility"],
      filename,
      `$.memories.${name}`,
    );
    requirePresentKeys(
      entry,
      ["type", "config"],
      filename,
      `$.memories.${name}`,
    );
    if (typeof entry.type !== "string" || !entry.type.trim())
      invalid(
        filename,
        `$.memories.${name}.type`,
        "must be a non-empty string",
      );
    if (
      entry.description !== undefined &&
      (typeof entry.description !== "string" || !entry.description.trim())
    )
      invalid(
        filename,
        `$.memories.${name}.description`,
        "must be a non-empty string",
      );
    const visibility = entry.visibility;
    if (
      visibility !== undefined &&
      visibility !== "shared" &&
      visibility !== "private"
    )
      invalid(
        filename,
        `$.memories.${name}.visibility`,
        "must be 'private' or 'shared'",
      );
    result.set(name, {
      visibility,
      type: entry.type,
      description:
        typeof entry.description === "string"
          ? entry.description.trim()
          : undefined,
      config: requireObject(
        entry.config,
        filename,
        `$.memories.${name}.config`,
        "must be an object",
      ),
    });
  }
  return result;
}

function requireObject(
  value: unknown,
  filename: string,
  configurationPath: string,
  message: string,
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    invalid(filename, configurationPath, message);
  return value as Record<string, unknown>;
}

function requireKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
  filename: string,
  configurationPath: string,
): void {
  requireAllowedKeys(value, keys, filename, configurationPath);
  requirePresentKeys(value, keys, filename, configurationPath);
}

function requireAllowedKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
  filename: string,
  configurationPath: string,
): void {
  const allowed = new Set(keys);
  for (const key of Object.keys(value))
    if (!allowed.has(key))
      invalid(filename, `${configurationPath}.${key}`, "is not supported");
}

function requirePresentKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
  filename: string,
  configurationPath: string,
): void {
  for (const key of keys)
    if (!(key in value))
      invalid(filename, `${configurationPath}.${key}`, "is required");
}

function publicConfig(
  config: Record<string, unknown>,
  schema: boolean | Record<string, unknown>,
): Record<string, unknown> {
  if (typeof schema === "boolean") return structuredClone(config);
  const properties =
    schema.properties && typeof schema.properties === "object"
      ? (schema.properties as Record<string, unknown>)
      : {};
  return Object.fromEntries(
    Object.entries(config)
      .filter(([key]) => {
        const property = properties[key];
        return !(
          property &&
          typeof property === "object" &&
          (property as Record<string, unknown>).writeOnly === true
        );
      })
      .map(([key, item]) => [key, structuredClone(item)]),
  );
}

function redactConfigurationValues(
  message: string,
  config: Record<string, unknown>,
): string {
  return Object.values(config)
    .filter((value): value is string => typeof value === "string" && !!value)
    .sort((left, right) => right.length - left.length)
    .reduce(
      (redacted, value) => redacted.replaceAll(value, "[redacted]"),
      message,
    );
}

function invalid(
  filename: string,
  configurationPath: string,
  message: string,
): never {
  throw new Error(
    `Invalid workspace configuration '${filename}' at ${configurationPath}: ${message}`,
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
