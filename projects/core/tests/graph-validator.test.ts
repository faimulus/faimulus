import { describe, expect, it } from "vitest";
import {
  validateWorkflow,
  WorkflowValidationError,
} from "../src/workflow/validator";
import { type WorkflowDocument } from "../src";

function baseWorkflow(
  overrides: Partial<WorkflowDocument> = {},
): WorkflowDocument {
  return {
    start: "start",
    nodes: [
      {
        id: "start",
        type: "script",
        script: {
          source: { content: "export async function main() { return true; }" },
        },
      },
    ],
    connections: [],
    ...overrides,
  };
}

describe("graph validator", () => {
  it("rejects unknown start nodes", () => {
    expect(() => validateWorkflow(baseWorkflow({ start: "missing" }))).toThrow(
      WorkflowValidationError,
    );
  });

  it("rejects duplicate node ids", () => {
    expect(() =>
      validateWorkflow(
        baseWorkflow({
          nodes: [
            {
              id: "same",
              type: "script",
              script: {
                source: { content: "export async function main() {}" },
              },
            },
            {
              id: "same",
              type: "script",
              script: {
                source: { content: "export async function main() {}" },
              },
            },
          ],
        }),
      ),
    ).toThrow("Duplicate node id");
  });

  it("rejects bad connections and duplicate edges", () => {
    expect(() =>
      validateWorkflow(
        baseWorkflow({
          connections: [
            { from: "start", to: "missing" },
            { from: "missing", to: "start" },
            { from: "start", to: "start" },
          ],
        }),
      ),
    ).toThrow(WorkflowValidationError);
  });

  it("allows same-route fan-out but rejects an identical duplicate edge", () => {
    const nodes: WorkflowDocument["nodes"] = [
      ...baseWorkflow().nodes,
      {
        id: "left",
        type: "script",
        script: { source: { content: "export async function main() {}" } },
      },
      {
        id: "right",
        type: "script",
        script: { source: { content: "export async function main() {}" } },
      },
    ];
    expect(() =>
      validateWorkflow(
        baseWorkflow({
          nodes,
          connections: [
            { from: "start", to: "left" },
            { from: "start", to: "right" },
          ],
        }),
      ),
    ).not.toThrow();
    expect(() =>
      validateWorkflow(
        baseWorkflow({
          nodes,
          connections: [
            { from: "start", to: "left" },
            { from: "start", to: "left" },
          ],
        }),
      ),
    ).toThrow("Duplicate connection");
  });

  it("requires join nodes to have at least two incoming connections", () => {
    expect(() =>
      validateWorkflow(
        baseWorkflow({
          nodes: [...baseWorkflow().nodes, { id: "joined", type: "join" }],
          connections: [{ from: "start", to: "joined" }],
        }),
      ),
    ).toThrow("at least two incoming");
  });

  it("rejects cycles", () => {
    expect(() =>
      validateWorkflow(
        baseWorkflow({
          nodes: [
            {
              id: "start",
              type: "condition",
              conditions: [{ route: "default", expression: "true" }],
            },
            {
              id: "next",
              type: "script",
              script: {
                source: { content: "export async function main() {}" },
              },
            },
          ],
          connections: [
            { from: "start", to: "next" },
            { from: "next", to: "start" },
          ],
        }),
      ),
    ).toThrow("cycle");
  });

  it("returns warnings for reachable-but-risky graph choices", () => {
    const warnings = validateWorkflow(
      baseWorkflow({
        nodes: [
          {
            id: "start",
            type: "ai-router",
            model: { role: "router" },
            routes: { known: { description: "Known" } },
          },
          {
            id: "unused",
            type: "script",
            script: {
              permissions: { network: "all" },
              source: { content: "export async function main() {}" },
            },
          },
        ],
      }),
    );

    expect(warnings.map((warning) => warning.code)).toEqual(
      expect.arrayContaining([
        "AI_NODE_MISSING_OUTPUT_SCHEMA",
        "AI_ROUTER_MISSING_UNKNOWN_ROUTE",
        "SCRIPT_PERMISSIONS_DECLARED",
        "UNREACHABLE_NODE",
      ]),
    );
  });
});
