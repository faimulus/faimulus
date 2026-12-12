import fs from "node:fs/promises";
import path from "node:path";
import type { Dirent } from "node:fs";
import YAML from "yaml";
import { z } from "zod";
import { loadWorkflow } from "./loader";
import type { WorkflowDocument, WorkflowToolManifest } from "./contracts";
import type { WorkflowCapability } from "../permissions/contracts";
import { WorkflowCatalog } from "./catalog";
import {
  workspaceOrigin,
  type WorkspaceOrigin,
  type WorkspaceSource,
} from "../workspace/sources";

/** Operating modes supported by webhook execution. */
export type WebhookExecutionMode = "sync" | "async";

/** Data contract describing webhook error response. */
export interface WebhookErrorResponse {
  status: number;
  code: string;
  message: string;
}

/** Supported webhook JSON input variants. */
export type WebhookJsonInputType =
  "text" | "textarea" | "number" | "boolean" | "password" | "select" | "radio";

/** Data contract describing webhook JSON input option. */
export interface WebhookJsonInputOption {
  value: string | number | boolean;
  label?: string;
}

/** Data contract describing webhook JSON input field. */
export interface WebhookJsonInputField {
  name: string;
  label?: string;
  description?: string;
  placeholder?: string;
  type?: WebhookJsonInputType;
  required?: boolean;
  default?: string | number | boolean;
  defaultFromEnv?: string;
  options?: WebhookJsonInputOption[];
}

/** Data contract describing JSON webhook input schema. */
export interface JsonWebhookInputSchema {
  fields: WebhookJsonInputField[];
}

/** Request contract for JSON webhook. */
export interface JsonWebhookRequest {
  type: "json";
  inputSchema?: JsonWebhookInputSchema;
}

/** Request contract for multipart file webhook. */
export interface MultipartFileWebhookRequest {
  type: "multipart-file";
  fileField: string;
  maxBytes: number;
  allowedMimeTypes: string[];
}

/** Data contract describing multipart webhook file field. */
export interface MultipartWebhookFileField {
  name: string;
  minItems?: number;
  maxItems: number;
  maxBytes: number;
  allowedMimeTypes: string[];
}

/** Request contract for multipart webhook. */
export interface MultipartWebhookRequest {
  type: "multipart";
  inputSchema?: JsonWebhookInputSchema;
  fileFields: MultipartWebhookFileField[];
  maxTotalBytes: number;
}

/** Type describing webhook request. */
export type WebhookRequest =
  JsonWebhookRequest | MultipartFileWebhookRequest | MultipartWebhookRequest;

/** Data contract describing workflow webhook manifest. */
export interface WorkflowWebhookManifest {
  endpoints: {
    base: WebhookExecutionMode;
    async?: boolean;
  };
  request: WebhookRequest;
  /** Records synchronous calls as inspectable runs. Defaults to true. */
  recordRuns?: boolean;
  responses?: {
    configuration?: WebhookErrorResponse;
    dependency?: WebhookErrorResponse;
    failure?: WebhookErrorResponse;
    unavailable?: WebhookErrorResponse;
  };
  authorization?: { grants: string[] };
}

/** Data contract describing workflow schedule manifest. */
export interface WorkflowScheduleManifest {
  inputSchema?: JsonWebhookInputSchema;
  authorization?: { grants: string[] };
}

/** Data contract describing workflow manifest. */
export interface WorkflowManifest {
  schemaVersion: 1;
  id: string;
  name: string;
  description: string;
  flow: string;
  tool?: WorkflowToolManifest;
  webhook?: WorkflowWebhookManifest;
  schedule?: WorkflowScheduleManifest;
  permissions?: { tools: WorkflowCapability[] };
}

/** Data contract describing discovered workflow. */
export interface DiscoveredWorkflow {
  manifest: WorkflowManifest;
  directory: string;
  flowPath: string;
  workflow: WorkflowDocument;
  origin: WorkspaceOrigin;
  sourceRelativeFlowPath: string;
  /** Runtime generation used to keep queued runs bound to their source snapshot. */
  runtimeSnapshotId?: string;
}

/** Data contract describing workflow discovery issue. */
export interface WorkflowDiscoveryIssue {
  sourceId?: string;
  directory: string;
  manifestPath?: string;
  flowPath?: string;
  workflowId?: string;
  message: string;
  cause?: string;
}

/** Options used to configure discover workflows. */
export interface DiscoverWorkflowsOptions {
  strict?: boolean;
  onIssue?: (issue: WorkflowDiscoveryIssue) => void;
  origin?: WorkspaceOrigin;
  validateDependencies?: boolean;
}

/** Thrown when workflow package metadata cannot be parsed or validated. */
export class WorkflowManifestError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "WorkflowManifestError";
  }
}

function issueCause(error: unknown): string | undefined {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return undefined;
}

function reportDiscoveryIssue(
  options: DiscoverWorkflowsOptions,
  issue: WorkflowDiscoveryIssue,
): void {
  options.onIssue?.(issue);
}

const errorResponseSchema = z
  .object({
    status: z.number().int().min(400).max(599),
    code: z.string().trim().min(1),
    message: z.string().trim().min(1),
  })
  .strict();

const webhookJsonInputFieldTypeSchema = z.enum([
  "text",
  "textarea",
  "number",
  "boolean",
  "password",
  "select",
  "radio",
]);

const webhookJsonInputOptionSchema = z
  .object({
    value: z.union([z.string(), z.number(), z.boolean()]),
    label: z.string().trim().min(1).optional(),
  })
  .strict();

const webhookJsonInputFieldSchema = z
  .object({
    name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]*$/),
    label: z.string().trim().min(1).optional(),
    description: z.string().trim().min(1).optional(),
    placeholder: z.string().optional(),
    type: webhookJsonInputFieldTypeSchema.optional(),
    required: z.boolean().optional(),
    default: z.union([z.string(), z.number(), z.boolean()]).optional(),
    defaultFromEnv: z
      .string()
      .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
      .optional(),
    options: z
      .array(webhookJsonInputOptionSchema)
      .min(1)
      .refine(
        (options) =>
          new Set(options.map((option) => JSON.stringify(option.value)))
            .size === options.length,
        "Webhook input option values must be unique",
      )
      .optional(),
  })
  .strict()
  .superRefine((field, context) => {
    const fieldType = field.type;
    if (!fieldType) {
      if (field.options?.length)
        context.addIssue({
          code: "custom",
          message: "Options require field type to be select or radio",
        });
      return;
    }

    if (["select", "radio"].includes(fieldType) && !field.options?.length)
      context.addIssue({
        code: "custom",
        message: "Select/radio fields must define at least one option",
      });

    if (!["select", "radio"].includes(fieldType) && field.options?.length)
      context.addIssue({
        code: "custom",
        message: "Options are supported only for select/radio fields",
      });

    if (field.default === undefined) return;

    if (fieldType === "number" && typeof field.default !== "number")
      context.addIssue({
        code: "custom",
        message: "Default value for number field must be a number",
      });
    if (fieldType === "boolean" && typeof field.default !== "boolean")
      context.addIssue({
        code: "custom",
        message: "Default value for boolean field must be a boolean",
      });
    if (
      ["text", "textarea", "password"].includes(fieldType) &&
      typeof field.default !== "string"
    )
      context.addIssue({
        code: "custom",
        message: "Default value for text-like fields must be a string",
      });

    if (
      ["select", "radio"].includes(fieldType) &&
      field.options?.length &&
      !field.options.some((option) => option.value === field.default)
    )
      context.addIssue({
        code: "custom",
        message: "Default value must match one of the provided options",
      });
  });

const jsonWebhookInputSchema = z
  .object({
    fields: z
      .array(webhookJsonInputFieldSchema)
      .min(1)
      .refine(
        (fields) =>
          new Set(fields.map((field) => field.name)).size === fields.length,
        "Webhook input field names must be unique",
      ),
  })
  .strict();

const webhookRequestSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("json"),
      inputSchema: jsonWebhookInputSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("multipart-file"),
      fileField: z.string().trim().min(1),
      maxBytes: z.number().int().positive(),
      allowedMimeTypes: z
        .array(
          z
            .string()
            .trim()
            .min(1)
            .transform((value) => value.toLowerCase()),
        )
        .min(1),
    })
    .strict(),
  z
    .object({
      type: z.literal("multipart"),
      inputSchema: jsonWebhookInputSchema.optional(),
      fileFields: z
        .array(
          z
            .object({
              name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]*$/),
              minItems: z.number().int().min(0).optional(),
              maxItems: z.number().int().positive(),
              maxBytes: z.number().int().positive(),
              allowedMimeTypes: z
                .array(
                  z
                    .string()
                    .trim()
                    .min(1)
                    .transform((value) => value.toLowerCase()),
                )
                .min(1),
            })
            .strict()
            .refine(
              (field) =>
                field.minItems === undefined ||
                field.minItems <= field.maxItems,
              "Multipart file field minItems must not exceed maxItems",
            ),
        )
        .min(1)
        .refine(
          (fields) =>
            new Set(fields.map((field) => field.name)).size === fields.length,
          "Multipart file field names must be unique",
        ),
      maxTotalBytes: z.number().int().positive(),
    })
    .strict()
    .superRefine((request, context) => {
      const textNames = new Set(
        request.inputSchema?.fields.map((field) => field.name) ?? [],
      );
      for (const [index, field] of request.fileFields.entries())
        if (textNames.has(field.name))
          context.addIssue({
            code: "custom",
            path: ["fileFields", index, "name"],
            message: "Multipart text and file field names must be unique",
          });
    }),
]);

const triggerAuthorizationSchema = z
  .object({
    grants: z
      .array(z.string().trim().min(1))
      .refine(
        (values) => new Set(values).size === values.length,
        "Trigger grant ids must be unique",
      ),
  })
  .strict();

const workflowCapabilitySchema = z
  .object({
    id: z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]*$/),
    tool: z.string().regex(/^[^/]+\/.+$/),
    arguments: z.unknown().optional(),
    consent: z.enum(["inherit", "always-ask"]).optional(),
    required: z.boolean().optional(),
    delegations: z
      .array(
        z
          .object({
            workflow: z.string().trim().min(1),
            capabilities: z.array(z.string().trim().min(1)).min(1),
          })
          .strict(),
      )
      .optional(),
  })
  .strict();

export const workflowPackageIdSchema = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

const workflowManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: workflowPackageIdSchema,
    name: z.string().trim().min(1),
    description: z.string().trim().min(1),
    flow: z.string().trim().min(1),
    tool: z
      .object({
        name: z
          .string()
          .trim()
          .min(1)
          .refine((value) => !value.includes("/"), {
            message: "Workflow tool names must not contain '/'",
          }),
        description: z.string().trim().min(1),
        inputSchema: z.record(z.string(), z.unknown()),
        outputSchema: z.record(z.string(), z.unknown()).optional(),
        authorization: triggerAuthorizationSchema.optional(),
      })
      .strict()
      .optional(),
    webhook: z
      .object({
        endpoints: z
          .object({
            base: z.enum(["sync", "async"]),
            async: z.boolean().optional(),
          })
          .strict(),
        recordRuns: z.boolean().optional(),
        request: webhookRequestSchema,
        responses: z
          .object({
            configuration: errorResponseSchema.optional(),
            dependency: errorResponseSchema.optional(),
            failure: errorResponseSchema.optional(),
            unavailable: errorResponseSchema.optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    schedule: z
      .object({
        inputSchema: jsonWebhookInputSchema.optional(),
        authorization: triggerAuthorizationSchema.optional(),
      })
      .strict()
      .optional(),
    permissions: z
      .object({
        tools: z
          .array(workflowCapabilitySchema)
          .refine(
            (items) => new Set(items.map(({ id }) => id)).size === items.length,
            "Workflow capability ids must be unique",
          ),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((manifest, context) => {
    if (!manifest.permissions) manifest.permissions = { tools: [] };
    const capabilityIds = new Set(
      manifest.permissions?.tools.map(({ id }) => id) ?? [],
    );
    for (const [path, grants] of [
      ["tool", manifest.tool?.authorization?.grants],
      ["schedule", manifest.schedule?.authorization?.grants],
    ] as const)
      for (const grant of grants ?? [])
        if (!capabilityIds.has(grant))
          context.addIssue({
            code: "custom",
            path: [path, "authorization", "grants"],
            message: `Trigger references unknown capability '${grant}'`,
          });
    const scheduledRequest = manifest.schedule && manifest.webhook?.request;
    if (
      scheduledRequest &&
      (scheduledRequest.type === "multipart-file" ||
        (scheduledRequest.type === "multipart" &&
          scheduledRequest.fileFields.some(
            (field) => (field.minItems ?? 0) > 0,
          )))
    )
      context.addIssue({
        code: "custom",
        path: ["schedule"],
        message: "Scheduled workflows cannot require multipart file input",
      });
  });

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

export function resolveWorkflowFlowPath(
  rootDir: string,
  candidate: string,
): string {
  if (path.isAbsolute(candidate))
    throw new WorkflowManifestError("Manifest flow path must be relative");
  const resolved = path.resolve(rootDir, candidate);
  const relative = path.relative(rootDir, resolved);
  if (relative === ".." || relative.startsWith(`..${path.sep}`))
    throw new WorkflowManifestError(
      "Manifest flow path is outside its workflow directory",
    );
  return resolved;
}

/** Loads workflow manifest. */
export async function loadWorkflowManifest(
  manifestPath: string,
): Promise<WorkflowManifest> {
  try {
    const source = await fs.readFile(manifestPath, "utf8");
    return workflowManifestSchema.parse(YAML.parse(source));
  } catch (error) {
    if (error instanceof WorkflowManifestError) throw error;
    throw new WorkflowManifestError(
      `Invalid workflow manifest '${manifestPath}'`,
      { cause: error },
    );
  }
}

/** Discovers workflows. */
export async function discoverWorkflows(
  workflowRoot: string,
  options: DiscoverWorkflowsOptions = {},
): Promise<DiscoveredWorkflow[]> {
  const strict = options.strict ?? true;
  const rootDir = path.resolve(workflowRoot);
  let entries: Dirent[];
  try {
    entries = await fs.readdir(rootDir, { withFileTypes: true });
  } catch (error) {
    throw new WorkflowManifestError(
      `Workflow root '${rootDir}' could not be read`,
      { cause: error },
    );
  }

  const discovered: DiscoveredWorkflow[] = [];
  const ids = new Set<string>();
  const directories = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right));

  for (const directoryName of directories) {
    const directory = path.join(rootDir, directoryName);
    const manifestPath = path.join(directory, "manifest.yaml");
    const conventionalFlowPath = path.join(directory, "flow.yaml");
    const hasManifest = await exists(manifestPath);
    const hasFlow = await exists(conventionalFlowPath);
    if (!hasManifest && !hasFlow) continue;
    if (!hasManifest) {
      const message = `Workflow '${directoryName}' is missing manifest.yaml`;
      if (strict) throw new WorkflowManifestError(message);
      reportDiscoveryIssue(options, {
        directory,
        flowPath: hasFlow ? conventionalFlowPath : undefined,
        message,
      });
      continue;
    }

    let manifest: WorkflowManifest;
    try {
      manifest = await loadWorkflowManifest(manifestPath);
    } catch (error) {
      if (strict) throw error;
      reportDiscoveryIssue(options, {
        directory,
        manifestPath,
        message: `Workflow '${directoryName}' has an invalid manifest`,
        cause: issueCause(error),
      });
      continue;
    }

    if (manifest.id !== directoryName) {
      const message = `Workflow manifest id '${manifest.id}' does not match directory '${directoryName}'`;
      if (strict) throw new WorkflowManifestError(message);
      reportDiscoveryIssue(options, {
        directory,
        manifestPath,
        workflowId: manifest.id,
        message,
      });
      continue;
    }
    if (ids.has(manifest.id)) {
      const message = `Duplicate workflow manifest id '${manifest.id}'`;
      if (strict) throw new WorkflowManifestError(message);
      reportDiscoveryIssue(options, {
        directory,
        manifestPath,
        workflowId: manifest.id,
        message,
      });
      continue;
    }
    ids.add(manifest.id);

    const flowPath = resolveWorkflowFlowPath(directory, manifest.flow);
    try {
      const workflow = await loadWorkflow(flowPath, { rootDir });
      discovered.push({
        manifest,
        directory,
        flowPath,
        workflow,
        origin: options.origin ?? {
          sourceId: "application",
          readonly: false,
        },
        sourceRelativeFlowPath: path
          .relative(rootDir, flowPath)
          .split(path.sep)
          .join("/"),
      });
    } catch (error) {
      if (strict)
        throw new WorkflowManifestError(
          `Workflow '${manifest.id}' could not load '${manifest.flow}'`,
          { cause: error },
        );
      reportDiscoveryIssue(options, {
        directory,
        manifestPath,
        flowPath,
        workflowId: manifest.id,
        message: `Workflow '${manifest.id}' could not load '${manifest.flow}'`,
        cause: issueCause(error),
      });
    }
  }
  return options.validateDependencies === false
    ? discovered
    : validateWorkflowDependencies(discovered, options);
}

/** Discovers and merges workflows contributed by prioritized workspace sources. */
export async function discoverWorkspaceWorkflows(
  sources: readonly WorkspaceSource[],
  options: DiscoverWorkflowsOptions = {},
): Promise<DiscoveredWorkflow[]> {
  const winners = new Map<
    string,
    { source: WorkspaceSource; workflow?: DiscoveredWorkflow }
  >();
  for (const source of sources) {
    const root = path.join(source.path, "workflows");
    if (!(await exists(root))) continue;
    const sourceIssues: WorkflowDiscoveryIssue[] = [];
    const discovered = await discoverWorkflows(root, {
      ...options,
      origin: workspaceOrigin(source),
      validateDependencies: false,
      onIssue: (issue) => {
        const enriched = { ...issue, sourceId: source.id };
        sourceIssues.push(enriched);
        options.onIssue?.(enriched);
      },
    });
    const claims = [
      ...discovered.map((workflow) => ({
        id: workflow.manifest.id,
        workflow,
      })),
      ...sourceIssues
        .filter((issue) => issue.workflowId)
        .map((issue) => ({ id: issue.workflowId!, workflow: undefined })),
    ];
    for (const claim of claims) {
      const existing = winners.get(claim.id);
      if (existing?.source.priority === source.priority)
        throw new WorkflowManifestError(
          `Workflow '${claim.id}' is defined by equal-priority sources '${existing.source.id}' and '${source.id}'`,
        );
      if (!existing || source.priority > existing.source.priority)
        winners.set(claim.id, { source, workflow: claim.workflow });
    }
  }
  const active = [...winners.values()]
    .flatMap((entry) => (entry.workflow ? [entry.workflow] : []))
    .sort((left, right) => left.manifest.id.localeCompare(right.manifest.id));
  return validateWorkflowDependencies(active, options);
}

/** Creates workflow catalog. */
export function createWorkflowCatalog(
  discovered: readonly DiscoveredWorkflow[],
): WorkflowCatalog {
  return new WorkflowCatalog(
    discovered
      .filter(
        (
          entry,
        ): entry is DiscoveredWorkflow & {
          manifest: WorkflowManifest & { tool: WorkflowToolManifest };
        } => entry.manifest.tool !== undefined,
      )
      .map(
        (entry) =>
          [
            entry.manifest.tool,
            entry.workflow,
            entry.manifest.permissions?.tools ?? [],
          ] as const,
      ),
  );
}

export function validateWorkflowDependencies(
  discovered: readonly DiscoveredWorkflow[],
  options: DiscoverWorkflowsOptions,
): DiscoveredWorkflow[] {
  const strict = options.strict ?? true;
  const invalid = new Set<DiscoveredWorkflow>();
  const manifestPathFor = (entry: DiscoveredWorkflow) =>
    path.join(entry.directory, "manifest.yaml");
  const invalidate = (entry: DiscoveredWorkflow, message: string): void => {
    if (strict) throw new WorkflowManifestError(message);
    invalid.add(entry);
    reportDiscoveryIssue(options, {
      sourceId: entry.origin.sourceId,
      directory: entry.directory,
      manifestPath: manifestPathFor(entry),
      flowPath: entry.flowPath,
      workflowId: entry.manifest.id,
      message,
    });
  };

  const byToolName = new Map<string, DiscoveredWorkflow>();
  for (const entry of discovered) {
    const name = entry.manifest.tool?.name;
    if (!name) continue;
    if (byToolName.has(name)) {
      invalidate(entry, `Duplicate workflow tool name '${name}'`);
      continue;
    }
    byToolName.set(name, entry);
  }

  const dependencies = new Map<DiscoveredWorkflow, DiscoveredWorkflow[]>();
  for (const entry of discovered) {
    if (invalid.has(entry)) continue;
    const names = new Set<string>();
    for (const node of entry.workflow.nodes)
      if (node.type === "workflow") names.add(node.workflow);
    for (const capability of entry.manifest.permissions?.tools ?? [])
      if (capability.tool.startsWith("workflow/"))
        names.add(capability.tool.slice("workflow/".length));
    const targets: DiscoveredWorkflow[] = [];
    for (const name of names) {
      const target = byToolName.get(name);
      if (!target) {
        invalidate(
          entry,
          `Workflow '${entry.manifest.id}' references unknown composable workflow '${name}'`,
        );
        continue;
      }
      targets.push(target);
    }
    if (invalid.has(entry)) continue;
    dependencies.set(entry, targets);
    for (const capability of entry.manifest.permissions?.tools ?? [])
      for (const delegation of capability.delegations ?? []) {
        if (capability.tool !== `workflow/${delegation.workflow}`) {
          invalidate(
            entry,
            `Workflow '${entry.manifest.id}' delegates '${delegation.workflow}' from unrelated capability '${capability.id}'`,
          );
          continue;
        }
        const target = byToolName.get(delegation.workflow);
        if (!target) {
          invalidate(
            entry,
            `Workflow '${entry.manifest.id}' delegates unknown workflow '${delegation.workflow}'`,
          );
          continue;
        }
        const childIds = new Set(
          target.manifest.permissions?.tools.map(({ id }) => id) ?? [],
        );
        const missing = delegation.capabilities.filter(
          (id) => !childIds.has(id),
        );
        if (missing.length)
          invalidate(
            entry,
            `Workflow '${entry.manifest.id}' delegates unknown capabilities from '${delegation.workflow}': ${missing.join(", ")}`,
          );
      }
  }

  const visiting = new Set<DiscoveredWorkflow>();
  const visited = new Set<DiscoveredWorkflow>();
  const visit = (
    entry: DiscoveredWorkflow,
    ancestry: DiscoveredWorkflow[],
  ): void => {
    if (invalid.has(entry)) return;
    if (visiting.has(entry)) {
      const cycleStart = ancestry.indexOf(entry);
      const cycleEntries = [...ancestry.slice(cycleStart), entry];
      const cycle = cycleEntries.map((item) => item.manifest.id).join(" -> ");
      if (strict)
        throw new WorkflowManifestError(
          `Workflow dependency cycle detected: ${cycle}`,
        );
      for (const cycleEntry of cycleEntries) {
        invalid.add(cycleEntry);
        reportDiscoveryIssue(options, {
          sourceId: cycleEntry.origin.sourceId,
          directory: cycleEntry.directory,
          manifestPath: manifestPathFor(cycleEntry),
          flowPath: cycleEntry.flowPath,
          workflowId: cycleEntry.manifest.id,
          message: `Workflow dependency cycle detected: ${cycle}`,
        });
      }
      return;
    }
    if (visited.has(entry)) return;
    visiting.add(entry);
    for (const target of dependencies.get(entry) ?? [])
      visit(target, [...ancestry, entry]);
    visiting.delete(entry);
    visited.add(entry);
  };

  for (const entry of discovered) {
    if (invalid.has(entry)) continue;
    visit(entry, []);
  }
  return discovered.filter((entry) => !invalid.has(entry));
}
