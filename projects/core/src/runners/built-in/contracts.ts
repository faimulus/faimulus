import type { NodeInputContext } from "../../workflow/transforms";
import type { AiModelCatalog } from "../../ai/catalog";
import type { NodeRegistry } from "../../nodes/registry";
import type {
  HttpRequestPolicy,
  HttpTransport,
  SecretResolver,
} from "../../nodes/http-request";
import type { ToolsetCatalog } from "../../toolsets/catalog";
import type {
  InteractionRequest,
  NodeExecutionEnvelope,
  WorkflowContext,
  WorkflowDocument,
  WorkflowNode,
} from "../../workflow/contracts";
import type {
  LaunchAuthorization,
  PermissionDecision,
  ToolPolicy,
  WorkflowCapability,
} from "../../permissions/contracts";
import type { WorkflowCatalog } from "../../workflow/catalog";
import type { MemoryCatalog } from "../../memory/catalog";
import type {
  ExternalExecutionBroker,
  RemoteExecutionConfiguration,
} from "../external";

/** The immediate disposition of an interaction question or approval request. */
export type InteractionCallbackResult =
  { status: "answered"; answer: unknown } | { status: "deferred" };

/** Resolves an interaction-input request now or asks the runtime to suspend it. */
export type InteractionCallback = (
  request: InteractionRequest,
  context: Readonly<WorkflowContext>,
) => Promise<InteractionCallbackResult>;

/** Serializable state needed to continue a workflow after an interaction. */
export interface WorkflowCheckpoint {
  workflow: WorkflowDocument;
  context: WorkflowContext;
  state?: Record<string, unknown>;
  resourceValues?: Record<string, string>;
  nodeId: string;
  request: InteractionRequest;
  pendingToolCall?: {
    tool: string;
    arguments: Record<string, unknown>;
    callId?: string;
  };
  /** Call stack used when suspension occurred inside child workflows. */
  parents?: WorkflowParentFrame[];
  permissions?: WorkflowCapability[];
  authorization?: LaunchAuthorization;
  sessionId?: string;
}

/** A suspended nested workflow's caller state. Frames are ordered root-first. */
export interface WorkflowParentFrame {
  workflowName: string;
  workflow: WorkflowDocument;
  context: WorkflowContext;
  state?: Record<string, unknown>;
  resourceValues?: Record<string, string>;
  nodeId: string;
  permissions?: WorkflowCapability[];
  authorization?: LaunchAuthorization;
}

/** Durable storage contract for one-shot workflow continuations. */
export interface WorkflowCheckpointStore {
  createWorkflow(checkpoint: WorkflowCheckpoint): Promise<string>;
  getWorkflow(id: string): Promise<WorkflowCheckpoint | undefined>;
  consumeWorkflow(id: string): Promise<WorkflowCheckpoint | undefined>;
}

/** Runtime services, scheduling controls, and continuation state for a run. */
export interface RunWorkflowOptions {
  externalExecutionBroker?: ExternalExecutionBroker;
  remoteConfiguration?: RemoteExecutionConfiguration;
  trace?: boolean;
  modelCatalog?: AiModelCatalog;
  toolsetCatalog?: ToolsetCatalog;
  workflowCatalog?: WorkflowCatalog;
  onNodeStart?: (nodeId: string) => unknown | Promise<unknown>;
  onNodeEnd?: (
    nodeId: string,
    envelope: NodeExecutionEnvelope,
  ) => unknown | Promise<unknown>;
  beforeNode?: (nodeId: string) => unknown | Promise<unknown>;
  sequential?: boolean;
  signal?: AbortSignal;
  secretResolver?: SecretResolver;
  httpPolicy?: HttpRequestPolicy;
  httpTransport?: HttpTransport;
  nodeRegistry?: NodeRegistry;
  workflowCheckpointStore?: WorkflowCheckpointStore;
  memoryCatalog?: MemoryCatalog;
  /** Groups separate workflow calls into the same session memory. */
  sessionId?: string;
  interactionCallback?: InteractionCallback;
  /** Settings stamped onto interaction requests created by this run. */
  interactionRequest?: Pick<InteractionRequest, "private" | "broadcasted">;
  context?: WorkflowContext;
  resumeFrom?: {
    nodeId: string;
    envelope: Extract<NodeExecutionEnvelope, { status: "success" }>;
    nodes: Record<string, NodeExecutionEnvelope>;
  };
  checkpointParents?: WorkflowParentFrame[];
  nestingDepth?: number;
  permissions?: readonly WorkflowCapability[];
  filterPermissions?: (
    permissions: readonly WorkflowCapability[],
  ) => readonly WorkflowCapability[];
  /** Rechecks host-managed consent rules for a selected capability. */
  channelAllows?: (tool: string, capability: WorkflowCapability) => boolean;
  toolPolicies?: ReadonlyMap<string, ToolPolicy>;
  authorization?: LaunchAuthorization;
  consentAvailable?: boolean;
  onPermissionDecision?: (
    decision: PermissionDecision,
    argumentsValue: Record<string, unknown>,
  ) => unknown | Promise<unknown>;
}

export interface WorkflowNodeRunner {
  execute(
    node: WorkflowNode,
    input: Record<string, unknown>,
  ): Promise<NodeExecutionEnvelope>;
  readResource: NonNullable<NodeInputContext["readResource"]>;
}
