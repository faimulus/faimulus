import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadWorkflow, runWorkflow } from "../src";

const temporaryDirectories: string[] = [];

async function load(content: string) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "faimulus-map-"));
  temporaryDirectories.push(directory);
  const flowPath = path.join(directory, "flow.yaml");
  await fs.writeFile(flowPath, content, "utf8");
  return loadWorkflow(flowPath);
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

describe("map node", () => {
  it("constructs nested output from constants, arrays, and expressions", async () => {
    const workflow = await load(`start: normalize
nodes:
  - id: normalize
    type: map
    input:
      customer:
        expr: flow.input.customer
      discarded:
        value: true
    mapping:
      template:
        id:
          $expr: input.customer.customer_id
        name:
          $expr: input.customer.first_name + " " + input.customer.last_name
        contact:
          email:
            $expr: input.customer.email?.trim().toLowerCase()
        tags:
          - active
          - $expr: input.customer.level.toUpperCase()
        enabled: true
connections: []
`);

    const result = await runWorkflow(workflow, {
      customer: {
        customer_id: 42,
        first_name: "Ada",
        last_name: "Lovelace",
        email: " ADA@EXAMPLE.COM ",
        level: "gold",
      },
    });

    expect(result.finalEnvelope).toMatchObject({
      status: "success",
      output: {
        id: 42,
        name: "Ada Lovelace",
        contact: { email: "ada@example.com" },
        tags: ["active", "GOLD"],
        enabled: true,
      },
      metadata: { executor: "map" },
    });
  });

  it("shallowly merges an object template over resolved input", async () => {
    const workflow = await load(`start: edit
nodes:
  - id: edit
    type: map
    input:
      id:
        value: 7
      profile:
        value:
          old: retained-only-outside-profile
      untouched:
        value: yes
    mapping:
      mode: merge
      template:
        profile:
          current: true
        label:
          $expr: "'customer-' + input.id"
connections: []
`);

    const result = await runWorkflow(workflow, {});

    expect(result.finalEnvelope).toMatchObject({
      status: "success",
      output: {
        id: 7,
        profile: { current: true },
        untouched: "yes",
        label: "customer-7",
      },
    });
  });

  it.each([
    ["a missing template", "mapping: {}"],
    ["an unsupported mode", "mapping:\n      mode: append\n      template: {}"],
    [
      "an empty expression",
      "mapping:\n      template:\n        value:\n          $expr: '   '",
    ],
    [
      "an ambiguous expression object",
      "mapping:\n      template:\n        value:\n          $expr: input.value\n          fallback: 0",
    ],
  ])("rejects %s", async (_name, mapping) => {
    await expect(
      load(`start: invalid
nodes:
  - id: invalid
    type: map
    ${mapping}
connections: []
`),
    ).rejects.toThrow();
  });

  it("returns expression failures and does not run downstream nodes", async () => {
    const onNodeStart = vi.fn();
    const workflow = await load(`start: broken
nodes:
  - id: broken
    type: map
    mapping:
      template:
        value:
          $expr: input.missing.value
  - id: after
    type: map
    mapping:
      template:
        reached: true
connections:
  - from: broken
    to: after
`);

    const result = await runWorkflow(workflow, {}, { onNodeStart });

    expect(result.finalEnvelope).toMatchObject({
      status: "failure",
      error: {
        code: "MAP_EVALUATION_FAILED",
        message: "The map expression could not be evaluated.",
        diagnosticMessage: expect.stringContaining(
          "Failed to evaluate mapping expression",
        ),
      },
    });
    expect(onNodeStart).toHaveBeenCalledTimes(1);
    expect(result.nodes.after).toBeUndefined();
  });

  it("applies input and output schemas around mapping", async () => {
    const workflow = await load(`start: checked
nodes:
  - id: checked
    type: map
    input:
      value:
        expr: flow.input.value
    inputSchema:
      type: object
      required: [value]
      properties:
        value: { type: number }
    outputSchema:
      type: object
      required: [text]
      properties:
        text: { type: string }
    mapping:
      template:
        text:
          $expr: input.value
connections: []
`);

    const inputFailure = await runWorkflow(workflow, { value: "bad" });
    const outputFailure = await runWorkflow(workflow, { value: 3 });

    expect(inputFailure.finalEnvelope).toMatchObject({
      status: "failure",
      error: { code: "INPUT_VALIDATION_FAILED" },
    });
    expect(outputFailure.finalEnvelope).toMatchObject({
      status: "failure",
      error: { code: "OUTPUT_VALIDATION_FAILED" },
    });
  });
});
