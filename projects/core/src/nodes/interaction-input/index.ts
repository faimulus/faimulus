import { randomUUID } from "node:crypto";
import { z } from "zod";
import type {
  InteractionQuestion,
  InteractionRequest,
  WorkflowNodeBase,
} from "../../workflow/contracts";
import type { NodeTypeDefinition } from "../registry";
import { commonNodeSchema, failure } from "../common";
import { validateInteractionResponse } from "../../workflow/interaction-response";
import { snapshotWorkflowState } from "../../runners/built-in/state";
import { snapshotResourceCache } from "../../runners/built-in/resources";

/** Requests one or more answers from a caller-selected responder. */
export interface InteractionInputNodeDef extends WorkflowNodeBase {
  type: "interaction-input";
}

/** Runtime definition for interaction input node. */
export const interactionInputNodeDefinition: NodeTypeDefinition<InteractionInputNodeDef> =
  {
    type: "interaction-input",
    schema: commonNodeSchema.extend({ type: z.literal("interaction-input") }),
    executionMode: "sequential",
    cycle: "participant",
    execute: async (node, { input, context, runtime }) => {
      const request = requestFromInput(
        node.id,
        input,
        runtime?.options.interactionRequest,
      );
      if (typeof request === "string")
        return failure("INTERACTION_INPUT_INVALID", request);
      const response = runtime?.options.interactionCallback
        ? await runtime.options.interactionCallback(request, context)
        : { status: "deferred" as const };
      if (response.status === "answered") {
        const problem = validateInteractionResponse(request, response.answer);
        return problem
          ? failure("INTERACTION_RESPONSE_INVALID", problem)
          : { status: "success", output: response.answer };
      }
      if (!runtime?.options.workflowCheckpointStore)
        return failure(
          "INTERACTION_INPUT_UNAVAILABLE",
          "Deferred interaction input requires a workflow checkpoint store",
        );
      const continuationId =
        await runtime.options.workflowCheckpointStore.createWorkflow({
          workflow: runtime.workflow,
          context,
          state: snapshotWorkflowState(context),
          resourceValues: snapshotResourceCache(context),
          nodeId: node.id,
          request,
          parents: runtime.options.checkpointParents,
          permissions: [...(runtime.options.permissions ?? [])],
          authorization: runtime.options.authorization,
          sessionId: runtime.options.sessionId,
        });
      return { status: "suspended", continuationId, request };
    },
  };

function requestFromInput(
  nodeId: string,
  input: Record<string, unknown>,
  settings: Pick<InteractionRequest, "private" | "broadcasted"> | undefined,
): InteractionRequest | string {
  if (input.questions === undefined)
    return {
      questions: [questionFrom(nodeId, input, randomUUID())],
      private: settings?.private ?? false,
      broadcasted: settings?.broadcasted ?? false,
    };
  if (!Array.isArray(input.questions) || input.questions.length === 0)
    return "questions must be a non-empty array";
  const questions: InteractionQuestion[] = [];
  const ids = new Set<string>();
  for (const raw of input.questions) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
      return "Each question must be an object";
    const values = raw as Record<string, unknown>;
    const id = typeof values.id === "string" ? values.id.trim() : randomUUID();
    if (!id) return "Question ids must not be empty";
    if (ids.has(id)) return `Question id '${id}' is duplicated`;
    ids.add(id);
    questions.push(questionFrom(nodeId, values, id));
  }
  return {
    questions,
    private: settings?.private ?? false,
    broadcasted: settings?.broadcasted ?? false,
  };
}

function questionFrom(
  nodeId: string,
  input: Record<string, unknown>,
  id: string,
): InteractionQuestion {
  return {
    id,
    nodeId,
    kind: input.kind === "approval" ? "approval" : "question",
    prompt: String(input.prompt ?? "Input required"),
    choices: Array.isArray(input.choices)
      ? input.choices.map(String)
      : undefined,
    metadata:
      typeof input.metadata === "object" &&
      input.metadata !== null &&
      !Array.isArray(input.metadata)
        ? (input.metadata as Record<string, unknown>)
        : undefined,
  };
}
