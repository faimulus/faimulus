import { describe, expect, it } from "vitest";
import {
  RunnerRegistry,
  RunnerRejectedError,
  runWorkflow,
  type ExternalRunner,
  type RunnerCapabilities,
  type WorkflowRunResult,
} from "../src";

const workflow = {
  start: "only",
  nodes: [
    {
      id: "only",
      type: "script" as const,
      script: {
        source: {
          content: "export async function main() { return 'built-in'; }",
        },
      },
    },
  ],
  connections: [],
};

const capabilities: RunnerCapabilities = {
  protocolVersion: 1,
  fullWorkflow: true,
  sequential: false,
  debugControl: false,
  streaming: true,
  nodeTypes: "*",
  runtimeServices: [],
};

function result(output: string): WorkflowRunResult {
  const envelope = { status: "success" as const, output };
  return {
    status: "success",
    finalNodeId: "only",
    finalEnvelope: envelope,
    nodes: { only: envelope },
    metadata: { durationMs: 0 },
  };
}

function runner(id: string, run: ExternalRunner["run"]): ExternalRunner {
  return {
    id,
    capabilities: async () => capabilities,
    canRun: async () => true,
    run,
  };
}

describe("external runner registry", () => {
  it("registers, lists, unregisters, and rejects duplicate ids", () => {
    const registry = new RunnerRegistry();
    const remove = registry.register(runner("one", async () => result("one")));
    expect(registry.list().map(({ id }) => id)).toEqual(["one"]);
    expect(() =>
      registry.register(runner("one", async () => result("duplicate"))),
    ).toThrow(/unique/);
    remove();
    expect(registry.list()).toEqual([]);
  });

  it("rotates compatible runners and falls back after rejection", async () => {
    const registry = new RunnerRegistry([
      runner("one", async () => result("one")),
      runner("two", async () => result("two")),
    ]);
    const outputs = [];
    for (let index = 0; index < 3; index++)
      outputs.push(
        (
          await runWorkflow(
            workflow,
            {},
            {
              externalExecutionBroker: registry.broker(),
            },
          )
        ).finalEnvelope.output,
      );
    expect(outputs).toEqual(["one", "two", "one"]);

    const rejected = new RunnerRegistry([
      runner("rejected", async () => {
        throw new RunnerRejectedError("not accepted");
      }),
    ]);
    expect(
      (
        await runWorkflow(
          workflow,
          {},
          {
            externalExecutionBroker: rejected.broker(),
          },
        )
      ).finalEnvelope.output,
    ).toBe("built-in");
  });

  it("does not retry after a non-rejection failure", async () => {
    let fallbackCalled = false;
    const registry = new RunnerRegistry([
      runner("ambiguous", async () => {
        throw new Error("connection lost after acceptance");
      }),
      runner("fallback", async () => {
        fallbackCalled = true;
        return result("fallback");
      }),
    ]);
    await expect(
      runWorkflow(
        workflow,
        {},
        {
          externalExecutionBroker: registry.broker(),
        },
      ),
    ).rejects.toThrow("connection lost after acceptance");
    expect(fallbackCalled).toBe(false);
  });
});
