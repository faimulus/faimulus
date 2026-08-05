import type { AgentCapableModel, AiModel } from "@faimulus/driver-sdk";
export type {
  AgentCapableModel,
  AgentMessage,
  AgentTool,
  AgentToolCall,
  AgentTurnRequest,
  AgentTurnResult,
  AiModel,
  AiModelRequest,
  AiUsage,
} from "@faimulus/driver-sdk";

/** Built-in model roles recognized by the workflow runtime. */
export const AI_MODEL_ROLES = {
  GENERAL: "general",
  ROUTER: "router",
} as const;

/** Type describing built in AI model role. */
export type BuiltInAiModelRole =
  (typeof AI_MODEL_ROLES)[keyof typeof AI_MODEL_ROLES];

/** Returns whether agent capable model. */
export function isAgentCapableModel(
  model: AiModel,
): model is AgentCapableModel {
  return (
    typeof (model as Partial<AgentCapableModel>).executeAgentTurn === "function"
  );
}
