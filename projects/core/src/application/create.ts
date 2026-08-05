import path from "node:path";
import { randomUUID } from "node:crypto";
import { AiProviderRegistry } from "../ai/provider";
import { MemoryDriverRegistry } from "../memory/driver";
import { runnerRegistryFromEnvironmentValue } from "../runners/configuration";
import { ToolsetCatalog } from "../toolsets/catalog";
import {
  createWorkflowCatalog,
  discoverWorkflows,
  type DiscoveredWorkflow,
} from "../workflow/manifest";
import {
  loadWorkspaceDrivers,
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
import { ChannelRuntime } from "../runtime/channels/runtime";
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
  const workspaceRoot = path.resolve(
    options.workspaceRoot ?? environment["WORKSPACE_ROOT"] ?? process.cwd(),
  );
  const runDataDir = path.resolve(
    options.runDataDir ??
      environment["RUN_DATA_DIR"] ??
      path.join(workspaceRoot, "data"),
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
  const discoveredWorkflows = await discoverWorkflows(
    path.join(workspaceRoot, "workflows"),
    {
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
    },
  );
  const configuredDependencyRoot =
    options.workspaceDriverDependencyRoot ??
    environment["WORKSPACE_DRIVER_DEPENDENCY_ROOT"];
  const dependencyRoot = configuredDependencyRoot
    ? path.resolve(configuredDependencyRoot)
    : await prepareWorkspaceDriverDependencies({
        workspaceRoot,
        runDataDir,
        environment,
      });
  const drivers = await loadWorkspaceDrivers({
    workspaceRoot,
    runDataDir,
    dependencyRoot,
    onIssue: (issue) => {
      discoveryIssues.push({ kind: "driver", issue });
      options.onDriverIssue?.(issue);
    },
  });
  if (discoveryMode === "strict" && drivers.issues.length)
    throw new FaimulusError(
      "WORKSPACE_DISCOVERY_FAILED",
      "One or more workspace drivers are invalid.",
      "configuration",
      { details: { issueCount: drivers.issues.length } },
    );
  const providers = options.aiProviderRegistry ?? new AiProviderRegistry();
  if (!options.aiProviderRegistry)
    for (const driver of drivers.providers) providers.register(driver);
  const memoryDrivers =
    options.memoryDriverRegistry ?? new MemoryDriverRegistry();
  if (!options.memoryDriverRegistry)
    for (const driver of drivers.memories) memoryDrivers.register(driver);

  const aiModels =
    options.aiModelRegistryStore ??
    (await WorkspaceAiModelRegistryStore.load(
      workspaceRoot,
      providers,
      environment,
    ));
  const memories =
    options.memoryRegistryStore ??
    (await WorkspaceMemoryRegistryStore.load(
      workspaceRoot,
      memoryDrivers,
      environment,
    ));
  const toolsets =
    options.toolsetRegistryStore ??
    (await WorkspaceToolsetRegistryStore.load(workspaceRoot, environment));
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
  const workflowCatalog = createWorkflowCatalog(discoveredWorkflows);
  const configuration = new WorkspaceConfigurationStore(workspaceRoot);
  const backgroundServices: BackgroundService[] = [
    ...(options.backgroundServices ?? []),
  ];
  logger.info(
    {
      workspaceRoot,
      runDataDir,
      workflowCount: discoveredWorkflows.length,
      providerDriverCount: drivers.providers.length,
      memoryDriverCount: drivers.memories.length,
      channelDriverCount: drivers.channels.length,
      channelsEnabled: channels !== undefined,
    },
    "application initialized",
  );

  const getWorkflow = (id: string): DiscoveredWorkflow => {
    const workflow = discoveredWorkflows.find(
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

  const workflowsRoot = path.join(workspaceRoot, "workflows");
  const execution = new WorkflowExecutionService({
    modelCatalog: options.modelCatalog,
    aiModelRegistryStore: aiModels,
    aiProviderRegistry: providers,
    baseToolsetCatalog: options.toolsetCatalog ?? new ToolsetCatalog(),
    toolsetRegistryStore: toolsets,
    workflowCatalog,
    workflowCheckpointStore: checkpointStore,
    memoryCatalog: memories.catalog(),
    secretResolver,
    httpPolicy: options.httpPolicy ?? { allowHttp: true },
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
  });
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
    store: runs,
    eventHub: runEvents,
    execution,
    workflowRoot: workflowsRoot,
    log: logger,
    concurrency:
      options.asyncConcurrency ??
      Number(environment["ASYNC_RUN_CONCURRENCY"] ?? 1),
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
    retentionDays:
      options.runRetentionDays ??
      Number(environment["ASYNC_RUN_RETENTION_DAYS"] ?? 7),
    applicationEvents,
  });
  const launches = new WorkflowLaunchService(
    discoveredWorkflows,
    workflowsRoot,
    execution,
    asyncRuns,
    logger,
  );
  const scheduler = new ScheduleService({
    workflowRoot: workflowsRoot,
    discoveredWorkflows,
    store: schedules,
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
  if (channels) {
    const channelDrivers = [...(options.channelDrivers ?? [])];
    const channelTypes = new Set(channelDrivers.map((driver) => driver.type));
    for (const driver of drivers.channels) {
      if (channelTypes.has(driver.type)) {
        const issue: WorkspaceDriverIssue = {
          kind: "channel",
          driverName: driver.type,
          type: driver.type,
          manifestPath: path.join(
            workspaceRoot,
            "drivers",
            "channel",
            driver.type,
            "manifest.yaml",
          ),
          stage: "registration",
          cause: "Duplicate channel driver type",
        };
        if (discoveryMode === "strict")
          throw new FaimulusError(
            "WORKSPACE_DRIVER_REGISTRATION_FAILED",
            `Channel driver '${driver.type}' is registered more than once.`,
            "configuration",
          );
        discoveryIssues.push({ kind: "driver", issue });
        options.onDriverIssue?.(issue);
        continue;
      }
      channelTypes.add(driver.type);
      channelDrivers.push(driver);
    }
    channelClient = new LocalFaimulusClient({
      channelId,
      workflowRoot: workflowsRoot,
      workflows: discoveredWorkflows,
      asyncRuns,
      runStore: runs,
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
      if (run.integrationId !== channelId) return;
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
  const resources: ApplicationResource[] = [];
  if (!options.aiModelRegistryStore) resources.push(() => aiModels.close());
  if (!options.memoryRegistryStore) resources.push(() => memories.close());
  if (!options.toolsetRegistryStore) resources.push(() => toolsets.close());
  if (defaultStorage) resources.push(() => defaultStorage.close());
  const lifecycle = new ApplicationLifecycle(
    backgroundServices,
    resources,
    logger,
  );

  const application: FaimulusApplication = {
    workspaceRoot,
    runDataDir,
    discoveredWorkflows,
    drivers,
    discoveryIssues,
    configuration,
    aiProviders: providers,
    memoryDrivers,
    execution,
    launches,
    asyncRuns,
    scheduler,
    channelRuntime,
    channelClient,
    channelIntegrations,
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
      aiModels,
      memories,
      toolsets,
      applicationEvents: applicationEventStore,
      configuration,
    },
    workflows: {
      list: () => discoveredWorkflows,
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
    close: () => lifecycle.close(),
  };
  return application;
}
