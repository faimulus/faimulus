import { describe, expect, it, vi } from "vitest";
import {
  HttpWorkflowRunner,
  MemoryCatalog,
  RunnerExecutionUnknownError,
  RunnerRejectedError,
  type ExternalExecutionRequest,
  type WorkflowRunResult,
} from "../src";

const capabilities = {
  protocolVersion: 1 as const,
  fullWorkflow: true,
  sequential: false,
  debugControl: false,
  streaming: true,
  nodeTypes: "*" as const,
  runtimeServices: [],
};
const result: WorkflowRunResult = {
  status: "success",
  finalNodeId: "only",
  finalEnvelope: { status: "success", output: 1 },
  nodes: { only: { status: "success", output: 1 } },
  metadata: { durationMs: 1 },
};

function executionRequest(
  callbacks: Partial<ExternalExecutionRequest["options"]> = {},
): ExternalExecutionRequest {
  return {
    workflow: {
      start: "only",
      nodes: [
        {
          id: "only",
          type: "script",
          script: {
            source: {
              content: "export async function main() { return 1; }",
            },
          },
        },
      ],
      connections: [],
    },
    input: {},
    options: {
      remoteConfiguration: {},
      workflowCheckpointStore: {
        createWorkflow: async () => "id",
        getWorkflow: async () => undefined,
        consumeWorkflow: async () => undefined,
      },
      memoryCatalog: new MemoryCatalog(),
      ...callbacks,
    },
  };
}

function runner(fetchImplementation: typeof fetch) {
  return new HttpWorkflowRunner({
    id: "remote",
    url: "http://runner.test",
    token: "token",
    fetch: fetchImplementation,
  });
}

describe("HTTP runner adapter", () => {
  it("delegates declared state only to a runner that advertises support", async () => {
    const request = executionRequest();
    request.workflow.state = { result: { schema: true } };
    request.workflow.nodes[0].writeState = { result: { from: "output" } };

    const legacy = runner(async () => Response.json(capabilities));
    const stateful = runner(async () =>
      Response.json({ ...capabilities, runtimeServices: ["workflow-state"] }),
    );
    await expect(legacy.canRun(request)).resolves.toBe(false);
    await expect(stateful.canRun(request)).resolves.toBe(true);
  });

  it("authenticates and caches compatible capabilities", async () => {
    const request = vi.fn(
      async (_url: string | URL | Request, init?: RequestInit) => {
        expect(new Headers(init?.headers).get("authorization")).toBe(
          "Bearer token",
        );
        return Response.json(capabilities);
      },
    ) as unknown as typeof fetch;
    const remote = runner(request);

    expect(await remote.canRun(executionRequest())).toBe(true);
    expect(await remote.canRun(executionRequest())).toBe(true);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("rejects incompatible protocol versions", async () => {
    const remote = runner((async () =>
      Response.json({
        ...capabilities,
        protocolVersion: 2,
      })) as typeof fetch);
    await expect(remote.capabilities()).rejects.toBeInstanceOf(
      RunnerRejectedError,
    );
  });

  it("forwards stream events and returns the terminal result", async () => {
    const onNodeStart = vi.fn();
    const onNodeEnd = vi.fn();
    const stream = [
      { version: 1, type: "accepted", executionId: "execution-1" },
      { version: 1, type: "node.started", nodeId: "only" },
      {
        version: 1,
        type: "node.completed",
        nodeId: "only",
        envelope: result.finalEnvelope,
      },
      { version: 1, type: "result", result },
    ]
      .map((event) => JSON.stringify(event))
      .join("\n");
    const remote = runner(
      (async () =>
        new Response(`${stream}\n`, {
          status: 200,
          headers: { "content-type": "application/x-ndjson" },
        })) as typeof fetch,
    );

    await expect(
      remote.run(executionRequest({ onNodeStart, onNodeEnd })),
    ).resolves.toEqual(result);
    expect(onNodeStart).toHaveBeenCalledWith("only");
    expect(onNodeEnd).toHaveBeenCalledWith("only", result.finalEnvelope);
  });

  it("distinguishes malformed streams before and after acceptance", async () => {
    const before = runner(
      (async () => new Response("{bad json}\n")) as typeof fetch,
    );
    await expect(before.run(executionRequest())).rejects.toBeInstanceOf(
      RunnerRejectedError,
    );

    const after = runner(
      (async () =>
        new Response(
          `${JSON.stringify({
            version: 1,
            type: "accepted",
            executionId: "execution-1",
          })}\n{bad json}\n`,
        )) as typeof fetch,
    );
    await expect(after.run(executionRequest())).rejects.toBeInstanceOf(
      RunnerExecutionUnknownError,
    );
  });
});
