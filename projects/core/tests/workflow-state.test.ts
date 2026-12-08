import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AgentCapableModel } from "@faimulus/driver-sdk";
import {
  AiModelCatalog,
  InMemoryWorkflowCheckpointStore,
  ToolsetCatalog,
  loadWorkflow,
  runWorkflow,
  type WorkflowDocument,
} from "../src";
import { resumeWorkflow } from "../src/runners";
import { snapshotWorkflowState } from "../src/runners/built-in/state";
import { SqliteRunStore } from "../src/runtime/runs/sqlite/run-store";
import { WorkflowCatalog } from "../src/workflow/catalog";

const meetingFlow = path.resolve(
  "../../tests/fixtures/workflow-state/meeting-approval.yaml",
);
const proposal = { start: "2027-01-04T10:00:00Z" };

function calendar() {
  const callTool = vi
    .fn()
    .mockResolvedValueOnce(proposal)
    .mockResolvedValueOnce({ created: true });
  const names = ["check-availability", "create-event"];
  const toolsetCatalog = new ToolsetCatalog([
    [
      "calendar",
      { listTools: async () => names.map((name) => ({ name })), callTool },
    ],
  ]);
  const permissions = names.map((name) => ({
    id: name,
    tool: `calendar/${name}`,
    consent: "inherit" as const,
  }));
  const toolPolicies = new Map(
    permissions.map(({ tool }) => [tool, { tool, action: "allow" as const }]),
  );
  return { callTool, toolsetCatalog, permissions, toolPolicies };
}

describe("declared workflow state", () => {
  it("rejects undeclared state bindings before executing a workflow", async () => {
    const workflow = await loadWorkflow(meetingFlow);
    delete workflow.state!.meetingProposal;
    await expect(runWorkflow(workflow, {})).rejects.toThrow(
      /writes undeclared state field 'meetingProposal'.*reads undeclared state field 'meetingProposal'/,
    );
  });

  it("rejects multiple writers, including writers on different routes", async () => {
    const workflow = await loadWorkflow(meetingFlow);
    workflow.nodes.at(-1)!.writeState = { meetingProposal: { from: "output" } };
    await expect(runWorkflow(workflow, {})).rejects.toThrow(
      "State field 'meetingProposal' has multiple writers",
    );
  });

  it("validates schemas and starting values even on fields that are not read", async () => {
    const workflow = await loadWorkflow(meetingFlow);
    workflow.state!.extra = { schema: { type: "integer" }, initial: "one" };
    await expect(runWorkflow(workflow, {})).rejects.toThrow(
      "Initial value of state field 'extra' does not match its schema",
    );
    workflow.state!.extra = { schema: { type: "unknown" } };
    await expect(runWorkflow(workflow, {})).rejects.toThrow(
      "Invalid definition of state field 'extra'",
    );
  });

  it("restores the meeting proposal after reopening SQLite and creates the event once", async () => {
    const directory = await fs.mkdtemp(
      path.join(os.tmpdir(), "faimulus-state-"),
    );
    const filename = path.join(directory, "runs.db");
    let store = new SqliteRunStore(filename);
    try {
      const tools = calendar();
      const result = await runWorkflow(
        await loadWorkflow(meetingFlow),
        {},
        {
          ...tools,
          workflowCheckpointStore: store,
        },
      );
      expect(result.finalEnvelope).toMatchObject({
        status: "suspended",
        request: {
          questions: [
            { prompt: `Schedule the meeting for ${proposal.start}?` },
          ],
        },
      });
      if (result.finalEnvelope.status !== "suspended")
        throw new Error("Expected suspension");
      const { continuationId } = result.finalEnvelope;
      expect((await store.getWorkflow(continuationId))?.state).toEqual({
        meetingProposal: proposal,
      });
      store.close();
      store = new SqliteRunStore(filename);

      const resumed = await resumeWorkflow(continuationId, "yes", {
        ...tools,
        workflowCheckpointStore: store,
      });
      expect(resumed.finalEnvelope).toMatchObject({
        status: "success",
        output: { created: true },
      });
      expect(tools.callTool.mock.calls).toEqual([
        [{ name: "check-availability", arguments: {} }],
        [{ name: "create-event", arguments: proposal }],
      ]);
      expect(await store.getWorkflow(continuationId)).toBeUndefined();
    } finally {
      store.close();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it("accepts an immediate answer without coupling the consumer to the producer ID", async () => {
    const workflow = await loadWorkflow(meetingFlow);
    workflow.start = "availability-v2";
    workflow.nodes[0].id = workflow.start;
    workflow.connections[0].from = workflow.start;
    const tools = calendar();
    const result = await runWorkflow(
      workflow,
      {},
      {
        ...tools,
        interactionCallback: async () => ({ status: "answered", answer: "no" }),
      },
    );
    expect(result.finalEnvelope).toMatchObject({
      status: "success",
      output: { created: false },
    });
    expect(tools.callTool).toHaveBeenCalledTimes(1);
  });

  it("publishes a deferred tool call's output only after approval", async () => {
    const workflow = await loadWorkflow(meetingFlow);
    workflow.nodes = workflow.nodes.slice(0, 2);
    workflow.connections = workflow.connections.slice(0, 1);
    const tools = calendar();
    const options = {
      ...tools,
      toolPolicies: new Map([
        [
          "calendar/check-availability",
          { tool: "calendar/check-availability", action: "ask" as const },
        ],
      ]),
      workflowCheckpointStore: new InMemoryWorkflowCheckpointStore(),
    };
    const suspended = await runWorkflow(workflow, {}, options);
    if (suspended.finalEnvelope.status !== "suspended")
      throw new Error("Expected suspension");
    const { continuationId } = suspended.finalEnvelope;
    expect(
      (await options.workflowCheckpointStore.getWorkflow(continuationId))
        ?.state,
    ).toEqual({});
    expect(tools.callTool).not.toHaveBeenCalled();

    const result = await resumeWorkflow(continuationId, true, options);
    expect(result.finalEnvelope).toMatchObject({
      status: "success",
      output: `Schedule the meeting for ${proposal.start}?`,
    });
    expect(tools.callTool).toHaveBeenCalledTimes(1);
  });

  it.each(["left", "right"])(
    "keeps both parallel writes when %s finishes first",
    async (first) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const workflow: WorkflowDocument = {
        start: "start",
        state: { left: { schema: true }, right: { schema: true } },
        nodes: [
          { id: "start", type: "map", mapping: { template: {} } },
          ...["left", "right"].map((name) => ({
            id: name,
            type: "map" as const,
            mapping: { template: name },
            writeState: { [name]: { from: "output" as const } },
          })),
          {
            id: "join",
            type: "join",
            input: { a: { fromState: "left" }, b: { fromState: "right" } },
          },
        ],
        connections: [
          { from: "start", to: "left" },
          { from: "start", to: "right" },
          { from: "left", to: "join" },
          { from: "right", to: "join" },
        ],
      };
      const result = await runWorkflow(
        workflow,
        {},
        {
          onNodeStart: (nodeId) => {
            if (["left", "right"].includes(nodeId) && nodeId !== first)
              return gate;
          },
          onNodeEnd: (nodeId) => {
            if (nodeId === first) release();
          },
        },
      );
      expect(result.finalEnvelope.output).toEqual({ a: "left", b: "right" });
    },
  );

  it("distinguishes an unset field from a null initial value after a skipped route", async () => {
    const workflow: WorkflowDocument = {
      start: "choose",
      state: { message: { schema: { type: ["string", "null"] } } },
      nodes: [
        {
          id: "choose",
          type: "condition",
          conditions: [{ route: "write", expression: "false" }],
          defaultRoute: "skip",
        },
        {
          id: "write",
          type: "map",
          mapping: { template: "updated" },
          writeState: { message: { from: "output" } },
        },
        {
          id: "read",
          type: "join",
          input: { message: { fromState: "message" } },
        },
      ],
      connections: [
        { from: "choose", to: "write", route: "write" },
        { from: "choose", to: "read", route: "skip" },
        { from: "write", to: "read" },
      ],
    };
    const missing = await runWorkflow(workflow, {});
    expect(missing.finalEnvelope).toMatchObject({
      status: "failure",
      error: {
        code: "WORKFLOW_STATE_UNSET",
        details: { nodeId: "read", field: "message", input: "message" },
      },
    });
    workflow.state!.message.initial = null;
    expect((await runWorkflow(workflow, {})).finalEnvelope.output).toEqual({
      message: null,
    });
  });

  it("rejects an entire patch if one field fails validation", async () => {
    const result = await runWorkflow(
      {
        start: "write",
        state: {
          first: { schema: true, initial: "original" },
          second: { schema: { type: "number" } },
        },
        nodes: [
          {
            id: "write",
            type: "map",
            mapping: { template: "replacement" },
            writeState: {
              first: { from: "output" },
              second: { from: "output" },
            },
          },
        ],
        connections: [],
      },
      {},
    );
    expect(result.finalEnvelope).toMatchObject({
      status: "failure",
      error: { code: "WORKFLOW_STATE_INVALID", details: { field: "second" } },
    });
    expect(snapshotWorkflowState(result.context!)).toEqual({
      first: "original",
    });
  });

  it("rejects values that a JSON checkpoint would silently change", async () => {
    const result = await runWorkflow(
      {
        start: "write",
        state: { result: { schema: true } },
        nodes: [
          {
            id: "write",
            type: "map",
            mapping: { template: { $expr: "({ item: undefined })" } },
            writeState: { result: { from: "output" } },
          },
        ],
        connections: [],
      },
      {},
    );
    expect(result.finalEnvelope).toMatchObject({
      status: "failure",
      error: { code: "WORKFLOW_STATE_INVALID" },
    });
  });

  it("copies values when writing and reading, and keeps state out of the legacy context", async () => {
    const result = await runWorkflow(
      {
        start: "write",
        state: { item: { schema: { type: "object" } } },
        nodes: [
          {
            id: "write",
            type: "map",
            mapping: { template: { count: 1 } },
            writeState: { item: { from: "output" } },
          },
          {
            id: "mutate",
            type: "map",
            input: {
              item: { fromState: "item" },
              output: { expr: "nodes.write.output" },
            },
            mapping: {
              template: {
                $expr: "(input.item.count = 2, input.output.count = 3)",
              },
            },
          },
          {
            id: "read",
            type: "map",
            input: {
              item: { fromState: "item" },
              legacy: { expr: "'state' in context" },
            },
            mapping: { template: { $expr: "input" } },
          },
        ],
        connections: [
          { from: "write", to: "mutate" },
          { from: "mutate", to: "read" },
        ],
      },
      {},
    );
    expect(result.finalEnvelope.output).toEqual({
      item: { count: 1 },
      legacy: false,
    });
  });

  it("keeps a child state separate while completing a suspended child call in its parent", async () => {
    const child: WorkflowDocument = {
      start: "ask",
      state: { answer: { schema: { type: "string" }, initial: "Child?" } },
      nodes: [
        {
          id: "ask",
          type: "interaction-input",
          input: { prompt: { fromState: "answer" } },
          writeState: { answer: { from: "output" } },
        },
        {
          id: "return",
          type: "map",
          input: { answer: { fromState: "answer" } },
          mapping: { template: { $expr: "input.answer" } },
        },
      ],
      connections: [{ from: "ask", to: "return" }],
    };
    const parent: WorkflowDocument = {
      start: "child",
      state: {
        answer: { schema: true, initial: "parent" },
        result: { schema: { type: "string" } },
      },
      nodes: [
        {
          id: "child",
          type: "workflow",
          workflow: "ask",
          writeState: { result: { from: "output" } },
        },
        {
          id: "return",
          type: "map",
          input: {
            answer: { fromState: "answer" },
            result: { fromState: "result" },
          },
          mapping: { template: { $expr: "input" } },
        },
      ],
      connections: [{ from: "child", to: "return" }],
    };
    const options = {
      workflowCatalog: new WorkflowCatalog([
        [
          { name: "ask", description: "Ask", inputSchema: { type: "object" } },
          child,
        ],
      ]),
      workflowCheckpointStore: new InMemoryWorkflowCheckpointStore(),
    };
    const suspended = await runWorkflow(parent, {}, options);
    expect(suspended.finalEnvelope).toMatchObject({
      status: "suspended",
      request: { questions: [{ prompt: "Child?" }] },
    });
    if (suspended.finalEnvelope.status !== "suspended")
      throw new Error("Expected suspension");
    const resumed = await resumeWorkflow(
      suspended.finalEnvelope.continuationId,
      "child",
      options,
    );
    expect(resumed.finalEnvelope.output).toEqual({
      answer: "parent",
      result: "child",
    });
  });

  it("reads the previous committed value and replaces it in a controlled agent loop", async () => {
    const executeAgentTurn = vi
      .fn()
      .mockResolvedValueOnce({
        type: "tool-calls",
        calls: [{ id: "1", name: "data/lookup", arguments: {} }],
      })
      .mockResolvedValueOnce({
        type: "tool-calls",
        calls: [{ id: "2", name: "data/lookup", arguments: {} }],
      })
      .mockResolvedValueOnce({ type: "final", output: "done" });
    const model = { execute: vi.fn(), executeAgentTurn } as AgentCapableModel;
    const callTool = vi
      .fn()
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 2 });
    const workflow: WorkflowDocument = {
      start: "agent",
      state: { counter: { schema: { type: "object" }, initial: { count: 0 } } },
      nodes: [
        {
          id: "agent",
          type: "agent-request",
          model: { role: "agent" },
          maxSteps: 3,
        },
        {
          id: "lookup",
          type: "tool-call",
          input: {
            tool: { value: "data/lookup" },
            arguments: { fromState: "counter" },
          },
          writeState: { counter: { from: "output" } },
        },
      ],
      connections: [
        { from: "agent", to: "lookup", route: "tool" },
        { from: "lookup", to: "agent" },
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
          { id: "lookup", tool: "data/lookup", consent: "inherit" },
        ],
        toolPolicies: new Map([
          ["data/lookup", { tool: "data/lookup", action: "allow" }],
        ]),
      },
    );
    expect(result.status).toBe("success");
    expect(callTool.mock.calls).toEqual([
      [{ name: "lookup", arguments: { count: 0 } }],
      [{ name: "lookup", arguments: { count: 1 } }],
    ]);
    expect(snapshotWorkflowState(result.context!)).toEqual({
      counter: { count: 2 },
    });
  });
});
