import type { FastifyInstance } from "fastify";
import {
  DEFAULT_SCHEDULE_INTERACTION_REQUEST_SETTINGS,
  entitledCapabilities,
  FaimulusError,
  launchAuthorization,
  ownsResource,
  requirePrincipal,
  type InteractionRequestSettings,
  type ScheduleTiming,
  type ScheduleRecord,
  type AuthorizationStore,
  type ScheduleStore,
  type ScheduleService,
} from "@faimulus/core";
import type {
  IdentityHeaders,
  ResourceAccess,
} from "../runtime/authorization/access";

interface ScheduleBody {
  workflowId: string;
  input?: unknown;
  enabled?: boolean;
  timing: ScheduleTiming;
  interactionRequest?: InteractionRequestSettings;
}

const timingSchema = {
  oneOf: [
    {
      type: "object",
      additionalProperties: false,
      required: ["type", "runAtLocal", "timeZone"],
      properties: {
        type: { const: "once" },
        runAtLocal: { type: "string" },
        timeZone: { type: "string" },
      },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["type", "startsAtLocal", "timeZone", "every"],
      properties: {
        type: { const: "interval" },
        startsAtLocal: { type: "string" },
        timeZone: { type: "string" },
        every: {
          type: "object",
          additionalProperties: false,
          required: ["value", "unit"],
          properties: {
            value: { type: "integer", minimum: 1 },
            unit: { enum: ["minutes", "hours", "days"] },
          },
        },
      },
    },
  ],
} as const;

const interactionRequestSchema = {
  type: "object",
  additionalProperties: false,
  required: ["private", "broadcasted"],
  properties: {
    private: { type: "boolean" },
    broadcasted: { type: "boolean" },
  },
} as const;

function publicSchedule({ owner: _owner, ...schedule }: ScheduleRecord) {
  if (process.env.NODE_ENV !== "production" || !schedule.error) return schedule;
  const { diagnosticMessage: _diagnosticMessage, ...error } = schedule.error;
  return { ...schedule, error };
}

/** Registers schedule routes with its host application. */
export function registerScheduleRoutes(
  app: FastifyInstance,
  dependencies: {
    service: ScheduleService;
    store: ScheduleStore;
    access: ResourceAccess;
    authorizationStore: AuthorizationStore;
  },
): void {
  app.get("/api/scheduled-workflows", async () =>
    dependencies.service.descriptors(),
  );
  app.get("/api/schedules", async (request) => {
    const viewer = dependencies.access.viewer(request.headers);
    return dependencies.store
      .list()
      .filter((schedule) => ownsResource(viewer, schedule))
      .map(publicSchedule);
  });

  function ownedSchedule(id: string, headers: IdentityHeaders): ScheduleRecord {
    const viewer = dependencies.access.viewer(headers);
    const schedule = dependencies.store.find(id);
    if (!ownsResource(viewer, schedule))
      throw new FaimulusError(
        "SCHEDULE_NOT_FOUND",
        "Schedule was not found.",
        "not-found",
      );
    return schedule;
  }
  app.get<{ Params: { id: string } }>("/api/schedules/:id", async (request) =>
    publicSchedule(ownedSchedule(request.params.id, request.headers)),
  );
  app.post<{ Body: ScheduleBody }>(
    "/api/schedules",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["workflowId", "timing"],
          properties: {
            workflowId: { type: "string", minLength: 1 },
            input: {},
            enabled: { type: "boolean" },
            timing: timingSchema,
            interactionRequest: interactionRequestSchema,
          },
        },
      },
    },
    async (request, reply) =>
      reply.status(201).send(
        publicSchedule(
          dependencies.service.create({
            workflowId: request.body.workflowId,
            input: request.body.input ?? {},
            enabled: request.body.enabled ?? true,
            timing: request.body.timing,
            interactionRequest:
              request.body.interactionRequest ??
              DEFAULT_SCHEDULE_INTERACTION_REQUEST_SETTINGS,
            authorization: await scheduleAuthorization(
              dependencies,
              request.body.workflowId,
              request.headers,
            ),
          }),
        ),
      ),
  );
  app.patch<{
    Params: { id: string };
    Body: {
      input?: unknown;
      enabled?: boolean;
      timing?: ScheduleTiming;
      interactionRequest?: InteractionRequestSettings;
    };
  }>(
    "/api/schedules/:id",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          properties: {
            input: {},
            enabled: { type: "boolean" },
            timing: timingSchema,
            interactionRequest: interactionRequestSchema,
          },
        },
      },
    },
    async (request) => {
      ownedSchedule(request.params.id, request.headers);
      return publicSchedule(
        dependencies.service.update(request.params.id, request.body),
      );
    },
  );
  app.delete<{ Params: { id: string } }>(
    "/api/schedules/:id",
    async (request, reply) => {
      ownedSchedule(request.params.id, request.headers);
      if (!dependencies.store.delete(request.params.id))
        return reply.status(404).send({
          error: {
            code: "SCHEDULE_NOT_FOUND",
            message: "Schedule was not found.",
          },
        });
      request.log.info({ scheduleId: request.params.id }, "schedule deleted");
      return reply.status(204).send();
    },
  );
}

async function scheduleAuthorization(
  dependencies: {
    service: ScheduleService;
    authorizationStore: AuthorizationStore;
    access: ResourceAccess;
  },
  workflowId: string,
  headers: Record<string, string | string[] | undefined>,
) {
  const workflow = dependencies.service.workflow(workflowId);
  const grantIds = workflow.manifest.schedule?.authorization?.grants ?? [];
  const principal = dependencies.access.principal(headers);
  if (dependencies.access.enabled)
    return dependencies.service.authorize(
      workflow,
      requirePrincipal(principal),
    );
  if (grantIds.length > 0 && !principal)
    throw new FaimulusError(
      "SCHEDULE_INVALID",
      "Authenticated schedule consent is required",
      "unauthenticated",
    );
  const entitled = principal
    ? entitledCapabilities(
        workflow.manifest.permissions?.tools ?? [],
        dependencies.authorizationStore.grants(principal.id),
      )
    : [];
  const entitledIds = new Set(entitled.map(({ id }) => id));
  if (grantIds.some((id) => !entitledIds.has(id)))
    throw new FaimulusError(
      "SCHEDULE_INVALID",
      "Schedule principal is not entitled to requested capabilities",
      "forbidden",
    );
  return launchAuthorization({
    trigger: "schedule",
    principal,
    capabilities: entitled,
    grantIds,
  });
}
