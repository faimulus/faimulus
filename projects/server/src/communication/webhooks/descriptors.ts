import {
  workflowNodeStateAccess,
  type DiscoveredWorkflow,
  type WebhookJsonInputField,
  type WorkflowDocument,
  type WorkspaceOrigin,
} from "@faimulus/core";

/** Data contract describing webhook descriptor. */
export interface WebhookDescriptor {
  id: string;
  name: string;
  method: "POST";
  path: string;
  requestContentType: "multipart/form-data" | "application/json";
  fileField?: string;
  fileFields?: Array<{ name: string; multiple: boolean }>;
  description: string;
  asyncPath: string;
  origin: WorkspaceOrigin;
}

/** Data contract describing workflow graph descriptor. */
export interface WorkflowGraphDescriptor {
  id: string;
  summary?: string;
  request: {
    contentType: "multipart/form-data" | "application/json";
    fileField?: string;
    fileFields?: Array<{ name: string; multiple: boolean }>;
    inputFields: Array<{
      name: string;
      label?: string;
      description?: string;
      placeholder?: string;
      type:
        | "text"
        | "textarea"
        | "number"
        | "boolean"
        | "password"
        | "select"
        | "radio";
      required: boolean;
      defaultValue?: string | number | boolean;
      options?: Array<{ value: string | number | boolean; label?: string }>;
    }>;
  };
  startNodeId: string;
  resources?: WorkflowDocument["resources"];
  nodes: Array<{
    id: string;
    label: string;
    type: string;
    config: Record<string, unknown>;
    reads?: string[];
    writes?: string[];
    content?: {
      kind: "script" | "prompt";
      text: string;
      language?: string;
    };
  }>;
  connections: Array<{ from: string; to: string; route?: string }>;
}

/** Removes unsafe or private values from node config. */
export function sanitizeNodeConfig(
  node: WorkflowDocument["nodes"][number],
): Record<string, unknown> {
  const sensitive =
    /(secret|token|password|credential|authorization|cookie|api[-_ ]?key)/i;
  const visit = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(visit);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, child]) => [
        key,
        sensitive.test(key) ? "[REDACTED]" : visit(child),
      ]),
    );
  };
  const {
    id: _id,
    type: _type,
    prompt: _prompt,
    ...config
  } = node as unknown as Record<string, unknown>;
  if (config["script"] && typeof config["script"] === "object") {
    const { source: _source, ...scriptConfig } = config["script"] as Record<
      string,
      unknown
    >;
    config["script"] = scriptConfig;
  }
  return visit(config) as Record<string, unknown>;
}

function nodeContent(
  node: WorkflowDocument["nodes"][number],
): WorkflowGraphDescriptor["nodes"][number]["content"] {
  const definition = node as unknown as Record<string, unknown>;
  const script = definition["script"] as Record<string, unknown> | undefined;
  const source = script?.["source"] as Record<string, unknown> | undefined;
  if (typeof source?.["content"] === "string")
    return {
      kind: "script",
      text: source["content"],
      ...(typeof script?.["language"] === "string"
        ? { language: script["language"] }
        : {}),
    };

  const prompt = definition["prompt"] as Record<string, unknown> | undefined;
  if (typeof prompt?.["template"] === "string")
    return { kind: "prompt", text: prompt["template"] };
  return undefined;
}

/** Builds the operator-facing HTTP descriptor for a discovered webhook. */
export function webhookDescriptor({
  manifest,
  origin,
}: DiscoveredWorkflow): WebhookDescriptor {
  const webhook = manifest.webhook!;
  const endpoint = `/api/webhooks/${manifest.id}`;
  return {
    id: manifest.id,
    name: manifest.name,
    method: "POST",
    path: endpoint,
    requestContentType:
      webhook.request.type === "json"
        ? "application/json"
        : "multipart/form-data",
    ...(webhook.request.type === "multipart-file"
      ? { fileField: webhook.request.fileField }
      : {}),
    ...(webhook.request.type === "multipart"
      ? {
          fileFields: webhook.request.fileFields.map((field) => ({
            name: field.name,
            multiple: field.maxItems > 1,
          })),
        }
      : {}),
    description: manifest.description,
    asyncPath: webhook.endpoints.async ? `${endpoint}/async` : endpoint,
    origin,
  };
}

/** Returns a stable workspace-relative path for a discovered workflow file. */
function collectWorkflowInputFields(workflow: WorkflowDocument): string[] {
  const keys = new Set<string>();
  const pattern =
    /flow\.input(?:\.([A-Za-z_][A-Za-z0-9_-]*)|\[['"]([^'"]+)['"]\])/g;
  for (const node of workflow.nodes) {
    if (!node.input) continue;
    for (const value of Object.values(node.input)) {
      if (
        typeof value !== "object" ||
        value === null ||
        !("expr" in value) ||
        typeof value.expr !== "string"
      )
        continue;
      for (const match of value.expr.matchAll(pattern)) {
        const key = match[1] ?? match[2];
        if (key) keys.add(key);
      }
    }
  }
  return [...keys].sort((left, right) => left.localeCompare(right));
}

function inputField(
  field: WebhookJsonInputField,
  environment: Record<string, string | undefined>,
): WorkflowGraphDescriptor["request"]["inputFields"][number] {
  return {
    name: field.name,
    ...(field.label ? { label: field.label } : {}),
    ...(field.description ? { description: field.description } : {}),
    ...(field.placeholder !== undefined
      ? { placeholder: field.placeholder }
      : {}),
    type: field.type ?? "text",
    required: field.required === true,
    ...(field.defaultFromEnv && environment[field.defaultFromEnv] !== undefined
      ? { defaultValue: environment[field.defaultFromEnv] }
      : field.default !== undefined
        ? { defaultValue: field.default }
        : {}),
    ...(field.options ? { options: field.options } : {}),
  };
}

/** Converts a discovered workflow into the graph representation served by the API. */
export function workflowGraphDescriptor(
  id: string,
  workflow: WorkflowDocument,
  webhookRequest:
    | NonNullable<DiscoveredWorkflow["manifest"]["webhook"]>["request"]
    | undefined,
  environment: Record<string, string | undefined> = process.env,
  scheduleInputSchema?: { fields?: WebhookJsonInputField[] },
): WorkflowGraphDescriptor {
  // Workflows without a webhook are described as JSON-input workflows so the
  // same graph and run views work for scheduled or tool-only workflows.
  const request = webhookRequest ?? {
    type: "json" as const,
    inputSchema: scheduleInputSchema,
  };
  const inputSchema =
    request.type === "json" || request.type === "multipart"
      ? request.inputSchema
      : undefined;
  const inputFields = inputSchema?.fields?.length
    ? inputSchema.fields.map((field) => inputField(field, environment))
    : request.type === "json" && webhookRequest
      ? collectWorkflowInputFields(workflow).map((name) => ({
          name,
          type: "text" as const,
          required: true,
        }))
      : [];
  return {
    id,
    summary: workflow.summary,
    request: {
      contentType:
        request.type === "json" ? "application/json" : "multipart/form-data",
      ...(request.type === "multipart-file"
        ? { fileField: request.fileField }
        : {}),
      ...(request.type === "multipart"
        ? {
            fileFields: request.fileFields.map((field) => ({
              name: field.name,
              multiple: field.maxItems > 1,
            })),
          }
        : {}),
      inputFields,
    },
    startNodeId: workflow.start,
    ...(workflow.resources
      ? {
          resources: Object.fromEntries(
            Object.entries(workflow.resources).map(([id, resource]) => {
              const memory = resource.input["memory"];
              // The graph shows the source, not other arguments or loaded contents.
              const input: typeof resource.input = {};
              if (
                memory?.fromInput !== undefined ||
                typeof memory?.value === "string"
              )
                input["memory"] = memory;
              return [id, { type: resource.type, input }];
            }),
          ),
        }
      : {}),
    nodes: workflow.nodes.map((node) => {
      const content = nodeContent(node);
      const { reads, writes } = workflowNodeStateAccess(node);
      return {
        id: node.id,
        label: node.id
          .split("-")
          .map((part: string) =>
            part ? part[0].toUpperCase() + part.slice(1) : part,
          )
          .join(" "),
        type: node.type,
        config: sanitizeNodeConfig(node),
        ...(reads.length ? { reads } : {}),
        ...(writes.length ? { writes } : {}),
        ...(content ? { content } : {}),
      };
    }),
    connections: workflow.connections.map(({ from, to, route }) => ({
      from,
      to,
      ...(route === undefined ? {} : { route }),
    })),
  };
}
