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
  WorkflowDocument,
  WorkflowNode,
  WorkflowRunResult,
  WorkflowContext,
} from "../../workflow/contracts";
import type { RunWorkflowOptions, WorkflowNodeRunner } from "./contracts";
import { requiresRoutedTraversal } from "./execution-mode";
import { initializeWorkflowState, snapshotWorkflowState } from "./state";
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
import { FaimulusError } from "../../errors";
import { failureEnvelope, validateJsonSchema } from "./execution-result";
import { runRoutedWorkflow } from "./routed-workflow";
import { runScheduledWorkflow } from "./scheduled-workflow";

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
              ((options.toolPolicies?.get(name)?.action ?? "ask") === "ask" &&
                !(
                  options.authorization?.trigger === "channel" &&
                  !options.authorization.requireGrants &&
                  options.channelAllows?.(name, declared) &&
                  !capabilities.some(
                    (item) =>
                      item.consent === "always-ask" &&
                      matchesTool(item.tool, name),
                  )
                )),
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
            channelAllows: options.channelAllows,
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

/** Binds execution and resource reads to the same workflow context and catalogs. */
export function createWorkflowNodeRunner(
  workflow: WorkflowDocument,
  context: WorkflowContext,
  options: RunWorkflowOptions,
  registry: NodeRegistry,
  models: AiModelCatalog,
  toolsets: ToolsetCatalog,
): WorkflowNodeRunner {
  return {
    execute: (node, input) =>
      executeNode(
        node,
        input,
        models,
        toolsets,
        workflow,
        options,
        registry,
        context,
      ),
    readResource: createResourceReader(
      workflow,
      context,
      options,
      registry,
      models,
      toolsets,
    ),
  };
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
      channelAllows: options?.channelAllows,
    });
  let decision = evaluate();
  await options?.onPermissionDecision?.(decision, args);
  // Publishing the audit event can yield to a concurrent approval change.
  if (
    decision.action === "allow" &&
    (options?.filterPermissions || options?.channelAllows)
  )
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

  const nodeRunner = createWorkflowNodeRunner(
    workflow,
    workflowContext,
    options,
    nodeRegistry,
    modelCatalog,
    toolsetCatalog,
  );
  if (requiresRoutedTraversal(workflow))
    return runRoutedWorkflow(
      workflow,
      flowInput,
      options,
      nodeRunner,
      validationWarnings,
      workflowContext,
    );

  return runScheduledWorkflow(
    workflow,
    flowInput,
    options,
    nodeRegistry,
    nodeRunner,
    validationWarnings,
    workflowContext,
    workflowStartedAtMs,
  );
}
