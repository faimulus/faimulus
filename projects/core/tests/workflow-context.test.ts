import { describe, expect, it, vi } from "vitest";
import { resumeWorkflow } from "../src/runners";
import {
  AiModelCatalog,
  InMemoryWorkflowCheckpointStore,
  ToolsetCatalog,
  runWorkflow,
  type WorkflowDocument,
} from "../src";
import type { AgentCapableModel } from "@faimulus/driver-sdk";

const base: WorkflowDocument = {
  start: "save",
  nodes: [
    {
      id: "save",
      type: "store-save",
      input: {
        key: { value: "answer" },
        value: { expr: "context.input.value" },
      },
    },
    { id: "read", type: "store-read", input: { key: { value: "answer" } } },
  ],
  connections: [{ from: "save", to: "read" }],
};

describe("workflow context", () => {
  it("preserves per-agent credits, reported zero, and unavailable usage", async () => {
    const executeAgentTurn = vi
      .fn()
      .mockResolvedValueOnce({
        type: "final",
        output: "a",
        usage: { creditsUsed: 1.25 },
      })
      .mockResolvedValueOnce({
        type: "final",
        output: "b",
        usage: { creditsUsed: 2.5 },
      })
      .mockResolvedValueOnce({
        type: "final",
        output: "c",
        usage: { creditsUsed: 0 },
      })
      .mockResolvedValueOnce({ type: "final", output: "d" });
    const workflow: WorkflowDocument = {
      start: "agent-a",
      nodes: ["agent-a", "agent-b", "agent-zero", "agent-unknown"].map(
        (id) => ({ id, type: "agent-request", maxSteps: 1 }),
      ),
      connections: [
        { from: "agent-a", to: "agent-b", route: "final" },
        { from: "agent-b", to: "agent-zero", route: "final" },
        { from: "agent-zero", to: "agent-unknown", route: "final" },
      ],
    };
    const result = await runWorkflow(
      workflow,
      {},
      {
        modelCatalog: new AiModelCatalog([
          [
            "general",
            { execute: vi.fn(), executeAgentTurn } as AgentCapableModel,
          ],
        ]),
      },
    );

    expect(result.nodes["agent-a"].metadata?.creditsUsed).toBe(1.25);
    expect(result.nodes["agent-b"].metadata?.creditsUsed).toBe(2.5);
    expect(result.nodes["agent-zero"].metadata?.creditsUsed).toBe(0);
    expect(result.nodes["agent-unknown"].metadata?.creditsUsed).toBeUndefined();
    expect(result.metadata.creditsUsed).toBe(3.75);
  });

  it("retains partial agent usage when the model request fails", async () => {
    const executeAgentTurn = vi.fn(
      async (request: {
        onUsage?: (usage: { creditsUsed?: number }) => void;
      }) => {
        request.onUsage?.({ creditsUsed: 0.75 });
        throw new Error("provider interrupted");
      },
    );
    const result = await runWorkflow(
      {
        start: "agent",
        nodes: [{ id: "agent", type: "agent-request", maxSteps: 1 }],
        connections: [],
      },
      {},
      {
        modelCatalog: new AiModelCatalog([
          [
            "general",
            { execute: vi.fn(), executeAgentTurn } as AgentCapableModel,
          ],
        ]),
      },
    );

    expect(result.finalEnvelope.status).toBe("failure");
    expect(result.finalEnvelope.metadata?.creditsUsed).toBe(0.75);
    expect(result.metadata.creditsUsed).toBe(0.75);
  });

  it("applies scoped launch authorization to tool calls in agent workflows", async () => {
    const executeAgentTurn = vi.fn().mockResolvedValueOnce({
      type: "tool-calls",
      calls: [
        { id: "1", name: "accounting/read", arguments: { account: "sales" } },
      ],
    });
    const model = { execute: vi.fn(), executeAgentTurn } as AgentCapableModel;
    const callTool = vi.fn(async () => ({ balance: 7 }));
    const workflow: WorkflowDocument = {
      start: "agent",
      nodes: [
        {
          id: "agent",
          type: "agent-request",
          model: { role: "agent" },
          maxSteps: 1,
        },
        {
          id: "call",
          type: "tool-call",
          input: {
            tool: { expr: "nodes.agent.output.tool" },
            arguments: { expr: "nodes.agent.output.arguments" },
          },
        },
      ],
      connections: [{ from: "agent", route: "tool", to: "call" }],
    };
    const authorization = {
      trigger: "webhook" as const,
      principal: { id: "ada", type: "user" as const },
      issuedAt: "2026-07-19T00:00:00.000Z",
      grants: [
        {
          capabilityId: "account-read",
          tool: "accounting/read",
          arguments: {
            type: "object",
            properties: { account: { const: "sales" } },
          },
        },
      ],
    };

    const result = await runWorkflow(
      workflow,
      {},
      {
        modelCatalog: new AiModelCatalog([["agent", model]]),
        toolsetCatalog: new ToolsetCatalog([
          [
            "accounting",
            {
              listTools: async () => [{ name: "read" }],
              callTool,
            },
          ],
        ]),
        permissions: [{ id: "account-read", tool: "accounting/read" }],
        toolPolicies: new Map([
          ["accounting/read", { tool: "accounting/read", action: "allow" }],
        ]),
        authorization,
      },
    );

    expect(result.status).toBe("success");
    expect(result.finalEnvelope).toMatchObject({
      status: "success",
      output: { balance: 7 },
    });
    expect(callTool).toHaveBeenCalledOnce();
  });

  it("creates a context and persists values through explicit store nodes", async () => {
    const result = await runWorkflow(base, { value: 42 });
    expect(result.status).toBe("success");
    expect(result.finalEnvelope).toMatchObject({
      status: "success",
      output: 42,
    });
    expect(result.context?.store.answer).toBe(42);
    expect(result.context?.history.map((entry) => entry.nodeId)).toEqual([
      "save",
      "read",
    ]);
  });

  it("runs an explicit tool loop and exposes namespaced tools", async () => {
    const executeAgentTurn = vi
      .fn()
      .mockResolvedValueOnce({
        type: "tool-calls",
        calls: [{ id: "1", name: "data/lookup", arguments: { id: 7 } }],
      })
      .mockResolvedValueOnce({ type: "final", output: "done" });
    const model = { execute: vi.fn(), executeAgentTurn } as AgentCapableModel;
    const callTool = vi.fn(async () => ({ name: "seven" }));
    const workflow: WorkflowDocument = {
      start: "agent",
      nodes: [
        {
          id: "agent",
          type: "agent-request",
          model: { role: "agent" },
          maxSteps: 2,
        },
        {
          id: "tool",
          type: "tool-call",
          input: {
            tool: { expr: "nodes.agent.output.tool" },
            arguments: { expr: "nodes.agent.output.arguments" },
            callId: { expr: "nodes.agent.output.callId" },
          },
        },
      ],
      connections: [
        { from: "agent", route: "tool", to: "tool" },
        { from: "tool", to: "agent" },
      ],
    };
    const result = await runWorkflow(
      workflow,
      {},
      {
        modelCatalog: new AiModelCatalog([["agent", model]]),
        toolsetCatalog: new ToolsetCatalog([
          ["data", { listTools: async () => [{ name: "lookup" }], callTool }],
        ]),
        permissions: [
          { id: "data-lookup", tool: "data/lookup", consent: "inherit" },
        ],
        toolPolicies: new Map([
          ["data/lookup", { tool: "data/lookup", action: "allow" }],
        ]),
      },
    );
    expect(result.status).toBe("success");
    expect(result.finalEnvelope).toMatchObject({
      route: "final",
      output: { output: "done" },
    });
    expect(callTool).toHaveBeenCalledWith({
      name: "lookup",
      arguments: { id: 7 },
    });
    expect(executeAgentTurn).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        messages: [
          {
            role: "user",
            content: JSON.stringify({ input: {}, store: {}, history: [] }),
          },
          {
            role: "assistant",
            toolCall: {
              id: "1",
              name: "data/lookup",
              arguments: { id: 7 },
            },
          },
          {
            role: "tool",
            toolCallId: "1",
            name: "data/lookup",
            content: JSON.stringify({ name: "seven" }),
          },
        ],
      }),
    );
  });

  it("suspends and resumes generic interaction input with a single-use checkpoint", async () => {
    const store = new InMemoryWorkflowCheckpointStore();
    const workflow: WorkflowDocument = {
      start: "agent",
      nodes: [
        {
          id: "agent",
          type: "agent-request",
          model: { role: "agent" },
          maxSteps: 2,
        },
        {
          id: "human",
          type: "interaction-input",
          input: { prompt: { expr: "nodes.agent.output.prompt" } },
        },
      ],
      connections: [
        { from: "agent", route: "interaction", to: "human" },
        { from: "human", to: "agent" },
      ],
    };
    const executeAgentTurn = vi
      .fn()
      .mockResolvedValueOnce({ type: "interaction", prompt: "Which account?" })
      .mockResolvedValueOnce({ type: "final", output: "accepted" });
    const options = {
      workflowCheckpointStore: store,
      modelCatalog: new AiModelCatalog([
        ["agent", { execute: vi.fn(), executeAgentTurn } as AgentCapableModel],
      ]),
    };
    const suspended = await runWorkflow(workflow, {}, options);
    expect(suspended.status).toBe("suspended");
    const id =
      suspended.finalEnvelope.status === "suspended"
        ? suspended.finalEnvelope.continuationId
        : "";
    const resumed = await resumeWorkflow(id, "4000", options);
    expect(resumed.status).toBe("success");
    await expect(resumeWorkflow(id, "again", options)).rejects.toThrow(
      "already consumed",
    );
  });

  it("aggregates grouped interaction questions by stable id", async () => {
    const store = new InMemoryWorkflowCheckpointStore();
    const workflow: WorkflowDocument = {
      start: "questions",
      nodes: [
        {
          id: "questions",
          type: "interaction-input",
          input: {
            questions: {
              value: [
                { id: "name", prompt: "Your name?" },
                { id: "confirm", kind: "approval", prompt: "Continue?" },
              ],
            },
          },
        },
      ],
      connections: [],
    };
    const options = { workflowCheckpointStore: store };
    const suspended = await runWorkflow(workflow, {}, options);
    const id =
      suspended.finalEnvelope.status === "suspended"
        ? suspended.finalEnvelope.continuationId
        : "";
    await expect(
      resumeWorkflow(id, { name: "Ada", confirm: "yes" }, options),
    ).rejects.toThrow("must be boolean");
    const resumed = await resumeWorkflow(
      id,
      { name: "Ada", confirm: true },
      options,
    );
    expect(resumed.finalEnvelope).toMatchObject({
      status: "success",
      output: { name: "Ada", confirm: true },
    });
  });
});
