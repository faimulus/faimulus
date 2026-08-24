import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryDriverRegistry, WorkspaceMemoryRegistryStore } from "../src";
import type { MemoryDriverDefinition } from "@faimulus/driver-sdk";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

async function temporaryWorkspace(memoriesYaml: string): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "faimulus-memory-"));
  directories.push(root);
  await fs.mkdir(path.join(root, "config"));
  await fs.writeFile(path.join(root, "config", "memories.yaml"), memoriesYaml);
  return root;
}

const testFileMemoryDriver: MemoryDriverDefinition<{
  path: string;
  readonly?: boolean;
}> = {
  type: "file",
  kind: "file",
  displayName: "Test workspace file",
  supportedScopes: ["named"],
  configSchema: {
    type: "object",
    additionalProperties: false,
    required: ["path"],
    properties: {
      path: { type: "string", minLength: 1 },
      readonly: { type: "boolean", default: false },
    },
  },
  async createMemory(config, context) {
    const filename = path.resolve(context.workspaceRoot, config.path);
    const relative = path.relative(context.workspaceRoot, filename);
    if (relative === ".." || relative.startsWith(`..${path.sep}`))
      throw new Error("Test file path escapes WORKSPACE_ROOT");
    return {
      kind: "file",
      readonly: config.readonly ?? false,
      async read(target) {
        if (target.scope !== "named")
          throw new Error("Test file does not support session scope");
        try {
          return await fs.readFile(filename, "utf8");
        } catch (error) {
          if (
            typeof error === "object" &&
            error !== null &&
            "code" in error &&
            error.code === "ENOENT"
          )
            return undefined;
          throw error;
        }
      },
      async write(target, content) {
        if (target.scope !== "named")
          throw new Error("Test file does not support session scope");
        if (config.readonly)
          throw new Error(`Memory '${target.name}' is readonly`);
        await fs.mkdir(path.dirname(filename), { recursive: true });
        await fs.writeFile(filename, content, "utf8");
      },
    };
  },
};

function drivers(): MemoryDriverRegistry {
  return new MemoryDriverRegistry([testFileMemoryDriver]);
}

const source = (sourcePath: string) => ({
  id: "application",
  path: sourcePath,
  priority: 0,
  readonly: false,
  writeTarget: true,
});

describe("workspace memory registry", () => {
  it("loads file memories, writes atomically, and enforces readonly and scope", async () => {
    const root = await temporaryWorkspace(`version: 1
memories:
  document:
    type: file
    description: Writable document
    config:
      path: memory/document.txt
  reference:
    type: file
    config:
      path: memory/reference.txt
      readonly: true
`);
    const store = await WorkspaceMemoryRegistryStore.load(
      [source(root)],
      drivers(),
    );
    expect(await store.list()).toEqual([
      {
        name: "document",
        type: "file",
        kind: "file",
        supportedScopes: ["named"],
        description: "Writable document",
        config: { path: "memory/document.txt", readonly: false },
        origin: { sourceId: "application", readonly: false },
      },
      {
        name: "reference",
        type: "file",
        kind: "file",
        supportedScopes: ["named"],
        config: { path: "memory/reference.txt", readonly: true },
        origin: { sourceId: "application", readonly: false },
      },
    ]);

    const document = store.catalog().get("document", "file");
    const target = { name: "document", scope: "named" as const };
    expect(await document.read(target)).toBeUndefined();
    await document.write(target, "hello");
    expect(await document.read(target)).toBe("hello");
    await expect(
      document.read({
        name: "document",
        scope: "session",
        sessionId: "session-1",
      }),
    ).rejects.toThrow(/does not support session scope/);
    await expect(
      store
        .catalog()
        .get("reference", "file")
        .write({ name: "reference", scope: "named" }, "change"),
    ).rejects.toThrow(/readonly/);
  });

  it.each([
    [
      "unknown driver",
      "version: 1\nmemories:\n  bad:\n    type: missing\n    config: {}\n",
      /Unknown memory driver/,
    ],
    [
      "unsupported config",
      "version: 1\nmemories:\n  bad:\n    type: file\n    config:\n      path: data.txt\n      extra: true\n",
      /additional properties/,
    ],
  ])("rejects %s", async (_name, yaml, message) => {
    const root = await temporaryWorkspace(yaml);
    await expect(
      WorkspaceMemoryRegistryStore.load([source(root)], drivers()),
    ).rejects.toThrow(message);
  });

  it("keeps the startup snapshot after configuration changes", async () => {
    const root = await temporaryWorkspace(
      "version: 1\nmemories:\n  document:\n    type: file\n    config:\n      path: before.txt\n",
    );
    const store = await WorkspaceMemoryRegistryStore.load(
      [source(root)],
      drivers(),
    );
    await fs.writeFile(
      path.join(root, "config", "memories.yaml"),
      "version: 1\nmemories:\n  document:\n    type: file\n    config:\n      path: after.txt\n",
    );
    expect((await store.list())[0].config.path).toBe("before.txt");
  });
});
