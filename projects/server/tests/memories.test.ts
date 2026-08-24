import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryDriverRegistry } from "@faimulus/core";
import type {
  FileMemory,
  MemoryDriverDefinition,
  WorkflowMemoryTarget,
} from "@faimulus/driver-sdk";
import { buildApp } from "../src/build-app";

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
  await fs.mkdir(path.join(root, "workflows"));
  await fs.mkdir(path.join(root, "config"));
  await Promise.all([
    fs.writeFile(
      path.join(root, "config", "providers.yaml"),
      "version: 1\nproviders: {}\n",
    ),
    fs.writeFile(
      path.join(root, "config", "models.yaml"),
      "version: 1\nmodels: {}\n",
    ),
    fs.writeFile(
      path.join(root, "config", "toolsets.yaml"),
      "version: 1\ntoolsets: {}\n",
    ),
    fs.writeFile(path.join(root, "config", "memories.yaml"), memoriesYaml),
  ]);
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
  it("serves configured definitions and content without mutation routes", async () => {
    const root = await temporaryWorkspace(`version: 1
memories:
  document:
    type: file
    description: Read through the API
    config:
      path: memory/document.txt
      readonly: false
`);
    await fs.mkdir(path.join(root, "memory"));
    await fs.writeFile(path.join(root, "memory", "document.txt"), "content");
    const app = await buildApp({
      runtime: {
        workspaceSources: [source(root)],
        memoryDriverRegistry: drivers(),
      },
    });

    expect((await app.inject({ url: "/api/memory/drivers" })).json()).toEqual([
      expect.objectContaining({
        type: "file",
        kind: "file",
        displayName: "Test workspace file",
        supportedScopes: ["named"],
      }),
    ]);
    expect((await app.inject({ url: "/api/memories" })).json()).toEqual([
      expect.objectContaining({ name: "document", type: "file" }),
    ]);
    expect(
      (await app.inject({ url: "/api/memories/document/content" })).json(),
    ).toEqual({ kind: "file", readonly: false, content: "content" });
    for (const request of [
      { method: "POST" as const, url: "/api/memories", payload: {} },
      {
        method: "PUT" as const,
        url: "/api/memories/document/content",
        payload: { content: "changed" },
      },
      { method: "DELETE" as const, url: "/api/memories/document" },
    ])
      expect((await app.inject(request)).statusCode).toBe(404);
    await app.close();
  });

  it("passes run session context to session-capable drivers", async () => {
    const targets: WorkflowMemoryTarget[] = [];
    const memory: FileMemory = {
      kind: "file",
      readonly: false,
      read: async () => undefined,
      write: async (target) => {
        targets.push(target);
      },
    };
    const definition: MemoryDriverDefinition = {
      type: "session-file",
      kind: "file",
      displayName: "Session file",
      supportedScopes: ["named", "session"],
      configSchema: {
        type: "object",
        additionalProperties: false,
        required: ["token"],
        properties: { token: { type: "string", writeOnly: true } },
      },
      createMemory: async () => memory,
    };
    const root = await temporaryWorkspace(
      "version: 1\nmemories:\n  conversation:\n    type: session-file\n    config:\n      token: secret\n",
    );
    await fs.mkdir(path.join(root, "workflows", "session"));
    await fs.writeFile(
      path.join(root, "workflows", "session", "manifest.yaml"),
      "schemaVersion: 1\nid: session\nname: Session\ndescription: Test\nflow: flow.yaml\n",
    );
    await fs.writeFile(
      path.join(root, "workflows", "session", "flow.yaml"),
      `version: 1
start: write
nodes:
  - id: write
    type: memory-file-write
    input:
      memory:
        value: conversation
      scope:
        value: session
      content:
        value: hello
connections: []
`,
    );
    const app = await buildApp({
      runtime: {
        workspaceSources: [source(root)],
        memoryDriverRegistry: new MemoryDriverRegistry([definition]),
      },
    });
    const response = await app.inject({
      method: "POST",
      url: "/api/runs",
      payload: { workflowId: "session", sessionId: "session-42" },
    });
    expect(response.statusCode).toBe(200);
    expect(
      JSON.stringify((await app.inject({ url: "/api/memories" })).json()),
    ).not.toContain("secret");
    expect(targets).toEqual([
      { name: "conversation", scope: "session", sessionId: "session-42" },
    ]);
    await app.close();
  });
});
