import path from "node:path";
import { AiProviderRegistry } from "../ai/provider";
import { MemoryDriverRegistry } from "../memory/driver";
import {
  discoverWorkspaceDriverClaims,
  loadWorkspaceDrivers,
  type WorkspaceDriverCache,
  type LoadedWorkspaceDrivers,
  type WorkspaceDriverIssue,
} from "../drivers/workspace-drivers";
import { prepareWorkspaceDriverDependencies } from "../drivers/workspace-driver-dependencies";
import { FaimulusError } from "../errors";
import { McpOAuthService } from "../runtime/toolsets/mcp/oauth";
import type { RuntimeLogger } from "../runtime/logging";
import type { Environment } from "../utils/yaml";
import { WorkspaceAiModelRegistryStore } from "../workspace/ai/store";
import { WorkspaceMemoryRegistryStore } from "../workspace/memory/store";
import { WorkspaceToolsetRegistryStore } from "../workspace/toolsets/store";
import { workspaceOrigin, type WorkspaceSource } from "../workspace/sources";
import type { CreateFaimulusApplicationOptions } from "./contracts";

export function createWorkspaceConfigurationLoader(
  options: CreateFaimulusApplicationOptions,
  environment: Environment,
  workspaceSources: readonly WorkspaceSource[],
  runDataDir: string,
  driverCache: WorkspaceDriverCache,
  logger: RuntimeLogger,
) {
  const loadDrivers = (onIssue?: (issue: WorkspaceDriverIssue) => void) =>
    loadDriversFromSources(
      workspaceSources,
      runDataDir,
      environment,
      options.workspaceDriverDependencyRoot ??
        environment["WORKSPACE_DRIVER_DEPENDENCY_ROOT"],
      driverCache,
      onIssue,
    );
  const driverRegistries = (loaded: LoadedWorkspaceDrivers) => ({
    drivers: loaded,
    providers:
      options.aiProviderRegistry ?? new AiProviderRegistry(loaded.providers),
    memoryDrivers:
      options.memoryDriverRegistry ?? new MemoryDriverRegistry(loaded.memories),
  });

  const loadAiModels = async (providers: AiProviderRegistry) =>
    options.aiModelRegistryStore ??
    WorkspaceAiModelRegistryStore.load(
      workspaceSources,
      providers,
      environment,
    );
  const loadMemories = async (
    memoryDrivers: MemoryDriverRegistry,
    previous?: WorkspaceMemoryRegistryStore,
  ) =>
    options.memoryRegistryStore ??
    WorkspaceMemoryRegistryStore.load(
      workspaceSources,
      memoryDrivers,
      environment,
      previous,
    );
  const loadToolsets = async () =>
    options.toolsetRegistryStore ??
    WorkspaceToolsetRegistryStore.load(workspaceSources, environment);

  const encryptionKey =
    options.mcpOAuthEncryptionKey ?? environment["MCP_OAUTH_ENCRYPTION_KEY"];
  const redirectUri =
    options.mcpOAuthRedirectUri ?? environment["MCP_OAUTH_REDIRECT_URI"];
  async function prepareMcpOAuth(
    toolsets: Awaited<ReturnType<typeof loadToolsets>>,
    current?: McpOAuthService,
  ): Promise<McpOAuthService | undefined> {
    const credentialToolsets = (await toolsets.list()).filter(
      (record) =>
        record.provider.auth?.type === "oauth2" ||
        record.provider.auth?.type === "bearer",
    );
    if (!credentialToolsets.length) return current;

    if (!encryptionKey)
      throw new FaimulusError(
        "MCP_OAUTH_NOT_CONFIGURED",
        "Encrypted MCP connections require MCP_OAUTH_ENCRYPTION_KEY.",
        "configuration",
      );
    if (
      !redirectUri &&
      credentialToolsets.some(
        (record) => record.provider.auth?.type === "oauth2",
      )
    )
      throw new FaimulusError(
        "MCP_OAUTH_NOT_CONFIGURED",
        "MCP OAuth requires MCP_OAUTH_REDIRECT_URI.",
        "configuration",
      );
    return (
      current ??
      new McpOAuthService(
        options.mcpOAuthDatabaseFile ??
          path.join(runDataDir, "mcp-oauth.sqlite"),
        encryptionKey,
        redirectUri,
        undefined,
        logger,
      )
    );
  }

  return {
    loadDrivers,
    driverRegistries,
    loadAiModels,
    loadMemories,
    loadToolsets,
    prepareMcpOAuth,
  };
}

export type WorkspaceConfigurationLoader = ReturnType<
  typeof createWorkspaceConfigurationLoader
>;

export function assertValidDrivers(drivers: LoadedWorkspaceDrivers): void {
  if (drivers.issues.length)
    throw new FaimulusError(
      "WORKSPACE_DISCOVERY_FAILED",
      "One or more workspace drivers are invalid.",
      "configuration",
      {
        details: { issueCount: drivers.issues.length, issues: drivers.issues },
      },
    );
}

async function loadDriversFromSources(
  sources: readonly WorkspaceSource[],
  runDataDir: string,
  environment: Environment,
  configuredDependencyRoot: string | undefined,
  cache: WorkspaceDriverCache,
  onIssue?: (issue: WorkspaceDriverIssue) => void,
): Promise<LoadedWorkspaceDrivers> {
  type Provider = LoadedWorkspaceDrivers["providers"][number];
  type Memory = LoadedWorkspaceDrivers["memories"][number];
  type Channel = LoadedWorkspaceDrivers["channels"][number];
  const winners = new Map<
    string,
    {
      source: WorkspaceSource;
      value?: Provider | Memory | Channel;
      kind: "provider" | "memory" | "channel";
    }
  >();
  const issues: WorkspaceDriverIssue[] = [];
  const selectedSources = new Map<string, WorkspaceSource>();
  for (const source of sources) {
    for (const driver of await discoverWorkspaceDriverClaims(source.path)) {
      const key = `${driver.kind}\0${driver.type}`;
      const existing = selectedSources.get(key);
      if (existing?.priority === source.priority && existing.id !== source.id)
        throw new FaimulusError(
          "WORKSPACE_DRIVER_CONFLICT",
          `Driver '${driver.kind}/${driver.type}' is defined by equal-priority sources '${existing.id}' and '${source.id}'.`,
          "configuration",
        );
      if (!existing || source.priority > existing.priority)
        selectedSources.set(key, source);
    }
  }
  const claim = (
    source: WorkspaceSource,
    kind: "provider" | "memory" | "channel",
    type: string,
    value?: Provider | Memory | Channel,
  ) => {
    const key = `${kind}\0${type}`;
    const existing = winners.get(key);
    if (existing?.source.id === source.id) return;
    if (existing?.source.priority === source.priority)
      throw new FaimulusError(
        "WORKSPACE_DRIVER_CONFLICT",
        `Driver '${kind}/${type}' is defined by equal-priority sources '${existing.source.id}' and '${source.id}'.`,
        "configuration",
      );
    if (!existing || source.priority > existing.source.priority)
      winners.set(key, { source, value, kind });
  };

  for (const source of sources) {
    const hasSelectedDriver = [...selectedSources.values()].some(
      (selected) => selected.id === source.id,
    );
    const dependencyRoot = hasSelectedDriver
      ? configuredDependencyRoot
        ? path.resolve(configuredDependencyRoot)
        : await prepareWorkspaceDriverDependencies({
            workspaceRoot: source.path,
            runDataDir: await cache.root(),
            environment,
          })
      : undefined;
    if (!configuredDependencyRoot) cache.trackDependencies(dependencyRoot);
    const loaded = await loadWorkspaceDrivers({
      workspaceRoot: source.path,
      runDataDir,
      dependencyRoot,
      cache,
      origin: workspaceOrigin(source),
      acceptDriver: (kind, type) =>
        selectedSources.get(`${kind}\0${type}`)?.id === source.id,
      onIssue: (raw) => {
        const issue = { ...raw, sourceId: source.id };
        issues.push(issue);
        onIssue?.(issue);
      },
    });
    for (const driver of loaded.providers)
      claim(source, "provider", driver.type, driver);
    for (const driver of loaded.memories)
      claim(source, "memory", driver.type, driver);
    for (const driver of loaded.channels)
      claim(source, "channel", driver.type, driver);
    for (const issue of loaded.issues)
      if (issue.type) claim(source, issue.kind, issue.type);
  }
  const active = [...winners.values()].filter(
    (entry): entry is typeof entry & { value: Provider | Memory | Channel } =>
      entry.value !== undefined,
  );
  return {
    providers: active
      .filter((entry) => entry.kind === "provider")
      .map((entry) => entry.value as Provider),
    memories: active
      .filter((entry) => entry.kind === "memory")
      .map((entry) => entry.value as Memory),
    channels: active
      .filter((entry) => entry.kind === "channel")
      .map((entry) => entry.value as Channel),
    issues,
  };
}
