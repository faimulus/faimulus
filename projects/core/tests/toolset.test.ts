import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DuplicateToolsetNameError } from "../src/toolsets/catalog";
import {
  AiModelCatalog,
  ToolsetCatalog,
  MissingToolsetError,
  loadWorkflow,
  runWorkflow,
} from "../src";
import type { Toolset } from "@faimulus/driver-sdk";

const temporaryDirectories: string[] = [];

async function writeFlow(content: string): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "faimulus-mcp-"));
  temporaryDirectories.push(directory);
  const flowPath = path.join(directory, "flow.yaml");
  await fs.writeFile(flowPath, content, "utf8");
  return flowPath;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

describe("named toolsets for AI nodes", () => {
  it("scopes built-in and custom servers and lets the model discover and call tools", async () => {
    const flow = await loadWorkflow(
      await writeFlow(`start: accounting-analysis
nodes:
  - id: accounting-analysis
    type: llm-prompt
    model:
      role: accounting_analysis
    toolsetNames:
      - finance_data
      - custom_tax_data
    input:
      account:
        expr: flow.input.account
connections: []
`),
    );
    const accounting: Toolset = {
      listTools: vi.fn(async () => [
        { name: "load_entries", description: "Load account entries" },
      ]),
      callTool: vi.fn(async ({ arguments: args }) => ({
        entries: [args.account],
      })),
    };
    const tax: Toolset = {
      listTools: vi.fn(async () => [
        { name: "tax_rate", inputSchema: { type: "object" } },
      ]),
      callTool: vi.fn(async () => ({ rate: 0.21 })),
    };
    const modelCatalog = new AiModelCatalog([
      [
        "accounting_analysis",
        {
          execute: async ({ input, toolsets }) => {
            expect(Object.isFrozen(toolsets)).toBe(true);
            expect(Object.isFrozen(toolsets[0])).toBe(true);
            expect(toolsets.map(({ name }) => name)).toEqual([
              "finance_data",
              "custom_tax_data",
            ]);
            const tools = await toolsets[0].toolset.listTools();
            const entries = await toolsets[0].toolset.callTool({
              name: tools[0].name,
              arguments: { account: input.account },
            });
            const rate = await toolsets[1].toolset.callTool({
              name: "tax_rate",
              arguments: {},
            });
            return { entries, rate };
          },
        },
      ],
    ]);
    const toolsetCatalog = new ToolsetCatalog([
      ["finance_data", accounting],
      ["custom_tax_data", tax],
      ["email", { listTools: async () => [], callTool: async () => null }],
    ]);

    const output = await runWorkflow(
      flow,
      { account: "1000" },
      {
        modelCatalog,
        toolsetCatalog,
        permissions: [
          { id: "finance-load", tool: "finance_data/load_entries" },
          { id: "tax-rate", tool: "custom_tax_data/tax_rate" },
        ],
        toolPolicies: new Map([
          [
            "finance_data/load_entries",
            { tool: "finance_data/load_entries", action: "allow" },
          ],
          [
            "custom_tax_data/tax_rate",
            { tool: "custom_tax_data/tax_rate", action: "allow" },
          ],
        ]),
      },
    );

    expect(accounting.callTool).toHaveBeenCalledWith({
      name: "load_entries",
      arguments: { account: "1000" },
    });
    expect(output.finalEnvelope).toMatchObject({
      status: "success",
      output: { entries: { entries: ["1000"] }, rate: { rate: 0.21 } },
    });
  });

  it("does not expose undeclared tools requested only by an AI node", async () => {
    const flow = await loadWorkflow(
      await writeFlow(`start: mail
nodes:
  - id: mail
    type: llm-prompt
    model:
      role: mail_assistant
    toolsetNames: [email]
connections: []
`),
    );
    const modelCatalog = new AiModelCatalog([
      [
        "mail_assistant",
        {
          execute: async ({ toolsets }) => ({
            names: toolsets.map(({ name }) => name),
            tools: await toolsets[0].toolset.listTools(),
          }),
        },
      ],
    ]);
    const toolsetCatalog = new ToolsetCatalog([
      [
        "email",
        {
          listTools: async () => [{ name: "search_mail" }],
          callTool: async () => null,
        },
      ],
    ]);

    const output = await runWorkflow(
      flow,
      {},
      {
        modelCatalog,
        toolsetCatalog,
      },
    );

    expect(output.finalEnvelope).toMatchObject({
      status: "success",
      output: { names: ["email"], tools: [] },
    });
  });

  it("preflights missing toolset names before executing any model", async () => {
    const flow = await loadWorkflow(
      await writeFlow(`start: first
nodes:
  - id: first
    type: llm-prompt
    model:
      role: summarization
  - id: second
    type: llm-prompt
    model:
      role: summarization
    toolsetNames: [missing_role]
connections:
  - from: first
    to: second
`),
    );
    const execute = vi.fn(async () => null);
    const modelCatalog = new AiModelCatalog([["summarization", { execute }]]);

    await expect(
      runWorkflow(flow, {}, { modelCatalog }),
    ).rejects.toBeInstanceOf(MissingToolsetError);
    expect(execute).not.toHaveBeenCalled();
  });

  it("rejects blank and duplicate toolset names while loading", async () => {
    for (const roles of ["['   ']", "[email, email]"]) {
      const flowPath = await writeFlow(`start: invalid
nodes:
  - id: invalid
    type: llm-prompt
    model:
      role: summarization
    toolsetNames: ${roles}
connections: []
`);
      await expect(loadWorkflow(flowPath)).rejects.toThrow();
    }
  });

  it("rejects duplicate catalog registrations", () => {
    const server: Toolset = {
      listTools: async () => [],
      callTool: async () => null,
    };
    expect(
      () =>
        new ToolsetCatalog([
          ["email", server],
          ["email", server],
        ]),
    ).toThrow(DuplicateToolsetNameError);
  });

  it("returns failure envelopes when MCP calls fail inside a model", async () => {
    const flow = await loadWorkflow(
      await writeFlow(`start: broken-tools
nodes:
  - id: broken-tools
    type: llm-prompt
    model:
      role: summarization
    toolsetNames: [email]
connections: []
`),
    );
    const modelCatalog = new AiModelCatalog([
      [
        "summarization",
        {
          execute: async ({ toolsets }) =>
            toolsets[0].toolset.callTool({ name: "send", arguments: {} }),
        },
      ],
    ]);
    const toolsetCatalog = new ToolsetCatalog([
      [
        "email",
        {
          listTools: async () => [],
          callTool: async () => {
            throw new Error("MCP unavailable");
          },
        },
      ],
    ]);

    await expect(
      runWorkflow(
        flow,
        {},
        {
          modelCatalog,
          toolsetCatalog,
          permissions: [
            { id: "email-send", tool: "email/send", required: false },
          ],
          toolPolicies: new Map([
            ["email/send", { tool: "email/send", action: "allow" }],
          ]),
        },
      ),
    ).resolves.toMatchObject({
      status: "failure",
      finalEnvelope: {
        status: "failure",
        error: {
          code: "AI_MODEL_EXECUTION_FAILED",
          message: "The AI model request failed.",
          diagnosticMessage: "MCP unavailable",
        },
      },
    });
  });
});
