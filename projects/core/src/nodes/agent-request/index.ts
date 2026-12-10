import { z } from "zod";
import { AI_MODEL_ROLE_PATTERN } from "../../ai/catalog";
import { AI_MODEL_ROLES } from "../../ai/contracts";
import {
  isAgentCapableModel,
  type AgentMessage,
  type AiUsage,
} from "../../ai/contracts";
import type {
  NodeExecutionEnvelope,
  WorkflowNodeBase,
  WorkflowContext,
  WorkflowDocument,
} from "../../workflow/contracts";
import type { NodeTypeDefinition } from "../registry";
import { commonNodeSchema, failure, failureFromError } from "../common";
import { loadPrompt, promptSchema } from "../ai-shared";

/**
 * Runs one turn of an agent-capable model. The node receives the evaluated
 * workflow input and context, then routes to `final`, `interaction`, or `tool`.
 * `maxSteps` limits cycles through the agent workflow.
 */
export interface AgentRequestNodeDef extends WorkflowNodeBase {
  type: "agent-request";
  model?: { role: string };
  prompt?: { template: string };
  maxSteps: number;
}
/** Runtime definition for agent request node. */
export const agentRequestNodeDefinition: NodeTypeDefinition<AgentRequestNodeDef> =
  {
    type: "agent-request",
    schema: commonNodeSchema.extend({
      type: z.literal("agent-request"),
      model: z
        .object({ role: z.string().trim().regex(AI_MODEL_ROLE_PATTERN) })
        .strict()
        .optional(),
      prompt: promptSchema(z).optional(),
      maxSteps: z.number().int().min(1).max(100),
    }) as z.ZodType<AgentRequestNodeDef>,
    executionMode: "sequential",
    cycle: "controller",
    validate: (node) => [
      ...(!node.maxSteps || node.maxSteps < 1
        ? [`Node '${node.id}' must declare maxSteps`]
        : []),
    ],
    load: (node, context) => loadPrompt(node, context.readText),
    preflight: (node, context) => {
      context?.modelCatalog.get(node.model?.role ?? AI_MODEL_ROLES.GENERAL);
    },
    execute: async (node, { input, context, runtime }) => {
      const count = context.loops[node.id] ?? 0;
      if (count >= node.maxSteps)
        return failure(
          "AGENT_MAX_STEPS_EXCEEDED",
          `Agent request '${node.id}' exceeded ${node.maxSteps} steps`,
        );
      context.loops[node.id] = count + 1;
      const role = node.model?.role ?? AI_MODEL_ROLES.GENERAL;
      const model = runtime!.modelCatalog.get(role);
      if (!isAgentCapableModel(model))
        return failure(
          "AGENT_MODEL_UNSUPPORTED",
          `Model role '${role}' does not support agent turns`,
        );
      const messages = agentMessages(node, input, context, runtime!.workflow);
      let reportedUsage: AiUsage | undefined;
      let turn: Awaited<ReturnType<typeof model.executeAgentTurn>>;
      try {
        turn = await model.executeAgentTurn({
          nodeId: node.id,
          modelRole: role,
          messages,
          tools: runtime!.visibleTools?.(context.tools) ?? context.tools,
          signal: runtime!.options.signal,
          onUsage: (usage) => (reportedUsage = usage),
        });
      } catch (error) {
        if (error instanceof Error && error.name === "RunCancelledError")
          throw error;
        return {
          ...failureFromError(
            error,
            "AI_MODEL_EXECUTION_FAILED",
            "The AI model request failed.",
          ),
          metadata: reportedUsage ? { ...reportedUsage } : undefined,
        };
      }
      const usage = turn.usage ?? reportedUsage;
      let envelope: Extract<NodeExecutionEnvelope, { status: "success" }>;
      if (turn.type === "final")
        envelope = {
          status: "success" as const,
          route: "final",
          output: { output: turn.output },
        };
      else if (turn.type === "interaction")
        envelope = {
          status: "success" as const,
          route: "interaction",
          output: {
            kind: turn.kind ?? "question",
            prompt: turn.prompt,
            choices: turn.choices,
            metadata: turn.metadata,
          },
        };
      else if (turn.calls.length !== 1)
        return {
          ...failure(
            "AGENT_TOOL_CALL_INVALID",
            "agent-request requires exactly one tool call per turn",
          ),
          metadata: usage ? { ...usage } : undefined,
        };
      else
        envelope = {
          status: "success" as const,
          route: "tool",
          output: {
            tool: turn.calls[0].name,
            arguments: turn.calls[0].arguments,
            callId: turn.calls[0].id,
          },
        };
      if (usage) envelope.metadata = { ...usage };
      return envelope;
    },
  };

function agentMessages(
  node: AgentRequestNodeDef,
  input: Record<string, unknown>,
  context: WorkflowContext,
  workflow: WorkflowDocument,
): AgentMessage[] {
  const messages: AgentMessage[] = [];
  if (node.prompt)
    messages.push({ role: "system", content: node.prompt.template });

  const structuredIndexes = new Set<number>();
  const toolMessages: AgentMessage[] = [];
  const toolNodeIds = new Set(
    workflow.connections
      .filter(
        (connection) =>
          connection.from === node.id && connection.route === "tool",
      )
      .map((connection) => connection.to),
  );
  for (let index = 0; index < context.history.length - 1; index += 1) {
    const callEntry = context.history[index];
    if (
      callEntry.nodeId !== node.id ||
      callEntry.envelope.status !== "success" ||
      callEntry.envelope.route !== "tool"
    )
      continue;
    const call = callEntry.envelope.output;
    if (!isAgentToolCallOutput(call)) continue;
    const resultIndex = context.history.findIndex(
      (candidate, candidateIndex) =>
        candidateIndex > index &&
        toolNodeIds.has(candidate.nodeId) &&
        candidate.envelope.status === "success" &&
        !context.history
          .slice(index + 1, candidateIndex)
          .some((entry) => entry.nodeId === node.id),
    );
    if (resultIndex < 0) continue;
    const resultEntry = context.history[resultIndex];
    structuredIndexes.add(index);
    structuredIndexes.add(resultIndex);
    toolMessages.push(
      {
        role: "assistant",
        toolCall: {
          id: call.callId,
          name: call.tool,
          arguments: call.arguments,
        },
      },
      {
        role: "tool",
        toolCallId: call.callId,
        name: call.tool,
        content: serializeToolResult(resultEntry.envelope.output),
      },
    );
  }

  messages.push({
    role: "user",
    content: JSON.stringify({
      input,
      store: context.store,
      history: context.history.flatMap((item, index) =>
        structuredIndexes.has(index)
          ? []
          : [
              {
                nodeId: item.nodeId,
                output:
                  item.envelope.status === "success"
                    ? item.envelope.output
                    : undefined,
              },
            ],
      ),
    }),
  });
  messages.push(...toolMessages);
  return messages;
}

function isAgentToolCallOutput(value: unknown): value is {
  tool: string;
  arguments: Record<string, unknown>;
  callId: string;
} {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate["tool"] === "string" &&
    typeof candidate["callId"] === "string" &&
    typeof candidate["arguments"] === "object" &&
    candidate["arguments"] !== null &&
    !Array.isArray(candidate["arguments"])
  );
}

function serializeToolResult(value: unknown): string {
  return JSON.stringify(value) ?? String(value);
}
