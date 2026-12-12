import { expect, it, vi } from "vitest";
import { AsyncDispatcher } from "../src/runtime/runs/dispatcher";
import { SqliteRunStore } from "../src/runtime/runs/sqlite/run-store";

it("claims runs while delivering callbacks and leaves interrupted delivery pending", async () => {
  const store = new SqliteRunStore(":memory:");
  const callback = await store.enqueue({
    requestId: "callback",
    workflowReference: "test",
    input: {},
    callbackUrl: "https://example.test/completion",
    integrationId: "test",
    startRunning: true,
  });
  await store.complete(callback.id, "success", {});
  const started = vi.fn<(signal: AbortSignal) => void>();
  const executed = vi.fn<(id: string) => void>();
  const dispatcher = new AsyncDispatcher({
    store,
    callbackSecretForRun: () => "test-secret",
    fetch: async (_url, init) => {
      const signal = init!.signal!;
      started(signal);
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      });
    },
    execute: async (run) => {
      executed(run.id);
      return { status: "failure", error: { code: "TEST", message: "test" } };
    },
  });
  try {
    await dispatcher.start();
    await vi.waitFor(() => expect(started).toHaveBeenCalledOnce());
    const [[signal]] = started.mock.calls;
    const queued = await store.enqueue({
      requestId: "queued",
      workflowReference: "test",
      input: {},
    });
    dispatcher.wake();
    await vi.waitFor(() => expect(executed).toHaveBeenCalledWith(queued.id));
    expect(signal.aborted).toBe(false);
    await dispatcher.stop();
    expect(signal.aborted).toBe(true);
    expect(await store.find(callback.id)).toMatchObject({
      callbackStatus: "pending",
      callbackAttempts: 0,
    });
  } finally {
    await dispatcher.stop();
    store.close();
  }
});
