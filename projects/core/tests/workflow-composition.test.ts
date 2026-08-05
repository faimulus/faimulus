import { describe, expect, it, vi } from "vitest";
import { resumeWorkflow } from "../src/runners";
import { WorkflowCatalog } from "../src/workflow/catalog";
import type { WorkflowToolManifest } from "../src/workflow/contracts";
import {
  AiModelCatalog,
  InMemoryWorkflowCheckpointStore,
  runWorkflow,
  type WorkflowDocument,
} from "../src";
import type { AgentCapableModel } from "@faimulus/driver-sdk";

const echoTool: WorkflowToolManifest = {
  name: "echo",
  description: "Echo a value",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["value"],
    properties: { value: {} },
  },
};

const echoWorkflow: WorkflowDocument = {
  start: "return",
  nodes: [
    {
      id: "return",
      type: "store-save",
      input: {
        key: { value: "child-only" },
        value: { expr: "flow.input.value" },
      },
    },
  ],
  connections: [],
};

describe("composable workflows", () => {
  it("runs a manifest-named workflow as a node with isolated context", async () => {
    const catalog = new WorkflowCatalog([[echoTool, echoWorkflow]]);
    const parent: WorkflowDocument = {
      start: "child",
      nodes: [
        {
          id: "child",
          type: "workflow",
          workflow: "echo",
          input: { value: { expr: "flow.input.value" } },
        },
      ],
      connections: [],
    };

    const result = await runWorkflow(
      parent,
      { value: 42 },
      {
        workflowCatalog: catalog,
      },
    );

    expect(result.status).toBe("success");
    expect(result.finalEnvelope.output).toBe(42);
    expect(result.context?.store).toEqual({});
    expect(result.finalEnvelope.metadata).toMatchObject({ workflow: "echo" });
  });

  it("discloses and invokes an allowlisted workflow through agent tool-call", async () => {
    const executeAgentTurn = vi.fn().mockResolvedValue({
      type: "tool-calls",
      calls: [{ id: "call-1", name: "workflow/echo", arguments: { value: 7 } }],
    });
    const model = { execute: vi.fn(), executeAgentTurn } as AgentCapableModel;
    const parent: WorkflowDocument = {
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
            tool: { expr: "nodes['agent'].output.tool" },
            arguments: { expr: "nodes['agent'].output.arguments" },
          },
        },
      ],
      connections: [{ from: "agent", route: "tool", to: "call" }],
    };

    const result = await runWorkflow(
      parent,
      {},
      {
        workflowCatalog: new WorkflowCatalog([[echoTool, echoWorkflow]]),
        modelCatalog: new AiModelCatalog([["agent", model]]),
        permissions: [
          { id: "workflow-echo", tool: "workflow/echo", consent: "inherit" },
        ],
        toolPolicies: new Map([
          ["workflow/echo", { tool: "workflow/echo", action: "allow" }],
        ]),
      },
    );

    expect(result.finalEnvelope.output).toBe(7);
    expect(executeAgentTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        tools: [expect.objectContaining({ name: "workflow/echo" })],
      }),
    );
  });

  it("suspends inside a child and resumes through its parent", async () => {
    const child: WorkflowDocument = {
      start: "ask",
      nodes: [
        {
          id: "ask",
          type: "interaction-input",
          input: { prompt: { value: "Answer?" } },
        },
      ],
      connections: [],
    };
    const parent: WorkflowDocument = {
      start: "child",
      nodes: [{ id: "child", type: "workflow", workflow: "ask" }],
      connections: [],
    };
    const checkpoints = new InMemoryWorkflowCheckpointStore();
    const options = {
      workflowCatalog: new WorkflowCatalog([
        [
          {
            name: "ask",
            description: "Ask",
            inputSchema: { type: "object" },
          },
          child,
        ],
      ]),
      workflowCheckpointStore: checkpoints,
      interactionRequest: { private: true, broadcasted: true },
    };

    const suspended = await runWorkflow(parent, {}, options);
    expect(suspended.status).toBe("suspended");
    const id =
      suspended.finalEnvelope.status === "suspended"
        ? suspended.finalEnvelope.continuationId
        : "";
    await expect(checkpoints.getWorkflow(id)).resolves.toMatchObject({
      request: { private: true, broadcasted: true },
    });
    const resumed = await resumeWorkflow(id, "yes", options);

    expect(resumed.status).toBe("success");
    expect(resumed.finalNodeId).toBe("child");
    expect(resumed.finalEnvelope.output).toBe("yes");
  });

  it("enforces workflow schemas and the defensive nesting limit", async () => {
    const catalog = new WorkflowCatalog([[echoTool, echoWorkflow]]);
    const invalid: WorkflowDocument = {
      start: "child",
      nodes: [
        {
          id: "child",
          type: "workflow",
          workflow: "echo",
          input: { other: { value: true } },
        },
      ],
      connections: [],
    };
    const invalidResult = await runWorkflow(
      invalid,
      {},
      { workflowCatalog: catalog },
    );
    expect(invalidResult.finalEnvelope).toMatchObject({
      status: "failure",
      error: { code: "WORKFLOW_INPUT_VALIDATION_FAILED" },
    });

    const recursive: WorkflowDocument = {
      start: "again",
      nodes: [{ id: "again", type: "workflow", workflow: "recursive" }],
      connections: [],
    };
    const recursiveCatalog = new WorkflowCatalog([
      [
        {
          name: "recursive",
          description: "Recursive",
          inputSchema: { type: "object" },
        },
        recursive,
      ],
    ]);
    const recursiveResult = await runWorkflow(
      recursive,
      {},
      {
        workflowCatalog: recursiveCatalog,
      },
    );
    expect(recursiveResult.status).toBe("failure");
    expect(JSON.stringify(recursiveResult.finalEnvelope)).toContain(
      "WORKFLOW_NESTING_LIMIT_EXCEEDED",
    );
  });
});
