import { describe, expect, it } from "vitest";
import { createBuiltInNodeRegistry } from "../src/workflow/loader";

const builtInTypes = [
  "script",
  "llm-prompt",
  "ai-router",
  "condition",
  "http-request",
  "join",
  "map",
  "store-save",
  "store-read",
  "memory-value-save",
  "memory-value-read",
  "memory-file-write",
  "memory-file-read",
  "agent-request",
  "tool-call",
  "tool-call-batch",
  "interaction-input",
  "workflow",
];

describe("built-in node registry", () => {
  it("registers every built-in node exactly once with schema and execution", () => {
    const definitions = createBuiltInNodeRegistry().values();
    expect(definitions.map(({ type }) => type)).toEqual(builtInTypes);
    expect(new Set(definitions.map(({ type }) => type)).size).toBe(
      builtInTypes.length,
    );
    for (const definition of definitions) {
      expect(definition.schema).toBeDefined();
      expect(definition.execute).toBeTypeOf("function");
    }
  });

  it("declares node-specific hooks and graph capabilities", () => {
    const registry = createBuiltInNodeRegistry();
    expect(registry.get("script")).toMatchObject({
      load: expect.any(Function),
      validate: expect.any(Function),
      warnings: expect.any(Function),
    });
    expect(registry.get("llm-prompt")).toMatchObject({
      load: expect.any(Function),
      preflight: expect.any(Function),
      warnings: expect.any(Function),
    });
    expect(registry.get("ai-router")).toMatchObject({
      preflight: expect.any(Function),
      warnings: expect.any(Function),
    });
    expect(registry.get("join").validateGraph).toBeTypeOf("function");
    expect(registry.get("agent-request")).toMatchObject({
      load: expect.any(Function),
      preflight: expect.any(Function),
      executionMode: "sequential",
      cycle: "controller",
    });
    for (const type of ["tool-call", "interaction-input"])
      expect(registry.get(type)).toMatchObject({
        executionMode: "sequential",
        cycle: "participant",
      });
    expect(registry.get("tool-call-batch")).toMatchObject({
      executionMode: "sequential",
    });
  });

  it("does not retain the obsolete interaction node alias", () => {
    const obsoleteType = ["external", "input"].join("-");
    expect(() => createBuiltInNodeRegistry().get(obsoleteType)).toThrow(
      `Unknown node type '${obsoleteType}'`,
    );
  });
});
