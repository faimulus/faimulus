import type { InteractionQuestion, InteractionRequest } from "./contracts";

/** Normalizes a single or grouped interaction request into an ordered question list. */
export function interactionQuestions(
  request: InteractionRequest,
): readonly InteractionQuestion[] {
  return request.questions;
}

/** Validates interaction response. */
export function validateInteractionResponse(
  request: InteractionRequest,
  response: unknown,
): string | undefined {
  if (request.questions.length === 1)
    return validateAnswer(request.questions[0], response);
  if (!isRecord(response))
    return "Grouped responses must be an object keyed by question id";
  for (const question of request.questions) {
    if (!Object.hasOwn(response, question.id))
      return `Response for question '${question.id}' is missing`;
    const problem = validateAnswer(question, response[question.id]);
    if (problem) return problem;
  }
  return undefined;
}

function validateAnswer(
  question: InteractionQuestion,
  answer: unknown,
): string | undefined {
  if (question.kind === "approval" && typeof answer !== "boolean")
    return `Response for approval '${question.id}' must be boolean`;
  if (
    question.choices?.length &&
    (typeof answer !== "string" || !question.choices.includes(answer))
  )
    return `Response for question '${question.id}' must be one of its choices`;
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
