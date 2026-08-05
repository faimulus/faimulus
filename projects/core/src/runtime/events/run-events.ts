import type { RunEvent } from "../runs/model";
import { silentRuntimeLogger, type RuntimeLogger } from "../logging";

/** In-process run-event stream shared by runtime producers and adapters. */
export class RunEventBus {
  private readonly listeners = new Set<(event: RunEvent) => void>();

  constructor(private readonly log: RuntimeLogger = silentRuntimeLogger) {}

  broadcast(event: RunEvent): void {
    for (const listener of this.listeners)
      try {
        const result = listener(event) as unknown;
        if (result instanceof Promise)
          void result.catch((error) => this.logFailure(error, event));
      } catch (error) {
        this.logFailure(error, event);
      }
  }

  subscribe(listener: (event: RunEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private logFailure(error: unknown, event: RunEvent): void {
    this.log.error(
      { err: error, component: "run-events", asyncRunId: event.runId },
      "run event subscriber failed",
    );
  }
}
