import type { AsyncExecutionSlot } from "./dispatcher";
import type { RunStore } from "./model";

type Publish = (
  id: string,
  type: string,
  payload: Record<string, unknown>,
) => Promise<void>;

/** Signals cooperative cancellation while a debug-controlled run is paused. */
export class RunCancelledError extends Error {
  constructor() {
    super("Run cancelled");
    this.name = "RunCancelledError";
  }
}

/** Implements debug gate. */
export class DebugGate {
  private first: boolean;
  private cancelled = false;
  private continuationRequested = false;
  private waiter?: () => void;
  private readonly abortController = new AbortController();

  constructor(
    private readonly runId: string,
    private readonly store: RunStore,
    private readonly slot: AsyncExecutionSlot,
    private readonly publish: Publish,
    resumed = false,
  ) {
    this.first = !resumed;
  }

  /** Performs the before node operation for the debug gate. */
  async beforeNode(nodeId: string): Promise<void> {
    if (this.cancelled) throw new RunCancelledError();
    if (this.first) {
      this.first = false;
      return;
    }
    this.continuationRequested = false;
    const continued = new Promise<void>((resolve) => {
      this.waiter = resolve;
    });
    await this.store.setStatus(this.runId, "paused", { nodeId, waiting: true });
    this.publishLastEvent();
    this.slot.release();
    await continued;
    this.waiter = undefined;
    if (this.cancelled) throw new RunCancelledError();
    await this.store.setStatus(this.runId, "paused", {
      nodeId,
      waiting: false,
    });
    this.publishLastEvent();
    try {
      await this.slot.acquire(this.abortController.signal);
    } catch {
      throw new RunCancelledError();
    }
    if (this.cancelled) {
      this.slot.release();
      throw new RunCancelledError();
    }
    await this.store.setStatus(this.runId, "running");
    this.publishLastEvent();
  }

  /** Releases the current debug pause for the requested run. */
  continue(): boolean {
    if (!this.waiter || this.cancelled || this.continuationRequested)
      return false;
    this.continuationRequested = true;
    this.waiter();
    return true;
  }

  /** Cancels the requested operation if it is still active. */
  cancel(): void {
    this.cancelled = true;
    this.abortController.abort();
    this.waiter?.();
  }

  private async publishLastEvent(): Promise<void> {
    const event = (await this.store.events(this.runId)).at(-1);
    if (event) await this.publish(event.runId, "__existing", { event });
  }
}
