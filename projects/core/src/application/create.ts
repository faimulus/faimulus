import path from "node:path";
import { randomUUID } from "node:crypto";
import { AiProviderRegistry } from "../ai/provider";
import { MemoryDriverRegistry } from "../memory/driver";
import { runnerRegistryFromEnvironmentValue } from "../runners/configuration";
import { ToolsetCatalog } from "../toolsets/catalog";
import {
  createWorkflowCatalog,
  discoverWorkspaceWorkflows,
  type DiscoveredWorkflow,
} from "../workflow/manifest";
import {
  discoverWorkspaceDriverClaims,
  loadWorkspaceDrivers,
  WorkspaceDriverCache,
  type LoadedWorkspaceDrivers,
  type WorkspaceDriverIssue,
} from "../drivers/workspace-drivers";
import { prepareWorkspaceDriverDependencies } from "../drivers/workspace-driver-dependencies";
import type { Environment } from "../utils/yaml";
import { WorkspaceAiModelRegistryStore } from "../workspace/ai/store";
import { WorkspaceMemoryRegistryStore } from "../workspace/memory/store";
import { WorkspaceToolsetRegistryStore } from "../workspace/toolsets/store";
import { ScheduleService } from "../runtime/schedule/service";
import { WorkspaceConfigurationStore } from "../workspace/configuration";
import { WorkflowExecutionService } from "../runtime/execution/service";
import { WorkflowLaunchService } from "../runtime/execution/launch-service";
import { AsyncRunService } from "../runtime/runs/service";
import { RunEventBus } from "../runtime/events/run-events";
import { ApplicationEventJournal } from "../runtime/events/application";
import {
  ChannelIntegrationRegistry,
  parseChannelIntegrations,
} from "../runtime/channels/integrations";
import { LocalFaimulusClient } from "../runtime/channels/faimulus-client";
import {
  ChannelDriverReloadError,
  ChannelRuntime,
} from "../runtime/channels/runtime";
import { McpOAuthService } from "../runtime/toolsets/mcp/oauth";
import { silentRuntimeLogger } from "../runtime/logging";
import { createSqliteRuntimeStorage } from "../persistence/sqlite";
import {
  ApplicationLifecycle,
  type ApplicationResource,
  type BackgroundService,
} from "./lifecycle";
import { FaimulusApplicationError } from "./errors";
import type {
  CreateFaimulusApplicationOptions,
  FaimulusApplication,
  WorkspaceDiscoveryIssue,
} from "./contracts";
import { FaimulusError } from "../errors";
import {
  resolveWorkspaceSources,
  workspaceOrigin,
  type WorkspaceSource,
} from "../workspace/sources";
import {
  parseWorkflowReferenceKey,
  workflowReferenceKey,
} from "../workflow/path";
import { WorkspaceReloadCoordinator } from "../workspace/reload";
import { loadWorkflow } from "../workflow/loader";

export { FaimulusApplicationError } from "./errors";
export type {
  ChannelConfigurationInput,
  CreateFaimulusApplicationOptions,
  FaimulusApplication,
  WorkspaceDiscoveryIssue,
} from "./contracts";

function workflowAuthorizationGrants(
  permissions: readonly {
    id: string;
    tool: string;
    arguments?: unknown;
  }[] = [],
) {
  return permissions.map((capability) => ({
    capabilityId: capability.id,
    tool: capability.tool,
    arguments: capability.arguments,
  }));
}

function createManualAuthorization(
  permissions: readonly {
    id: string;
    tool: string;
    arguments?: unknown;
  }[] = [],
) {
  return {
    trigger: "manual" as const,
    principal: { id: "local-cli", type: "user" as const },
    grants: workflowAuthorizationGrants(permissions),
    issuedAt: new Date().toISOString(),
  };
}

function createSecretResolver(environment: Environment) {
  return {
    resolve(name: string): string {
      const value = environment[name];
      if (value === undefined)
        throw new FaimulusError(
          "SECRET_NOT_CONFIGURED",
          `Secret '${name}' is not configured.`,
          "configuration",
        );
      return value;
    },
  };
}

export async function createFaimulusApplication(
  options: CreateFaimulusApplicationOptions = {},
): Promise<FaimulusApplication> {
  const environment = options.environment ?? {};
  const runDataDir = path.resolve(
    options.runDataDir ??
      environment["RUN_DATA_DIR"] ??
      path.join(process.cwd(), "data"),
  );
  const driverCache = new WorkspaceDriverCache(runDataDir);
  try {
    return await composeApplication(
      options,
      environment,
      runDataDir,
      driverCache,
    );
  } catch (error) {
    await driverCache.close().catch((cleanupError) => {
      options.logger?.warn(
        { err: cleanupError },
        "workspace driver cache cleanup failed",
      );
    });
    throw error;
  }
}

async function composeApplication(
  options: CreateFaimulusApplicationOptions,
  environment: Environment,
  runDataDir: string,
  driverCache: WorkspaceDriverCache,
): Promise<FaimulusApplication> {
  const concurrencySetting =
    options.asyncConcurrency ?? environment["ASYNC_RUN_CONCURRENCY"] ?? 1;
  const concurrency = Number(concurrencySetting);
  if (!Number.isSafeInteger(concurrency) || concurrency < 1)
    throw new FaimulusError(
      "ASYNC_RUN_CONCURRENCY_INVALID",
      "ASYNC_RUN_CONCURRENCY must be a positive safe integer.",
      "configuration",
    );
  const retentionSetting =
    options.runRetentionDays ?? environment["ASYNC_RUN_RETENTION_DAYS"] ?? 7;
  const retentionDays = Number(retentionSetting);
  if (
    String(retentionSetting).trim() === "" ||
    retentionDays < 0 ||
    !Number.isFinite(
      new Date(Date.now() - retentionDays * 86_400_000).getTime(),
    )
  )
    throw new FaimulusError(
      "ASYNC_RUN_RETENTION_DAYS_INVALID",
      "ASYNC_RUN_RETENTION_DAYS must be a non-negative number within the supported date range.",
      "configuration",
    );
  const workspaceSources = resolveWorkspaceSources(
    options.workspaceSources,
    environment,
  );
  const logger = options.logger ?? silentRuntimeLogger;
  const secretResolver =
    options.secretResolver ?? createSecretResolver(environment);
  const discoveryMode =
    options.workspaceDiscoveryMode ??
    environment["WORKSPACE_DISCOVERY_MODE"] ??
    "strict";
  if (discoveryMode !== "strict" && discoveryMode !== "degraded")
    throw new FaimulusError(
      "WORKSPACE_DISCOVERY_MODE_INVALID",
      "WORKSPACE_DISCOVERY_MODE must be either 'strict' or 'degraded'.",
      "configuration",
    );
  const discoveryIssues: WorkspaceDiscoveryIssue[] = [];
  const runtimeId = randomUUID();
  const initialSnapshotId = `${runtimeId}.0`;
  const initialWorkflows = (
    await discoverWorkspaceWorkflows(workspaceSources, {
      strict: discoveryMode === "strict",
      onIssue: (issue) => {
        discoveryIssues.push({ kind: "workflow", issue });
        logger.warn(
          {
            directory: issue.directory,
            cause: issue.cause,
          },
          issue.message,
        );
      },
    })
  ).map((workflow) => ({ ...workflow, runtimeSnapshotId: initialSnapshotId }));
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
  const drivers = await loadDrivers((issue) => {
    discoveryIssues.push({ kind: "driver", issue });
    options.onDriverIssue?.(issue);
  });
  if (discoveryMode === "strict") assertValidDrivers(drivers);

  const driverRegistries = (loaded: LoadedWorkspaceDrivers) => ({
    drivers: loaded,
    providers:
      options.aiProviderRegistry ?? new AiProviderRegistry(loaded.providers),
    memoryDrivers:
      options.memoryDriverRegistry ?? new MemoryDriverRegistry(loaded.memories),
  });
  const initialDrivers = driverRegistries(drivers);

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

  const initialRegistries = {
    ...initialDrivers,
    aiModels: await loadAiModels(initialDrivers.providers),
    memories: await loadMemories(initialDrivers.memoryDrivers),
    toolsets: await loadToolsets(),
  };
  const initialCatalog = createWorkflowCatalog(initialWorkflows);
  const initialMcpOAuth = await prepareMcpOAuth(initialRegistries.toolsets);
  const runDatabaseFile =
    options.runDatabaseFile ?? path.join(runDataDir, "runs.sqlite");
  const configDatabaseFile =
    options.configDatabaseFile ?? path.join(runDataDir, "server-config.sqlite");
  const channelSecretKey =
    options.channelSecretKey ?? environment["CHANNEL_SECRET_KEY"];
  if (
    !options.channelStore &&
    options.channelDrivers?.length &&
    !channelSecretKey
  )
    throw new FaimulusError(
      "CHANNEL_PERSISTENCE_NOT_CONFIGURED",
      "Channel persistence requires a channel secret key.",
      "configuration",
    );
  if (options.runStore && !options.checkpointStore)
    throw new FaimulusApplicationError(
      "CHECKPOINT_STORE_NOT_CONFIGURED",
      "A checkpoint store is required when a custom run store is provided.",
      "validation",
    );
  const needsDefaultStorage =
    !options.runStore ||
    !options.scheduleStore ||
    !options.authorizationStore ||
    !options.leaseStore ||
    !options.applicationEventStore ||
    (!options.channelStore && !!channelSecretKey);
  const defaultStorage = needsDefaultStorage
    ? createSqliteRuntimeStorage({
        runDatabaseFile,
        configDatabaseFile,
        channelDatabaseFile:
          options.channelDataFile ??
          environment["CHANNEL_DATA_FILE"] ??
          path.join(runDataDir, "channels.sqlite"),
        channelSecretKey: options.channelStore ? undefined : channelSecretKey,
        apiKeys: options.apiKeys,
      })
    : undefined;
  const runs = options.runStore ?? defaultStorage!.runs;
  const checkpointStore =
    options.checkpointStore ?? defaultStorage!.checkpoints;
  const schedules = options.scheduleStore ?? defaultStorage!.schedules;
  const authorization =
    options.authorizationStore ?? defaultStorage!.authorization;
  const leases = options.leaseStore ?? defaultStorage!.leases;
  const channels = options.channelStore ?? defaultStorage?.channels;
  const applicationEventStore =
    options.applicationEventStore ?? defaultStorage!.applicationEvents;
  const configuration = new WorkspaceConfigurationStore(
    workspaceSources,
    environment,
  );
  const backgroundServices: BackgroundService[] = [
    ...(options.backgroundServices ?? []),
  ];
  logger.info(
    {
      workspaceSources: workspaceSources.map(
        ({ id, priority, readonly, writeTarget }) => ({
          id,
          priority,
          readonly,
          writeTarget: !!writeTarget,
        }),
      ),
      runDataDir,
      workflowCount: initialWorkflows.length,
      providerDriverCount: drivers.providers.length,
      memoryDriverCount: drivers.memories.length,
      channelDriverCount: drivers.channels.length,
      channelsEnabled: channels !== undefined,
    },
    "application initialized",
  );

  const getWorkflow = (id: string): DiscoveredWorkflow => {
    const workflow = reloadCoordinator.snapshot.workflows.find(
      (candidate) => candidate.manifest.id === id,
    );
    if (!workflow)
      throw new FaimulusApplicationError(
        "WORKFLOW_NOT_FOUND",
        `Workflow '${id}' was not found`,
        "not-found",
      );
    return workflow;
  };

  const executionOptions = {
    modelCatalog: options.modelCatalog,
    baseToolsetCatalog: options.toolsetCatalog ?? new ToolsetCatalog(),
    workflowCheckpointStore: checkpointStore,
    isolateResources: options.isolateResources,
    secretResolver,
    httpPolicy: options.httpPolicy ?? {
      allowHttp: true,
      allowedPrivateHosts: (environment["HTTP_ALLOWED_PRIVATE_HOSTS"] ?? "")
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean),
    },
    httpTransport: options.httpTransport,
    externalExecutionBroker:
      options.externalExecutionBroker ??
      runnerRegistryFromEnvironmentValue(
        environment["WORKFLOW_RUNNERS"],
      ).broker(),
    remoteExecutionEnabled:
      !options.modelCatalog &&
      !options.toolsetCatalog &&
      !options.secretResolver &&
      !options.httpPolicy &&
      !options.httpTransport,
    includeWorkflowDiagnostics: environment["LOG_DIAGNOSTICS"] === "true",
  };
  const continuationExecutions = new Map<string, WorkflowExecutionService>();
  function createSnapshot(
    workflows: readonly DiscoveredWorkflow[],
    {
      drivers,
      providers,
      memoryDrivers,
      aiModels,
      memories,
      toolsets,
    }: typeof initialRegistries,
    workflowCatalog: ReturnType<typeof createWorkflowCatalog>,
    mcpOAuth: McpOAuthService | undefined,
  ) {
    return {
      workflows,
      references: new Set<string>(),
      drivers,
      providers,
      memoryDrivers,
      aiModels,
      memories,
      toolsets,
      mcpOAuth,
      execution: new WorkflowExecutionService(
        {
          ...executionOptions,
          aiProviderRegistry: providers,
          aiModelRegistryStore: aiModels,
          toolsetRegistryStore: toolsets,
          memoryCatalog: memories.catalog(),
          workflowCatalog,
          mcpOAuth,
        },
        continuationExecutions,
        scheduleRetirement,
      ),
    };
  }
  type Snapshot = ReturnType<typeof createSnapshot>;
  const initialSnapshot = createSnapshot(
    initialWorkflows,
    initialRegistries,
    initialCatalog,
    initialMcpOAuth,
  );
  type RetainedWorkflow = {
    workflow?: Pick<DiscoveredWorkflow, "flowPath" | "workflow">;
    fallbackPath?: { flowPath: string; workflowRoot: string };
    execution: WorkflowExecutionService;
    pendingEnqueues: number;
    enqueueRevision: number;
  };
  const retiredSnapshots = new Set<Snapshot>();
  const workflowsByReference = new Map<string, RetainedWorkflow>();
  const retainWorkflows = ({ workflows, execution, references }: Snapshot) => {
    for (const workflow of workflows) {
      const reference = workflowReferenceKey(workflow);
      references.add(reference);
      workflowsByReference.set(reference, {
        workflow,
        execution,
        pendingEnqueues: 0,
        enqueueRevision: 0,
      });
    }
  };
  retainWorkflows(initialSnapshot);
  // A queued or suspended run may return long after its generation stops being
  // current. Keep its catalogs alongside the already-retained workflow.
  const runtimeForReference = (reference: string, recover = false) => {
    const retained = workflowsByReference.get(reference);
    if (retained) return retained;
    // Process restarts can recover from the original source, not a new
    // override. Never substitute a newer generation for one retired here.
    const snapshotId = reference.split("?snapshot=", 2)[1];
    if (recover && snapshotId && !snapshotId.startsWith(`${runtimeId}.`)) {
      const parsed = parseWorkflowReferenceKey(reference);
      const source = workspaceSources.find(
        (item) => item.id === parsed?.sourceId,
      );
      if (parsed && source) {
        const { execution, workflows, references } = reloadCoordinator.snapshot;
        const workflowRoot = path.join(source.path, "workflows");
        const fallback: RetainedWorkflow = {
          execution,
          workflow: workflows.find(
            (item) =>
              item.origin.sourceId === parsed.sourceId &&
              item.manifest.id === parsed.workflowId &&
              item.sourceRelativeFlowPath === parsed.sourceRelativeFlowPath,
          ),
          fallbackPath: {
            workflowRoot,
            flowPath: path.resolve(workflowRoot, parsed.sourceRelativeFlowPath),
          },
          pendingEnqueues: 0,
          enqueueRevision: 0,
        };
        references.add(reference);
        workflowsByReference.set(reference, fallback);
        return fallback;
      }
    }
    throw new FaimulusError(
      "WORKFLOW_GENERATION_UNAVAILABLE",
      "The workflow generation used by this run is no longer available.",
      "configuration",
    );
  };
  const workflowsRoot = process.cwd();
  const applicationEvents = new ApplicationEventJournal(
    applicationEventStore,
    logger,
  );
  const runEvents = new RunEventBus(logger);
  const channelIntegrations =
    options.channelIntegrationRegistry ??
    new ChannelIntegrationRegistry(
      parseChannelIntegrations(environment["CHANNEL_INTEGRATIONS"]),
    );
  const asyncRuns = new AsyncRunService({
    approvedChannelItems: channels
      ? (instanceId) =>
          channels.sharedPermissions.approvedForInstance(instanceId)
      : undefined,
    store: runs,
    isolateResources: options.isolateResources,
    eventHub: runEvents,
    execution: (reference) => runtimeForReference(reference, true).execution,
    workflowRoot: workflowsRoot,
    workflowResolver: async (reference) => {
      const retained = runtimeForReference(reference, true);
      if (retained.workflow) return retained.workflow;
      const { flowPath, workflowRoot } = retained.fallbackPath!;
      return (retained.workflow = {
        flowPath,
        workflow: await loadWorkflow(flowPath, { rootDir: workflowRoot }),
      });
    },
    retainWorkflow: (reference) => {
      const retained = runtimeForReference(reference);
      retained.pendingEnqueues++;
      retained.enqueueRevision++;
      return () => {
        retained.pendingEnqueues--;
        scheduleRetirement();
      };
    },
    log: logger,
    concurrency,
    callbackAllowedHosts:
      options.callbackAllowedHosts ??
      (environment["ASYNC_CALLBACK_ALLOWED_HOSTS"] ?? "")
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean),
    callbackSecret:
      options.callbackSecret ?? environment["ASYNC_CALLBACK_SECRET"] ?? "",
    callbackSecretForRun: (run) =>
      channelIntegrations.callbackSecret(run.integrationId),
    callbackFetch: options.callbackFetch,
    callbackResolveHostname: options.callbackResolveHostname,
    retentionDays,
    applicationEvents,
  });
  const launches = new WorkflowLaunchService(
    initialWorkflows,
    () => reloadCoordinator.snapshot.execution,
    asyncRuns,
    logger,
  );
  const scheduler = new ScheduleService({
    discoveredWorkflows: initialWorkflows,
    store: schedules,
    isolateResources: options.isolateResources,
    authorizationSource: options.scheduleAuthorizationSource,
    runStore: runs,
    asyncRuns,
    log: logger,
  });

  const channelId =
    options.channelId ?? environment["CHANNEL_ID"] ?? "channel-host";
  const channelDataDir = path.resolve(
    options.channelDataDir ??
      environment["CHANNEL_DATA_DIR"] ??
      path.join(runDataDir, "channels"),
  );
  let channelRuntime: ChannelRuntime | undefined;
  let channelClient: LocalFaimulusClient | undefined;
  const channelCatalog = (
    loaded: LoadedWorkspaceDrivers,
    onDuplicate?: (issue: WorkspaceDriverIssue) => void,
  ) => {
    const channelDrivers = [...(options.channelDrivers ?? [])];
    const channelTypes = new Set(channelDrivers.map((driver) => driver.type));
    for (const driver of loaded.channels) {
      if (channelTypes.has(driver.type)) {
        const issue: WorkspaceDriverIssue = {
          sourceId: driver.origin.sourceId,
          kind: "channel",
          driverName: driver.type,
          type: driver.type,
          manifestPath: path.join(
            workspaceSources.find(
              (source) => source.id === driver.origin.sourceId,
            )!.path,
            "drivers",
            "channel",
            driver.type,
            "manifest.yaml",
          ),
          stage: "registration",
          cause: "Duplicate channel driver type",
        };
        if (!onDuplicate)
          throw new FaimulusError(
            "WORKSPACE_DRIVER_REGISTRATION_FAILED",
            `Channel driver '${driver.type}' is registered more than once.`,
            "configuration",
          );
        onDuplicate(issue);
        continue;
      }
      channelTypes.add(driver.type);
      channelDrivers.push(driver);
    }
    return channelDrivers;
  };
  if (channels) {
    const channelDrivers = channelCatalog(
      drivers,
      discoveryMode === "degraded"
        ? (issue) => {
            discoveryIssues.push({ kind: "driver", issue });
            options.onDriverIssue?.(issue);
          }
        : undefined,
    );
    channelClient = new LocalFaimulusClient({
      channelId,
      isolateResources: options.isolateResources,
      workflows: () => reloadCoordinator.snapshot.workflows,
      asyncRuns,
      runStore: runs,
      channelStore: channels,
      registeredTool: (toolsetName, toolName) =>
        reloadCoordinator.snapshot.execution.hasRegisteredTool(
          toolsetName,
          toolName,
        ),
    });
    channelRuntime = new ChannelRuntime(
      channelDrivers,
      channels,
      channelClient,
      channelDataDir,
      logger,
      {
        store: leases,
        ownerId: `application-${process.pid}-${randomUUID()}`,
      },
    );
    asyncRuns.onSettled(async (run) => {
      if (!channelClient!.owns(run)) return;
      if (
        run.status === "success" ||
        run.status === "failure" ||
        run.status === "cancelled"
      ) {
        await channelRuntime!.complete(
          await channelClient!.completionPayload(run),
        );
      } else if (run.status === "suspended") {
        const request = await channelClient!.interactionRequestPayload(run);
        if (request) await channelRuntime!.interactionRequest(request);
      }
    });
  }
  backgroundServices.push(asyncRuns);
  if (channelRuntime) backgroundServices.push(channelRuntime);
  backgroundServices.push(scheduler);
  function ownedRegistries({
    aiModels,
    memories,
    toolsets,
  }: typeof initialRegistries) {
    return [
      ...(!options.aiModelRegistryStore ? [aiModels] : []),
      ...(!options.memoryRegistryStore ? [memories] : []),
      ...(!options.toolsetRegistryStore ? [toolsets] : []),
    ];
  }

  let retirement: Promise<void> | undefined;
  let retirementRequested = false;
  let stoppingRetirement = false;
  async function retireUnusedSnapshots() {
    for (const snapshot of retiredSnapshots) {
      const { execution } = snapshot;
      const { active, revision } = execution.activity;
      if (active) continue;
      const references = [...snapshot.references];
      const retained = references.map((reference) =>
        workflowsByReference.get(reference)!,
      );
      if (retained.some(({ pendingEnqueues }) => pendingEnqueues)) continue;
      const enqueueRevisions = retained.map(
        ({ enqueueRevision }) => enqueueRevision,
      );
      const activeRuns = await Promise.all(
        references.map((reference) =>
          runs.findActiveByWorkflowReference(reference),
        ),
      );
      if (activeRuns.some((items) => items.length)) continue;

      for (const [id, pinned] of continuationExecutions)
        if (pinned === execution && !(await checkpointStore.getWorkflow(id))) {
          if (continuationExecutions.get(id) === execution)
            continuationExecutions.delete(id);
        }
      if ([...continuationExecutions.values()].includes(execution)) continue;
      // An enqueue can become durable while the store query is in flight.
      if (
        execution.activity.revision !== revision ||
        retained.some(
          (entry, index) => entry.enqueueRevision !== enqueueRevisions[index],
        )
      )
        continue;

      retiredSnapshots.delete(snapshot);
      for (const reference of references)
        workflowsByReference.delete(reference);
      const stillUsed = new Set(
        [reloadCoordinator.snapshot, ...retiredSnapshots].flatMap(
          ownedRegistries,
        ),
      );
      for (const registry of ownedRegistries(snapshot)) {
        if (stillUsed.has(registry)) continue;
        try {
          await registry.close();
        } catch (error) {
          logger.error(
            { err: error },
            "retired workspace registry failed to close",
          );
        }
      }
    }
  }

  function scheduleRetirement(afterReload = false) {
    if (stoppingRetirement || (!afterReload && !retiredSnapshots.size)) return;
    retirementRequested = true;
    retirement ??= Promise.resolve().then(async () => {
      try {
        while (retirementRequested && !stoppingRetirement) {
          retirementRequested = false;
          await retireUnusedSnapshots();
          if (!reloadCoordinator.reloading)
            await driverCache.prune(
              [reloadCoordinator.snapshot, ...retiredSnapshots].map(
                ({ drivers }) => drivers,
              ),
            );
        }
      } catch (error) {
        logger.error({ err: error }, "workspace generation retirement failed");
      } finally {
        retirement = undefined;
        if (retirementRequested) scheduleRetirement(true);
      }
    });
  }

  asyncRuns.onSettled(() => {
    scheduleRetirement();
  });
  const resources: ApplicationResource[] = [() => driverCache.close()];
  if (defaultStorage) resources.push(() => defaultStorage.close());
  resources.push(() => reloadCoordinator.snapshot.mcpOAuth?.close());
  resources.push(async () => {
    stoppingRetirement = true;
    await retirement;
    const registries = new Set(
      [reloadCoordinator.snapshot, ...retiredSnapshots].flatMap(
        ownedRegistries,
      ),
    );
    retiredSnapshots.clear();
    workflowsByReference.clear();
    continuationExecutions.clear();
    const results = await Promise.allSettled(
      [...registries].map(async (registry) => registry.close()),
    );
    const failures = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (failures.length)
      throw new AggregateError(failures, "Workspace registry shutdown failed");
  });
  const lifecycle = new ApplicationLifecycle(
    backgroundServices,
    resources,
    logger,
  );

  const reloadCoordinator = new WorkspaceReloadCoordinator<
    Snapshot,
    "workspace"
  >(
    initialSnapshot,
    async (scope, current) => {
      // Do not reopen an install or compiled package being removed by retirement.
      await retirement;
      const { workflows, catalog } = await prepareReloadSection(
        "workflows",
        async () => {
          const discovered = await discoverWorkspaceWorkflows(
            workspaceSources,
            {
              strict: true,
            },
          );
          const runtimeSnapshotId = `${runtimeId}.${randomUUID()}`;
          const workflows = discovered.map((workflow) => ({
            ...workflow,
            runtimeSnapshotId,
          }));
          return { workflows, catalog: createWorkflowCatalog(workflows) };
        },
      );
      if (scope !== "workspace")
        return createSnapshot(workflows, current, catalog, current.mcpOAuth);

      const nextDrivers = await prepareReloadSection("drivers", async () => {
        const loaded = await loadDrivers();
        assertValidDrivers(loaded);
        if (channelRuntime) channelCatalog(loaded);
        return driverRegistries(loaded);
      });
      const registries = {
        ...nextDrivers,
        aiModels: await prepareReloadSection("ai-models", () =>
          loadAiModels(nextDrivers.providers),
        ),
        memories: await prepareReloadSection("memories", () =>
          loadMemories(
            nextDrivers.memoryDrivers,
            current.memories instanceof WorkspaceMemoryRegistryStore
              ? current.memories
              : undefined,
          ),
        ),
        toolsets: await prepareReloadSection("toolsets", loadToolsets),
      };
      const mcpOAuth = await prepareReloadSection("mcp-credentials", () =>
        prepareMcpOAuth(registries.toolsets, current.mcpOAuth),
      );
      return createSnapshot(workflows, registries, catalog, mcpOAuth);
    },
    (candidate) => {
      const current = reloadCoordinator.snapshot;
      try {
        options.beforeWorkflowsReloaded?.(candidate.workflows);
      } catch (cause) {
        throw workspaceReloadError("authorization", cause);
      }
      retiredSnapshots.add(current);
      retainWorkflows(candidate);
      launches.replaceWorkflows(candidate.workflows);
      scheduler.replaceWorkflows(candidate.workflows);
      for (let index = discoveryIssues.length - 1; index >= 0; index--) {
        const entry = discoveryIssues[index];
        if (entry.kind === "workflow" || candidate.drivers !== current.drivers)
          discoveryIssues.splice(index, 1);
      }
    },
    (candidate) => {
      scheduleRetirement();
      try {
        options.onWorkflowsReloaded?.(candidate.workflows);
      } catch (error) {
        logger.error({ err: error }, "workspace reload observer failed");
      }
    },
    async (candidate, publish) => {
      const current = reloadCoordinator.snapshot;
      try {
        if (channelRuntime && candidate.drivers !== current.drivers)
          await channelRuntime.reloadDrivers(
            channelCatalog(candidate.drivers),
            publish,
            () => channelClient!.workflows(candidate.workflows),
          );
        else publish();
      } catch (cause) {
        if (candidate.mcpOAuth !== current.mcpOAuth)
          candidate.mcpOAuth?.close();
        if (
          cause instanceof FaimulusError &&
          cause.code === "WORKSPACE_RELOAD_FAILED"
        )
          throw cause;
        throw workspaceReloadError("channels", cause);
      }
    },
  );
  const reloadWorkflows = (scope?: "workspace") =>
    reloadCoordinator.reload(scope).finally(() => scheduleRetirement(true));
  const application: FaimulusApplication = {
    workspaceSources,
    runDataDir,
    get discoveredWorkflows() {
      return reloadCoordinator.snapshot.workflows;
    },
    get drivers() {
      return reloadCoordinator.snapshot.drivers;
    },
    discoveryIssues,
    configuration,
    get aiProviders() {
      return reloadCoordinator.snapshot.providers;
    },
    get memoryDrivers() {
      return reloadCoordinator.snapshot.memoryDrivers;
    },
    get execution() {
      return reloadCoordinator.snapshot.execution;
    },
    launches,
    asyncRuns,
    scheduler,
    channelRuntime,
    channelClient,
    channelIntegrations,
    get mcpOAuth() {
      return reloadCoordinator.snapshot.mcpOAuth;
    },
    channelId,
    events: {
      runs: runEvents,
      application: applicationEvents,
    },
    stores: {
      runs,
      checkpoints: checkpointStore,
      schedules,
      authorization,
      channels,
      leases,
      get aiModels() {
        return reloadCoordinator.snapshot.aiModels;
      },
      get memories() {
        return reloadCoordinator.snapshot.memories;
      },
      get toolsets() {
        return reloadCoordinator.snapshot.toolsets;
      },
      applicationEvents: applicationEventStore,
      configuration,
    },
    workspace: {
      reload: async () => (await reloadWorkflows("workspace")).workflows,
    },
    workflows: {
      list: () => reloadCoordinator.snapshot.workflows,
      reload: async () => (await reloadWorkflows()).workflows,
      get: getWorkflow,
      run: async (id, input) => {
        const workflow = getWorkflow(id);
        const permissions = workflow.manifest.permissions?.tools;
        return launches.execute(id, input, {
          authorization: createManualAuthorization(permissions),
        });
      },
      enqueue: async (id, input) => {
        const workflow = getWorkflow(id);
        const permissions = workflow.manifest.permissions?.tools;
        const run = await launches.enqueue(id, input, {
          requestId: randomUUID(),
          authorization: createManualAuthorization(permissions),
          interactionRequest: { private: false, broadcasted: false },
        });
        logger.info(
          {
            asyncRunId: run.id,
            workflowId: id,
            workflowPath: workflow.flowPath,
            requestId: run.requestId,
          },
          "workflow run queued",
        );
        return run;
      },
    },
    interactions: {
      list: () => runs.interactionRequests(),
      respond: (id, response) =>
        asyncRuns.resolveInteractionRequest(id, response),
    },
    start: () => lifecycle.start(),
    close: () => lifecycle.close(() => reloadCoordinator.close()),
  };
  return application;
}

async function prepareReloadSection<T>(
  section: Parameters<typeof workspaceReloadError>[0],
  prepare: () => Promise<T>,
): Promise<T> {
  try {
    return await prepare();
  } catch (cause) {
    throw workspaceReloadError(section, cause);
  }
}

function workspaceReloadError(
  section:
    | "workflows"
    | "drivers"
    | "channels"
    | "ai-models"
    | "memories"
    | "toolsets"
    | "mcp-credentials"
    | "authorization",
  cause: unknown,
): FaimulusError {
  return new FaimulusError(
    "WORKSPACE_RELOAD_FAILED",
    "Workspace reload failed; the active configuration was not changed.",
    "configuration",
    {
      cause,
      details:
        cause instanceof ChannelDriverReloadError
          ? { section, ...cause.details }
          : { section },
    },
  );
}

function assertValidDrivers(drivers: LoadedWorkspaceDrivers): void {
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
