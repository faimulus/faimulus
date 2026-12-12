import {
  validateWorkflowPackage,
  type AuthorizationStore,
  type WorkflowPackageInput,
} from "@faimulus/core";
import type { FaimulusApplication } from "@faimulus/core/application";
import type { FastifyInstance } from "fastify";
import { errorBody } from "../http/errors";
import { trustedProxyPrincipal } from "../runtime/authorization/http";
import type { ResourceAccess } from "../runtime/authorization/access";

interface WorkflowValidationIssue {
  message: string;
  nodeId?: string;
  fieldPath?: string;
}

const MAX_VALIDATION_BYTES = 20 * 1024 * 1024;

/** Registers workflow validation, discovery, and reload operations. */
export function registerWorkflowRoutes(
  app: FastifyInstance,
  dependencies: {
    application: FaimulusApplication;
    authorizationStore: AuthorizationStore;
    trustedIdentityHeader?: string;
    access?: ResourceAccess;
  },
): void {
  app.post<{ Body: WorkflowPackageInput }>(
    "/api/workflows/validate",
    { bodyLimit: MAX_VALIDATION_BYTES },
    async (request, reply) => {
      const principal = trustedProxyPrincipal(
        request.headers,
        dependencies.trustedIdentityHeader,
      );
      const token = request.headers.authorization?.startsWith("Bearer ")
        ? request.headers.authorization.slice(7)
        : undefined;
      const apiKey = token
        ? dependencies.authorizationStore.authenticateApiKey(token)
        : undefined;
      if (!principal && !apiKey)
        return reply
          .status(401)
          .send(
            errorBody(
              "AUTHENTICATION_REQUIRED",
              "A valid API key or trusted identity is required.",
            ),
          );

      try {
        checkWorkflowPackagePayload(request.body);
        await validateWorkflowPackage(
          request.body,
          dependencies.application.workflows.list(),
        );
        return { valid: true, issues: [] };
      } catch (error) {
        request.log.info({ err: error }, "workflow package validation failed");
        return {
          valid: false,
          issues: validationIssues(error),
        };
      }
    },
  );

  app.post("/api/workflows/reload", async (request, reply) => {
    if (dependencies.access?.enabled) {
      dependencies.access.requireAdmin(request.headers);
    } else {
      const principal = trustedProxyPrincipal(
        request.headers,
        dependencies.trustedIdentityHeader,
      );
      const token = request.headers.authorization?.startsWith("Bearer ")
        ? request.headers.authorization.slice(7)
        : undefined;
      const apiKey = token
        ? dependencies.authorizationStore.authenticateApiKey(token)
        : undefined;
      if (!principal && !apiKey)
        return reply
          .status(401)
          .send(
            errorBody(
              "AUTHENTICATION_REQUIRED",
              "A valid API key or trusted identity is required.",
            ),
          );
    }
    try {
      const workflows = await dependencies.application.workflows.reload();
      return {
        count: workflows.length,
        workflows: workflows.map(({ manifest, origin }) => ({
          id: manifest.id,
          name: manifest.name,
          origin,
        })),
      };
    } catch (error) {
      request.log.warn({ err: error }, "workflow reload failed");
      return reply
        .status(503)
        .send(
          errorBody(
            "WORKFLOW_RELOAD_FAILED",
            "Workflow discovery failed; the active workflow set was not changed.",
            request.id,
          ),
        );
    }
  });
}

function checkWorkflowPackagePayload(workflow: WorkflowPackageInput): void {
  if (
    !workflow ||
    typeof workflow.id !== "string" ||
    typeof workflow.manifestYaml !== "string" ||
    typeof workflow.flowYaml !== "string" ||
    (workflow.assets !== undefined &&
      (!workflow.assets ||
        typeof workflow.assets !== "object" ||
        Array.isArray(workflow.assets)))
  )
    throw new Error("Workflow validation request is incomplete.");

  const totalBytes =
    Buffer.byteLength(workflow.manifestYaml, "utf8") +
    Buffer.byteLength(workflow.flowYaml, "utf8") +
    Object.entries(workflow.assets ?? {}).reduce(
      (total, [assetPath, content]) => {
        if (typeof content !== "string")
          throw new Error(`Workflow asset '${assetPath}' must contain text.`);
        return total + Buffer.byteLength(content, "utf8");
      },
      0,
    );
  if (totalBytes > MAX_VALIDATION_BYTES)
    throw new Error("Workflow package exceeds the 20 MB validation limit.");
}

function validationIssues(error: unknown): WorkflowValidationIssue[] {
  let source = error;
  while (
    source &&
    typeof source === "object" &&
    "cause" in source &&
    (source as { cause?: unknown }).cause instanceof Error
  )
    source = (source as { cause: Error }).cause;
  if (source && typeof source === "object" && "issues" in source) {
    const issues = (source as { issues?: unknown }).issues;
    if (Array.isArray(issues))
      return issues.map((issue) => {
        const item = issue as {
          message?: unknown;
          path?: unknown;
        };
        return {
          message:
            typeof item.message === "string"
              ? item.message
              : "Invalid workflow field.",
          ...(Array.isArray(item.path) && item.path.length
            ? { fieldPath: item.path.map(String).join(".") }
            : {}),
        };
      });
  }
  return [
    {
      message:
        source instanceof Error
          ? source.message
          : "Workflow package is invalid.",
    },
  ];
}
