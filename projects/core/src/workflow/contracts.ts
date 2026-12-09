/** One statically assigned or dynamically evaluated node input field. */
type InputSources = {
  expr: string;
  value: unknown;
  fromState: string;
  fromInput: string | true;
  fromPrevious: string | true;
  fromResource: string;
};

export type NodeInputField = {
  [Source in keyof InputSources]: Pick<InputSources, Source> &
    Partial<Record<Exclude<keyof InputSources, Source>, never>>;
}[keyof InputSources];

export interface WorkflowResource {
  type: "memory-file-read";
  input: Record<
    string,
    Extract<NodeInputField, { value: unknown } | { fromInput: string | true }>
  >;
}

/** Name-keyed inputs resolved immediately before a node executes. */
export type NodeInput = Record<string, NodeInputField>;

/** Schema and optional starting value for one run-scoped state field. */
export interface WorkflowStateField {
  schema: boolean | Record<string, unknown>;
  initial?: unknown;
}

/** Generic node retry limits and fixed backoff. */
export interface RetryPolicy {
  maxAttempts?: number;
  backoffMs?: number;
}

/** Directed graph edge, optionally restricted to a source route. */
export interface WorkflowConnection {
  from: string;
  to: string;
  route?: string;
}

/** Manifest metadata that exposes a workflow as a composable tool. */
export interface WorkflowToolManifest {
  name: string;
  description: string;
  inputSchema: unknown;
  outputSchema?: unknown;
  authorization?: { grants: string[] };
}

/** Tool metadata available to expressions and agent models. */
export interface WorkflowToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: unknown;
  requiresApproval?: boolean;
  capabilityId?: string;
}

/** One completed node envelope in execution order. */
export interface WorkflowHistoryEntry {
  sequence: number;
  nodeId: string;
  envelope: NodeExecutionEnvelope;
}

/** Serializable state accumulated while a workflow executes. */
export interface WorkflowContext {
  input: unknown;
  store: Record<string, unknown>;
  tools: WorkflowToolDescriptor[];
  nodes: Record<string, { output: unknown; metadata?: NodeExecutionMetadata }>;
  history: WorkflowHistoryEntry[];
  loops: Record<string, number>;
}

/** One question or approval that can suspend a workflow. */
export interface InteractionQuestion {
  id: string;
  nodeId: string;
  kind: "question" | "approval";
  prompt: string;
  choices?: string[];
  metadata?: Record<string, unknown>;
  toolCall?: {
    tool: string;
    arguments: Record<string, unknown>;
    callId?: string;
    capabilityId?: string;
  };
}

/** Visibility and publication settings inherited by interaction requests. */
export interface InteractionRequestSettings {
  private: boolean;
  broadcasted: boolean;
}

/** A durable interaction request and its visibility/publication settings. */
export interface InteractionRequest extends InteractionRequestSettings {
  questions: readonly InteractionQuestion[];
}

/** Properties shared by every built-in and custom workflow node. */
export interface WorkflowNodeBase {
  id: string;
  input?: NodeInput;
  writeState?: Record<string, { from: "output" }>;
  inputSchema?: unknown;
  outputSchema?: unknown;
  timeoutMs?: number;
  retry?: RetryPolicy;
}

/** Union of node definitions supported by the built-in registry. */
export type WorkflowNode =
  | ScriptNodeDef
  | LlmPromptNodeDef
  | AiRouterNodeDef
  | ConditionNodeDef
  | HttpRequestNodeDef
  | JoinNodeDef
  | MapNodeDef
  | StoreSaveNodeDef
  | StoreReadNodeDef
  | MemoryValueSaveNodeDef
  | MemoryValueReadNodeDef
  | MemoryFileWriteNodeDef
  | MemoryFileReadNodeDef
  | AgentRequestNodeDef
  | ToolCallNodeDef
  | ToolCallBatchNodeDef
  | InteractionInputNodeDef
  | WorkflowNodeDef;

/** Validated graph document loaded from a workflow flow file. */
export interface WorkflowDocument {
  summary?: string;
  description?: string;
  version?: number | string;
  start: string;
  nodes: WorkflowNode[];
  connections: WorkflowConnection[];
  state?: Record<string, WorkflowStateField>;
  resources?: Record<string, WorkflowResource>;
  metadata?: Record<string, unknown>;
}

/** Success, failure, or durable suspension returned by a node. */
export type NodeExecutionEnvelope =
  | {
      status: "success";
      output: unknown;
      route?: string;
      metadata?: NodeExecutionMetadata;
    }
  | {
      status: "failure";
      error: NodeExecutionError;
      output?: unknown;
      metadata?: NodeExecutionMetadata;
    }
  | {
      status: "suspended";
      continuationId: string;
      approval?: AgentApprovalRequest;
      request?: InteractionRequest;
      output?: unknown;
      metadata?: NodeExecutionMetadata;
    };

/** Request contract for agent approval. */
export interface AgentApprovalRequest {
  tool: string;
  arguments: Record<string, unknown>;
}

/** Structured node failure safe to preserve in a run result. */
export interface NodeExecutionError {
  message: string;
  code?: string;
  category?: import("../errors").FaimulusErrorCategory;
  details?: unknown;
  diagnosticMessage?: string;
}

/** Timing, executor, retry, and node-specific execution metadata. */
export interface NodeExecutionMetadata {
  durationMs?: number;
  startedAt?: string;
  completedAt?: string;
  executor?: string;
  attempts?: number;
  [key: string]: unknown;
}

/** Terminal or suspended result of one workflow execution. */
export interface WorkflowRunResult {
  status: "success" | "failure" | "suspended";
  finalNodeId: string;
  finalEnvelope: NodeExecutionEnvelope;
  nodes: Record<string, NodeExecutionEnvelope>;
  context?: WorkflowContext;
  metadata: {
    durationMs: number;
    creditsUsed?: number;
    validationWarnings?: WorkflowValidationWarning[];
  };
}

/** Non-fatal issue reported while validating a workflow. */
export interface WorkflowValidationWarning {
  code: string;
  message: string;
  nodeId?: string;
}
import type {
  AgentRequestNodeDef,
  AiRouterNodeDef,
  ConditionNodeDef,
  HttpRequestNodeDef,
  InteractionInputNodeDef,
  JoinNodeDef,
  LlmPromptNodeDef,
  MapNodeDef,
  MemoryValueReadNodeDef,
  MemoryFileWriteNodeDef,
  MemoryFileReadNodeDef,
  MemoryValueSaveNodeDef,
  ScriptNodeDef,
  StoreReadNodeDef,
  StoreSaveNodeDef,
  ToolCallNodeDef,
  ToolCallBatchNodeDef,
  WorkflowNodeDef,
} from "../nodes";

export type {
  AgentRequestNodeDef,
  AiRouterNodeDef,
  ConditionNodeDef,
  HttpAuth,
  HttpBodyType,
  HttpMethod,
  HttpRequestNodeDef,
  HttpResponseType,
  InteractionInputNodeDef,
  JoinNodeDef,
  LlmPromptNodeDef,
  MapNodeDef,
  MapTemplate,
  MemoryValueReadNodeDef,
  MemoryFileWriteNodeDef,
  MemoryFileReadNodeDef,
  MemoryValueSaveNodeDef,
  ScriptNodeDef,
  ScriptSource,
  StoreReadNodeDef,
  StoreSaveNodeDef,
  ToolCallNodeDef,
  ToolCallBatchNodeDef,
  WorkflowNodeDef,
} from "../nodes";
