import { JsonSchema } from "./common";

/** Runtime definition of a tool exposed to an AI model. */
export interface ToolDefinition {
  name: string;
  description?: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
  annotations?: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

/** Request contract for one tool call. */
export interface ToolCallRequest {
  name: string;
  arguments: Record<string, unknown>;
  signal?: AbortSignal;
}

/** A named collection of tools. */
export interface Toolset {
  listTools(): Promise<readonly ToolDefinition[]>;
  callTool(request: ToolCallRequest): Promise<unknown>;
}

/** One toolset bound to its workflow-visible name. */
export interface ToolsetBinding {
  readonly name: string;
  readonly toolset: Toolset;
}

/** Optional normalized model usage returned in execution metadata. */
export interface AiUsage {
  totalTokens?: number;
  creditsUsed?: number;
}

/** Request contract for completion-style model execution. */
export interface AiModelRequest {
  input: Record<string, unknown>;
  modelRole: string;
  nodeId: string;
  prompt?: { template: string };
  routes?: Record<string, { description?: string }>;
  toolsets: readonly ToolsetBinding[];
  onUsage?: (usage: AiUsage) => void;
}

/** Model contract implemented by AI provider drivers. */
export interface AiModel {
  execute(request: AiModelRequest): Promise<unknown>;
}

export type AgentMessage =
  | { role: "system" | "user" | "assistant"; content: string }
  | { role: "assistant"; toolCall: AgentToolCall }
  | { role: "tool"; toolCallId: string; name: string; content: string };

export interface AgentTool {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

export interface AgentToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface AgentTurnRequest {
  nodeId: string;
  modelRole: string;
  messages: readonly AgentMessage[];
  tools: readonly AgentTool[];
  signal?: AbortSignal;
  onUsage?: (usage: AiUsage) => void;
}

export type AgentTurnResult =
  | { type: "final"; output: unknown; usage?: AiUsage }
  | { type: "tool-calls"; calls: AgentToolCall[]; usage?: AiUsage }
  | {
      type: "interaction";
      kind?: "question" | "approval";
      prompt: string;
      choices?: string[];
      metadata?: Record<string, unknown>;
      usage?: AiUsage;
    };

export interface AgentCapableModel extends AiModel {
  executeAgentTurn(request: AgentTurnRequest): Promise<AgentTurnResult>;
}

/** Factory and metadata exported by an AI provider driver. */
export interface AiProviderDefinition<TConfig = unknown> {
  readonly type: string;
  readonly displayName: string;
  readonly configSchema: JsonSchema;
  createModel(config: TConfig): Promise<AiModel>;
}
