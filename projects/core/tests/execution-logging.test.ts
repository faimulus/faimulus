import { describe, expect, it, vi } from "vitest";
import { valueSummary, workflowHooks } from "../src/runtime/execution/logging";
import type { RuntimeLogger } from "../src";
import type { WorkflowDocument } from "../src/workflow/contracts";

describe("execution logging", () => {
  it("summarizes values without including their contents", () => {
    expect(valueSummary({ password: "secret", value: 1 })).toEqual({
      outputType: "object",
      outputKeys: ["password", "value"],
    });
    expect(valueSummary(["secret", "value"])).toEqual({
      outputType: "array",
      outputItemCount: 2,
    });
    expect(valueSummary("secret")).toEqual({
      outputType: "string",
      outputLength: 6,
    });
  });

  it("does not put node output values in structured log context", () => {
    const debug = vi.fn();
    const log: RuntimeLogger = {
      debug,
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      child: () => log,
    };
    const workflow = {
      start: "node",
      nodes: [{ id: "node", type: "script" }],
      connections: [],
    } as unknown as WorkflowDocument;

    workflowHooks(log, workflow).onNodeEnd("node", {
      status: "success",
      output: { password: "must-not-be-logged" },
    });

    expect(debug).toHaveBeenCalledWith(
      expect.objectContaining({
        nodeId: "node",
        outputType: "object",
        outputKeys: ["password"],
      }),
      "workflow node completed",
    );
    expect(JSON.stringify(debug.mock.calls)).not.toContain(
      "must-not-be-logged",
    );
  });

  it("omits failure diagnostics by default", () => {
    const warn = vi.fn();
    const log: RuntimeLogger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn,
      error: vi.fn(),
      child: () => log,
    };
    const workflow = {
      start: "node",
      nodes: [{ id: "node", type: "script" }],
      connections: [],
    } as unknown as WorkflowDocument;

    workflowHooks(log, workflow).onNodeEnd("node", {
      status: "failure",
      error: {
        code: "EXPRESSION_EVALUATION_FAILED",
        message: "Node input could not be evaluated.",
        diagnosticMessage: "Failed to evaluate expression '$flow.input.x'",
      },
    });

    expect(warn).toHaveBeenCalledWith(
      expect.not.objectContaining({ diagnosticMessage: expect.anything() }),
      "workflow node failed",
    );
  });

  it("includes failure diagnostics only when enabled and present", () => {
    const warn = vi.fn();
    const debug = vi.fn();
    const log: RuntimeLogger = {
      debug,
      info: vi.fn(),
      warn,
      error: vi.fn(),
      child: () => log,
    };
    const workflow = {
      start: "node",
      nodes: [{ id: "node", type: "script" }],
      connections: [],
    } as unknown as WorkflowDocument;
    const hooks = workflowHooks(log, workflow, { includeDiagnostics: true });

    hooks.onNodeEnd("node", {
      status: "failure",
      error: {
        code: "EXPRESSION_EVALUATION_FAILED",
        message: "Node input could not be evaluated.",
        diagnosticMessage: "Failed to evaluate expression '$flow.input.x'",
      },
    });
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        diagnosticMessage: "Failed to evaluate expression '$flow.input.x'",
      }),
      "workflow node failed",
    );

    hooks.onNodeEnd("node", {
      status: "failure",
      error: {
        code: "NODE_FAILED",
        message: "Node failed.",
      },
    });
    expect(warn).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ diagnosticMessage: expect.anything() }),
      "workflow node failed",
    );

    hooks.onNodeEnd("node", {
      status: "success",
      output: { ok: true },
    });
    expect(debug).toHaveBeenCalledWith(
      expect.not.objectContaining({ diagnosticMessage: expect.anything() }),
      "workflow node completed",
    );
  });
});
