import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DuplicateAiModelRoleError,
  MissingAiModelError,
} from "../src/ai/catalog";
import { AiModelCatalog, loadWorkflow, runWorkflow } from "../src";
import type { AiModel } from "@faimulus/driver-sdk";

const temporaryDirectories: string[] = [];

async function writeFlow(content: string): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "faimulus-ai-"));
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

describe("AI models", () => {
  it("uses a default model for missing roles and prefers explicit registrations", () => {
    const fallback: AiModel = { execute: vi.fn(async () => "fallback") };
    const explicit: AiModel = { execute: vi.fn(async () => "explicit") };
    const catalog = new AiModelCatalog([
      ["general", fallback],
      ["summarization", explicit],
    ]);

    expect(catalog.has("summarization")).toBe(true);
    expect(catalog.has("accounting_search")).toBe(true);
    expect(catalog.has("custom_role")).toBe(true);
    expect(catalog.get("summarization")).toBe(explicit);
    expect(catalog.get("accounting_search")).toBe(fallback);
    expect(catalog.get("custom_role")).toBe(fallback);
  });

  it("does not resolve missing roles without a default model", () => {
    const catalog = new AiModelCatalog();

    expect(catalog.has("custom_role")).toBe(false);
    expect(() => catalog.get("custom_role")).toThrow(MissingAiModelError);
  });

  it("selects models by built-in and custom roles and chains their output", async () => {
    const flow = await loadWorkflow(
      await writeFlow(`start: summarize
nodes:
  - id: summarize
    type: llm-prompt
    model:
      role: summarization
    prompt:
      template: Summarize this.
    input:
      document:
        expr: flow.input.document
  - id: enrich
    type: llm-prompt
    model:
      role: custom_enrichment
    input:
      summary:
        expr: previous.output.summary
connections:
  - from: summarize
    to: enrich
`),
    );
    const summarize: AiModel = {
      execute: vi.fn(async (request) => {
        request.onUsage?.({ creditsUsed: 0.002 });
        return { summary: `Summary: ${request.input.document}` };
      }),
    };
    const enrich: AiModel = {
      execute: vi.fn(async (request) => {
        request.onUsage?.({ creditsUsed: 0.003 });
        return { result: `${request.input.summary}!` };
      }),
    };
    const catalog = new AiModelCatalog([
      ["summarization", summarize],
      ["custom_enrichment", enrich],
    ]);

    const output = await runWorkflow(
      flow,
      { document: "ledger" },
      { modelCatalog: catalog },
    );

    expect(summarize.execute).toHaveBeenCalledWith({
      input: { document: "ledger" },
      modelRole: "summarization",
      nodeId: "summarize",
      prompt: { template: "Summarize this." },
      toolsets: [],
      onUsage: expect.any(Function),
    });
    expect(output.nodes.summarize).toMatchObject({
      status: "success",
      output: { summary: "Summary: ledger" },
    });
    expect(output.finalEnvelope).toMatchObject({
      status: "success",
      output: { result: "Summary: ledger!" },
    });
    expect(output.metadata.creditsUsed).toBeCloseTo(0.005);
  });

  it("loads llm prompts from external markdown files", async () => {
    const directory = await fs.mkdtemp(
      path.join(os.tmpdir(), "faimulus-ai-prompt-"),
    );
    temporaryDirectories.push(directory);
    await fs.writeFile(
      path.join(directory, "summarize.md"),
      "Summarize this from Markdown.\n",
      "utf8",
    );
    const flowPath = path.join(directory, "flow.yaml");
    await fs.writeFile(
      flowPath,
      `start: summarize
nodes:
  - id: summarize
    type: llm-prompt
    model:
      role: summarization
    prompt:
      inline: summarize.md
connections: []
`,
      "utf8",
    );
    const flow = await loadWorkflow(flowPath);
    const summarize: AiModel = {
      execute: vi.fn(async () => ({ summary: "ok" })),
    };
    const catalog = new AiModelCatalog([["summarization", summarize]]);

    await runWorkflow(flow, {}, { modelCatalog: catalog });

    expect(summarize.execute).toHaveBeenCalledWith({
      input: {},
      modelRole: "summarization",
      nodeId: "summarize",
      prompt: { template: "Summarize this from Markdown.\n" },
      toolsets: [],
      onUsage: expect.any(Function),
    });
  });

  it("preflights all roles before executing a model", async () => {
    const flow = await loadWorkflow(
      await writeFlow(`start: available
nodes:
  - id: available
    type: llm-prompt
    model:
      role: summarization
  - id: missing
    type: llm-prompt
    model:
      role: accounting_search
connections:
  - from: available
    to: missing
`),
    );
    const execute = vi.fn(async () => "not reached");
    const catalog = new AiModelCatalog([["summarization", { execute }]]);

    await expect(
      runWorkflow(flow, {}, { modelCatalog: catalog }),
    ).rejects.toBeInstanceOf(MissingAiModelError);
    expect(execute).not.toHaveBeenCalled();
  });

  it("defaults an omitted model to general and rejects an empty role", async () => {
    const defaultFlow = await loadWorkflow(
      await writeFlow(`start: valid
nodes:
  - id: valid
    type: llm-prompt
connections: []
`),
    );
    const execute = vi.fn(async () => "general");
    await runWorkflow(
      defaultFlow,
      {},
      {
        modelCatalog: new AiModelCatalog([["general", { execute }]]),
      },
    );
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ modelRole: "general" }),
    );

    const flowPath = await writeFlow(`start: invalid
nodes:
  - id: invalid
    type: llm-prompt
    model:
      role: '   '
connections: []
`);
    await expect(loadWorkflow(flowPath)).rejects.toThrow();
  });

  it("routes ai-router string and object outputs", async () => {
    const flow = await loadWorkflow(
      await writeFlow(`start: classify
nodes:
  - id: classify
    type: ai-router
    model:
      role: router
    routes:
      invoice: {}
      receipt: {}
      unknown: {}
  - id: invoice
    type: script
    script:
      source:
        content: "export async function main() { return { handled: 'invoice' }; }"
connections:
  - from: classify
    route: invoice
    to: invoice
`),
    );
    const stringCatalog = new AiModelCatalog([
      ["router", { execute: async () => "invoice" }],
    ]);
    const objectCatalog = new AiModelCatalog([
      [
        "router",
        { execute: async () => ({ route: "invoice", confidence: 0.9 }) },
      ],
    ]);

    await expect(
      runWorkflow(flow, {}, { modelCatalog: stringCatalog }),
    ).resolves.toMatchObject({ status: "success", finalNodeId: "invoice" });
    await expect(
      runWorkflow(flow, {}, { modelCatalog: objectCatalog }),
    ).resolves.toMatchObject({ status: "success", finalNodeId: "invoice" });
  });

  it("returns a ROUTE_NOT_FOUND failure for unknown ai-router routes", async () => {
    const flow = await loadWorkflow(
      await writeFlow(`start: classify
nodes:
  - id: classify
    type: ai-router
    model:
      role: router
    routes:
      invoice: {}
      unknown: {}
connections: []
`),
    );
    const catalog = new AiModelCatalog([
      ["router", { execute: async () => "receipt" }],
    ]);

    const output = await runWorkflow(flow, {}, { modelCatalog: catalog });

    expect(output.status).toBe("failure");
    expect(output.finalEnvelope).toMatchObject({
      status: "failure",
      error: { code: "ROUTE_NOT_FOUND" },
    });
  });

  it("rejects duplicate catalog entries", () => {
    const model: AiModel = { execute: async () => null };
    expect(
      () =>
        new AiModelCatalog([
          ["summarization", model],
          ["summarization", model],
        ]),
    ).toThrow(DuplicateAiModelRoleError);
  });

  it("returns a failure envelope when a model fails", async () => {
    const flow = await loadWorkflow(
      await writeFlow(`start: broken-ai
nodes:
  - id: broken-ai
    type: llm-prompt
    model:
      role: summarization
connections: []
`),
    );
    const catalog = new AiModelCatalog([
      [
        "summarization",
        {
          execute: async () => {
            throw new Error("model unavailable");
          },
        },
      ],
    ]);

    await expect(
      runWorkflow(flow, {}, { modelCatalog: catalog }),
    ).resolves.toMatchObject({
      status: "failure",
      finalEnvelope: {
        status: "failure",
        error: {
          code: "AI_MODEL_EXECUTION_FAILED",
          message: "The AI model request failed.",
          diagnosticMessage: "model unavailable",
        },
      },
    });
  });
});
