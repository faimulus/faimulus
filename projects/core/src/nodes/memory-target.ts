import type { WorkflowMemoryTarget } from "../memory/contracts";

/** Resolves a named or session-scoped memory and enforces its required kind. */
export function resolveMemoryTarget(
  input: Record<string, unknown>,
  sessionId?: string,
): WorkflowMemoryTarget | { error: { code: string; message: string } } {
  const scope = input.scope === undefined ? "named" : input.scope;
  if (scope !== "named" && scope !== "session")
    return {
      error: {
        code: "MEMORY_SCOPE_INVALID",
        message: "Memory scope must be 'named' or 'session'",
      },
    };
  if (typeof input.memory !== "string" || !input.memory.trim())
    return {
      error: {
        code: "MEMORY_NAME_INVALID",
        message: "Memory name must be a non-empty string",
      },
    };
  if (scope === "session" && !sessionId)
    return {
      error: {
        code: "SESSION_MEMORY_UNAVAILABLE",
        message: "This workflow call does not have a session id",
      },
    };
  return { name: input.memory.trim(), scope, sessionId };
}

/** Returns whether memory target error. */
export function isMemoryTargetError(
  value: WorkflowMemoryTarget | { error: { code: string; message: string } },
): value is { error: { code: string; message: string } } {
  return "error" in value;
}
