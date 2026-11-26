import { NodeRegistry, type NodeTypeDefinition } from "./registry";
import { scriptNodeDefinition } from "./script";
import { llmPromptNodeDefinition } from "./llm-prompt";
import { aiRouterNodeDefinition } from "./ai-router";
import { conditionNodeDefinition } from "./condition";
import { httpRequestNodeDefinition } from "./http-request";
import { joinNodeDefinition } from "./join";
import { mapNodeDefinition } from "./map";
import { storeSaveNodeDefinition } from "./store-save";
import { storeReadNodeDefinition } from "./store-read";
import { memoryValueSaveNodeDefinition } from "./memory-value-save";
import { memoryValueReadNodeDefinition } from "./memory-value-read";
import { memoryFileWriteNodeDefinition } from "./memory-file-write";
import { memoryFileReadNodeDefinition } from "./memory-file-read";
import { agentRequestNodeDefinition } from "./agent-request";
import { toolCallNodeDefinition } from "./tool-call";
import { toolCallBatchNodeDefinition } from "./tool-call-batch";
import { interactionInputNodeDefinition } from "./interaction-input";
import { workflowNodeDefinition } from "./workflow";

/**
 * Canonical ordered list of built-in node definitions. Loading, validation,
 * scheduling, and execution all resolve nodes through this list.
 */
export const builtInNodeDefinitions = [
  scriptNodeDefinition,
  llmPromptNodeDefinition,
  aiRouterNodeDefinition,
  conditionNodeDefinition,
  httpRequestNodeDefinition,
  joinNodeDefinition,
  mapNodeDefinition,
  storeSaveNodeDefinition,
  storeReadNodeDefinition,
  memoryValueSaveNodeDefinition,
  memoryValueReadNodeDefinition,
  memoryFileWriteNodeDefinition,
  memoryFileReadNodeDefinition,
  agentRequestNodeDefinition,
  toolCallNodeDefinition,
  toolCallBatchNodeDefinition,
  interactionInputNodeDefinition,
  workflowNodeDefinition,
] as unknown as NodeTypeDefinition[];

/** Creates an isolated registry populated with every built-in node type. */
export function createBuiltInNodeRegistry(): NodeRegistry {
  return new NodeRegistry(builtInNodeDefinitions);
}

export type { ScriptNodeDef, ScriptSource } from "./script";
export type { LlmPromptNodeDef } from "./llm-prompt";
export type { AiRouterNodeDef } from "./ai-router";
export type { ConditionNodeDef } from "./condition";
export type {
  HttpAuth,
  HttpBodyType,
  HttpMethod,
  HttpRequestNodeDef,
  HttpResponseType,
} from "./http-request";
export type { JoinNodeDef } from "./join";
export type { MapNodeDef, MapTemplate } from "./map";
export type { StoreSaveNodeDef } from "./store-save";
export type { StoreReadNodeDef } from "./store-read";
export type { MemoryValueSaveNodeDef } from "./memory-value-save";
export type { MemoryValueReadNodeDef } from "./memory-value-read";
export type { MemoryFileWriteNodeDef } from "./memory-file-write";
export type { MemoryFileReadNodeDef } from "./memory-file-read";
export type { AgentRequestNodeDef } from "./agent-request";
export type { ToolCallNodeDef } from "./tool-call";
export type { ToolCallBatchNodeDef } from "./tool-call-batch";
export type { InteractionInputNodeDef } from "./interaction-input";
export type { WorkflowNodeDef } from "./workflow";
