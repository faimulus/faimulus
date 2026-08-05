/** Stable semantic classes used by adapters to present failures. */
export type FaimulusErrorCategory =
  | "invalid-input"
  | "unauthenticated"
  | "forbidden"
  | "not-found"
  | "conflict"
  | "unprocessable"
  | "configuration"
  | "dependency"
  | "internal";

export interface FaimulusErrorOptions {
  cause?: unknown;
  details?: unknown;
}

/** A domain failure with a safe public message and an optional private cause. */
export class FaimulusError extends Error {
  readonly cause?: unknown;
  readonly details?: unknown;

  constructor(
    readonly code: string,
    message: string,
    readonly category: FaimulusErrorCategory,
    options: FaimulusErrorOptions = {},
  ) {
    super(message);
    this.name = "FaimulusError";
    this.cause = options.cause;
    this.details = options.details;
  }
}

export interface ErrorDescriptor {
  code: string;
  category: FaimulusErrorCategory;
  message: string;
  details?: unknown;
  diagnosticMessage?: string;
}

export interface NormalizeErrorOptions {
  code?: string;
  category?: FaimulusErrorCategory;
  message?: string;
}

/** Returns an exception message for logs and explicitly enabled diagnostics. */
export function diagnosticErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Converts an arbitrary thrown value into the shared safe error model. */
export function normalizeError(
  error: unknown,
  fallback: NormalizeErrorOptions = {},
): FaimulusError {
  if (error instanceof FaimulusError) return error;
  return new FaimulusError(
    fallback.code ?? "INTERNAL_ERROR",
    fallback.message ?? "An unexpected error occurred.",
    fallback.category ?? "internal",
    { cause: error },
  );
}

/** Builds a serializable descriptor while keeping diagnostics opt-in. */
export function describeError(
  error: unknown,
  options: NormalizeErrorOptions & { includeDiagnostics?: boolean } = {},
): ErrorDescriptor {
  const normalized = normalizeError(error, options);
  return {
    code: normalized.code,
    category: normalized.category,
    message: normalized.message,
    ...(normalized.details === undefined
      ? {}
      : { details: normalized.details }),
    ...(options.includeDiagnostics && normalized.cause !== undefined
      ? { diagnosticMessage: diagnosticErrorMessage(normalized.cause) }
      : {}),
  };
}
