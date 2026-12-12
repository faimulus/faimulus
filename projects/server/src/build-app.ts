import { randomUUID } from "node:crypto";
import path from "node:path";
import Fastify, { LogController, type FastifyInstance } from "fastify";
import { createFaimulusApplication } from "@faimulus/core/application";
import {
  interactionQuestions,
  ownsResource,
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
  DEFAULT_CHANNEL_SECRET,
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
import { registerChannelAccountLinkRoutes } from "./runtime/channels/account-link-routes";
import { registerToolsetRoutes } from "./routes/toolsets";
import { registerRunRoutes } from "./runtime/runs/routes";
import { registerWebhookRoutes } from "./communication/webhooks/routes";
import { DEFAULT_BODY_BYTES } from "./communication/webhooks/input";
import { registerAiModelRoutes } from "./routes/ai-models";
import { LaunchAuthorizationTokens } from "./runtime/authorization/tokens";
import { ResourceAccess } from "./runtime/authorization/access";
import { httpScheduleAuthorization } from "./runtime/authorization/schedule-source";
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
  const environment = options.environment ?? process.env;
  const configuredApiKeys = resolveConfiguredApiKeys(
    options,
    environment,
    buildOptions.runtime?.apiKeys ?? [],
    config.isolateResources,
  );
  if (
    config.isolateResources &&
    (!config.trustedIdentityHeader ||
      !/^[a-zA-Z0-9-]+$/.test(config.trustedIdentityHeader) ||
      config.trustedIdentityHeader.toLowerCase() === "authorization")
  )
    throw new Error(
      "ISOLATE_RESOURCES requires a valid TRUSTED_IDENTITY_HEADER",
    );
  if (
    config.isolateResources &&
    config.isolationAdminApiKey &&
    configuredApiKeys.some(({ token }) => token === config.isolationAdminApiKey)
  )
    throw new Error(
      "ISOLATION_ADMIN_API_KEY must differ from application and service credentials",
    );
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
    environment,
    isolateResources: config.isolateResources,
    scheduleAuthorizationSource:
      buildOptions.runtime?.scheduleAuthorizationSource ??
      (config.isolateResources
        ? httpScheduleAuthorization(
            environment.SCHEDULE_AUTHORITY_URL,
            environment.SCHEDULE_AUTHORITY_TOKEN,
          )
        : undefined),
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
  try {
    if (sharedApplication.channelRuntime && config.channelSecret.length < 16)
      throw new Error("CHANNEL_SECRET must contain at least 16 characters");
    if (config.isolateResources) {
      const credentials = configuredApiKeys.map(({ token }) => token);
      if (config.isolationAdminApiKey)
        credentials.push(config.isolationAdminApiKey);
      if (sharedApplication.channelRuntime) {
        if (
          config.channelSecret === DEFAULT_CHANNEL_SECRET ||
          credentials.includes(config.channelSecret)
        )
          throw new Error(
            "Isolation requires a separate CHANNEL_SECRET for the local channel host",
          );
        credentials.push(config.channelSecret);
      }
      sharedApplication.channelIntegrations.assertDistinctCredentials(
        credentials,
      );
    }
  } catch (error) {
    await sharedApplication.close();
    throw error;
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
  const access = new ResourceAccess(
    config.isolateResources,
    config.trustedIdentityHeader,
    authorizationStore,
    config.isolationAdminApiKey,
    sharedApplication.channelIntegrations,
  );
  reloadGrantUpdater.current = (workflows) => {
    if (access.enabled) return;
    const grants = allCapabilityGrants(workflows);
    for (const apiKey of configuredApiKeys)
      authorizationStore.setGrants(apiKey.principalId, grants);
  };
  reloadGrantUpdater.current(discoveredWorkflows());
  const eventHub = new RunEventHub(
    runStore,
    sharedApplication.events.runs,
    app.log,
    access,
  );
  eventHub.attach(app.server);
  const scheduleStore = sharedApplication.stores.schedules;
  const applicationEvents = new ApplicationEventHub(
    sharedApplication.events.application,
    async (viewer) => ({
      pendingInteractions: (await runStore.interactionRequests(viewer))
        .filter(
          (item: InteractionRequestRecord) =>
            item.broadcasted && ownsResource(viewer, item.run),
        )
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
    access,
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
    if (!access.enabled) return;
    const route = request.routeOptions.url;
    if (
      route?.startsWith("/api/authorization/") ||
      (route?.startsWith("/api/channels/host/") &&
        route !== "/api/channels/host/callbacks")
    )
      access.requireAdmin(
        request.headers,
        route?.startsWith("/api/channels/host/") &&
          (route.includes("/shared-permission-sets") ||
            route.endsWith("/permission-profile"))
          ? config.channelPermissionAdminKey
          : undefined,
      );
    if (
      route === "/api/toolsets/:name/connection" ||
      route === "/api/toolsets/:name/oauth/connection" ||
      route === "/api/toolsets/:name/oauth/start"
    )
      access.viewer(request.headers);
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
    isolateResources: access.enabled,
  });
  if (channelRuntime) {
    registerChannelHostRoutes(app, {
      runtime: channelRuntime,
      channelId: sharedApplication.channelId,
      secret: config.channelSecret,
      client: sharedApplication.channelClient!,
      authorizationStore,
      permissionAdminKey:
        config.channelPermissionAdminKey ??
        (access.enabled ? config.isolationAdminApiKey : undefined),
    });
  }
  registerToolsetRoutes(app, () => sharedApplication.stores.toolsets, {
    get oauth() {
      return sharedApplication.mcpOAuth;
    },
    trustedIdentityHeader: config.trustedIdentityHeader,
  });
  if (sharedApplication.channelAccountLinks)
    registerChannelAccountLinkRoutes(
      app,
      sharedApplication.channelAccountLinks,
      access,
    );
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
    access,
  );
  registerRunRoutes(app, {
    store: runStore,
    asyncRuns,
    launches: sharedApplication.launches,
    workflows: discoveredWorkflows,
    access,
    authorizationTokens,
    authorizationStore,
  });
  registerInteractionRequestRoutes(app, {
    workflows: discoveredWorkflows,
    runStore,
    asyncRuns,
    access,
  });
  registerScheduleRoutes(app, {
    service: schedules,
    store: scheduleStore,
    access,
    authorizationStore,
  });
  registerWebhookRoutes(app, {
    launches: sharedApplication.launches,
    workflows: discoveredWorkflows,
    runStore,
    authorizationStore,
    access,
    environment: buildOptions.runtime?.environment ?? process.env,
  });
  registerWorkflowCatalogRoutes(app, {
    workflows: discoveredWorkflows,
    runStore,
    authorizationStore,
    access,
    environment: buildOptions.runtime?.environment ?? process.env,
  });
  registerWorkflowRoutes(app, {
    application: sharedApplication,
    authorizationStore,
    trustedIdentityHeader: config.trustedIdentityHeader,
    access,
  });
  registerWorkspaceRoutes(app, sharedApplication, access);
  return app;
}

function resolveConfiguredApiKeys(
  options: ServerHttpOptions,
  environment: Record<string, string | undefined>,
  suppliedKeys: readonly ConfiguredApiKey[],
  isolated: boolean,
): ConfiguredApiKey[] {
  const isTest = process.env.NODE_ENV === "test";
  const applicationToken =
    options.applicationApiKey ??
    environment.APPLICATION_API_KEY ??
    (isTest ? "application-test-key" : "");
  if (!applicationToken)
    throw new Error("APPLICATION_API_KEY must be configured");
  const serviceKeys = isolated
    ? [...suppliedKeys, ...parseServiceKeys(environment.RESOURCE_SERVICE_KEYS)]
    : [];
  const keys = [
    {
      principalId: "application",
      name: "Application API key",
      envVar: "APPLICATION_API_KEY",
      token: applicationToken,
    },
    ...serviceKeys,
  ];
  if (
    new Set(keys.map(({ principalId }) => principalId)).size !== keys.length ||
    new Set(keys.map(({ token }) => token)).size !== keys.length
  )
    throw new Error(
      "Application and service credential IDs and tokens must be distinct",
    );
  return keys;
}

function parseServiceKeys(value = "{}"): ConfiguredApiKey[] {
  const keys: unknown = JSON.parse(value);
  if (!keys || typeof keys !== "object" || Array.isArray(keys))
    throw new Error(
      "RESOURCE_SERVICE_KEYS must be a JSON object mapping stable IDs to credentials",
    );
  return Object.entries(keys).map(([id, token]) => {
    if (
      !/^[a-zA-Z0-9_-]+$/.test(id) ||
      typeof token !== "string" ||
      token.length < 16
    )
      throw new Error(
        "RESOURCE_SERVICE_KEYS requires a stable ID and a token of at least 16 characters for every service",
      );
    return {
      principalId: id,
      name: id,
      envVar: "RESOURCE_SERVICE_KEYS",
      token,
    };
  });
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
