import { describe, expect, it, vi } from "vitest";
import {
  FaimulusError,
  RunEventBus,
  WorkflowLaunchService,
  type RuntimeLogger,
} from "../src";
import type { WorkflowExecutionService } from "../src/runtime/execution/service";
import type { AsyncRunService } from "../src/runtime/runs/service";
import type { DiscoveredWorkflow } from "../src/workflow/manifest";

function runtimeLogger() {
  const log: RuntimeLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => log,
  };
  return log;
}

describe("runtime failure handling", () => {
  it("isolates and logs run-event subscriber failures", () => {
    const log = runtimeLogger();
    const bus = new RunEventBus(log);
    const received = vi.fn();
    bus.subscribe(() => {
      throw new Error("subscriber failed");
    });
    bus.subscribe(received);
    const event = {
      version: 1 as const,
      sequence: 1,
      runId: "run-1",
      type: "run.started",
      timestamp: new Date().toISOString(),
      payload: {},
    };

    expect(() => bus.broadcast(event)).not.toThrow();
    expect(received).toHaveBeenCalledWith(event);
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({
        err: expect.any(Error),
        component: "run-events",
        asyncRunId: "run-1",
      }),
      "run event subscriber failed",
    );
  });

  it("logs rejected asynchronous run-event subscribers", async () => {
    const log = runtimeLogger();
    const bus = new RunEventBus(log);
    bus.subscribe(async () => {
      throw new Error("asynchronous subscriber failed");
    });

    bus.broadcast({
      version: 1,
      sequence: 1,
      runId: "run-1",
      type: "run.started",
      timestamp: new Date().toISOString(),
      payload: {},
    });
    await Promise.resolve();

    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      "run event subscriber failed",
    );
  });

  it("logs and normalizes unexpected synchronous launch failures", async () => {
    const cause = new Error("database unavailable");
    const execution = {
      run: vi.fn().mockRejectedValue(cause),
    } as unknown as WorkflowExecutionService;
    const workflow = {
      manifest: {
        schemaVersion: 1,
        id: "echo",
        name: "Echo",
        description: "Echo input.",
        flow: "flow.yaml",
      },
      directory: "C:/workflows/echo",
      flowPath: "C:/workflows/echo/flow.yaml",
      workflow: { start: "echo", nodes: [], connections: [] },
    } as unknown as DiscoveredWorkflow;
    const log = runtimeLogger();
    const launches = new WorkflowLaunchService(
      [workflow],
      "C:/workflows",
      execution,
      {} as AsyncRunService,
      log,
    );

    const failure = await launches.execute("echo", {}).catch((error) => error);

    expect(failure).toMatchObject({
      code: "WORKFLOW_EXECUTION_FAILED",
      category: "internal",
      message: "Workflow execution failed.",
      cause,
    });
    expect(failure).toBeInstanceOf(FaimulusError);
    expect(log.error).toHaveBeenCalledWith(
      {
        err: cause,
        workflowId: "echo",
        workflowPath: workflow.flowPath,
      },
      "workflow execution crashed",
    );
  });

  it("preserves categorized launch failures", async () => {
    const cause = new FaimulusError(
      "TOOLSET_NOT_CONFIGURED",
      "Toolset is not configured.",
      "configuration",
    );
    const launches = new WorkflowLaunchService(
      [
        {
          manifest: {
            schemaVersion: 1,
            id: "echo",
            name: "Echo",
            description: "Echo input.",
            flow: "flow.yaml",
          },
          directory: "C:/workflows/echo",
          flowPath: "C:/workflows/echo/flow.yaml",
          workflow: { start: "echo", nodes: [], connections: [] },
        } as unknown as DiscoveredWorkflow,
      ],
      "C:/workflows",
      {
        run: vi.fn().mockRejectedValue(cause),
      } as unknown as WorkflowExecutionService,
      {} as AsyncRunService,
      runtimeLogger(),
    );

    await expect(launches.execute("echo", {})).rejects.toBe(cause);
  });
});
