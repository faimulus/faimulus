import path from "node:path";
import {
  actionableWorkflowError,
  FaimulusError,
  AsyncRunService,
  DEFAULT_INTERACTION_REQUEST_SETTINGS,
  InteractionRequestRecord,
  loadWorkflow,
  logWorkflowFinish,
  logWorkflowStart,
  RunStore,
  toPublicRun,
  toPublicWorkflowResult,
  WorkflowExecutionService,
  launchAuthorization,
  entitledCapabilities,
  type CapabilityGrant,
  type AuthorizationStore,
  type DiscoveredWorkflow,
  type InteractionRequestSettings,
} from "@faimulus/core";
import type { FastifyInstance } from "fastify";
import { errorBody } from "../../http/errors";
import { trustedProxyPrincipal } from "../authorization/http";
import { LaunchAuthorizationTokens } from "../authorization/tokens";

interface RunRequestBody {
  flowPath: string;
  input?: unknown;
  authorizationToken?: string;
  sessionId?: string;
}

interface AsyncRunRequestBody extends RunRequestBody {
  callbackUrl?: string;
  debug?: boolean;
  interactionRequest?: InteractionRequestSettings;
}

const runRequestSchema = {
  type: "object",
  additionalProperties: false,
  required: ["flowPath"],
  properties: {
    flowPath: { type: "string", minLength: 1 },
    input: {},
    authorizationToken: { type: "string", minLength: 1 },
    sessionId: { type: "string", minLength: 1, maxLength: 200 },
  },
} as const;

const asyncRunRequestSchema = {
  ...runRequestSchema,
  properties: {
    ...runRequestSchema.properties,
    callbackUrl: { type: "string", minLength: 1, maxLength: 2048 },
    debug: { type: "boolean" },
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

/** Data contract describing run route dependencies. */
export interface RunRouteDependencies {
  workflowRoot: string;
  store: RunStore;
  asyncRuns: AsyncRunService;
  execution: WorkflowExecutionService;
  workflows: readonly DiscoveredWorkflow[];
  trustedIdentityHeader?: string;
  authorizationTokens: LaunchAuthorizationTokens;
  authorizationStore: AuthorizationStore;
}

/** Registers run routes with its host application. */
export function registerRunRoutes(
  app: FastifyInstance,
  dependencies: RunRouteDependencies,
): void {
  const { workflowRoot, store, asyncRuns, execution } = dependencies;
  const byPath = new Map(
    dependencies.workflows.map((workflow) => [
      path.relative(workflowRoot, workflow.flowPath).split(path.sep).join("/"),
      workflow,
    ]),
  );

  app.get<{ Params: { id: string } }>(
    "/api/workflows/:id/authorization/preview",
    async (request, reply) => {
      const workflow = dependencies.workflows.find(
        ({ manifest }) => manifest.id === request.params.id,
      );
      if (!workflow)
        return reply
          .status(404)
          .send(errorBody("WORKFLOW_NOT_FOUND", "Workflow was not found."));
      const principal = trustedProxyPrincipal(
        request.headers,
        dependencies.trustedIdentityHeader,
      );
      const capabilities = principal
        ? entitledCapabilities(
            workflow.manifest.permissions?.tools ?? [],
            dependencies.authorizationStore.grants(principal.id),
          )
        : [];
      return {
        workflowId: workflow.manifest.id,
        principal,
        capabilities,
      };
    },
  );

  app.post<{
    Params: { id: string };
    Body: { capabilityIds: string[] };
  }>(
    "/api/workflows/:id/authorization",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["capabilityIds"],
          properties: {
            capabilityIds: { type: "array", items: { type: "string" } },
          },
        },
      },
    },
    async (request, reply) => {
      const workflow = dependencies.workflows.find(
        ({ manifest }) => manifest.id === request.params.id,
      );
      if (!workflow)
        return reply
          .status(404)
          .send(errorBody("WORKFLOW_NOT_FOUND", "Workflow was not found."));
      const principal = trustedProxyPrincipal(
        request.headers,
        dependencies.trustedIdentityHeader,
      );
      if (!principal)
        return reply
          .status(401)
          .send(
            errorBody(
              "PRINCIPAL_REQUIRED",
              "Authenticated consent requires a trusted proxy identity.",
            ),
          );
      const entitlements = dependencies.authorizationStore.grants(principal.id);
      const entitledIds = new Set(
        entitlements.map(({ capabilityId }: CapabilityGrant) => capabilityId),
      );
      if (request.body.capabilityIds.some((id) => !entitledIds.has(id)))
        return reply
          .status(403)
          .send(
            errorBody(
              "CAPABILITY_NOT_ENTITLED",
              "The principal is not entitled to one or more requested capabilities.",
            ),
          );
      return dependencies.authorizationTokens.issue({
        workflowId: workflow.manifest.id,
        principalId: principal.id,
        capabilities: entitledCapabilities(
          workflow.manifest.permissions?.tools ?? [],
          entitlements,
        ),
        capabilityIds: request.body.capabilityIds,
      });
    },
  );

  const manualAuthorization = (
    request: { headers: Record<string, string | string[] | undefined> },
    workflowId: string,
    capabilities: readonly import("@faimulus/core").WorkflowCapability[],
    token?: string,
  ) => {
    const principal = trustedProxyPrincipal(
      request.headers,
      dependencies.trustedIdentityHeader,
    );
    if (token && principal) {
      const authorized = dependencies.authorizationTokens.consume(
        token,
        workflowId,
        principal.id,
      );
      if (authorized) return authorized;
      throw new FaimulusError(
        "AUTHORIZATION_TOKEN_INVALID",
        "Authorization token is invalid or expired.",
        "unauthenticated",
      );
    }
    return launchAuthorization({
      trigger: "manual",
      principal,
      capabilities,
    });
  };

  app.get<{ Params: { id: string } }>(
    "/api/runs/:id",
    async (request, reply) => {
      const run = await store.find(request.params.id);
      if (!run)
        return reply
          .status(404)
          .send(errorBody("RUN_NOT_FOUND", "Workflow run was not found."));
      const interactionRequest =
        run.status === "suspended"
          ? (await store.interactionRequests()).find(
              (item: InteractionRequestRecord) => item.run.id === run.id,
            )
          : undefined;
      return reply
        .status(
          ["queued", "running", "paused", "suspended"].includes(run.status)
            ? 202
            : 200,
        )
        .send(
          toPublicRun(run, interactionRequest, {
            includeDiagnostics: process.env.NODE_ENV !== "production",
          }),
        );
    },
  );

  app.post<{ Body: AsyncRunRequestBody }>(
    "/api/runs/async",
    { schema: { body: asyncRunRequestSchema } },
    async (request, reply) => {
      if (path.isAbsolute(request.body.flowPath))
        return reply
          .status(403)
          .send(
            errorBody(
              "FLOW_PATH_OUTSIDE_ROOT",
              "Workflow path is outside the configured root.",
            ),
          );
      const callbackUrl = await asyncRuns.checkedCallback(
        request.body.callbackUrl,
      );
      try {
        await loadWorkflow(path.resolve(workflowRoot, request.body.flowPath), {
          rootDir: workflowRoot,
        });
        const discovered = byPath.get(
          request.body.flowPath.replace(/\\/g, "/"),
        );
        const permissions = discovered?.manifest.permissions?.tools ?? [];
        const run = await asyncRuns.enqueueValidated({
          flowPath: request.body.flowPath,
          input: request.body.input ?? {},
          callbackUrl,
          requestId: request.id,
          debug: request.body.debug,
          interactionRequest:
            request.body.interactionRequest ??
            DEFAULT_INTERACTION_REQUEST_SETTINGS,
          permissions,
          authorization: manualAuthorization(
            request,
            discovered?.manifest.id ?? request.body.flowPath,
            permissions,
            request.body.authorizationToken,
          ),
          sessionId: request.body.sessionId,
        });
        const location = `/api/runs/${run.id}`;
        return reply
          .status(202)
          .header("location", location)
          .send({ runId: run.id, status: "queued", statusUrl: location });
      } catch (error) {
        if (error instanceof FaimulusError) throw error;
        const actionable = actionableWorkflowError(error);
        if (actionable)
          throw new FaimulusError(
            actionable.code,
            actionable.message,
            actionable.category ?? "unprocessable",
            { cause: error, details: actionable.details },
          );
        throw new FaimulusError(
          "WORKFLOW_FAILED",
          "Workflow could not be loaded or queued.",
          "unprocessable",
          { cause: error },
        );
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/runs/:id/continue",
    async (request, reply) => {
      const run = await store.find(request.params.id);
      if (!run)
        return reply
          .status(404)
          .send(errorBody("RUN_NOT_FOUND", "Workflow run was not found."));
      if (!run.debug || run.status !== "paused" || !asyncRuns.continue(run.id))
        return reply
          .status(409)
          .send(
            errorBody("RUN_NOT_PAUSED", "Debug run is not waiting for a step."),
          );
      return reply.status(202).send({ runId: run.id, status: "running" });
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/runs/:id/cancel",
    async (request, reply) => {
      const run = await store.find(request.params.id);
      if (!run)
        return reply
          .status(404)
          .send(errorBody("RUN_NOT_FOUND", "Workflow run was not found."));
      if (["success", "failure", "cancelled"].includes(run.status))
        return reply
          .status(409)
          .send(
            errorBody("RUN_TERMINAL", "Workflow run has already finished."),
          );
      if (!(await asyncRuns.cancel(run.id)))
        return reply
          .status(409)
          .send(
            errorBody(
              "RUN_NOT_CONTROLLABLE",
              "Run cannot be cancelled at this point.",
            ),
          );
      return reply.status(202).send({ runId: run.id, status: "cancelled" });
    },
  );

  app.post<{ Body: RunRequestBody }>(
    "/api/runs",
    { schema: { body: runRequestSchema } },
    async (request, reply) => {
      if (path.isAbsolute(request.body.flowPath)) {
        request.log.warn(
          {
            flowPath: request.body.flowPath,
            errorCode: "FLOW_PATH_OUTSIDE_ROOT",
          },
          "workflow request rejected: absolute path",
        );
        return reply
          .status(403)
          .send(
            errorBody(
              "FLOW_PATH_OUTSIDE_ROOT",
              "Workflow path is outside the configured root.",
            ),
          );
      }
      try {
        const flowPath = path.resolve(workflowRoot, request.body.flowPath);
        const workflow = await loadWorkflow(flowPath, {
          rootDir: workflowRoot,
        });
        const discovered = byPath.get(
          request.body.flowPath.replace(/\\/g, "/"),
        );
        const permissions = discovered?.manifest.permissions?.tools ?? [];
        logWorkflowStart(request.log, flowPath, workflow);
        const result = await execution.run(
          workflow,
          request.body.input === undefined ? {} : request.body.input,
          request.log,
          permissions,
          manualAuthorization(
            request,
            discovered?.manifest.id ?? request.body.flowPath,
            permissions,
            request.body.authorizationToken,
          ),
          false,
          undefined,
          request.body.sessionId,
        );
        logWorkflowFinish(request.log, flowPath, result);
        return toPublicWorkflowResult(result, {
          includeDiagnostics: process.env.NODE_ENV !== "production",
        });
      } catch (error) {
        if (error instanceof FaimulusError) throw error;
        const actionable = actionableWorkflowError(error);
        if (actionable)
          throw new FaimulusError(
            actionable.code,
            actionable.message,
            actionable.category ?? "unprocessable",
            { cause: error, details: actionable.details },
          );
        throw new FaimulusError(
          "WORKFLOW_FAILED",
          "Workflow could not be loaded or executed.",
          "unprocessable",
          { cause: error },
        );
      }
    },
  );
}
