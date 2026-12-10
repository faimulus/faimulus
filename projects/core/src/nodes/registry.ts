import type { ZodType } from "zod";
import type {
  NodeExecutionEnvelope,
  WorkflowDocument,
  WorkflowContext,
  WorkflowNode,
  WorkflowValidationWarning,
} from "../workflow/contracts";
import type { AiModelCatalog } from "../ai/catalog";
import type { ToolsetCatalog } from "../toolsets/catalog";
import type { WorkflowCatalog } from "../workflow/catalog";
import type { InteractionCallback } from "../runners/built-in";
import type { PermissionDecision } from "../permissions/contracts";

/** Minimal node identity accepted by a registry definition. */
export type RegistryNode = { id: string; type: string };

/** Values and runtime services available while a node executor is running. */
export interface NodeExecutionContext {
  input: Record<string, unknown>;
  context: WorkflowContext;
  executeBuiltIn: (
    node: WorkflowNode,
    input: Record<string, unknown>,
  ) => Promise<NodeExecutionEnvelope>;
  runtime?: NodeRuntimeServices;
}

/** Safe workflow-relative file access supplied to node loading hooks. */
export interface NodeLoadContext {
  flowPath: string;
  readText(relativePath: string): Promise<{ content: string; path: string }>;
}

/** External catalogs available for dependency checks before execution starts. */
export interface NodePreflightContext {
  modelCatalog: AiModelCatalog;
  toolsetCatalog: ToolsetCatalog;
  workflowCatalog: WorkflowCatalog;
}

/** Graph facts needed by node-specific structural validation. */
export interface NodeGraphValidationContext {
  incomingCount: number;
}

/** Optional runner integrations consumed by built-in and custom node executors. */
export interface NodeRuntimeOptions {
  signal?: AbortSignal;
  secretResolver?: unknown;
  httpPolicy?: unknown;
  httpTransport?: unknown;
  memoryCatalog?: import("../memory/catalog").MemoryCatalog;
  sessionId?: string;
  workflowCheckpointStore?: {
    createWorkflow(checkpoint: unknown): Promise<string>;
  };
  interactionCallback?: InteractionCallback;
  interactionRequest?: Pick<
    import("../workflow/contracts").InteractionRequest,
    "private" | "broadcasted"
  >;
  checkpointParents?: import("../runners/built-in").WorkflowParentFrame[];
  consentAvailable?: boolean;
  permissions?: readonly import("../permissions/contracts").WorkflowCapability[];
  authorization?: import("../permissions/contracts").LaunchAuthorization;
  toolPolicies?: ReadonlyMap<
    string,
    import("../permissions/contracts").ToolPolicy
  >;
}

/** Shared workflow-level operations exposed to a node during execution. */
export interface NodeRuntimeServices extends NodePreflightContext {
  workflow: WorkflowDocument;
  options: NodeRuntimeOptions;
  failure(
    code: string,
    message: string,
    details?: unknown,
  ): NodeExecutionEnvelope;
  callTool(
    tool: string,
    args: Record<string, unknown>,
    approvedCapabilityId?: string,
  ): Promise<unknown>;
  visibleTools?(tools: WorkflowContext["tools"]): WorkflowContext["tools"];
  authorizeTool(
    tool: string,
    args: Record<string, unknown>,
  ): Promise<PermissionDecision>;
  callWorkflow(
    name: string,
    input: Record<string, unknown>,
    callerNodeId: string,
  ): Promise<NodeExecutionEnvelope>;
}

/**
 * Complete lifecycle contract for one node type. Hooks let the loader,
 * validator, scheduler, and runner delegate concrete behavior to the module
 * that owns the node.
 */
export interface NodeTypeDefinition<TNode extends RegistryNode = RegistryNode> {
  type: string;
  schema: ZodType<TNode>;
  validate?: (node: TNode) => string[];
  validateGraph?: (
    node: TNode,
    context: NodeGraphValidationContext,
  ) => string[];
  warnings?: (node: TNode) => WorkflowValidationWarning[];
  load?: (node: TNode, context: NodeLoadContext) => Promise<TNode>;
  preflight?: (node: TNode, context?: NodePreflightContext) => void;
  /** Sequential nodes run alone after active graph branches finish. */
  executionMode?: "parallel" | "sequential";
  cycle?: "none" | "participant" | "controller";
  execute?: (
    node: TNode,
    context: NodeExecutionContext,
  ) => Promise<NodeExecutionEnvelope>;
}

/** Mutable collection of uniquely named node type definitions. */
export class NodeRegistry {
  private readonly definitions = new Map<string, NodeTypeDefinition>();

  constructor(definitions: Iterable<NodeTypeDefinition> = []) {
    for (const definition of definitions) this.register(definition);
  }

  /** Registers an entry with the node registry. */
  register(definition: NodeTypeDefinition): this {
    if (this.definitions.has(definition.type))
      throw new Error(`Node type '${definition.type}' is already registered`);
    this.definitions.set(definition.type, definition);
    return this;
  }

  /** Returns the requested entry from the node registry. */
  get(type: string): NodeTypeDefinition {
    const definition = this.definitions.get(type);
    if (!definition) throw new Error(`Unknown node type '${type}'`);
    return definition;
  }

  /** Performs the values operation for the node registry. */
  values(): NodeTypeDefinition[] {
    return [...this.definitions.values()];
  }
}
