import { MissingAiModelError } from "../../ai/catalog";
import { MissingToolsetError } from "../../toolsets/catalog";
import { WorkflowValidationError } from "../../workflow/validator";
import type { AsyncRunError } from "../runs/model";
import { describeError, FaimulusError } from "../../errors";

/** Returns whether dependency failure. */
export function isDependencyFailure(error: unknown): boolean {
  return error instanceof FaimulusError && error.category === "dependency";
}

/** Returns whether configuration failure. */
export function isConfigurationFailure(error: unknown): boolean {
  return (
    error instanceof MissingAiModelError ||
    (error instanceof FaimulusError && error.category === "configuration")
  );
}

/** Converts a known workflow failure into a stable, user-actionable error response. */
export function actionableWorkflowError(
  error: unknown,
): AsyncRunError | undefined {
  if (error instanceof MissingToolsetError)
    return {
      code: "TOOLSET_NOT_CONFIGURED",
      category: "configuration",
      message: error.message,
    };
  if (error instanceof MissingAiModelError)
    return {
      code: "AI_MODEL_NOT_CONFIGURED",
      category: "configuration",
      message: error.message,
    };
  if (error instanceof WorkflowValidationError)
    return {
      code: "WORKFLOW_INVALID",
      category: "unprocessable",
      message: "The workflow definition is invalid.",
    };
  if (error instanceof FaimulusError) return describeError(error);
  return undefined;
}
