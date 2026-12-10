import Ajv, { type AnySchema } from "ajv";
import { AiModelCatalog } from "../../ai/catalog";
import {
  ToolsetCatalog,
  ToolsetInvocationError,
  ToolsetSuspensionError,
  type Toolset,
} from "../../toolsets/catalog";
import { WorkflowCatalog } from "../../workflow/catalog";
import {
  resolveNodeInput,
  type NodeInputContext,
} from "../../workflow/transforms";
import { validateWorkflow } from "../../workflow/validator";
import { createBuiltInNodeRegistry } from "../../workflow/loader";
import { NodeRegistry } from "../../nodes/registry";
import type {
  NodeExecutionEnvelope,
  WorkflowConnection,
  WorkflowDocument,
  WorkflowNode,
  WorkflowRunResult,
  WorkflowContext,
} from "../../workflow/contracts";
import type { RunWorkflowOptions } from "./contracts";
import { requiresRoutedTraversal } from "./execution-mode";
import {
  initializeWorkflowState,
  publishWorkflowState,
  readWorkflowState,
  snapshotWorkflowState,
} from "./state";
import {
  initializeResourceCache,
  readCachedResource,
  snapshotResourceCache,
} from "./resources";
import {
  evaluateToolPermission,
  matchesTool,
  visibleWorkflowCapabilities,
} from "../../permissions/evaluator";
import {
  describeError,
  FaimulusError,
  type FaimulusErrorCategory,
} from "../../errors";

/** Exposes catalogued workflows through the same discovery shape as tools. */
export class WorkflowToolset implements Toolset {
  constructor(private readonly workflows: WorkflowCatalog) {}

  /** Returns tools available to the workflow toolset. */
  async listTools() {
    return [...this.workflows.entries()].map(([, entry]) => ({
      name: entry.name,
      description: entry.description,
      inputSchema: entry.inputSchema,
    }));
  }

  /** Performs the call tool operation for the workflow toolset. */
  async callTool(): Promise<never> {
    // The runner must retain control of workflow calls to propagate suspension,
    // context, and parent frames; direct catalog invocation would lose them.
    throw new Error(
      "Workflow tools must be invoked through a workflow runtime",
    );
  }
}

/** Creates a serializable node failure envelope from an unknown error. */
export function failureEnvelope(
  code: string,
  message: string,
  details?: unknown,
  category?: FaimulusErrorCategory,
  diagnosticMessage?: string,
): NodeExecutionEnvelope {
  return {
    status: "failure",
    error: {
      code,
      message,
      ...(category ? { category } : {}),
      ...(details === undefined ? {} : { details }),
      ...(diagnosticMessage ? { diagnosticMessage } : {}),
    },
  };
}

/** Converts an exception into a safe node failure while retaining diagnostics. */
export function failureEnvelopeFromError(
  error: unknown,
  code = "EXECUTION_FAILED",
  message = "Node execution failed.",
): NodeExecutionEnvelope {
  const descriptor = describeError(error, {
    code,
    message,
    category: "internal",
    includeDiagnostics: true,
  });
  return failureEnvelope(
    descriptor.code,
    descriptor.message,
    descriptor.details,
    descriptor.category,
    descriptor.diagnosticMessage,
  );
}

function effectivePermissions(options?: RunWorkflowOptions) {
  const permissions = options?.permissions ?? [];
  return options?.filterPermissions?.(permissions) ?? permissions;
}

/** Builds the initial context and the workflow's allow-listed tool manifest. */
async function createWorkflowContext(
  workflow: WorkflowDocument,
  input: unknown,
  catalog: ToolsetCatalog,
  options: RunWorkflowOptions,
): Promise<WorkflowContext> {
  const tools = [] as WorkflowContext["tools"];
  const deniedRequired = (options.permissions ?? [])
    .filter(({ required }) => required !== false)
    .filter(({ tool }) => options.toolPolicies?.get(tool)?.action === "deny")
    .map(({ tool }) => tool);
  if (deniedRequired.length)
    throw new ToolsetInvocationError(
      "TOOL_DENIED",
      `Required workflow tools are denied by host policy: ${deniedRequired.join(", ")}`,
    );
  const capabilities = visibleWorkflowCapabilities({
    capabilities: effectivePermissions(options),
    policies: options.toolPolicies,
  });
  if (capabilities.length > 0) {
    const toolsetNames = new Set(
      capabilities.map(({ tool }) => tool.slice(0, tool.indexOf("/"))),
    );
    for (const toolsetName of toolsetNames) {
      for (const tool of await catalog.get(toolsetName).listTools()) {
        const name = `${toolsetName}/${tool.name}`;
        if (options.toolPolicies?.get(name)?.action === "deny") continue;
        const declared = capabilities.find(
          ({ tool }) =>
            tool === name ||
            (tool === `${toolsetName}/*` && name.startsWith(`${toolsetName}/`)),
        );
        if (declared)
          tools.push({
            name,
            description: tool.description,
            inputSchema:
              declared.arguments === undefined
                ? tool.inputSchema
                : tool.inputSchema === undefined
                  ? declared.arguments
                  : { allOf: [tool.inputSchema, declared.arguments] },
            capabilityId: declared.id,
            requiresApproval:
              declared.consent === "always-ask" ||
              (options.toolPolicies?.get(name)?.action ?? "ask") === "ask",
          });
      }
    }
    const found = new Set(tools.map((tool) => tool.name));
    // Fail at startup rather than letting an LLM discover a missing tool only
    // after the workflow has already performed other work.
    const missing = capabilities
      .filter(({ required }) => required !== false)
      .filter(({ tool }) => !tool.endsWith("/*"))
      .map(({ tool }) => tool)
      .filter((name) => !found.has(name));
    if (missing.length)
      throw new Error(
        `Configured workflow tools were not found: ${missing.join(", ")}`,
      );
  }
  return { input, store: {}, tools, nodes: {}, history: [], loops: {} };
}

/** Validates JSON schema. */
export function validateJsonSchema(
  schema: unknown,
  value: unknown,
): { valid: true } | { valid: false; details: unknown } {
  // Schemas are supplied by workflow documents, so strict AJV authoring rules
  // are deliberately disabled while value validation remains comprehensive.
  const ajv = new Ajv({ allErrors: true, strict: false });
  const validate = ajv.compile(schema as AnySchema);
  const valid = validate(value);
  return valid
    ? { valid: true }
    : { valid: false, details: validate.errors ?? [] };
}

/** Validates and publishes writes before a node is reported as successful. */
export function completeNodeOutput(
  context: WorkflowContext,
  node: WorkflowNode,
  envelope: NodeExecutionEnvelope,
  validateOutput = false,
): NodeExecutionEnvelope {
  if (envelope.status !== "success") return envelope;
  if ((validateOutput || node.writeState) && node.outputSchema) {
    const validation = validateJsonSchema(node.outputSchema, envelope.output);
    if (!validation.valid)
      return failureEnvelope(
        "OUTPUT_VALIDATION_FAILED",
        `Output validation failed for node '${node.id}'`,
        validation.details,
      );
  }
  try {
    publishWorkflowState(context, node, envelope.output);
    return envelope;
  } catch (error) {
    return failureEnvelopeFromError(error);
  }
}

async function executeNode(
  node: WorkflowNode,
  input: Record<string, unknown>,
  modelCatalog: AiModelCatalog,
  toolsetCatalog: ToolsetCatalog,
  workflow: WorkflowDocument,
  options: RunWorkflowOptions,
  registry: NodeRegistry,
  workflowContext?: WorkflowContext,
): Promise<NodeExecutionEnvelope> {
  // Node definitions may implement custom execution, while executeBuiltIn lets
  // wrapper definitions recursively delegate candidates back through the same
  // catalogs, context, and runtime services.
  const definition = registry.get(node.type);
  if (definition.execute)
    return definition.execute(node, {
      input,
      context: workflowContext!,
      executeBuiltIn: (candidate, evaluated) =>
        executeNode(
          candidate,
          evaluated,
          modelCatalog,
          toolsetCatalog,
          workflow,
          options,
          registry,
          workflowContext,
        ),
      runtime: {
        workflow,
        options: options as import("../../nodes/registry").NodeRuntimeOptions,
        modelCatalog,
        toolsetCatalog,
        workflowCatalog: options.workflowCatalog ?? new WorkflowCatalog(),
        failure: failureEnvelope,
        visibleTools: (tools) => {
          if (!options.filterPermissions) return tools;
          const permissions = effectivePermissions(options);
          return tools.filter(({ name }) =>
            permissions.some(({ tool }) => matchesTool(tool, name)),
          );
        },
        callTool: (tool, args, approvedCapabilityId) =>
          callContextTool(
            tool,
            args,
            workflow,
            toolsetCatalog,
            (name, input) =>
              invokeWorkflow(
                name,
                input,
                node.id,
                workflow,
                workflowContext!,
                options,
                registry,
                modelCatalog,
              ),
            approvedCapabilityId
              ? {
                  ...options,
                  authorization: {
                    ...(options.authorization ?? {
                      trigger: "internal" as const,
                      grants: [],
                      issuedAt: new Date().toISOString(),
                    }),
                    grants: [
                      ...(options.authorization?.grants ?? []),
                      {
                        capabilityId: approvedCapabilityId,
                        tool,
                        arguments: { type: "object", const: args },
                      },
                    ],
                  },
                }
              : options,
          ),
        authorizeTool: async (tool, args) => {
          const decision = evaluateToolPermission({
            tool,
            arguments: args,
            capabilities: effectivePermissions(options),
            hostPolicy: options.toolPolicies?.get(tool),
            authorization: options.authorization,
          });
          await options.onPermissionDecision?.(decision, args);
          return decision;
        },
        callWorkflow: (name, childInput, callerNodeId) =>
          invokeWorkflow(
            name,
            childInput,
            callerNodeId,
            workflow,
            workflowContext!,
            options,
            registry,
            modelCatalog,
          ),
      },
    });
  return failureEnvelope(
    "CONFIGURATION_ERROR",
    `No executor registered for node type '${node.type}'`,
  );
}

function createResourceReader(
  workflow: WorkflowDocument,
  context: WorkflowContext,
  options: RunWorkflowOptions,
  registry: NodeRegistry,
  models: AiModelCatalog,
  toolsets: ToolsetCatalog,
): NonNullable<NodeInputContext["readResource"]> {
  return (id) =>
    readCachedResource(context, id, async () => {
      if (!workflow.resources || !Object.hasOwn(workflow.resources, id))
        throw new Error(`Unknown workflow resource '${id}'`);
      const node = { ...workflow.resources[id]!, id };
      const { input } = await resolveNodeInput(node.input, {
        flow: { input: context.input },
        nodes: {},
        previous: null,
        readState: () => {
          throw new Error("Resources cannot read workflow state");
        },
      });
      const envelope = await executeNode(
        node,
        input,
        models,
        toolsets,
        workflow,
        options,
        registry,
        context,
      );
      if (envelope.status === "success" && typeof envelope.output === "string")
        return envelope.output;
      if (envelope.status === "failure")
        throw new FaimulusError(
          envelope.error.code ?? "WORKFLOW_RESOURCE_READ_FAILED",
          envelope.error.message,
          envelope.error.category ?? "unprocessable",
          { details: { resourceId: id } },
        );
      throw new Error(`Workflow resource '${id}' did not return text`);
    });
}

/** Builds the terminal workflow result and its execution metadata. */
export function buildResult(
  status: "success" | "failure" | "suspended",
  finalNodeId: string,
  finalEnvelope: NodeExecutionEnvelope,
  nodes: Record<string, NodeExecutionEnvelope>,
  startedAtMs: number,
  validationWarnings: ReturnType<typeof validateWorkflow>,
  context?: WorkflowContext,
): WorkflowRunResult {
  // History is the authoritative usage ledger for sequential/nested execution.
  // Include the final envelope separately when failure or suspension prevented
  // it from being appended to history.
  const usageEnvelopes = context?.history.map(({ envelope }) => envelope) ?? [];
  if (!usageEnvelopes.includes(finalEnvelope))
    usageEnvelopes.push(finalEnvelope);
  const costs = usageEnvelopes
    .map(({ metadata }) => metadata?.creditsUsed)
    .filter((value): value is number => typeof value === "number");
  return {
    status,
    finalNodeId,
    finalEnvelope,
    nodes,
    context,
    metadata: {
      durationMs: Date.now() - startedAtMs,
      creditsUsed:
        costs.length > 0
          ? costs.reduce((total, cost) => total + cost, 0)
          : undefined,
      validationWarnings:
        validationWarnings.length > 0 ? validationWarnings : undefined,
    },
  };
}

/** Invokes a tool selected by an agent while preserving workflow context. */
export async function callContextTool(
  name: string,
  args: Record<string, unknown>,
  workflow: WorkflowDocument,
  catalog: ToolsetCatalog,
  callWorkflow?: (
    name: string,
    input: Record<string, unknown>,
  ) => Promise<NodeExecutionEnvelope>,
  options?: RunWorkflowOptions,
): Promise<unknown> {
  // Recheck the allowlist at invocation time; tool discovery is not an
  // authorization boundary and callers may supply a tool name directly.
  const evaluate = () =>
    evaluateToolPermission({
      tool: name,
      arguments: args,
      capabilities: effectivePermissions(options),
      hostPolicy: options?.toolPolicies?.get(name),
      authorization: options?.authorization,
    });
  let decision = evaluate();
  await options?.onPermissionDecision?.(decision, args);
  // Publishing the audit event can yield to a concurrent approval change.
  if (decision.action === "allow" && options?.filterPermissions)
    decision = evaluate();
  if (decision.action === "deny")
    throw new ToolsetInvocationError(
      decision.reason,
      decision.reason === "TOOL_NOT_DECLARED"
        ? "Tool call is invalid or not allowed"
        : `Tool '${name}' is denied by policy`,
    );
  if (decision.action === "ask")
    throw new ToolsetInvocationError(
      "CONSENT_REQUIRED",
      `Tool '${name}' requires consent`,
      decision,
    );
  const slash = name.indexOf("/");
  if (slash < 1) throw new Error(`Tool '${name}' is not namespaced`);
  if (name.slice(0, slash) === "workflow") {
    // Workflow calls use a dedicated path because suspension and structured
    // failures must cross the tool API without being flattened into Error.
    if (!callWorkflow) throw new Error("Workflow tool runtime is unavailable");
    const result = await callWorkflow(name.slice(slash + 1), args);
    if (result.status === "suspended") throw new ToolsetSuspensionError(result);
    if (result.status === "failure")
      throw new ToolsetInvocationError(
        result.error.code ?? "NESTED_WORKFLOW_FAILED",
        result.error.message,
        result.error.details,
      );
    return result.output;
  }
  return catalog.get(name.slice(0, slash)).callTool({
    name: name.slice(slash + 1),
    arguments: args,
    signal: options?.signal,
  });
}

/** Invokes a catalog workflow as a tool within the current execution. */
export async function invokeWorkflow(
  name: string,
  input: Record<string, unknown>,
  callerNodeId: string,
  callerWorkflow: WorkflowDocument,
  callerContext: WorkflowContext,
  options: RunWorkflowOptions,
  registry: NodeRegistry,
  models: AiModelCatalog,
): Promise<NodeExecutionEnvelope> {
  // The limit protects against direct recursion as well as longer catalog
  // cycles such as A -> B -> A.
  const depth = options.nestingDepth ?? 0;
  if (depth >= 32)
    return failureEnvelope(
      "WORKFLOW_NESTING_LIMIT_EXCEEDED",
      "Workflow nesting exceeds the maximum depth of 32",
      { workflow: name, depth },
    );
  const workflows = options.workflowCatalog ?? new WorkflowCatalog();
  let entry;
  try {
    entry = workflows.get(name);
  } catch (error) {
    return failureEnvelope(
      "WORKFLOW_NOT_FOUND",
      error instanceof Error ? error.message : String(error),
      { workflow: name },
    );
  }
  const inputValidation = validateJsonSchema(entry.inputSchema, input);
  if (!inputValidation.valid)
    return failureEnvelope(
      "WORKFLOW_INPUT_VALIDATION_FAILED",
      `Input validation failed for workflow '${name}'`,
      inputValidation.details,
    );
  const parents = [
    ...(options.checkpointParents ?? []),
    {
      workflowName: name,
      workflow: callerWorkflow,
      context: callerContext,
      state: snapshotWorkflowState(callerContext),
      resourceValues: snapshotResourceCache(callerContext),
      nodeId: callerNodeId,
      permissions: [...(options.permissions ?? [])],
      authorization: options.authorization,
    },
  ];
  const delegatedIds = new Set(
    (options.permissions ?? [])
      .filter(({ tool }) => tool === `workflow/${name}`)
      .flatMap(({ delegations }) => delegations ?? [])
      .filter(({ workflow }) => workflow === name)
      .flatMap(({ capabilities }) => capabilities),
  );
  const childRequestedIds = new Set(entry.authorization?.grants ?? []);
  const childAuthorization = options.authorization
    ? {
        ...options.authorization,
        trigger: "workflow" as const,
        grants: options.authorization.grants.filter(
          ({ capabilityId }) =>
            delegatedIds.has(capabilityId) &&
            childRequestedIds.has(capabilityId),
        ),
      }
    : undefined;
  // A child receives the same runtime services but starts with fresh context.
  // Lifecycle hooks are root-run concerns and would otherwise report child node
  // IDs as if they belonged to the caller.
  const result = await runBuiltInWorkflow(entry.workflow, input, {
    ...options,
    permissions: entry.permissions,
    authorization: childAuthorization,
    context: undefined,
    resumeFrom: undefined,
    checkpointParents: parents,
    nestingDepth: depth + 1,
    nodeRegistry: registry,
    modelCatalog: models,
    onNodeStart: undefined,
    onNodeEnd: undefined,
    beforeNode: undefined,
  });
  if (result.status === "suspended") return result.finalEnvelope;
  if (result.status === "failure")
    return failureEnvelope(
      "NESTED_WORKFLOW_FAILED",
      `Workflow '${name}' failed: ${result.finalEnvelope.status === "failure" ? result.finalEnvelope.error.message : "unknown failure"}`,
      {
        workflow: name,
        finalNodeId: result.finalNodeId,
        error:
          result.finalEnvelope.status === "failure"
            ? result.finalEnvelope.error
            : undefined,
      },
    );
  const output = result.finalEnvelope.output;
  if (entry.outputSchema !== undefined) {
    const outputValidation = validateJsonSchema(entry.outputSchema, output);
    if (!outputValidation.valid)
      return failureEnvelope(
        "WORKFLOW_OUTPUT_VALIDATION_FAILED",
        `Output validation failed for workflow '${name}'`,
        outputValidation.details,
      );
  }
  return {
    status: "success",
    output,
    metadata: {
      durationMs: result.metadata.durationMs,
      creditsUsed: result.metadata.creditsUsed,
      workflow: name,
      finalNodeId: result.finalNodeId,
    },
  };
}

/** Runs the explicit agent loop until it finishes, fails, or suspends. */
export async function runExplicitAgentWorkflow(
  workflow: WorkflowDocument,
  flowInput: unknown,
  options: RunWorkflowOptions,
  registry: NodeRegistry,
  models: AiModelCatalog,
  mcp: ToolsetCatalog,
  warnings: ReturnType<typeof validateWorkflow>,
  context: WorkflowContext,
  startNodeId = workflow.start,
  previous: NodeInputContext["previous"] = null,
): Promise<WorkflowRunResult> {
  // Sequential-mode nodes form an explicit routed chain. Unlike the general
  // graph scheduler, exactly one matching outgoing edge advances execution.
  const started = Date.now();
  const byId = new Map(workflow.nodes.map((node) => [node.id, node]));
  let current = startNodeId;
  const readResource = createResourceReader(
    workflow,
    context,
    options,
    registry,
    models,
    mcp,
  );
  const envelopes: Record<string, NodeExecutionEnvelope> = {};
  while (true) {
    const node = byId.get(current)!;
    await options.beforeNode?.(node.id);
    await options.onNodeStart?.(node.id);
    let input: Record<string, unknown>;
    try {
      ({ input } = await resolveNodeInput(node.input, {
        flow: { input: flowInput },
        nodes: context.nodes,
        previous,
        readResource,
        context,
        readState: (field, name) =>
          readWorkflowState(context, node.id, field, name),
      }));
    } catch (error) {
      const env = failureEnvelopeFromError(
        error,
        "EXPRESSION_EVALUATION_FAILED",
        "Node input could not be evaluated.",
      );
      return buildResult(
        "failure",
        node.id,
        env,
        envelopes,
        started,
        warnings,
        context,
      );
    }
    const executed = await executeNode(
      node,
      input,
      models,
      mcp,
      workflow,
      options,
      registry,
      context,
    );
    const envelope = completeNodeOutput(context, node, executed);
    envelopes[node.id] = envelope;
    context.history.push({
      sequence: context.history.length,
      nodeId: node.id,
      envelope,
    });
    await options.onNodeEnd?.(node.id, envelope);
    if (envelope.status !== "success")
      return buildResult(
        envelope.status,
        node.id,
        envelope,
        envelopes,
        started,
        warnings,
        context,
      );
    context.nodes[node.id] = {
      output: envelope.output,
      metadata: envelope.metadata,
    };
    previous = { output: envelope.output };
    const route = envelope.route ?? "default";
    const next = workflow.connections.find(
      (edge) => edge.from === node.id && (edge.route ?? "default") === route,
    );
    if (!next)
      // A successful node with no matching route is a valid terminal node.
      return buildResult(
        "success",
        node.id,
        envelope,
        envelopes,
        started,
        warnings,
        context,
      );
    current = next.to;
  }
}

/**
 * Validates and executes a workflow document.
 *
 * Acyclic graphs use dependency-aware concurrent scheduling. Controlled cycles
 * use explicit routed traversal instead. The promise
 * resolves for business failures and suspensions; those outcomes are represented
 * by `WorkflowRunResult.status`, while invalid configuration may throw.
 */
export async function runBuiltInWorkflow(
  workflow: WorkflowDocument,
  flowInput: unknown,
  options: RunWorkflowOptions = {},
): Promise<WorkflowRunResult> {
  const workflowStartedAtMs = Date.now();
  const nodeRegistry = options.nodeRegistry ?? createBuiltInNodeRegistry();
  const validationWarnings = validateWorkflow(workflow, nodeRegistry);
  const modelCatalog = options.modelCatalog ?? new AiModelCatalog();
  const baseToolsetCatalog = options.toolsetCatalog ?? new ToolsetCatalog();
  if (baseToolsetCatalog.has("workflow"))
    throw new Error("Toolset name 'workflow' is reserved");
  const workflowCatalog = options.workflowCatalog ?? new WorkflowCatalog();
  const toolsetCatalog = new ToolsetCatalog(baseToolsetCatalog.entries());
  // Keep the caller's catalog immutable. The effective catalog adds a reserved
  // virtual toolset used only during this run.
  toolsetCatalog.register("workflow", new WorkflowToolset(workflowCatalog));
  options = { ...options, workflowCatalog, toolsetCatalog: baseToolsetCatalog };
  const workflowContext =
    options.context ??
    (await createWorkflowContext(workflow, flowInput, toolsetCatalog, options));
  if (!options.resumeFrom) {
    initializeWorkflowState(workflow, workflowContext);
    initializeResourceCache(workflowContext);
  }
  for (const node of workflow.nodes) {
    // Validate every node and its external dependencies before executing any
    // node, preventing partially completed runs caused by static configuration.
    const definition = nodeRegistry.get(node.type);
    definition.schema.parse(node);
    definition.preflight?.(node, {
      modelCatalog,
      toolsetCatalog,
      workflowCatalog,
    });
  }
  for (const capability of effectivePermissions(options))
    toolsetCatalog.get(capability.tool.slice(0, capability.tool.indexOf("/")));

  if (requiresRoutedTraversal(workflow)) {
    // Controlled loops revisit nodes and therefore need routed traversal.
    return runExplicitAgentWorkflow(
      workflow,
      flowInput,
      options,
      nodeRegistry,
      modelCatalog,
      toolsetCatalog,
      validationWarnings,
      workflowContext,
    );
  }

  const incoming = new Map<string, WorkflowConnection[]>();
  const readResource = createResourceReader(
    workflow,
    workflowContext,
    options,
    nodeRegistry,
    modelCatalog,
    toolsetCatalog,
  );
  const outgoing = new Map<string, WorkflowConnection[]>();
  for (const connection of workflow.connections) {
    incoming.set(connection.to, [
      ...(incoming.get(connection.to) ?? []),
      connection,
    ]);
    outgoing.set(connection.from, [
      ...(outgoing.get(connection.from) ?? []),
      connection,
    ]);
  }

  // Node state tracks execution eligibility and outcome. Edge state is separate
  // because a successful node activates only the edge matching its chosen route.
  type NodeState =
    "pending" | "running" | "success" | "failure" | "suspended" | "inactive";
  type EdgeState = "active" | "inactive";
  const states = new Map(
    workflow.nodes.map((node) => [node.id, "pending" as NodeState]),
  );
  const edgeStates = new Map<WorkflowConnection, EdgeState>();
  const envelopes: Record<string, NodeExecutionEnvelope> = {};
  const completedNodes: NodeInputContext["nodes"] = {};
  let failureSeen = false;
  let suspensionSeen = false;

  if (options.resumeFrom) {
    // Reconstruct both node and edge state. Merely marking nodes successful is
    // insufficient because readiness depends on the route each node selected.
    for (const [nodeId, envelope] of Object.entries(options.resumeFrom.nodes)) {
      if (envelope.status !== "success") continue;
      envelopes[nodeId] = envelope;
      states.set(nodeId, "success");
      completedNodes[nodeId] = {
        output: envelope.output,
        metadata: envelope.metadata,
      };
    }
    envelopes[options.resumeFrom.nodeId] = options.resumeFrom.envelope;
    states.set(options.resumeFrom.nodeId, "success");
    completedNodes[options.resumeFrom.nodeId] = {
      output: options.resumeFrom.envelope.output,
      metadata: options.resumeFrom.envelope.metadata,
    };
    for (const [nodeId, envelope] of Object.entries(envelopes)) {
      if (envelope.status !== "success") continue;
      const route = envelope.route ?? "default";
      for (const edge of outgoing.get(nodeId) ?? [])
        edgeStates.set(
          edge,
          (edge.route ?? "default") === route ? "active" : "inactive",
        );
    }
  }

  const resolveInactiveNodes = (): void => {
    // Inactivity propagates transitively: when every incoming route is known
    // inactive, the node cannot run and none of its outgoing edges can activate.
    let changed = true;
    while (changed) {
      changed = false;
      for (const node of workflow.nodes) {
        if (node.id === workflow.start || states.get(node.id) !== "pending")
          continue;
        const edges = incoming.get(node.id) ?? [];
        if (
          edges.length > 0 &&
          edges.every((edge) => edgeStates.has(edge)) &&
          edges.every((edge) => edgeStates.get(edge) === "inactive")
        ) {
          states.set(node.id, "inactive");
          for (const edge of outgoing.get(node.id) ?? [])
            edgeStates.set(edge, "inactive");
          changed = true;
        }
      }
    }
  };

  const readyNodes = (): WorkflowNode[] =>
    workflow.nodes.filter((node) => {
      if (states.get(node.id) !== "pending") return false;
      if (node.id === workflow.start) return true;
      const edges = incoming.get(node.id) ?? [];
      return (
        // Wait until every predecessor has resolved its route. At joins this
        // prevents a fast branch from starting the node before slower branches
        // have either activated or deactivated their incoming edges.
        edges.length > 0 &&
        edges.every((edge) => edgeStates.has(edge)) &&
        edges.some((edge) => edgeStates.get(edge) === "active")
      );
    });

  const runNode = async (node: WorkflowNode): Promise<void> => {
    states.set(node.id, "running");
    await options.beforeNode?.(node.id);
    await options.onNodeStart?.(node.id);
    let evaluatedInput: Record<string, unknown>;
    try {
      const activeIncoming = (incoming.get(node.id) ?? []).filter(
        (edge) => edgeStates.get(edge) === "active",
      );
      const previousNode =
        // `$previous` is intentionally defined only for a single active parent;
        // joins must address predecessor outputs explicitly by node ID.
        activeIncoming.length === 1
          ? completedNodes[activeIncoming[0].from]
          : undefined;
      ({ input: evaluatedInput } = await resolveNodeInput(node.input, {
        flow: { input: flowInput },
        nodes: completedNodes,
        previous: previousNode ? { output: previousNode.output } : null,
        readResource,
        context: workflowContext,
        readState: (field, name) =>
          readWorkflowState(workflowContext, node.id, field, name),
      }));
    } catch (error) {
      const envelope = failureEnvelopeFromError(
        error,
        "EXPRESSION_EVALUATION_FAILED",
        "Node input could not be evaluated.",
      );
      envelopes[node.id] = envelope;
      states.set(node.id, "failure");
      failureSeen = true;
      for (const edge of outgoing.get(node.id) ?? [])
        edgeStates.set(edge, "inactive");
      await options.onNodeEnd?.(node.id, envelope);
      return;
    }

    if (node.inputSchema) {
      // Validate after expressions are resolved so the schema sees the exact
      // value that will be passed to the executor.
      const validation = validateJsonSchema(node.inputSchema, evaluatedInput);
      if (!validation.valid) {
        const envelope = failureEnvelope(
          "INPUT_VALIDATION_FAILED",
          `Input validation failed for node '${node.id}'`,
          validation.details,
        );
        envelopes[node.id] = envelope;
        states.set(node.id, "failure");
        failureSeen = true;
        for (const edge of outgoing.get(node.id) ?? [])
          edgeStates.set(edge, "inactive");
        await options.onNodeEnd?.(node.id, envelope);
        return;
      }
    }

    const executed = await executeNode(
      node,
      evaluatedInput,
      modelCatalog,
      toolsetCatalog,
      workflow,
      options,
      nodeRegistry,
      workflowContext,
    );
    const envelope = completeNodeOutput(workflowContext, node, executed, true);

    envelopes[node.id] = envelope;
    await options.onNodeEnd?.(node.id, envelope);

    if (envelope.status === "failure") {
      // A failed or suspended node cannot activate downstream routes. Already
      // running siblings are allowed to settle, but no new work is scheduled.
      states.set(node.id, "failure");
      failureSeen = true;
      for (const edge of outgoing.get(node.id) ?? [])
        edgeStates.set(edge, "inactive");
      return;
    }
    if (envelope.status === "suspended") {
      states.set(node.id, "suspended");
      suspensionSeen = true;
      for (const edge of outgoing.get(node.id) ?? [])
        edgeStates.set(edge, "inactive");
      return;
    }

    states.set(node.id, "success");
    completedNodes[node.id] = {
      output: envelope.output,
      metadata: envelope.metadata,
    };
    workflowContext.nodes[node.id] = completedNodes[node.id];
    workflowContext.history.push({
      sequence: workflowContext.history.length,
      nodeId: node.id,
      envelope,
    });
    const selectedRoute = envelope.route ?? "default";
    for (const edge of outgoing.get(node.id) ?? []) {
      edgeStates.set(
        edge,
        (edge.route ?? "default") === selectedRoute ? "active" : "inactive",
      );
    }
  };

  const running = new Map<string, Promise<void>>();
  while (true) {
    resolveInactiveNodes();
    if (!failureSeen && !suspensionSeen) {
      const ready = readyNodes();
      const parallel = ready.filter(
        (node) => nodeRegistry.get(node.type).executionMode !== "sequential",
      );
      // Sequential nodes can checkpoint shared context. Drain parallel work
      // first and run one such node at a time so snapshots lose no completions.
      const scheduled = options.sequential
        ? ready.slice(0, 1)
        : parallel.length > 0
          ? parallel
          : running.size === 0
            ? ready.slice(0, 1)
            : [];
      for (const node of scheduled) {
        running.set(node.id, runNode(node));
        if (options.sequential) break;
      }
    }
    if (running.size === 0) break;
    const completedId = await Promise.race(
      // Remove tasks as they settle, then recompute readiness. This permits
      // independent branches to run concurrently without waiting for a batch.
      [...running].map(([nodeId, execution]) => execution.then(() => nodeId)),
    );
    running.delete(completedId);
  }

  resolveInactiveNodes();
  if (failureSeen) {
    const failedNode = workflow.nodes.find(
      (node) => states.get(node.id) === "failure",
    )!;
    return buildResult(
      "failure",
      failedNode.id,
      envelopes[failedNode.id],
      envelopes,
      workflowStartedAtMs,
      validationWarnings,
      workflowContext,
    );
  }
  if (suspensionSeen) {
    const suspendedNode = workflow.nodes.find(
      (node) => states.get(node.id) === "suspended",
    )!;
    return buildResult(
      "suspended",
      suspendedNode.id,
      envelopes[suspendedNode.id],
      envelopes,
      workflowStartedAtMs,
      validationWarnings,
      workflowContext,
    );
  }

  const successful = workflow.nodes.filter(
    (node) => states.get(node.id) === "success",
  );
  const terminal = successful.filter((node) =>
    (outgoing.get(node.id) ?? []).every(
      (edge) => edgeStates.get(edge) !== "active",
    ),
  );
  // Document order is the stable tie-breaker when multiple successful branches
  // terminate independently.
  const finalNode = terminal.at(-1) ?? successful.at(-1);
  if (!finalNode) throw new Error("Workflow did not execute any nodes");
  return buildResult(
    "success",
    finalNode.id,
    envelopes[finalNode.id],
    envelopes,
    workflowStartedAtMs,
    validationWarnings,
    workflowContext,
  );
}
