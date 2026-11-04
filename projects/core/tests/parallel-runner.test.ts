import { describe, expect, it, vi } from "vitest";
import type { AgentCapableModel } from "@faimulus/driver-sdk";
import {
  AiModelCatalog,
  InMemoryWorkflowCheckpointStore,
  runWorkflow,
  type HttpTransport,
  type WorkflowDocument,
} from "../src";
import { resumeWorkflow } from "../src/runners";
import { WorkflowCatalog } from "../src/workflow/catalog";

function parallelFlow(): WorkflowDocument {
  return {
    start: "prepare",
    nodes: [
      {
        id: "prepare",
        type: "script",
        script: {
          source: { content: "export async function main() { return {}; }" },
        },
      },
      {
        id: "request-a",
        type: "http-request",
        input: { url: { value: "https://example.com/a" } },
        http: { method: "GET" },
      },
      {
        id: "request-b",
        type: "http-request",
        input: { url: { value: "https://example.com/b" } },
        http: { method: "GET" },
      },
      {
        id: "requests-finished",
        type: "join",
        input: {
          first: { expr: "nodes['request-a'].output.body" },
          second: { expr: "nodes['request-b'].output.body" },
        },
      },
      {
        id: "continue",
        type: "script",
        input: { responses: { expr: "nodes['requests-finished'].output" } },
        script: {
          source: {
            content:
              "export async function main(responses) { return responses; }",
          },
        },
      },
    ],
    connections: [
      { from: "prepare", to: "request-a" },
      { from: "prepare", to: "request-b" },
      { from: "request-a", to: "requests-finished" },
      { from: "request-b", to: "requests-finished" },
      { from: "requests-finished", to: "continue" },
    ],
  };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("parallel workflow execution", () => {
  it("keeps HTTP branches parallel and waits for both before an agent turn", async () => {
    const flow = parallelFlow();
    flow.nodes[4] = {
      id: "agent",
      type: "agent-request",
      model: { role: "agent" },
      maxSteps: 1,
      input: { responses: { expr: "nodes['requests-finished'].output" } },
    };
    flow.connections[4].to = "agent";
    flow.nodes.push({
      id: "final",
      type: "script",
      input: { answer: { expr: "nodes.agent.output.output" } },
      script: {
        source: {
          content: "export async function main(answer) { return { answer }; }",
        },
      },
    });
    flow.connections.push({ from: "agent", route: "final", to: "final" });
    const executeAgentTurn = vi.fn().mockResolvedValue({
      type: "final",
      output: "structured",
    });
    const model = { execute: vi.fn(), executeAgentTurn } as AgentCapableModel;
    const bothStarted = deferred();
    const firstFinished = deferred();
    const releaseSlow = deferred();
    let starts = 0;
    const execution = runWorkflow(
      flow,
      {},
      {
        modelCatalog: new AiModelCatalog([["agent", model]]),
        httpPolicy: { resolveHostname: async () => ["93.184.216.34"] },
        httpTransport: async (url) => {
          if (++starts === 2) bothStarted.resolve();
          if (String(url).endsWith("/b")) await releaseSlow.promise;
          return Response.json({ source: String(url).slice(-1) });
        },
        onNodeEnd: (id) => {
          if (id === "request-a") firstFinished.resolve();
        },
      },
    );
    await bothStarted.promise;
    await firstFinished.promise;
    expect(executeAgentTurn).not.toHaveBeenCalled();
    releaseSlow.resolve();
    const result = await execution;
    expect(result.status).toBe("success");
    expect(executeAgentTurn).toHaveBeenCalledTimes(1);
    const messages = executeAgentTurn.mock.calls[0][0].messages;
    expect(JSON.parse(messages[0].content).input.responses).toEqual({
      first: { source: "a" },
      second: { source: "b" },
    });
    expect(result.finalNodeId).toBe("final");
    expect(result.finalEnvelope.output).toEqual({ answer: "structured" });
  });

  it.each([false, true])(
    "resumes all branches without replaying HTTP requests (nested=%s)",
    async (nested) => {
      const flow = parallelFlow();
      const ask: WorkflowDocument = {
        start: "ask",
        nodes: [
          {
            id: "ask",
            type: "interaction-input",
            input: { prompt: { value: "Continue?" } },
          },
        ],
        connections: [],
      };
      flow.nodes[4] = nested
        ? { id: "continue", type: "workflow", workflow: "ask" }
        : { ...ask.nodes[0], id: "continue" };
      // The interaction is ready alongside the requests. It must checkpoint only
      // once the parallel branches have settled, including their joined output.
      flow.connections[4] = { from: "prepare", to: "continue" };
      flow.nodes.push(
        {
          id: "left",
          type: "script",
          input: { answer: { expr: "nodes.continue.output" } },
          script: {
            source: {
              content:
                "export async function main(answer) { return { answer }; }",
            },
          },
        },
        {
          id: "right",
          type: "script",
          input: { answer: { expr: "nodes.continue.output" } },
          script: {
            source: {
              content:
                "export async function main(answer) { return { answer }; }",
            },
          },
        },
        {
          id: "result",
          type: "join",
          input: {
            left: { expr: "nodes.left.output" },
            right: { expr: "nodes.right.output" },
            responses: { expr: "nodes['requests-finished'].output" },
          },
        },
      );
      flow.connections.push(
        { from: "continue", to: "left" },
        { from: "continue", to: "right" },
        { from: "left", to: "result" },
        { from: "right", to: "result" },
        { from: "requests-finished", to: "result" },
      );
      const httpTransport = vi.fn(async () => Response.json({ ok: true }));
      const options = {
        workflowCheckpointStore: new InMemoryWorkflowCheckpointStore(),
        workflowCatalog: new WorkflowCatalog([
          [
            {
              name: "ask",
              description: "Ask",
              inputSchema: { type: "object" },
            },
            ask,
          ],
        ]),
        httpPolicy: { resolveHostname: async () => ["93.184.216.34"] },
        httpTransport,
      };
      const suspended = await runWorkflow(flow, {}, options);
      expect(suspended.status).toBe("suspended");
      if (suspended.finalEnvelope.status !== "suspended")
        throw new Error("Expected suspension");
      expect(httpTransport).toHaveBeenCalledTimes(2);
      const resumed = await resumeWorkflow(
        suspended.finalEnvelope.continuationId,
        "yes",
        options,
      );
      expect(resumed.status).toBe("success");
      expect(resumed.finalNodeId).toBe("result");
      expect(resumed.finalEnvelope.output).toEqual({
        left: { answer: "yes" },
        right: { answer: "yes" },
        responses: { first: { ok: true }, second: { ok: true } },
      });
      expect(httpTransport).toHaveBeenCalledTimes(2);
    },
  );

  it("starts sibling requests concurrently, joins their outputs, and continues", async () => {
    const release = deferred();
    const bothStarted = deferred();
    let starts = 0;
    const transport: HttpTransport = async (input) => {
      starts += 1;
      if (starts === 2) bothStarted.resolve();
      await release.promise;
      const url = String(input);
      return Response.json({ source: url.endsWith("/a") ? "a" : "b" });
    };
    const events: string[] = [];
    const execution = runWorkflow(
      parallelFlow(),
      {},
      {
        httpPolicy: { resolveHostname: async () => ["93.184.216.34"] },
        httpTransport: transport,
        onNodeStart: (id) => events.push(`start:${id}`),
        onNodeEnd: (id) => events.push(`end:${id}`),
      },
    );

    await bothStarted.promise;
    expect(starts).toBe(2);
    expect(events).not.toContain("start:requests-finished");
    release.resolve();
    const result = await execution;

    expect(result.status).toBe("success");
    expect(result.finalNodeId).toBe("continue");
    expect(result.nodes["requests-finished"]).toMatchObject({
      status: "success",
      output: { first: { source: "a" }, second: { source: "b" } },
    });
    expect(result.finalEnvelope).toMatchObject({
      status: "success",
      output: { first: { source: "a" }, second: { source: "b" } },
    });
    for (const id of [
      "prepare",
      "request-a",
      "request-b",
      "requests-finished",
      "continue",
    ]) {
      expect(events.filter((event) => event === `start:${id}`)).toHaveLength(1);
      expect(events.filter((event) => event === `end:${id}`)).toHaveLength(1);
    }
  });

  it("waits for a running sibling after failure and does not execute the join", async () => {
    const releaseSlow = deferred();
    let settled = false;
    const transport: HttpTransport = async (input) => {
      if (String(input).endsWith("/a"))
        return new Response("failed", { status: 500 });
      await releaseSlow.promise;
      return Response.json({ source: "b" });
    };
    const execution = runWorkflow(
      parallelFlow(),
      {},
      {
        httpPolicy: { resolveHostname: async () => ["93.184.216.34"] },
        httpTransport: transport,
      },
    );
    void execution.then(() => {
      settled = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(settled).toBe(false);
    releaseSlow.resolve();
    const result = await execution;

    expect(result.status).toBe("failure");
    expect(result.finalNodeId).toBe("request-a");
    expect(result.nodes["request-b"].status).toBe("success");
    expect(result.nodes["requests-finished"]).toBeUndefined();
    expect(result.nodes.continue).toBeUndefined();
  });

  it("selects the first declared failed node regardless of completion order", async () => {
    const flow = parallelFlow();
    const transport: HttpTransport = async (input) => {
      if (String(input).endsWith("/a"))
        await new Promise((resolve) => setTimeout(resolve, 15));
      return new Response("failed", { status: 500 });
    };
    const result = await runWorkflow(
      flow,
      {},
      {
        httpPolicy: { resolveHostname: async () => ["93.184.216.34"] },
        httpTransport: transport,
      },
    );

    expect(result.finalNodeId).toBe("request-a");
    expect(result.nodes["request-a"].status).toBe("failure");
    expect(result.nodes["request-b"].status).toBe("failure");
  });

  it("marks an unselected conditional branch inactive without deadlocking a join", async () => {
    const flow: WorkflowDocument = {
      start: "choose",
      nodes: [
        {
          id: "choose",
          type: "condition",
          conditions: [{ route: "left", expression: "true" }],
          defaultRoute: "right",
        },
        {
          id: "left",
          type: "script",
          script: {
            source: {
              content: "export async function main() { return 'left'; }",
            },
          },
        },
        {
          id: "right",
          type: "script",
          script: {
            source: {
              content: "export async function main() { return 'right'; }",
            },
          },
        },
        {
          id: "joined",
          type: "join",
          input: { selected: { expr: "nodes.left.output" } },
        },
      ],
      connections: [
        { from: "choose", route: "left", to: "left" },
        { from: "choose", route: "right", to: "right" },
        { from: "left", to: "joined" },
        { from: "right", to: "joined" },
      ],
    };
    const result = await runWorkflow(flow, {});

    expect(result.status).toBe("success");
    expect(result.finalNodeId).toBe("joined");
    expect(result.nodes.right).toBeUndefined();
    expect(result.nodes.joined).toMatchObject({
      status: "success",
      output: { selected: "left" },
    });
  });

  it("runs one ready node at a time when sequential stepping is enabled", async () => {
    let active = 0;
    let maximum = 0;
    const steps: string[] = [];
    const result = await runWorkflow(
      parallelFlow(),
      {},
      {
        sequential: true,
        beforeNode: (id) => {
          steps.push(id);
        },
        httpPolicy: { resolveHostname: async () => ["93.184.216.34"] },
        httpTransport: async () => {
          active++;
          maximum = Math.max(maximum, active);
          await new Promise((resolve) => setTimeout(resolve, 5));
          active--;
          return Response.json({ ok: true });
        },
      },
    );
    expect(result.status).toBe("success");
    expect(maximum).toBe(1);
    expect(steps).toEqual([
      "prepare",
      "request-a",
      "request-b",
      "requests-finished",
      "continue",
    ]);
  });
});
