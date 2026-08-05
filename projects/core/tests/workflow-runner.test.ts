import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadWorkflow, runWorkflow, WorkflowPathBoundaryError } from "../src";

const temporaryDirectories: string[] = [];

async function writeFlow(content: string): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "faimulus-core-"));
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

describe("workflow runner", () => {
  it("runs a linear graph with inline script files", async () => {
    const directory = await fs.mkdtemp(
      path.join(os.tmpdir(), "faimulus-inline-"),
    );
    temporaryDirectories.push(directory);
    await fs.writeFile(
      path.join(directory, "first.ts"),
      "export async function main(value) { return { value: value + 1 }; }",
      "utf8",
    );
    await fs.writeFile(
      path.join(directory, "second.ts"),
      "export async function main(value) { return { total: value * 2 }; }",
      "utf8",
    );
    const flowPath = path.join(directory, "flow.yaml");
    await fs.writeFile(
      flowPath,
      `start: first
nodes:
  - id: first
    type: script
    input:
      value:
        expr: flow.input.value
    script:
      source:
        inline: first.ts
  - id: second
    type: script
    input:
      value:
        expr: nodes['first'].output.value
    script:
      source:
        inline: second.ts
connections:
  - from: first
    to: second
`,
      "utf8",
    );

    const output = await runWorkflow(await loadWorkflow(flowPath), {
      value: 5,
    });

    expect(output.status).toBe("success");
    expect(output.finalNodeId).toBe("second");
    expect(output.nodes.first.status).toBe("success");
    expect(output.nodes.second).toMatchObject({
      status: "success",
      output: { total: 12 },
    });
    expect(output.finalEnvelope).toMatchObject({
      status: "success",
      output: { total: 12 },
    });
  });

  it("normalizes llm prompt inline files to prompt templates during load", async () => {
    const directory = await fs.mkdtemp(
      path.join(os.tmpdir(), "faimulus-prompt-inline-"),
    );
    temporaryDirectories.push(directory);
    await fs.writeFile(
      path.join(directory, "summarize.md"),
      "Summarize from file.\n",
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

    const workflow = await loadWorkflow(flowPath);
    const node = workflow.nodes[0];

    expect(node.type).toBe("llm-prompt");
    if (node.type !== "llm-prompt") {
      throw new Error("Expected an llm-prompt node");
    }
    expect(node.prompt).toEqual({ template: "Summarize from file.\n" });
  });

  it("routes with condition nodes", async () => {
    const flow = await loadWorkflow(
      await writeFlow(`start: classify
nodes:
  - id: classify
    type: condition
    input:
      amount:
        expr: flow.input.amount
    conditions:
      - route: high
        expression: input.amount > 100
    defaultRoute: normal
  - id: high
    type: script
    script:
      source:
        content: "export async function main() { return { bucket: 'high' }; }"
  - id: normal
    type: script
    script:
      source:
        content: "export async function main() { return { bucket: 'normal' }; }"
connections:
  - from: classify
    route: high
    to: high
  - from: classify
    route: normal
    to: normal
`),
    );

    const output = await runWorkflow(flow, { amount: 20 });

    expect(output.status).toBe("success");
    expect(output.finalNodeId).toBe("normal");
    expect(output.finalEnvelope).toMatchObject({
      status: "success",
      output: { bucket: "normal" },
    });
  });

  it("stops successfully when no matching connection exists", async () => {
    const flow = await loadWorkflow(
      await writeFlow(`start: only
nodes:
  - id: only
    type: script
    script:
      source:
        content: "export async function main() { return { done: true }; }"
connections: []
`),
    );

    const output = await runWorkflow(flow, {});

    expect(output.status).toBe("success");
    expect(output.finalNodeId).toBe("only");
    expect(output.finalEnvelope).toMatchObject({
      status: "success",
      output: { done: true },
    });
  });

  it("returns node failures instead of throwing", async () => {
    const flow = await loadWorkflow(
      await writeFlow(`start: broken
nodes:
  - id: broken
    type: script
    script:
      source:
        content: "export async function main() { throw new Error('boom'); }"
connections: []
`),
    );

    const output = await runWorkflow(flow, {});

    expect(output.status).toBe("failure");
    expect(output.finalEnvelope).toMatchObject({
      status: "failure",
      error: {
        code: "SCRIPT_EXECUTION_FAILED",
        message: "Script execution failed.",
        diagnosticMessage: expect.stringContaining("boom"),
      },
    });
  });

  it("returns INPUT_VALIDATION_FAILED for invalid evaluated input", async () => {
    const flow = await loadWorkflow(
      await writeFlow(`start: checked
nodes:
  - id: checked
    type: script
    input:
      value:
        expr: flow.input.value
    inputSchema:
      type: object
      required: [value]
      properties:
        value:
          type: number
    script:
      source:
        content: "export async function main(value) { return value; }"
connections: []
`),
    );

    const output = await runWorkflow(flow, { value: "bad" });

    expect(output.status).toBe("failure");
    expect(output.finalEnvelope).toMatchObject({
      status: "failure",
      error: { code: "INPUT_VALIDATION_FAILED" },
    });
  });

  it("returns OUTPUT_VALIDATION_FAILED for invalid successful output", async () => {
    const flow = await loadWorkflow(
      await writeFlow(`start: checked
nodes:
  - id: checked
    type: script
    outputSchema:
      type: object
      required: [ok]
      properties:
        ok:
          type: boolean
    script:
      source:
        content: "export async function main() { return { ok: 'no' }; }"
connections: []
`),
    );

    const output = await runWorkflow(flow, {});

    expect(output.status).toBe("failure");
    expect(output.finalEnvelope).toMatchObject({
      status: "failure",
      error: { code: "OUTPUT_VALIDATION_FAILED" },
    });
  });

  it("rejects out-of-root inline files", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "faimulus-root-"));
    const outside = await fs.mkdtemp(
      path.join(os.tmpdir(), "faimulus-outside-"),
    );
    temporaryDirectories.push(root, outside);
    await fs.writeFile(
      path.join(outside, "script.ts"),
      "export async function main() { return 1; }",
      "utf8",
    );
    const flowPath = path.join(root, "flow.yaml");
    await fs.writeFile(
      flowPath,
      `start: escaped
nodes:
  - id: escaped
    type: script
    script:
      source:
        inline: ../${path.basename(outside)}/script.ts
connections: []
`,
      "utf8",
    );

    await expect(
      loadWorkflow(flowPath, { rootDir: root }),
    ).rejects.toBeInstanceOf(WorkflowPathBoundaryError);
  });

  it("rejects out-of-root llm prompt inline files", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "faimulus-prompt-root-"),
    );
    const outside = await fs.mkdtemp(
      path.join(os.tmpdir(), "faimulus-prompt-outside-"),
    );
    temporaryDirectories.push(root, outside);
    await fs.writeFile(
      path.join(outside, "prompt.md"),
      "Outside prompt\n",
      "utf8",
    );
    const flowPath = path.join(root, "flow.yaml");
    await fs.writeFile(
      flowPath,
      `start: summarize
nodes:
  - id: summarize
    type: llm-prompt
    model:
      role: summarization
    prompt:
      inline: ../${path.basename(outside)}/prompt.md
connections: []
`,
      "utf8",
    );

    await expect(
      loadWorkflow(flowPath, { rootDir: root }),
    ).rejects.toBeInstanceOf(WorkflowPathBoundaryError);
  });
});
