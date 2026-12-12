import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AuthorizationStore } from "@faimulus/core";
import { loadWorkflow, loadWorkflowManifest } from "@faimulus/core";
import type { FaimulusApplication } from "@faimulus/core/application";
import type { FastifyInstance } from "fastify";
import { errorBody } from "../http/errors";
import { trustedProxyPrincipal } from "../runtime/authorization/http";
import type { ResourceAccess } from "../runtime/authorization/access";

interface WorkflowValidationRequest {
  id: string;
  manifestYaml: string;
  flowYaml: string;
  assets?: Record<string, string>;
}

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
  app.post<{ Body: WorkflowValidationRequest }>(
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
        await validateWorkflowPackage(request.body, dependencies.application);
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

async function validateWorkflowPackage(
  workflow: WorkflowValidationRequest,
  application: FaimulusApplication,
): Promise<void> {
  if (
    !workflow ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(workflow.id) ||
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

  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "faimulus-workflow-validation-"),
  );
  try {
    const directory = path.join(root, workflow.id);
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(
      path.join(directory, "manifest.yaml"),
      workflow.manifestYaml,
      "utf8",
    );
    await fs.writeFile(
      path.join(directory, "flow.yaml"),
      workflow.flowYaml,
      "utf8",
    );
    for (const [assetPath, content] of Object.entries(workflow.assets ?? {})) {
      const normalized = assetPath.replaceAll("\\", "/");
      if (
        !normalized ||
        normalized.startsWith("/") ||
        normalized.includes(":") ||
        normalized
          .split("/")
          .some((part) => !part || part === "." || part === "..") ||
        ["manifest.yaml", "flow.yaml"].includes(normalized.toLowerCase())
      )
        throw new Error(`Workflow asset path '${assetPath}' is unsafe.`);
      const target = path.resolve(directory, normalized);
      const relative = path.relative(directory, target);
      if (relative === ".." || relative.startsWith(`..${path.sep}`))
        throw new Error(
          `Workflow asset path '${assetPath}' is outside the package.`,
        );
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, content, "utf8");
    }
    const manifest = await loadWorkflowManifest(
      path.join(directory, "manifest.yaml"),
    );
    if (manifest.id !== workflow.id)
      throw new Error(
        "Workflow manifest ID does not match the requested package ID.",
      );
    const loaded = await loadWorkflow(path.resolve(directory, manifest.flow), {
      rootDir: directory,
    });
    const activeWorkflows = application.workflows.list();
    if (
      manifest.tool &&
      activeWorkflows.some(
        (candidate) =>
          candidate.manifest.id !== workflow.id &&
          candidate.manifest.tool?.name === manifest.tool?.name,
      )
    )
      throw new Error(
        `Workflow tool name '${manifest.tool.name}' is already registered.`,
      );
    const knownWorkflowNames = new Set(
      activeWorkflows.flatMap(({ manifest: candidate }) =>
        candidate.tool ? [candidate.tool.name] : [],
      ),
    );
    for (const node of loaded.nodes)
      if (node.type === "workflow" && !knownWorkflowNames.has(node.workflow))
        throw new Error(
          `Node '${node.id}' references unknown composable workflow '${node.workflow}'.`,
        );
    for (const capability of manifest.permissions?.tools ?? []) {
      const workflowTool = capability.tool.startsWith("workflow/")
        ? capability.tool.slice("workflow/".length)
        : undefined;
      if (workflowTool && !knownWorkflowNames.has(workflowTool))
        throw new Error(
          `Permission '${capability.id}' references unknown composable workflow '${workflowTool}'.`,
        );
      for (const delegation of capability.delegations ?? [])
        if (!knownWorkflowNames.has(delegation.workflow))
          throw new Error(
            `Permission '${capability.id}' delegates unknown composable workflow '${delegation.workflow}'.`,
          );
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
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
