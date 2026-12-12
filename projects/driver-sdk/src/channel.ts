import { JsonSchema, JsonObject, JsonValue } from "./common";

/** Factory and metadata exported by a trusted channel driver package. */
export interface ChannelDriverDefinition {
  readonly type: string;
  readonly displayName: string;
  readonly configSchema: JsonSchema;
  readonly actions?: readonly ChannelActionDefinition[];
  readonly outboundTargetSchema?: JsonSchema;
  readonly outboundMessageSchema?: JsonSchema;

  createChannel(context: ChannelDriverContext): ChannelInstance;
}

/** User-visible action offered by a driver for an instance. */
export interface ChannelActionDefinition {
  id: string;
  label: string;
  description?: string;
  dangerous?: boolean;
  inputSchema?: JsonSchema;
}

/** Host services scoped to one channel instance. */
export interface ChannelDriverContext {
  readonly instanceId: string;
  readonly config: JsonObject;
  readonly store: ScopedChannelStore;
  readonly secrets: ScopedChannelSecretStore;
  readonly dataDirectory: string;
  readonly signal: AbortSignal;
  readonly log: ChannelLogger;

  listWorkflows(): Promise<readonly ChannelWorkflowDescriptor[]>;
  submitMessage(
    request: ChannelMessageSubmission,
    identity?: ChannelMessageIdentity,
  ): Promise<ChannelSubmittedRun>;
  resolveInteractionRequest(
    requestId: string,
    response: JsonValue,
    identity?: ChannelMessageIdentity,
  ): Promise<ChannelInteractionResolvedRun>;
  /** Handle a raw incoming message before submitting it to a workflow. Never submit handled commands. */
  handleAccountLinkMessage?(
    text: string,
    identity?: ChannelMessageIdentity,
  ): "not-pairing" | "linked" | "rejected";
  publishEvent(event: ChannelEvent): Promise<void>;
  publishStatus(status: ChannelStatus): Promise<void>;
}

/** Verified provider metadata, supplied separately from workflow input. */
export interface ChannelMessageIdentity {
  /** Stable canonical provider sender ID, not a display name or chat ID. */
  readonly senderId: string;
  readonly conversationType: "private" | "group";
}

/** Runtime object created by a driver for one configured instance. */
export interface ChannelInstance {
  start(): Promise<void>;
  stop(): Promise<void>;
  status(): Promise<ChannelStatus>;
  executeAction?(action: string, input?: JsonValue): Promise<JsonValue | void>;
  handleCompletion?(completion: ChannelRunCompletion): Promise<void>;
  handleInteractionRequest?(request: ChannelInteractionRequest): Promise<void>;
  sendMessage?(
    request: ChannelOutboundRequest,
  ): Promise<ChannelOutboundReceipt>;
}

/** Durable workflow submission correlated with a provider message. */
export interface ChannelMessageSubmission {
  messageId: string;
  workflowId: string;
  input: JsonValue;
  interactionRequest?: {
    private: boolean;
    broadcasted: boolean;
  };
}

/** Run identity returned after resolving a channel-routed interaction request. */
export interface ChannelInteractionResolvedRun {
  runId: string;
  status: string;
}

/** One question or approval delivered to a channel instance. */
export interface ChannelInteractionQuestion {
  id: string;
  nodeId: string;
  kind: "question" | "approval";
  prompt: string;
  choices?: readonly string[];
  metadata?: JsonObject;
  toolCall?: {
    tool: string;
    arguments: JsonObject;
    callId?: string;
    capabilityId?: string;
  };
}

/** Signed callback payload requesting workflow interaction input. */
export interface ChannelInteractionRequest {
  event: "workflow.interaction-request.required";
  requestId: string;
  channelId?: string;
  channelInstanceId?: string;
  messageId: string;
  runId: string;
  questions: readonly ChannelInteractionQuestion[];
  private: boolean;
  broadcasted: boolean;
  createdAt: string;
}

/** Provider-neutral request to send a message through an instance. */
export interface ChannelOutboundRequest {
  requestId: string;
  target: JsonValue;
  message: JsonValue;
}

/** Driver acknowledgement for an outbound message. */
export interface ChannelOutboundReceipt {
  messageId: string;
  status: "sent" | "queued";
}

/** Durable run identity returned after channel message submission. */
export interface ChannelSubmittedRun {
  runId: string;
  status: string;
}

/** Workflow metadata available for channel instance configuration. */
export interface ChannelWorkflowDescriptor {
  id: string;
  name: string;
  description: string;
}

/** Signed terminal workflow callback delivered to the channel host. */
export interface ChannelRunCompletion {
  event: "workflow.run.completed";
  channelId?: string;
  channelInstanceId?: string;
  messageId: string;
  runId: string;
  status: "success" | "failure" | "cancelled";
  result: ChannelWorkflowRunResult | null;
  error: JsonValue | null;
  finishedAt?: string;
}

/** Minimal workflow result shape consumed by channel drivers. */
export type ChannelWorkflowRunResult = JsonObject & {
  status: "success" | "failure" | "suspended";
  finalEnvelope: JsonObject & {
    status: "success" | "failure" | "suspended";
    output?: JsonValue;
    error?: JsonValue;
  };
  finalNodeId?: string;
  nodes?: JsonObject;
  metadata?: JsonObject;
};

/** Current machine and presentation status of a channel instance. */
export interface ChannelStatus {
  state: ChannelState;
  message?: string;
  diagnostics?: readonly ChannelDiagnostic[];
  presentation?: readonly ChannelPresentationBlock[];
  updatedAt?: string;
}

/** Lifecycle states reported by channel instances. */
export type ChannelState =
  | "disabled"
  | "starting"
  | "ready"
  | "degraded"
  | "stopping"
  | "stopped"
  | "failed";

/** Structured diagnostic attached to channel status. */
export interface ChannelDiagnostic {
  level: "info" | "warning" | "error";
  code: string;
  message: string;
  detail?: JsonValue;
}

/** Safe presentation content rendered by the generic operator UI. */
export type ChannelPresentationBlock =
  | {
      kind: "qr";
      label?: string;
      mimeType: "image/png" | "image/svg+xml";
      data: string;
    }
  | { kind: "instructions"; text: string }
  | { kind: "warning"; text: string }
  | { kind: "identity"; label: string; value: string };

/** Driver-specific event published through the host. */
export interface ChannelEvent {
  type: string;
  payload: JsonObject;
  occurredAt?: string;
}

/** JSON key/value storage namespaced to one channel instance. */
export interface ScopedChannelStore {
  get<T extends JsonValue = JsonValue>(key: string): Promise<T | undefined>;
  set(key: string, value: JsonValue): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix?: string): Promise<readonly string[]>;
}

/** Encrypted string storage namespaced to one channel instance. */
export interface ScopedChannelSecretStore {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix?: string): Promise<readonly string[]>;
}

/** Structured logger supplied by the channel host. */
export interface ChannelLogger {
  debug(message: string, context?: JsonObject): void;
  info(message: string, context?: JsonObject): void;
  warn(message: string, context?: JsonObject): void;
  error(message: string, context?: JsonObject): void;
}
