import { createHmac, timingSafeEqual } from "node:crypto";
import {
  ChannelRuntime,
  ChannelRuntimeError,
  DEFAULT_CHANNEL_INTERACTION_REQUEST_SETTINGS,
  toPublicRun,
  launchAuthorization,
  resourceOwner,
  type AsyncRunService,
  type AuthorizationStore,
  type DiscoveredWorkflow,
  type InteractionRequestSettings,
  type LocalFaimulusClient,
  workflowReferenceKey,
} from "@faimulus/core";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type {
  ChannelDriverDefinition,
  ChannelInteractionRequest,
  ChannelOutboundRequest,
  ChannelRunCompletion,
  JsonObject,
  JsonValue,
} from "@faimulus/driver-sdk";
import type { ChannelIntegrationRegistry } from "@faimulus/core";
import {
  authenticateChannelIntegration,
  channelIntegrationPrincipal,
} from "./authentication";
import { errorBody } from "../../http/errors";
import { registerSharedPermissionRoutes } from "./shared-permission-routes";

interface ChannelRunBody {
  channelInstanceId: string;
  workflowId: string;
  messageId: string;
  input: unknown;
  interactionRequest?: InteractionRequestSettings;
}

interface InstanceBody {
  id: string;
  type: string;
  enabled: boolean;
  config: JsonObject;
}

interface UpdateBody {
  enabled: boolean;
  config: JsonObject;
}

interface PermissionProfileParams {
  id: string;
  workflowId: string;
}

interface PermissionProfileBody {
  permissionIds: string[] | null;
  sharedPermissionIds?: string[];
  allowWithoutConsent?: string[];
}

const jsonObjectSchema = {
  type: "object",
  additionalProperties: true,
} as const;
const instanceSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "type", "enabled", "config"],
  properties: {
    id: { type: "string" },
    type: { type: "string" },
    enabled: { type: "boolean" },
    config: jsonObjectSchema,
  },
} as const;
const updateSchema = {
  type: "object",
  additionalProperties: false,
  required: ["enabled", "config"],
  properties: { enabled: { type: "boolean" }, config: jsonObjectSchema },
} as const;
const actionSchema = {
  type: "object",
  additionalProperties: false,
  properties: { input: {} },
} as const;
const outboundSchema = {
  type: "object",
  additionalProperties: false,
  required: ["requestId", "target", "message"],
  properties: {
    requestId: { type: "string", minLength: 1, maxLength: 256 },
    target: {},
    message: {},
  },
} as const;

const channelRunSchema = {
  type: "object",
  additionalProperties: false,
  required: ["channelInstanceId", "workflowId", "messageId", "input"],
  properties: {
    channelInstanceId: { type: "string", minLength: 1, maxLength: 128 },
    workflowId: { type: "string", minLength: 1, maxLength: 128 },
    messageId: { type: "string", minLength: 1, maxLength: 256 },
    input: {},
    interactionRequest: {
      type: "object",
      additionalProperties: false,
      required: ["private", "broadcasted"],
      properties: {
        private: { type: "boolean" },
        broadcasted: { type: "boolean" },
      },
    },
  },
} as const;

/** Registers channel integration routes with its host application. */
export function registerChannelIntegrationRoutes(
  app: FastifyInstance,
  options: {
    registry: ChannelIntegrationRegistry;
    workflows: () => readonly DiscoveredWorkflow[];
    asyncRuns: AsyncRunService;
    isolateResources?: boolean;
  },
): void {
  app.get<{ Params: { channelId: string } }>(
    "/api/channel-integrations/:channelId/workflows",
    async (request, reply) => {
      if (!authenticate(request, options.registry, request.params.channelId))
        return reply
          .status(401)
          .send(errorBody("UNAUTHORIZED", "Channel authentication failed."));
      return options.workflows().map(({ manifest, origin }) => ({
        id: manifest.id,
        name: manifest.name,
        description: manifest.description,
        origin,
      }));
    },
  );

  app.post<{ Params: { channelId: string }; Body: ChannelRunBody }>(
    "/api/channel-integrations/:channelId/runs",
    { schema: { body: channelRunSchema } },
    async (request, reply) => {
      const integration = authenticateChannelIntegration(
        options.registry,
        request.params.channelId,
        request.headers.authorization,
      );
      if (!integration)
        return reply
          .status(401)
          .send(errorBody("UNAUTHORIZED", "Channel authentication failed."));
      const workflow = options
        .workflows()
        .find(({ manifest }) => manifest.id === request.body.workflowId);
      if (!workflow)
        return reply
          .status(404)
          .send(errorBody("WORKFLOW_NOT_FOUND", "Workflow was not found."));
      const run = await options.asyncRuns.enqueueWithValidatedCallback({
        workflowReference: workflowReferenceKey(workflow),
        input: request.body.input,
        requestId: request.id,
        callbackUrl: integration.callbackUrl,
        sourceKey: options.isolateResources
          ? JSON.stringify([
              request.body.channelInstanceId,
              request.body.messageId,
            ])
          : `channel:${request.body.channelInstanceId}:${request.body.messageId}`,
        integrationId: integration.id,
        channelInstanceId: request.body.channelInstanceId,
        sessionId: request.body.channelInstanceId,
        messageId: request.body.messageId,
        interactionRequest:
          request.body.interactionRequest ??
          DEFAULT_CHANNEL_INTERACTION_REQUEST_SETTINGS,
        permissions: workflow.manifest.permissions?.tools ?? [],
        authorization: launchAuthorization({
          trigger: "channel",
          principal: options.isolateResources
            ? channelIntegrationPrincipal(integration.id)
            : { id: request.body.channelInstanceId, type: "channel" },
          capabilities: workflow.manifest.permissions?.tools ?? [],
        }),
      });
      return reply.status(202).send({ runId: run.id, status: run.status });
    },
  );

  app.post<{
    Params: { channelId: string; requestId: string };
    Body: { channelInstanceId: string; response: unknown };
  }>(
    "/api/channel-integrations/:channelId/interaction-requests/:requestId/resolve",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["channelInstanceId", "response"],
          properties: {
            channelInstanceId: { type: "string", minLength: 1, maxLength: 128 },
            response: {},
          },
        },
      },
    },
    async (request, reply) => {
      const integration = authenticateChannelIntegration(
        options.registry,
        request.params.channelId,
        request.headers.authorization,
      );
      if (!integration)
        return reply
          .status(401)
          .send(errorBody("UNAUTHORIZED", "Channel authentication failed."));
      const run = await options.asyncRuns.resolveInteractionRequest(
        request.params.requestId,
        request.body.response,
        {
          integrationId: integration.id,
          channelInstanceId: request.body.channelInstanceId,
        },
        resourceOwner(channelIntegrationPrincipal(integration.id)),
      );
      return reply.status(run.status === "suspended" ? 202 : 200).send(
        toPublicRun(run, undefined, {
          includeDiagnostics: process.env.NODE_ENV !== "production",
        }),
      );
    },
  );
}

/** Registers channel host routes with its host application. */
export function registerChannelHostRoutes(
  app: FastifyInstance,
  options: {
    runtime: ChannelRuntime;
    channelId: string;
    secret: string;
    client: LocalFaimulusClient;
    authorizationStore: AuthorizationStore;
    permissionAdminKey?: string;
  },
): void {
  app.get("/api/channels/host/drivers", async () =>
    options.runtime.driverCatalog().map((driver: ChannelDriverDefinition) => ({
      type: driver.type,
      displayName: driver.displayName,
      configSchema: driver.configSchema,
      actions: driver.actions ?? [],
    })),
  );
  app.get("/api/channels/host/instances", async () => options.runtime.list());
  app.get<{ Params: { id: string } }>(
    "/api/channels/host/instances/:id",
    async (request) => options.runtime.get(request.params.id),
  );
  app.post<{ Body: InstanceBody }>(
    "/api/channels/host/instances",
    { schema: { body: instanceSchema } },
    async (request, reply) =>
      reply.status(201).send(await options.runtime.create(request.body)),
  );
  app.put<{ Params: { id: string }; Body: UpdateBody }>(
    "/api/channels/host/instances/:id",
    { schema: { body: updateSchema } },
    async (request) => options.runtime.update(request.params.id, request.body),
  );
  app.delete<{ Params: { id: string } }>(
    "/api/channels/host/instances/:id",
    async (request, reply) => {
      await options.runtime.delete(request.params.id);
      return reply.status(204).send();
    },
  );
  app.post<{
    Params: { id: string; action: string };
    Body: { input?: JsonValue };
  }>(
    "/api/channels/host/instances/:id/actions/:action",
    { schema: { body: actionSchema } },
    async (request) =>
      (await options.runtime.action(
        request.params.id,
        request.params.action,
        request.body.input,
      )) ?? null,
  );
  app.get("/api/channels/host/workflows", async () =>
    options.client.workflows(),
  );
  const profilePath =
    "/api/channels/host/instances/:id/workflows/:workflowId/permission-profile";
  const adminKey =
    options.permissionAdminKey && Buffer.from(options.permissionAdminKey);
  const isAdmin = (request: FastifyRequest): boolean => {
    const bearer = request.headers.authorization;
    if (!adminKey || !bearer?.startsWith("Bearer ")) return false;
    const supplied = Buffer.from(bearer.slice(7));
    return (
      supplied.length === adminKey.length && timingSafeEqual(supplied, adminKey)
    );
  };
  registerSharedPermissionRoutes(app, options.client, isAdmin);
  const requireApiKey = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ) => {
    const bearer = request.headers.authorization;
    if (isAdmin(request)) return;
    if (
      !bearer?.startsWith("Bearer ") ||
      !options.authorizationStore.authenticateApiKey(bearer.slice(7))
    )
      return reply
        .status(401)
        .send(errorBody("API_KEY_REQUIRED", "A valid API key is required."));
  };
  app.get<{ Params: PermissionProfileParams }>(
    profilePath,
    { onRequest: requireApiKey },
    async ({ params: { id, workflowId } }) =>
      options.client.permissionSelections(id, workflowId),
  );
  app.put<{ Params: PermissionProfileParams; Body: PermissionProfileBody }>(
    profilePath,
    {
      onRequest: requireApiKey,
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["permissionIds"],
          properties: {
            permissionIds: {
              type: ["array", "null"],
              items: { type: "string" },
            },
            sharedPermissionIds: { type: "array", items: { type: "string" } },
            allowWithoutConsent: { type: "array", items: { type: "string" } },
          },
        },
      },
    },
    async (request, reply) => {
      const { id, workflowId } = request.params;
      const { permissionIds, sharedPermissionIds, allowWithoutConsent } =
        request.body;
      if (
        (sharedPermissionIds !== undefined ||
          allowWithoutConsent !== undefined) &&
        !isAdmin(request)
      )
        return reply
          .status(403)
          .send(
            errorBody(
              "CHANNEL_PERMISSION_ADMIN_REQUIRED",
              "An administrator key is required to change shared selections or tool consent rules.",
            ),
          );
      options.client.setPermissionProfile(
        id,
        workflowId,
        permissionIds,
        sharedPermissionIds,
        allowWithoutConsent,
      );
      return {
        permissionIds,
        ...(sharedPermissionIds !== undefined && {
          sharedPermissionIds: [...new Set(sharedPermissionIds)],
        }),
        ...(allowWithoutConsent !== undefined && {
          allowWithoutConsent: [...new Set(allowWithoutConsent)],
        }),
      };
    },
  );
  app.delete<{ Params: PermissionProfileParams }>(
    profilePath,
    { onRequest: requireApiKey },
    async (request, reply) => {
      const { id, workflowId } = request.params;
      options.client.deletePermissionProfile(id, workflowId, isAdmin(request));
      return reply.status(204).send();
    },
  );
  app.post<{ Params: { id: string }; Body: ChannelOutboundRequest }>(
    "/api/channels/host/instances/:id/messages",
    { schema: { body: outboundSchema } },
    async (request, reply) =>
      reply
        .status(202)
        .send(await options.runtime.send(request.params.id, request.body)),
  );
  app.post<{ Body: ChannelRunCompletion | ChannelInteractionRequest }>(
    "/api/channels/host/callbacks",
    async (request, reply) => {
      const body = JSON.stringify(request.body);
      const supplied = request.headers["x-faimulus-signature"];
      if (
        !validSignature(
          typeof supplied === "string" ? supplied : undefined,
          body,
          options.secret,
        )
      )
        return reply.status(401).send({
          error: {
            code: "INVALID_SIGNATURE",
            message: "Callback signature is invalid.",
          },
        });
      validateCallback(request.body, options.channelId);
      if (request.body.event === "workflow.run.completed")
        await options.runtime.complete(request.body);
      else await options.runtime.interactionRequest(request.body);
      return reply.status(204).send();
    },
  );
}

/** Channel runtime error body. */
export function channelRuntimeErrorBody(error: ChannelRuntimeError) {
  return errorBody("CHANNEL_ERROR", error.message);
}

/** Removes executable factories and returns driver metadata safe for HTTP clients. */
export function publicDriverCatalog(
  drivers: readonly ChannelDriverDefinition[],
) {
  return drivers.map(
    ({ type, displayName, configSchema, actions = [], ...definition }) => ({
      type,
      displayName,
      configSchema,
      actions,
      ...(definition && "origin" in definition
        ? { origin: definition.origin }
        : {}),
    }),
  );
}

function authenticate(
  request: FastifyRequest,
  registry: ChannelIntegrationRegistry,
  channelId: string,
): boolean {
  return !!authenticateChannelIntegration(
    registry,
    channelId,
    request.headers.authorization,
  );
}

function validateCallback(
  value: ChannelRunCompletion | ChannelInteractionRequest,
  channelId: string,
): void {
  if (value.event === "workflow.interaction-request.required") {
    if (
      value.channelId !== channelId ||
      !value.channelInstanceId ||
      !value.requestId ||
      !value.runId ||
      !value.messageId ||
      !value.questions.length ||
      typeof value.private !== "boolean" ||
      typeof value.broadcasted !== "boolean"
    )
      throw new ChannelRuntimeError("Callback payload is invalid");
    return;
  }
  if (
    value.channelId !== channelId ||
    !value.messageId ||
    !value.runId ||
    !["success", "failure", "cancelled"].includes(value.status)
  )
    throw new ChannelRuntimeError("Callback payload is invalid");
}

function validSignature(
  supplied: string | undefined,
  body: string,
  secret: string,
): boolean {
  if (!supplied?.startsWith("sha256=")) return false;
  const expected = Buffer.from(
    createHmac("sha256", secret).update(body).digest("hex"),
  );
  const actual = Buffer.from(supplied.slice("sha256=".length));
  return (
    expected.byteLength === actual.byteLength &&
    timingSafeEqual(expected, actual)
  );
}
