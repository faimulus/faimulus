import { describe, expect, it, vi } from "vitest";
import { InvalidAiModelRoleError } from "../src/ai/catalog";
import { AiModelCatalog, AiProviderRegistry } from "../src";
import type { AiProviderDefinition } from "@faimulus/driver-sdk";

describe("AI provider and role registries", () => {
  it("registers provider definitions and rejects duplicates", () => {
    const definition: AiProviderDefinition = {
      type: "test",
      displayName: "Test",
      configSchema: true,
      createModel: async () => ({ execute: vi.fn() }),
    };
    const registry = new AiProviderRegistry([definition]);
    expect(registry.get("test")).toBe(definition);
    expect(() => registry.register(definition)).toThrow(/already registered/);
    expect(() => registry.get("missing")).toThrow(/Unknown AI provider/);
  });

  it("falls back from router and custom roles to general", () => {
    const general = { execute: vi.fn() };
    const custom = { execute: vi.fn() };
    const catalog = new AiModelCatalog([
      ["general", general],
      ["special_role", custom],
    ]);
    expect(catalog.get("router")).toBe(general);
    expect(catalog.get("unassigned-role")).toBe(general);
    expect(catalog.get("special_role")).toBe(custom);
    expect(() => catalog.get("Invalid Role")).toThrow(InvalidAiModelRoleError);
  });
});
