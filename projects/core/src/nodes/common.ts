import { z } from "zod";
import type {
  NodeExecutionEnvelope,
  NodeExecutionMetadata,
} from "../workflow/contracts";
import { describeError } from "../errors";

/** Accepts an expression, a literal value, or a declared state field. */
export const nodeInputFieldSchema = z.union([
  z.object({ expr: z.string().trim().min(1) }).strict(),
  z.object({ value: z.unknown() }).strict(),
  z.object({ fromState: z.string().min(1) }).strict(),
]);

/**
 * Schema fields shared by every workflow node. Concrete node modules extend
 * this schema with their discriminator and node-specific configuration.
 */
export const commonNodeSchema = z.object({
  id: z.string().trim().min(1),
  input: z.record(z.string(), nodeInputFieldSchema).optional(),
  writeState: z
    .record(z.string().min(1), z.object({ from: z.literal("output") }).strict())
    .optional(),
  inputSchema: z.unknown().optional(),
  outputSchema: z.unknown().optional(),
  timeoutMs: z.number().int().positive().optional(),
  retry: z
    .object({
      maxAttempts: z.number().int().positive().optional(),
      backoffMs: z.number().int().min(0).optional(),
    })
    .strict()
    .optional(),
});

/** Builds consistent timing and executor metadata for node results. */
export function metadata(
  startedAtMs: number,
  executor: string,
  extra?: object,
): NodeExecutionMetadata {
  const completedAtMs = Date.now();
  return {
    durationMs: completedAtMs - startedAtMs,
    completedAt: new Date(completedAtMs).toISOString(),
    executor,
    ...extra,
  };
}

/** Creates the standard failure envelope returned by node executors. */
export function failure(
  code: string,
  message: string,
  details?: unknown,
): NodeExecutionEnvelope {
  return { status: "failure", error: { code, message, details } };
}

/** Creates a safe executor failure and retains the original message diagnostically. */
export function failureFromError(
  error: unknown,
  code: string,
  message: string,
): NodeExecutionEnvelope {
  const descriptor = describeError(error, {
    code,
    message,
    category: "internal",
    includeDiagnostics: true,
  });
  return {
    status: "failure",
    error: {
      code: descriptor.code,
      category: descriptor.category,
      message: descriptor.message,
      ...(descriptor.details === undefined
        ? {}
        : { details: descriptor.details }),
      ...(descriptor.diagnosticMessage
        ? { diagnosticMessage: descriptor.diagnosticMessage }
        : {}),
    },
  };
}

/** Converts a required-string check into the registry validation issue format. */
export function requireNonEmpty(
  value: string | undefined,
  issue: string,
): string[] {
  return !value || value.trim().length === 0 ? [issue] : [];
}
