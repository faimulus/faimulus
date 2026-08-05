import { describe, expect, it } from "vitest";
import {
  DuplicateMemoryNameError,
  MissingMemoryError,
  InvalidMemoryNameError,
} from "../src/memory/catalog";
import {
  MemoryCatalog,
  MemoryDriverRegistry,
  runWorkflow,
  type WorkflowDocument,
} from "../src";
import type {
  FileMemory,
  KeyValueMemory,
  MemoryDriverDefinition,
  WorkflowMemoryTarget,
} from "@faimulus/driver-sdk";

class TestFileMemory implements FileMemory {
  readonly kind = "file" as const;
  readonly readonly = false;
  content?: string;
  lastTarget?: WorkflowMemoryTarget;

  async read(target: WorkflowMemoryTarget) {
    this.lastTarget = target;
    return this.content;
  }

  async write(target: WorkflowMemoryTarget, content: string) {
    this.lastTarget = target;
    this.content = content;
  }
}

class TestValueMemory implements KeyValueMemory {
  readonly kind = "key-value" as const;
  readonly values = new Map<string, unknown>();
  lastTarget?: WorkflowMemoryTarget;

  async read(target: WorkflowMemoryTarget, key: string) {
    this.lastTarget = target;
    return this.values.get(key);
  }

  async write(target: WorkflowMemoryTarget, key: string, value: unknown) {
    this.lastTarget = target;
    this.values.set(key, structuredClone(value));
  }
}

describe("workflow memories", () => {
  it("registers drivers and typed named memories", () => {
    const definition: MemoryDriverDefinition = {
      type: "test-file",
      kind: "file",
      displayName: "Test file",
      configSchema: true,
      supportedScopes: ["named", "session"],
      createMemory: async () => new TestFileMemory(),
    };
    const drivers = new MemoryDriverRegistry([definition]);
    expect(drivers.get("test-file")).toBe(definition);
    expect(() => drivers.register(definition)).toThrow(/already registered/);
    expect(() => drivers.get("missing")).toThrow(/Unknown memory driver/);

    const file = new TestFileMemory();
    const catalog = new MemoryCatalog([["document", file]]);
    expect(catalog.get("document", "file")).toBe(file);
    expect(() => catalog.get("missing")).toThrow(MissingMemoryError);
    expect(() => catalog.register("document", file)).toThrow(
      DuplicateMemoryNameError,
    );
    expect(() => catalog.register("   ", file)).toThrow(InvalidMemoryNameError);
  });

  it("uses named key/value memories through compatible nodes", async () => {
    const workflow: WorkflowDocument = {
      start: "save",
      nodes: [
        {
          id: "save",
          type: "memory-value-save",
          input: {
            memory: { value: "user-preferences" },
            key: { value: "theme" },
            value: { value: "dark" },
          },
        },
        {
          id: "read",
          type: "memory-value-read",
          input: {
            memory: { value: "user-preferences" },
            key: { value: "theme" },
          },
        },
      ],
      connections: [{ from: "save", to: "read" }],
    };
    const memory = new TestValueMemory();
    const result = await runWorkflow(
      workflow,
      {},
      {
        memoryCatalog: new MemoryCatalog([["user-preferences", memory]]),
      },
    );
    expect(result.finalEnvelope).toMatchObject({
      status: "success",
      output: "dark",
    });
    expect(memory.lastTarget).toEqual({
      name: "user-preferences",
      scope: "named",
    });
  });

  it("passes session scope to file memories and requires a session id", async () => {
    const workflow: WorkflowDocument = {
      start: "write",
      nodes: [
        {
          id: "write",
          type: "memory-file-write",
          input: {
            scope: { value: "session" },
            memory: { value: "conversation" },
            content: { value: "The user prefers concise answers." },
          },
        },
        {
          id: "read",
          type: "memory-file-read",
          input: {
            scope: { value: "session" },
            memory: { value: "conversation" },
          },
        },
      ],
      connections: [{ from: "write", to: "read" }],
    };
    const memory = new TestFileMemory();
    const catalog = new MemoryCatalog([["conversation", memory]]);
    const result = await runWorkflow(
      workflow,
      {},
      {
        memoryCatalog: catalog,
        sessionId: "session-42",
      },
    );
    expect(result.finalEnvelope.output).toBe(
      "The user prefers concise answers.",
    );
    expect(memory.lastTarget).toEqual({
      name: "conversation",
      scope: "session",
      sessionId: "session-42",
    });

    const missingSession = await runWorkflow(
      workflow,
      {},
      {
        memoryCatalog: catalog,
      },
    );
    expect(missingSession.finalEnvelope).toMatchObject({
      status: "failure",
      error: { code: "SESSION_MEMORY_UNAVAILABLE" },
    });
  });
});
