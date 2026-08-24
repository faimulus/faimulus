import Ajv from "ajv";
import { AiModelCatalog, normalizeAiModelRole } from "../../ai/catalog";
import { AI_MODEL_ROLES } from "../../ai/contracts";
import type { AiProviderRegistry } from "../../ai/provider";
import type { AiModel } from "@faimulus/driver-sdk";
import type {
  AiModelRecord,
  AiModelRegistryStore,
  RemoteAiModelDefinition,
} from "./contracts";
import type { Environment } from "../../utils/yaml";
import {
  loadWorkspaceCollection,
  workspaceDocument,
  type WorkspaceSource,
} from "../sources";

interface ProviderConfiguration {
  type: string;
  config: Record<string, unknown>;
}

interface ModelConfiguration {
  provider: string;
  config: Record<string, unknown>;
}

const NAME_PATTERN = /^[a-z][a-z0-9_-]{0,62}$/;

/** Persists and retrieves workspace AI model registry data. */
export class WorkspaceAiModelRegistryStore implements AiModelRegistryStore {
  private constructor(
    private readonly records: readonly AiModelRecord[],
    private readonly definitions: readonly RemoteAiModelDefinition[],
    private readonly catalogEntries: ReadonlyArray<readonly [string, AiModel]>,
  ) {}

  /** Performs the load operation for the workspace AI model registry store. */
  static async load(
    workspaceSources: readonly WorkspaceSource[],
    providers: AiProviderRegistry,
    environment: Environment = {},
  ): Promise<WorkspaceAiModelRegistryStore> {
    const providersFilename = "providers.yaml";
    const modelsFilename = "models.yaml";
    const [providerEntries, modelEntries] = await Promise.all([
      loadWorkspaceCollection(
        workspaceSources,
        providersFilename,
        "providers",
        environment,
      ),
      loadWorkspaceCollection(
        workspaceSources,
        modelsFilename,
        "models",
        environment,
      ),
    ]);
    const providerConfigurations = parseProviders(
      workspaceDocument("providers", providerEntries),
      providersFilename,
    );
    const modelConfigurations = parseModels(
      workspaceDocument("models", modelEntries),
      modelsFilename,
    );
    for (const [name, provider] of providerConfigurations) {
      try {
        providers.get(provider.type);
      } catch (error) {
        throw new Error(
          `Invalid workspace configuration '${providersFilename}' at providers.${name}.type: ${errorMessage(error)}`,
        );
      }
    }

    if (
      modelConfigurations.size > 0 &&
      !modelConfigurations.has(AI_MODEL_ROLES.GENERAL)
    )
      throw new Error(
        `Invalid workspace configuration '${modelsFilename}': models.general is required when models are configured`,
      );

    const records: AiModelRecord[] = [];
    const definitions: RemoteAiModelDefinition[] = [];
    const catalogEntries: Array<readonly [string, AiModel]> = [];
    const ajv = new Ajv({ allErrors: true, strict: false });
    ajv.addFormat("uri", {
      type: "string",
      validate: (value: string) => {
        try {
          new URL(value);
          return true;
        } catch {
          return false;
        }
      },
    });
    for (const [role, model] of modelConfigurations) {
      const provider = providerConfigurations.get(model.provider);
      if (!provider)
        throw new Error(
          `Invalid workspace configuration '${modelsFilename}': models.${role}.provider references unknown provider '${model.provider}'`,
        );
      let definition;
      try {
        definition = providers.get(provider.type);
      } catch (error) {
        throw new Error(
          `Invalid workspace configuration '${providersFilename}' at providers.${model.provider}.type: ${errorMessage(error)}`,
        );
      }
      const effectiveConfig = { ...provider.config, ...model.config };
      const validate = ajv.compile(definition.configSchema);
      if (!validate(effectiveConfig))
        throw new Error(
          `Invalid workspace AI model '${role}': ${ajv.errorsText(validate.errors, { dataVar: "config" })}`,
        );
      let runtimeModel;
      try {
        runtimeModel = await definition.createModel(effectiveConfig);
      } catch (error) {
        throw new Error(
          `Unable to initialize workspace AI model '${role}': ${redactConfigurationValues(errorMessage(error), effectiveConfig)}`,
        );
      }
      catalogEntries.push([role, runtimeModel]);
      records.push({
        role,
        provider: model.provider,
        providerType: provider.type,
        config: publicModelConfig(model.config, definition.configSchema),
        origin: modelEntries.get(role)!.origin,
      });
      definitions.push({
        role,
        provider: provider.type,
        config: structuredClone(effectiveConfig),
      });
    }
    return new WorkspaceAiModelRegistryStore(
      records,
      definitions,
      catalogEntries,
    );
  }

  /** Returns all entries currently visible to the workspace AI model registry store. */
  async list(): Promise<AiModelRecord[]> {
    return this.records.map((record) => structuredClone(record));
  }

  /** Creates catalog through the workspace AI model registry store. */
  async createCatalog(_providers: AiProviderRegistry): Promise<AiModelCatalog> {
    return new AiModelCatalog(this.catalogEntries);
  }

  /** Performs the remote models operation for the workspace AI model registry store. */
  async remoteModels(): Promise<RemoteAiModelDefinition[]> {
    return this.definitions.map((definition) => structuredClone(definition));
  }

  /** Releases resources owned by the workspace AI model registry store. */
  close(): void {}
}

function parseProviders(
  value: unknown,
  filename: string,
): Map<string, ProviderConfiguration> {
  const root = parseProvidersRoot(value, filename);
  const result = new Map<string, ProviderConfiguration>();
  for (const [name, raw] of Object.entries(root)) {
    if (!NAME_PATTERN.test(name))
      invalid(filename, `providers.${name}`, "provider name is invalid");
    const entry = requireObject(raw, filename, `providers.${name}`);
    requireKeys(entry, ["type", "config"], filename, `providers.${name}`);
    if (typeof entry.type !== "string" || !entry.type.trim())
      invalid(filename, `providers.${name}.type`, "must be a non-empty string");
    result.set(name, {
      type: entry.type,
      config: requireObject(entry.config, filename, `providers.${name}.config`),
    });
  }
  return result;
}

function parseModels(
  value: unknown,
  filename: string,
): Map<string, ModelConfiguration> {
  const root = parseModelsRoot(value, filename);
  const result = new Map<string, ModelConfiguration>();
  for (const [role, raw] of Object.entries(root)) {
    let normalized: string;
    try {
      normalized = normalizeAiModelRole(role);
    } catch (error) {
      invalid(filename, `models.${role}`, errorMessage(error));
    }
    if (normalized! !== role)
      invalid(
        filename,
        `models.${role}`,
        "model role must not contain whitespace",
      );
    const entry = requireObject(raw, filename, `models.${role}`);
    requireKeys(entry, ["provider", "config"], filename, `models.${role}`);
    if (
      typeof entry.provider !== "string" ||
      !NAME_PATTERN.test(entry.provider)
    )
      invalid(
        filename,
        `models.${role}.provider`,
        "must be a valid provider name",
      );
    result.set(role, {
      provider: entry.provider,
      config: requireObject(entry.config, filename, `models.${role}.config`),
    });
  }
  return result;
}

function parseProvidersRoot(
  value: unknown,
  filename: string,
): Record<string, unknown> {
  const root = requireObject(value, filename, "$");
  requireKeys(root, ["version", "providers"], filename, "$");
  if (root.version !== 1) invalid(filename, "$.version", "must equal 1");
  return requireObject(root.providers, filename, "$.providers");
}

function parseModelsRoot(
  value: unknown,
  filename: string,
): Record<string, unknown> {
  const root = requireObject(value, filename, "$");
  requireKeys(root, ["version", "models"], filename, "$");
  if (root.version !== 1) invalid(filename, "$.version", "must equal 1");
  return requireObject(root.models, filename, "$.models");
}

function requireObject(
  value: unknown,
  filename: string,
  configurationPath: string,
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    invalid(filename, configurationPath, "must be an object");
  return value as Record<string, unknown>;
}

function requireKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
  filename: string,
  configurationPath: string,
): void {
  const allowed = new Set(keys);
  for (const key of Object.keys(value))
    if (!allowed.has(key))
      invalid(filename, `${configurationPath}.${key}`, "is not supported");
  for (const key of keys)
    if (!(key in value))
      invalid(filename, `${configurationPath}.${key}`, "is required");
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

function publicModelConfig(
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
      .map(([key, value]) => [key, structuredClone(value)]),
  );
}

function redactConfigurationValues(
  message: string,
  config: Record<string, unknown>,
): string {
  const values: string[] = [];
  const collect = (value: unknown): void => {
    if (typeof value === "string" && value) values.push(value);
    else if (Array.isArray(value)) value.forEach(collect);
    else if (value && typeof value === "object")
      Object.values(value as Record<string, unknown>).forEach(collect);
  };
  collect(config);
  return values
    .sort((left, right) => right.length - left.length)
    .reduce(
      (redacted, value) => redacted.replaceAll(value, "[redacted]"),
      message,
    );
}
