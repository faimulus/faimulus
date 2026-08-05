import { describe, expect, it, vi } from "vitest";
import { DebugGate, RunCancelledError } from "../src/runtime/runs/debug-gate";
import type { AsyncExecutionSlot } from "../src/runtime/runs/dispatcher";
import type { RunEvent, RunStore } from "../src/runtime/runs/model";

function harness() {
  const events: RunEvent[] = [];
  const store = {
    setStatus: vi.fn(async (runId, status, pauseState) => {
      events.push({
        version: 1,
        sequence: events.length + 1,
        runId,
        type: `run.${status}`,
        timestamp: new Date().toISOString(),
        payload: { status, ...(pauseState ? { pauseState } : {}) },
      });
    }),
    events: vi.fn(async () => events),
  } as unknown as RunStore;
  const slot: AsyncExecutionSlot = {
    release: vi.fn(),
    acquire: vi.fn(async () => undefined),
  };
  const publish = vi.fn(async () => undefined);
  return { store, slot, publish };
}

describe("DebugGate", () => {
  it("pauses between nodes and reacquires its execution slot on continue", async () => {
    const { store, slot, publish } = harness();
    const gate = new DebugGate("run-1", store, slot, publish);
    await gate.beforeNode("first");
    const waiting = gate.beforeNode("second");
    await vi.waitFor(() => expect(slot.release).toHaveBeenCalledOnce());

    expect(gate.continue()).toBe(true);
    expect(gate.continue()).toBe(false);
    await waiting;

    expect(slot.acquire).toHaveBeenCalledOnce();
    expect(store.setStatus).toHaveBeenLastCalledWith("run-1", "running");
    expect(publish).toHaveBeenCalled();
  });

  it("cancels a run waiting at a debug boundary", async () => {
    const { store, slot, publish } = harness();
    const gate = new DebugGate("run-2", store, slot, publish);
    await gate.beforeNode("first");
    const waiting = gate.beforeNode("second");
    await vi.waitFor(() => expect(slot.release).toHaveBeenCalledOnce());
    gate.cancel();
    await expect(waiting).rejects.toBeInstanceOf(RunCancelledError);
  });
});
