import { describe, expect, it, vi } from "vitest";
import type { AgentCapableModel } from "@faimulus/driver-sdk";
import {
  AiModelCatalog,
  MemoryCatalog,
  loadWorkflow,
  runWorkflow,
  type WorkflowDocument,
} from "../src";
import { resumeWorkflow } from "../src/runners";
import { WorkflowCatalog } from "../src/workflow/catalog";
import { SqliteRunStore } from "../src/runtime/runs/sqlite/run-store";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const voiceResources = {
  voice: {
    type: "memory-file-read",
    input: { memory: { fromInput: "voiceFile" } },
  },
} satisfies WorkflowDocument["resources"];

function fileMemory(content: string) {
  const read = vi.fn(async () => content);
  const memoryCatalog = new MemoryCatalog([
    ["voice-file", { kind: "file", readonly: true, read, write: vi.fn() }],
  ]);
  return { read, memoryCatalog };
}

describe("workflow input sources", () => {
  it("loads YAML, resolves whole inputs and fields, and shares a lazy read across branches", async () => {
    const dir = await mkdtemp(join(tmpdir(), "faimulus-inputs-"));
    try {
      const file = join(dir, "workflow.yaml");
      await writeFile(
        file,
        `
start: draft
resources:
  voice:
    type: memory-file-read
    input:
      memory: { fromInput: voiceFile }
  unused:
    type: memory-file-read
    input:
      memory: { value: not-registered }
nodes:
  - id: draft
    type: map
    input:
      original: { fromInput: true }
    mapping: { template: { $expr: input.original } }
  - id: first
    type: map
    input:
      text: { fromPrevious: question }
      voice: { fromResource: voice }
    mapping: { template: { $expr: input } }
  - id: second
    type: map
    input:
      draft: { fromPrevious: true }
      voice: { fromResource: voice }
    mapping: { template: { $expr: input } }
connections:
  - { from: draft, to: first }
  - { from: draft, to: second }
`,
      );
      const workflow = await loadWorkflow(file);
      const input = { question: null, voiceFile: "voice-file" };
      const memory = fileMemory("warm");
      const result = await runWorkflow(workflow, input, memory);
      expect(result.status).toBe("success");
      expect(result.context?.nodes.first.output).toEqual({
        text: null,
        voice: "warm",
      });
      expect(result.context?.nodes.second.output).toEqual({
        draft: input,
        voice: "warm",
      });
      expect(memory.read).toHaveBeenCalledTimes(1);

      workflow.nodes[0].input = { bad: { fromResource: "missing" } };
      await expect(runWorkflow(workflow, input, memory)).rejects.toThrow(
        "unknown resource 'missing'",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("requires exactly one active predecessor and rejects missing fields", async () => {
    const workflow: WorkflowDocument = {
      start: "start",
      nodes: [
        { id: "start", type: "map", mapping: { template: {} } },
        { id: "left", type: "map", mapping: { template: {} } },
        { id: "right", type: "map", mapping: { template: {} } },
        {
          id: "end",
          type: "map",
          input: { source: { fromPrevious: true } },
          mapping: { template: { $expr: "input.source" } },
        },
      ],
      connections: [
        { from: "start", to: "left" },
        { from: "start", to: "right" },
        { from: "left", to: "end" },
        { from: "right", to: "end" },
      ],
    };
    expect((await runWorkflow(workflow, {})).finalEnvelope).toMatchObject({
      status: "failure",
      error: { code: "WORKFLOW_PREVIOUS_UNAVAILABLE" },
    });
    workflow.nodes[0].input = { missing: { fromInput: "missing" } };
    expect((await runWorkflow(workflow, {})).finalEnvelope).toMatchObject({
      status: "failure",
      error: { code: "WORKFLOW_INPUT_FIELD_MISSING" },
    });
  });

  it("restores independent child and parent resource snapshots after reopening SQLite", async () => {
    const child: WorkflowDocument = {
      start: "ask",
      resources: voiceResources,
      nodes: [
        {
          id: "ask",
          type: "interaction-input",
          input: { prompt: { fromResource: "voice" } },
        },
        {
          id: "childResult",
          type: "map",
          input: {
            answer: { fromPrevious: true },
            voice: { fromResource: "voice" },
          },
          mapping: { template: { $expr: "input" } },
        },
      ],
      connections: [{ from: "ask", to: "childResult" }],
    };
    const parent: WorkflowDocument = {
      start: "call",
      resources: { ...voiceResources, late: voiceResources.voice },
      nodes: [
        {
          id: "call",
          type: "workflow",
          workflow: "child",
          input: {
            voiceFile: { fromInput: "voiceFile" },
            parentVoice: { fromResource: "voice" },
          },
        },
        {
          id: "reply",
          type: "map",
          input: {
            child: { fromPrevious: true },
            parentVoice: { fromResource: "voice" },
            late: { fromResource: "late" },
          },
          mapping: { template: { $expr: "input" } },
        },
      ],
      connections: [{ from: "call", to: "reply" }],
    };
    const workflowCatalog = new WorkflowCatalog([
      [
        {
          name: "child",
          description: "Child",
          inputSchema: { type: "object" },
        },
        child,
      ],
    ]);
    const dir = await mkdtemp(join(tmpdir(), "faimulus-resource-checkpoint-"));
    const filename = join(dir, "runs.db");
    const before = fileMemory("before");
    const after = fileMemory("after");
    let store = new SqliteRunStore(filename);
    try {
      const suspended = (
        await runWorkflow(
          parent,
          { voiceFile: "voice-file" },
          {
            ...before,
            workflowCatalog,
            workflowCheckpointStore: store,
          },
        )
      ).finalEnvelope;
      if (suspended.status !== "suspended")
        throw new Error(JSON.stringify(suspended));
      expect(before.read).toHaveBeenCalledTimes(2);
      store.close();
      store = new SqliteRunStore(filename);
      const resumed = await resumeWorkflow(suspended.continuationId, "yes", {
        ...after,
        workflowCatalog,
        workflowCheckpointStore: store,
      });
      expect(resumed.finalEnvelope.output).toEqual({
        child: { answer: "yes", voice: "before" },
        parentVoice: "before",
        late: "after",
      });
      expect(after.read).toHaveBeenCalledTimes(1);
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("passes the response as previous in a resumed routed workflow", async () => {
    const workflow: WorkflowDocument = {
      start: "ask",
      nodes: [
        {
          id: "ask",
          type: "interaction-input",
          input: { prompt: { value: "Continue?" } },
        },
        {
          id: "agent",
          type: "agent-request",
          model: { role: "agent" },
          maxSteps: 2,
          input: {
            direct: { fromPrevious: true },
            expr: { expr: "previous.output" },
          },
        },
      ],
      connections: [
        { from: "ask", to: "agent" },
        { from: "agent", to: "ask", route: "interaction" },
      ],
    };
    const executeAgentTurn = vi.fn<AgentCapableModel["executeAgentTurn"]>(
      async () => ({
        type: "final" as const,
        output: "done",
      }),
    );
    const model = { execute: vi.fn(), executeAgentTurn };
    const workflowCheckpointStore = new SqliteRunStore(":memory:");
    const options = {
      modelCatalog: new AiModelCatalog([["agent", model]]),
      workflowCheckpointStore,
    };
    try {
      const immediate = await runWorkflow(
        workflow,
        {},
        {
          ...options,
          interactionCallback: async () => ({
            status: "answered",
            answer: "yes",
          }),
        },
      );
      expect(immediate.status).toBe("success");
      const evaluatedInput = () => {
        const message = executeAgentTurn.mock.lastCall?.[0].messages[0];
        if (message?.role !== "user") throw new Error("Expected user message");
        return JSON.parse(message.content).input;
      };
      expect(evaluatedInput()).toEqual({ direct: "yes", expr: "yes" });
      const { finalEnvelope } = await runWorkflow(workflow, {}, options);
      if (finalEnvelope.status !== "suspended")
        throw new Error(JSON.stringify(finalEnvelope));
      const resumed = await resumeWorkflow(
        finalEnvelope.continuationId,
        "yes",
        options,
      );
      expect(resumed.status).toBe("success");
      expect(evaluatedInput()).toEqual({ direct: "yes", expr: "yes" });
    } finally {
      workflowCheckpointStore.close();
    }
  });
});
