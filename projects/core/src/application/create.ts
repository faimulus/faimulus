import path from "node:path";
import { randomUUID } from "node:crypto";
import { runnerRegistryFromEnvironmentValue } from "../runners/configuration";
import { ToolsetCatalog } from "../toolsets/catalog";
import {
  createWorkflowCatalog,
  discoverWorkspaceWorkflows,
  type DiscoveredWorkflow,
} from "../workflow/manifest";
import { WorkspaceDriverCache } from "../drivers/workspace-drivers";
import type { Environment } from "../utils/yaml";
import { ScheduleService } from "../runtime/schedule/service";
import { WorkspaceConfigurationStore } from "../workspace/configuration";
import { WorkflowLaunchService } from "../runtime/execution/launch-service";
import { AsyncRunService } from "../runtime/runs/service";
import { RunEventBus } from "../runtime/events/run-events";
import { ApplicationEventJournal } from "../runtime/events/application";
import {
  ChannelIntegrationRegistry,
  parseChannelIntegrations,
} from "../runtime/channels/integrations";
import { ChannelAccountLinks } from "../runtime/channels/account-links";
import { silentRuntimeLogger } from "../runtime/logging";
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
import { resolveWorkspaceSources } from "../workspace/sources";
import {
  assertValidDrivers,
  createWorkspaceConfigurationLoader,
} from "./workspace-configuration";
import { resolveApplicationStorage } from "./storage";
import { configureApplicationChannels } from "./channels";
import { createApplicationReloadCoordinator } from "./workspace-reload";
import {
  WorkspaceGenerations,
  type WorkspaceSnapshot,
} from "./workspace-generations";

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
  const configurationLoader = createWorkspaceConfigurationLoader(
    options,
    environment,
    workspaceSources,
    runDataDir,
    driverCache,
    logger,
  );
  const {
    loadDrivers,
    driverRegistries,
    loadAiModels,
    loadMemories,
    loadToolsets,
    prepareMcpOAuth,
  } = configurationLoader;
  const drivers = await loadDrivers((issue) => {
    discoveryIssues.push({ kind: "driver", issue });
    options.onDriverIssue?.(issue);
  });
  if (discoveryMode === "strict") assertValidDrivers(drivers);
  const initialDrivers = driverRegistries(drivers);

  const initialRegistries = {
    ...initialDrivers,
    aiModels: await loadAiModels(initialDrivers.providers),
    memories: await loadMemories(initialDrivers.memoryDrivers),
    toolsets: await loadToolsets(),
  };
  const initialCatalog = createWorkflowCatalog(initialWorkflows);
  const initialMcpOAuth = await prepareMcpOAuth(initialRegistries.toolsets);
  const {
    defaultStorage,
    runs,
    checkpointStore,
    schedules,
    authorization,
    leases,
    channels,
    applicationEventStore,
  } = resolveApplicationStorage(options, environment, runDataDir);
  const personalMcpProfiles = environment["WHATSAPP_PERSONAL_MCP_PROFILES"];
  let channelAccountLinks: ChannelAccountLinks | undefined;
  try {
    if (channels?.accountLinks)
      channelAccountLinks = new ChannelAccountLinks(
        personalMcpProfiles || "{}",
        channels,
        channels.accountLinks,
        logger,
      );
  } catch (error) {
    logger.info(
      {
        result: "invalid",
        reason:
          error instanceof SyntaxError ? "invalid_json" : "invalid_profile",
      },
      "WhatsApp personal MCP configuration",
    );
    defaultStorage?.close();
    throw error;
  }
  const profiles = channelAccountLinks?.profileSummary();
  logger.info(
    {
      result:
        personalMcpProfiles === undefined
          ? "missing"
          : personalMcpProfiles === "" || profiles?.length === 0
            ? "empty"
            : profiles
              ? "loaded"
              : "not_loaded",
      profiles,
      ...(!profiles &&
        personalMcpProfiles && { reason: "account_links_unavailable" }),
    },
    "WhatsApp personal MCP configuration",
  );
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
    channelAccountLinks,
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
  const generations = new WorkspaceGenerations(
    executionOptions,
    {
      runtimeId,
      workspaceSources,
      runs,
      checkpointStore,
      driverCache,
      logger,
      application: options,
    },
    (): WorkspaceSnapshot => reloadCoordinator.snapshot,
    (): boolean => reloadCoordinator.reloading,
  );
  const initialSnapshot = generations.create(
    initialWorkflows,
    initialRegistries,
    initialCatalog,
    initialMcpOAuth,
  );
  generations.retain(initialSnapshot);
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
    channelPermissionProfile: channels
      ? (instanceId, workflowId) =>
          channels.permissionSelections(instanceId, workflowId)
      : undefined,
    approvedChannelItems: channels
      ? (instanceId) =>
          channels.sharedPermissions.approvedForInstance(instanceId)
      : undefined,
    store: runs,
    isolateResources: options.isolateResources,
    eventHub: runEvents,
    execution: (reference) => generations.executionFor(reference),
    workflowRoot: workflowsRoot,
    workflowResolver: (reference) => generations.workflowFor(reference),
    retainWorkflow: (reference) => generations.pinEnqueue(reference),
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

  const { channelId, channelCatalog, channelRuntime, channelClient } =
    configureApplicationChannels({
      channelAccountLinks,
      options,
      environment,
      runDataDir,
      workspaceSources,
      discoveryMode,
      discoveryIssues,
      drivers,
      channels,
      runs,
      leases,
      asyncRuns,
      logger,
      current: (): WorkspaceSnapshot => reloadCoordinator.snapshot,
    });
  backgroundServices.push(asyncRuns);
  if (channelRuntime) backgroundServices.push(channelRuntime);
  backgroundServices.push(scheduler);
  asyncRuns.onSettled(() => {
    generations.scheduleRetirement();
  });
  const resources: ApplicationResource[] = [() => driverCache.close()];
  if (defaultStorage) resources.push(() => defaultStorage.close());
  resources.push(() => reloadCoordinator.snapshot.mcpOAuth?.close());
  resources.push(() => generations.close());
  const lifecycle = new ApplicationLifecycle(
    backgroundServices,
    resources,
    logger,
  );

  const reloadCoordinator = createApplicationReloadCoordinator({
    initialSnapshot,
    workspaceSources,
    runtimeId,
    configurationLoader,
    generations,
    channelCatalog,
    channelRuntime,
    channelClient,
    launches,
    scheduler,
    discoveryIssues,
    options,
    logger,
  });
  const reloadWorkflows = (scope?: "workspace") =>
    reloadCoordinator
      .reload(scope)
      .finally(() => generations.scheduleRetirement(true));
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
    channelAccountLinks,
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
