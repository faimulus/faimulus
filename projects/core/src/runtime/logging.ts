/** Structured logger shared by the reusable runtime and transport adapters. */
export interface RuntimeLogger {
  debug(context: Record<string, unknown>, message: string): void;
  info(context: Record<string, unknown>, message: string): void;
  warn(context: Record<string, unknown>, message: string): void;
  error(context: Record<string, unknown>, message: string): void;
  child(context: Record<string, unknown>): RuntimeLogger;
}

export const silentRuntimeLogger: RuntimeLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => silentRuntimeLogger,
};
