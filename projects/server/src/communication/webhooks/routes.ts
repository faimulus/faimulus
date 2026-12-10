import {
  DEFAULT_INTERACTION_REQUEST_SETTINGS,
  envelopeErrorCode,
  envelopeErrorMessage,
  isConfigurationFailure,
  isDependencyFailure,
  parseInteractionBooleanHeader,
  toPublicRun,
  ownsResource,
  launchAuthorization,
  type AsyncRunRecord,
  type AuthorizationStore,
  type DiscoveredWorkflow,
  type RunHistoryCursor,
  type RunStore,
  type LaunchAuthorization,
  type WorkflowLaunchService,
  workflowReferenceKey,
} from "@faimulus/core";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import { errorBody } from "../../http/errors";
import type { ResourceAccess } from "../../runtime/authorization/access";
import { webhookDescriptor, workflowGraphDescriptor } from "./descriptors";
import { FaimulusError } from "@faimulus/core";
import {
  DEFAULT_BODY_BYTES,
  MULTIPART_OVERHEAD_BYTES,
  parseWebhookInput,
  type ParsedWebhookInput,
} from "./input";

/** Data contract describing webhook route dependencies. */
export interface WebhookRouteDependencies {
  launches: WorkflowLaunchService;
  workflows: () => readonly DiscoveredWorkflow[];
  runStore: RunStore;
  authorizationStore: AuthorizationStore;
  access: ResourceAccess;
  environment?: Record<string, string | undefined>;
}

/** Registers webhook routes with its host application. */
export function registerWebhookRoutes(
  app: FastifyInstance,
  dependencies: WebhookRouteDependencies,
): void {
  const { launches, runStore } = dependencies;
  const workflows = () =>
    dependencies
      .workflows()
      .filter((workflow) => workflow.manifest.webhook !== undefined);
  const getWorkflow = (id: string) =>
    workflows().find((workflow) => workflow.manifest.id === id);

  app.get("/api/webhooks", async () => workflows().map(webhookDescriptor));

  app.get<{ Params: { id: string } }>(
    "/api/webhooks/:id/workflow",
    async (request, reply) => {
      const workflow = getWorkflow(request.params.id);
      if (!workflow)
        return reply
          .status(404)
          .send(errorBody("WORKFLOW_NOT_FOUND", "Workflow was not found."));
      return workflowGraphDescriptor(
        workflow.manifest.id,
        workflow.workflow,
        workflow.manifest.webhook!.request,
        dependencies.environment ?? process.env,
      );
    },
  );

  app.get<{ Params: { id: string } }>(
    "/api/webhooks/:id/runs",
    async (request, reply) => {
      const workflow = getWorkflow(request.params.id);
      if (!workflow)
        return reply
          .status(404)
          .send(errorBody("WORKFLOW_NOT_FOUND", "Workflow was not found."));
      const viewer = dependencies.access.viewer(request.headers);
      const runs = await runStore.findActiveByWorkflowReference(
        workflowReferenceKey(workflow),
        true,
        viewer,
      );
      return runs
        .filter((run) => ownsResource(viewer, run))
        .map((run: AsyncRunRecord) =>
          toPublicRun(run, undefined, {
            includeDiagnostics: process.env.NODE_ENV !== "production",
          }),
        );
    },
  );

  app.get<{
    Params: { id: string };
    Querystring: { limit?: number; cursor?: string };
  }>(
    "/api/webhooks/:id/runs/history",
    {
      schema: {
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            limit: { type: "integer", minimum: 1, maximum: 500 },
            cursor: { type: "string", minLength: 1, maxLength: 512 },
          },
        },
      },
    },
    async (request, reply) => {
      const workflow = getWorkflow(request.params.id);
      if (!workflow)
        return reply
          .status(404)
          .send(errorBody("WORKFLOW_NOT_FOUND", "Workflow was not found."));
      const bearer = request.headers.authorization;
      const token =
        typeof bearer === "string" && bearer.startsWith("Bearer ")
          ? bearer.slice(7)
          : undefined;
      const viewer = dependencies.access.viewer(request.headers);
      if (
        !dependencies.access.enabled &&
        (!token || !dependencies.authorizationStore.authenticateApiKey(token))
      )
        return reply
          .status(401)
          .send(errorBody("API_KEY_REQUIRED", "A valid API key is required."));

      const limit = request.query.limit ?? 100;
      const cursor = request.query.cursor
        ? decodeHistoryCursor(request.query.cursor)
        : undefined;
      const prefix = `${encodeURIComponent(workflow.origin.sourceId)}:${encodeURIComponent(workflow.manifest.id)}:`;
      const page = (
        await runStore.findTerminalByWorkflowReferencePrefix(
          prefix,
          limit + 1,
          cursor,
          viewer,
        )
      ).filter((run) => ownsResource(viewer, run));
      const hasMore = page.length > limit;
      const runs = hasMore ? page.slice(0, limit) : page;
      const last = runs.at(-1);
      return {
        runs: runs.map((run: AsyncRunRecord) =>
          toPublicRun(run, undefined, {
            includeDiagnostics: process.env.NODE_ENV !== "production",
          }),
        ),
        nextCursor:
          hasMore && last
            ? encodeHistoryCursor({ createdAt: last.createdAt, runId: last.id })
            : null,
      };
    },
  );

  app.post<{ Params: { id: string; mode?: string } }>(
    "/api/webhooks/:id/:mode?",
    {
      bodyLimit: Math.max(
        DEFAULT_BODY_BYTES,
        ...workflows().map(webhookBodyLimit),
      ),
    },
    async (request, reply) => {
      const workflow = getWorkflow(request.params.id);
      if (!workflow)
        return reply
          .status(404)
          .send(errorBody("WORKFLOW_NOT_FOUND", "Workflow was not found."));
      const webhook = workflow.manifest.webhook!;
      const mode =
        request.params.mode === "async" ? "async" : webhook.endpoints.base;
      if (
        request.params.mode &&
        (request.params.mode !== "async" || !webhook.endpoints.async)
      )
        return reply
          .status(404)
          .send(
            errorBody(
              "WEBHOOK_ENDPOINT_NOT_FOUND",
              "Webhook endpoint was not found.",
            ),
          );
      const token = request.headers.authorization?.startsWith("Bearer ")
        ? request.headers.authorization.slice(7)
        : undefined;
      const apiKey = token
        ? dependencies.authorizationStore.authenticateApiKey(token)
        : undefined;
      if (!apiKey)
        return reply
          .status(401)
          .send(errorBody("API_KEY_REQUIRED", "A valid API key is required."));
      const authorization = launchAuthorization({
        trigger: "webhook",
        principal: dependencies.access.principal(request.headers) ?? {
          id: apiKey.principalId,
          type: "service",
        },
        capabilities: workflow.manifest.permissions?.tools ?? [],
      });
      const privateSetting = parseInteractionBooleanHeader(
        "X-Faimulus-Interaction-Private",
        request.headers["x-faimulus-interaction-private"],
        DEFAULT_INTERACTION_REQUEST_SETTINGS.private,
      );
      const broadcastedSetting = parseInteractionBooleanHeader(
        "X-Faimulus-Interaction-Broadcasted",
        request.headers["x-faimulus-interaction-broadcasted"],
        DEFAULT_INTERACTION_REQUEST_SETTINGS.broadcasted,
      );
      if (!privateSetting.ok || !broadcastedSetting.ok)
        return reply
          .status(400)
          .send(
            errorBody(
              "INTERACTION_REQUEST_SETTINGS_INVALID",
              !privateSetting.ok
                ? privateSetting.message
                : broadcastedSetting.ok
                  ? ""
                  : broadcastedSetting.message,
            ),
          );
      const parsed = parseWebhookInput(
        workflow,
        request.body,
        request.headers["content-type"],
        dependencies.environment ?? process.env,
      );
      if ("status" in parsed)
        return reply
          .status(parsed.status)
          .send(errorBody(parsed.code, parsed.message));
      logAccepted(workflow, parsed, request.log);
      if (mode === "sync") {
        const result = await executeSync(
          launches,
          workflow,
          parsed.input,
          request.log,
          authorization,
          request.id,
          headerValue(request.headers["x-session-id"]),
        );
        return result.ok
          ? result.output
          : reply
              .status(result.response.status)
              .send(errorBody(result.response.code, result.response.message));
      }
      const run = await launches.enqueue(workflow.manifest.id, parsed.input, {
        callbackUrl: parsed.callbackUrl,
        debug: parsed.debug,
        requestId: request.id,
        authorization,
        sessionId: headerValue(request.headers["x-session-id"]),
        interactionRequest: {
          private: privateSetting.value,
          broadcasted: broadcastedSetting.value,
        },
      });
      const location = `/api/runs/${run.id}`;
      return reply
        .status(202)
        .header("location", location)
        .send({ runId: run.id, status: "queued", statusUrl: location });
    },
  );
}

export function encodeHistoryCursor(cursor: RunHistoryCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

export function decodeHistoryCursor(value: string): RunHistoryCursor {
  try {
    const parsed = JSON.parse(
      Buffer.from(value, "base64url").toString("utf8"),
    ) as {
      createdAt?: unknown;
      runId?: unknown;
    };
    if (
      typeof parsed.createdAt !== "string" ||
      !Number.isFinite(Date.parse(parsed.createdAt)) ||
      typeof parsed.runId !== "string" ||
      !parsed.runId
    )
      throw new Error("Invalid run-history cursor");
    return { createdAt: parsed.createdAt, runId: parsed.runId };
  } catch {
    throw new FaimulusError(
      "RUN_HISTORY_CURSOR_INVALID",
      "Run history cursor is invalid.",
      "invalid-input",
    );
  }
}

function webhookBodyLimit(workflow: DiscoveredWorkflow): number {
  const request = workflow.manifest.webhook!.request;
  if (request.type === "multipart-file")
    return request.maxBytes + MULTIPART_OVERHEAD_BYTES;
  if (request.type === "multipart")
    return request.maxTotalBytes + MULTIPART_OVERHEAD_BYTES;
  return DEFAULT_BODY_BYTES;
}

async function executeSync(
  launches: WorkflowLaunchService,
  workflow: DiscoveredWorkflow,
  input: unknown,
  log: FastifyBaseLogger,
  authorization: LaunchAuthorization,
  requestId: string,
  sessionId?: string,
) {
  const id = workflow.manifest.id;
  try {
    const result =
      workflow.manifest.webhook?.recordRuns === false
        ? await launches.execute(id, input, {
            authorization,
            sessionId,
            logger: log,
          })
        : await executeRecorded(
            launches,
            id,
            input,
            authorization,
            requestId,
            sessionId,
          );
    if (result.status === "failure") {
      const policyCode = envelopeErrorCode(result.finalEnvelope);
      if (
        policyCode &&
        [
          "CONSENT_REQUIRED",
          "TOOL_NOT_DECLARED",
          "TOOL_DENIED",
          "GRANT_SCOPE_MISMATCH",
        ].includes(policyCode)
      )
        return {
          ok: false as const,
          response: {
            status: policyCode === "CONSENT_REQUIRED" ? 409 : 403,
            code: policyCode,
            message:
              policyCode === "CONSENT_REQUIRED"
                ? "Workflow tool consent is required."
                : "Workflow tool use is not authorized.",
          },
        };
      const category =
        result.finalEnvelope.status === "failure"
          ? result.finalEnvelope.error.category
          : undefined;
      const kind =
        category === "configuration"
          ? "configuration"
          : category === "dependency"
            ? "dependency"
            : "failure";
      const response = responseFor(workflow, kind);
      log.warn(
        {
          responseErrorCode: response.code,
          workflowErrorCode: envelopeErrorCode(result.finalEnvelope),
          errorMessage: envelopeErrorMessage(result.finalEnvelope),
          finalNodeId: result.finalNodeId,
        },
        kind === "configuration"
          ? `${id} webhook failed due to server configuration`
          : kind === "dependency"
            ? `${id} webhook dependency is unavailable`
            : `${id} webhook failed during processing`,
      );
      return { ok: false as const, response };
    }
    return { ok: true as const, output: result.finalEnvelope.output };
  } catch (error) {
    const kind = isConfigurationFailure(error)
      ? "configuration"
      : isDependencyFailure(error)
        ? "dependency"
        : "unavailable";
    const response = responseFor(workflow, kind);
    log[kind === "unavailable" ? "error" : "warn"](
      { err: error, errorCode: response.code, workflowPath: workflow.flowPath },
      kind === "configuration"
        ? `${id} webhook unavailable due to configuration`
        : kind === "dependency"
          ? `${id} webhook unavailable due to dependency`
          : `${id} webhook unavailable`,
    );
    return { ok: false as const, response };
  }
}

async function executeRecorded(
  launches: WorkflowLaunchService,
  workflowId: string,
  input: unknown,
  authorization: LaunchAuthorization,
  requestId: string,
  sessionId?: string,
) {
  const run = await launches.executeRecorded(workflowId, input, {
    authorization,
    sessionId,
    requestId,
  });
  if (run.result) return run.result;
  // A run without a result failed before or outside the workflow itself; keep
  // the category so configuration and dependency problems map to their responses.
  throw new FaimulusError(
    run.error?.code ?? "WORKFLOW_FAILED",
    run.error?.message ?? "The workflow could not be completed.",
    run.error?.category ?? "internal",
  );
}

function responseFor(
  workflow: DiscoveredWorkflow,
  kind: "configuration" | "dependency" | "failure" | "unavailable",
) {
  const configured = workflow.manifest.webhook?.responses?.[kind];
  if (configured) return configured;
  return {
    configuration: {
      status: 503,
      code: "WORKFLOW_CONFIGURATION_ERROR",
      message: "Server configuration for the workflow is incomplete.",
    },
    dependency: {
      status: 503,
      code: "WORKFLOW_DEPENDENCY_UNAVAILABLE",
      message: "A required workflow dependency is unavailable.",
    },
    failure: {
      status: 502,
      code: "WORKFLOW_FAILED",
      message: "The workflow could not be completed.",
    },
    unavailable: {
      status: 500,
      code: "WORKFLOW_UNAVAILABLE",
      message: "The workflow is unavailable.",
    },
  }[kind];
}

function headerValue(value: string | string[] | undefined): string | undefined {
  const candidate = Array.isArray(value) ? value[0] : value;
  const trimmed = candidate?.trim();
  return trimmed && trimmed.length <= 200 ? trimmed : undefined;
}

function logAccepted(
  workflow: DiscoveredWorkflow,
  parsed: Exclude<ParsedWebhookInput, { status: number }>,
  log: FastifyBaseLogger,
): void {
  log.info(
    {
      workflowId: workflow.manifest.id,
      workflowPath: workflow.flowPath,
      ...(parsed.file
        ? {
            filename: parsed.file.filename,
            mimeType: parsed.file.mimeType,
            fileSizeBytes: parsed.file.data.byteLength,
          }
        : {}),
    },
    `${workflow.manifest.id} webhook accepted`,
  );
}
