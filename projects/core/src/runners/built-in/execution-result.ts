import Ajv, { type AnySchema } from "ajv";
import { describeError, type FaimulusErrorCategory } from "../../errors";
import type {
  NodeExecutionEnvelope,
  WorkflowContext,
  WorkflowNode,
  WorkflowRunResult,
} from "../../workflow/contracts";
import type { validateWorkflow } from "../../workflow/validator";
import { publishWorkflowState } from "./state";

/** Creates a serializable node failure envelope from an unknown error. */
export function failureEnvelope(
  code: string,
  message: string,
  details?: unknown,
  category?: FaimulusErrorCategory,
  diagnosticMessage?: string,
): NodeExecutionEnvelope {
  return {
    status: "failure",
    error: {
      code,
      message,
      ...(category ? { category } : {}),
      ...(details === undefined ? {} : { details }),
      ...(diagnosticMessage ? { diagnosticMessage } : {}),
    },
  };
}

/** Converts an exception into a safe node failure while retaining diagnostics. */
export function failureEnvelopeFromError(
  error: unknown,
  code = "EXECUTION_FAILED",
  message = "Node execution failed.",
): NodeExecutionEnvelope {
  const descriptor = describeError(error, {
    code,
    message,
    category: "internal",
    includeDiagnostics: true,
  });
  return failureEnvelope(
    descriptor.code,
    descriptor.message,
    descriptor.details,
    descriptor.category,
    descriptor.diagnosticMessage,
  );
}

/** Validates JSON schema. */
export function validateJsonSchema(
  schema: unknown,
  value: unknown,
): { valid: true } | { valid: false; details: unknown } {
  // Schemas are supplied by workflow documents, so strict AJV authoring rules
  // are deliberately disabled while value validation remains comprehensive.
  const ajv = new Ajv({ allErrors: true, strict: false });
  const validate = ajv.compile(schema as AnySchema);
  const valid = validate(value);
  return valid
    ? { valid: true }
    : { valid: false, details: validate.errors ?? [] };
}

/** Validates and publishes writes before a node is reported as successful. */
export function completeNodeOutput(
  context: WorkflowContext,
  node: WorkflowNode,
  envelope: NodeExecutionEnvelope,
  validateOutput = false,
): NodeExecutionEnvelope {
  if (envelope.status !== "success") return envelope;
  if ((validateOutput || node.writeState) && node.outputSchema) {
    const validation = validateJsonSchema(node.outputSchema, envelope.output);
    if (!validation.valid)
      return failureEnvelope(
        "OUTPUT_VALIDATION_FAILED",
        `Output validation failed for node '${node.id}'`,
        validation.details,
      );
  }
  try {
    publishWorkflowState(context, node, envelope.output);
    return envelope;
  } catch (error) {
    return failureEnvelopeFromError(error);
  }
}

/** Builds the terminal workflow result and its execution metadata. */
export function buildResult(
  status: "success" | "failure" | "suspended",
  finalNodeId: string,
  finalEnvelope: NodeExecutionEnvelope,
  nodes: Record<string, NodeExecutionEnvelope>,
  startedAtMs: number,
  validationWarnings: ReturnType<typeof validateWorkflow>,
  context?: WorkflowContext,
): WorkflowRunResult {
  // History is the authoritative usage ledger for sequential/nested execution.
  // Include the final envelope separately when failure or suspension prevented
  // it from being appended to history.
  const usageEnvelopes = context?.history.map(({ envelope }) => envelope) ?? [];
  if (!usageEnvelopes.includes(finalEnvelope))
    usageEnvelopes.push(finalEnvelope);
  const costs = usageEnvelopes
    .map(({ metadata }) => metadata?.creditsUsed)
    .filter((value): value is number => typeof value === "number");
  return {
    status,
    finalNodeId,
    finalEnvelope,
    nodes,
    context,
    metadata: {
      durationMs: Date.now() - startedAtMs,
      creditsUsed:
        costs.length > 0
          ? costs.reduce((total, cost) => total + cost, 0)
          : undefined,
      validationWarnings:
        validationWarnings.length > 0 ? validationWarnings : undefined,
    },
  };
}
