import { randomUUID } from "node:crypto";
import path from "node:path";
import Fastify, { LogController, type FastifyInstance } from "fastify";
import { createFaimulusApplication } from "@faimulus/core/application";
import {
  interactionQuestions,
  discoverWorkflows,
  type WorkspaceDriverIssue,
  ConfiguredApiKey,
  type DiscoveredWorkflow,
  InteractionRequestRecord,
  type RuntimeLogger,
  parseWorkflowReferenceKey,
  workflowReferenceKey,
} from "@faimulus/core";
import {
  logRequestCompletion,
  logRequestStart,
  resolveAppConfig,
  type BuildAppOptions,
  type ServerHttpOptions,
} from "./config";
import { registerErrorHandler } from "./http/errors";
import { ApplicationEventHub } from "./communication/events/hub";
import { RunEventHub } from "./runtime/runs/event-hub";
import { registerScheduleRoutes } from "./routes/schedule";
import { registerInteractionRequestRoutes } from "./routes/interaction-requests";
import {
  registerChannelHostRoutes,
  registerChannelIntegrationRoutes,
} from "./runtime/channels/routes";
import { registerHealthRoutes } from "./routes/health";
import { registerToolsetRoutes } from "./routes/toolsets";
import { registerRunRoutes } from "./runtime/runs/routes";
import { registerWebhookRoutes } from "./communication/webhooks/routes";
import { DEFAULT_BODY_BYTES } from "./communication/webhooks/input";
import { registerAiModelRoutes } from "./routes/ai-models";
import { LaunchAuthorizationTokens } from "./runtime/authorization/tokens";
import { registerAuthorizationRoutes } from "./runtime/authorization/routes";
import { registerMemoryRoutes } from "./routes/memory";
import { registerWorkflowRoutes } from "./routes/workflows";
import { registerWorkflowCatalogRoutes } from "./routes/workflow-catalog";
import { registerWorkspaceRoutes } from "./routes/workspace";

export type { BuildAppOptions, ServerHttpOptions } from "./config";

/** Composes the configured Fastify server, persistence stores, and background services. */
export async function buildApp(
  buildOptions: BuildAppOptions = {},
): Promise<FastifyInstance> {
  const options = {
    ...(buildOptions.runtime ?? {}),
    ...(buildOptions.http ?? {}),
  };
  const config = resolveAppConfig(buildOptions);
  const configuredApiKeys = resolveConfiguredApiKeys(options);
  if (
    config.channelPermissionAdminKey &&
    configuredApiKeys.some(
      ({ token }) => token === config.channelPermissionAdminKey,
    )
  )
    throw new Error(
      "CHANNEL_PERMISSION_ADMIN_KEY must differ from APPLICATION_API_KEY",
    );
  const startupLogs: Array<{
    level: "debug" | "info" | "warn" | "error";
    message: string;
    context?: Record<string, unknown>;
  }> = [];
  const driverIssues: WorkspaceDriverIssue[] = [];
  const reloadGrantUpdater: {
    current?: (workflows: readonly DiscoveredWorkflow[]) => void;
  } = {};
  const inMemory = process.env.NODE_ENV === "test";
  const runtimeLogTarget: { current?: RuntimeLogger } = {};
  const runtimeLog = (
    level: "debug" | "info" | "warn" | "error",
    base: Record<string, unknown>,
    context: Record<string, unknown>,
    message: string,
  ) => {
    const combined = { ...base, ...context };
    if (runtimeLogTarget.current)
      runtimeLogTarget.current[level](combined, message);
    else startupLogs.push({ level, message, context: combined });
  };
  const bufferedLogger = (
    base: Record<string, unknown> = {},
  ): RuntimeLogger => ({
    debug: (context, message) => runtimeLog("debug", base, context, message),
    info: (context, message) => runtimeLog("info", base, context, message),
    warn: (context, message) => runtimeLog("warn", base, context, message),
    error: (context, message) => runtimeLog("error", base, context, message),
    child: (context) => bufferedLogger({ ...base, ...context }),
  });
  const sharedApplication = await createFaimulusApplication({
    ...(buildOptions.runtime ?? {}),
    environment: options.environment ?? process.env,
    channelDataFile:
      options.channelDataFile ?? (inMemory ? ":memory:" : undefined),
    runDatabaseFile:
      options.runDatabaseFile ?? (inMemory ? ":memory:" : undefined),
    configDatabaseFile:
      options.configDatabaseFile ?? (inMemory ? ":memory:" : undefined),
    apiKeys: configuredApiKeys,
    beforeWorkflowsReloaded: (workflows) => {
      reloadGrantUpdater.current?.(workflows);
    },
    logger: bufferedLogger(),
    onDriverIssue: (issue) => driverIssues.push(issue),
  });
  const discoveredWorkflows = () => sharedApplication.discoveredWorkflows;
  const workspaceDrivers = sharedApplication.drivers;
  if (sharedApplication.channelRuntime && config.channelSecret.length < 16) {
    await sharedApplication.close();
    throw new Error("CHANNEL_SECRET must contain at least 16 characters");
  }
  const app = Fastify({
    logger: config.logger,
    logController: new LogController({ disableRequestLogging: true }),
    requestIdHeader: "x-request-id",
    genReqId: () => randomUUID(),
    bodyLimit: DEFAULT_BODY_BYTES,
    ajv: { customOptions: { removeAdditional: false } },
  });
  runtimeLogTarget.current = app.log;
  app.addContentTypeParser(
    /^multipart\/form-data(?:;.*)?$/i,
    { parseAs: "buffer" },
    (_request, body, done) => done(null, body),
  );
  for (const entry of startupLogs)
    app.log[entry.level](entry.context ?? {}, entry.message);
  for (const issue of driverIssues) logWorkspaceDriverIssue(app, issue);

  const runStore = sharedApplication.stores.runs;
  const authorizationStore = sharedApplication.stores.authorization;
  reloadGrantUpdater.current = (workflows) => {
    const grants = allCapabilityGrants(workflows);
    for (const apiKey of configuredApiKeys)
      authorizationStore.setGrants(apiKey.principalId, grants);
  };
  const fullAccessGrants = allCapabilityGrants(discoveredWorkflows());
  for (const apiKey of configuredApiKeys)
    authorizationStore.setGrants(apiKey.principalId, fullAccessGrants);
  const eventHub = new RunEventHub(
    runStore,
    sharedApplication.events.runs,
    app.log,
  );
  eventHub.attach(app.server);
  const scheduleStore = sharedApplication.stores.schedules;
  const applicationEvents = new ApplicationEventHub(
    sharedApplication.events.application,
    async () => ({
      pendingInteractions: (await runStore.interactionRequests())
        .filter((item: InteractionRequestRecord) => item.broadcasted)
        .map((item: InteractionRequestRecord) => ({
          requestId: item.continuationId,
          runId: item.run.id,
          workflowId:
            new Map(
              discoveredWorkflows().map((workflow) => [
                workflowReferenceKey(workflow),
                workflow.manifest.id,
              ]),
            ).get(item.run.workflowReference) ??
            parseWorkflowReferenceKey(item.run.workflowReference)?.workflowId,
          scheduleId: item.run.scheduleId,
          questions: interactionQuestions(item.checkpoint.request),
          private: item.private,
          broadcasted: item.broadcasted,
          createdAt: item.createdAt,
        })),
    }),
    app.log,
  );
  applicationEvents.attach(app.server);

  const authorizationTokens = new LaunchAuthorizationTokens();
  const channelIntegrations = sharedApplication.channelIntegrations;
  const asyncRuns = sharedApplication.asyncRuns;
  const channelRuntime = sharedApplication.channelRuntime;
  const schedules = sharedApplication.scheduler;
  app.addHook("onRequest", async (request, reply) => {
    reply.header("x-request-id", request.id);
    logRequestStart(request);
  });
  app.addHook("onResponse", async (request, reply) => {
    logRequestCompletion(request, reply.statusCode, reply.elapsedTime);
  });
  app.addHook("onReady", async () => {
    await sharedApplication.start();
    app.log.info(
      {
        component: "server",
        workspaceSources: sharedApplication.workspaceSources.map(
          ({ id, priority, readonly, writeTarget }) => ({
            id,
            priority,
            readonly,
            writeTarget: !!writeTarget,
          }),
        ),
        runDataDir: sharedApplication.runDataDir,
        workflowCount: discoveredWorkflows().length,
        providerDriverCount: workspaceDrivers.providers.length,
        memoryDriverCount: workspaceDrivers.memories.length,
        channelDriverCount: workspaceDrivers.channels.length,
        channelsEnabled: sharedApplication.channelRuntime !== undefined,
      },
      "server runtime ready",
    );
  });
  app.addHook("onClose", async () => {
    await sharedApplication.close();
  });
  registerErrorHandler(app);

  registerHealthRoutes(app, () => [
    ...sharedApplication.discoveryIssues
      .filter((entry) => entry.kind === "workflow")
      .map((entry) => ({
        kind: "workflow" as const,
        name: entry.issue.workflowId ?? path.basename(entry.issue.directory),
        stage: "discovery",
        message: entry.issue.message,
      })),
    ...sharedApplication.discoveryIssues
      .filter((entry) => entry.kind === "driver")
      .map(({ issue }) => ({
        kind: "driver" as const,
        name: issue.type ?? issue.driverName,
        stage: issue.stage,
        message: `Driver could not be loaded during ${issue.stage}.`,
      })),
  ]);
  registerChannelIntegrationRoutes(app, {
    registry: channelIntegrations,
    workflows: discoveredWorkflows,
    asyncRuns,
  });
  if (channelRuntime) {
    registerChannelHostRoutes(app, {
      runtime: channelRuntime,
      channelId: sharedApplication.channelId,
      secret: config.channelSecret,
      client: sharedApplication.channelClient!,
      authorizationStore,
      permissionAdminKey: config.channelPermissionAdminKey,
    });
  }
  registerToolsetRoutes(app, () => sharedApplication.stores.toolsets, {
    get oauth() {
      return sharedApplication.mcpOAuth;
    },
    trustedIdentityHeader: config.trustedIdentityHeader,
  });
  registerAuthorizationRoutes(app, authorizationStore);
  registerAiModelRoutes(
    app,
    () => sharedApplication.aiProviders,
    () => sharedApplication.stores.aiModels,
  );
  registerMemoryRoutes(
    app,
    () => sharedApplication.memoryDrivers,
    () => sharedApplication.stores.memories,
  );
  registerRunRoutes(app, {
    store: runStore,
    asyncRuns,
    get execution() {
      return sharedApplication.execution;
    },
    workflows: discoveredWorkflows,
    trustedIdentityHeader: config.trustedIdentityHeader,
    authorizationTokens,
    authorizationStore,
  });
  registerInteractionRequestRoutes(app, {
    workflows: discoveredWorkflows,
    runStore,
    asyncRuns,
  });
  registerScheduleRoutes(app, {
    service: schedules,
    store: scheduleStore,
    trustedIdentityHeader: config.trustedIdentityHeader,
    authorizationStore,
  });
  registerWebhookRoutes(app, {
    launches: sharedApplication.launches,
    workflows: discoveredWorkflows,
    runStore,
    authorizationStore,
    trustedIdentityHeader: config.trustedIdentityHeader,
    environment: buildOptions.runtime?.environment ?? process.env,
  });
  registerWorkflowCatalogRoutes(app, {
    workflows: discoveredWorkflows,
    runStore,
    authorizationStore,
    environment: buildOptions.runtime?.environment ?? process.env,
  });
  registerWorkflowRoutes(app, {
    application: sharedApplication,
    authorizationStore,
    trustedIdentityHeader: config.trustedIdentityHeader,
  });
  registerWorkspaceRoutes(app, sharedApplication);
  return app;
}

function resolveConfiguredApiKeys(
  options: ServerHttpOptions,
): ConfiguredApiKey[] {
  const isTest = process.env.NODE_ENV === "test";
  const applicationToken =
    options.applicationApiKey ??
    process.env.APPLICATION_API_KEY ??
    (isTest ? "application-test-key" : "");
  if (!applicationToken)
    throw new Error("APPLICATION_API_KEY must be configured");
  return [
    {
      principalId: "application",
      name: "Application API key",
      envVar: "APPLICATION_API_KEY",
      token: applicationToken,
    },
  ];
}

function allCapabilityGrants(
  workflows: readonly Awaited<ReturnType<typeof discoverWorkflows>>[number][],
) {
  const grants = new Map<
    string,
    { capabilityId: string; tool: string; arguments?: unknown }
  >();
  for (const workflow of workflows)
    for (const capability of workflow.manifest.permissions?.tools ?? [])
      grants.set(`${capability.id}\u0000${capability.tool}`, {
        capabilityId: capability.id,
        tool: capability.tool,
        arguments: capability.arguments,
      });
  return [...grants.values()];
}

function logWorkspaceDriverIssue(
  app: FastifyInstance,
  issue: WorkspaceDriverIssue,
): void {
  app.log.warn(
    {
      driverKind: issue.kind,
      driverName: issue.driverName,
      driverType: issue.type,
      manifestPath: issue.manifestPath,
      stage: issue.stage,
      cause: issue.cause,
    },
    "workspace driver skipped",
  );
}
