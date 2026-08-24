import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AiProviderRegistry, WorkspaceAiModelRegistryStore } from "../src";
import type { AiProviderDefinition } from "@faimulus/driver-sdk";

const directories: string[] = [];
const executions: Array<Record<string, unknown>> = [];

const testProvider: AiProviderDefinition<Record<string, unknown>> = {
  type: "test",
  displayName: "Test provider",
  configSchema: {
    type: "object",
    additionalProperties: false,
    required: ["token", "model"],
    properties: {
      token: { type: "string", minLength: 1, writeOnly: true },
      model: { type: "string", minLength: 1 },
      endpoint: { type: "string" },
    },
  },
  async createModel(config) {
    executions.push(config);
    return { execute: async () => config.model };
  },
};

afterEach(async () => {
  executions.length = 0;
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

async function temporaryWorkspace(modelsYaml: string): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "faimulus-models-"));
  directories.push(root);
  await fs.mkdir(path.join(root, "config"));
  await Promise.all([
    fs.writeFile(
      path.join(root, "config", "providers.yaml"),
      "version: 1\nproviders: {}\n",
    ),
    fs.writeFile(path.join(root, "config", "models.yaml"), modelsYaml),
  ]);
  return root;
}

async function temporaryWorkspaceWithConfigs(
  providersYaml: string,
  modelsYaml: string,
): Promise<string> {
  const root = await temporaryWorkspace(modelsYaml);
  await fs.writeFile(
    path.join(root, "config", "providers.yaml"),
    providersYaml,
  );
  return root;
}

const source = (sourcePath: string) => ({
  id: "application",
  path: sourcePath,
  priority: 0,
  readonly: false,
  writeTarget: true,
});

describe("workspace AI model registry", () => {
  it("builds named providers once, merges configuration, and exposes safe records", async () => {
    const root = await temporaryWorkspaceWithConfigs(
      `version: 1
providers:
  primary:
    type: test
    config:
      token: \${TEST_TOKEN}
      endpoint: provider-endpoint
`,
      `version: 1
models:
  general:
    provider: primary
    config:
      model: test/general
      endpoint: model-endpoint
  summary:
    provider: primary
    config:
      model: test/summary
`,
    );
    const providers = new AiProviderRegistry([testProvider]);
    const store = await WorkspaceAiModelRegistryStore.load(
      [source(root)],
      providers,
      {
        TEST_TOKEN: "secret-token",
      },
    );

    expect(executions).toEqual([
      {
        token: "secret-token",
        endpoint: "model-endpoint",
        model: "test/general",
      },
      {
        token: "secret-token",
        endpoint: "provider-endpoint",
        model: "test/summary",
      },
    ]);
    expect(await store.list()).toEqual([
      {
        role: "general",
        provider: "primary",
        providerType: "test",
        config: { model: "test/general", endpoint: "model-endpoint" },
        origin: { sourceId: "application", readonly: false },
      },
      {
        role: "summary",
        provider: "primary",
        providerType: "test",
        config: { model: "test/summary" },
        origin: { sourceId: "application", readonly: false },
      },
    ]);
    expect(JSON.stringify(await store.list())).not.toContain("secret-token");
    expect((await store.createCatalog(providers)).get("missing")).toBe(
      (await store.createCatalog(providers)).get("general"),
    );
  });

  it.each([
    [
      "missing general",
      "version: 1\nmodels:\n  summary:\n    provider: primary\n    config:\n      model: x\n",
      /models\.general/,
    ],
    [
      "missing provider",
      "version: 1\nmodels:\n  general:\n    provider: absent\n    config:\n      model: x\n",
      /unknown provider/,
    ],
    [
      "invalid role",
      "version: 1\nmodels:\n  Bad Role:\n    provider: primary\n    config:\n      model: x\n",
      /model role/,
    ],
  ])("rejects %s", async (_name, modelsYaml, message) => {
    const root = await temporaryWorkspaceWithConfigs(
      "version: 1\nproviders:\n  primary:\n    type: test\n    config:\n      token: secret\n",
      modelsYaml,
    );
    await expect(
      WorkspaceAiModelRegistryStore.load(
        [source(root)],
        new AiProviderRegistry([testProvider]),
      ),
    ).rejects.toThrow(message);
  });

  it("rejects legacy providers sections in models.yaml", async () => {
    const root = await temporaryWorkspace(
      "version: 1\nproviders:\n  primary:\n    type: test\n    config:\n      token: secret\nmodels:\n  general:\n    provider: primary\n    config:\n      model: x\n",
    );
    await expect(
      WorkspaceAiModelRegistryStore.load(
        [source(root)],
        new AiProviderRegistry([testProvider]),
      ),
    ).rejects.toThrow(/\$\.providers: is not supported/);
  });

  it("rejects invalid provider definitions", async () => {
    for (const [providersYaml, message] of [
      [
        "version: 1\nproviders:\n  primary:\n    type: missing\n    config:\n      token: secret\n",
        /providers\.primary\.type/,
      ],
      [
        "version: 1\nproviders:\n  Bad Name:\n    type: test\n    config:\n      token: secret\n",
        /provider name is invalid/,
      ],
    ] as const) {
      const root = await temporaryWorkspaceWithConfigs(
        providersYaml,
        "version: 1\nmodels:\n  general:\n    provider: primary\n    config:\n      model: x\n",
      );
      await expect(
        WorkspaceAiModelRegistryStore.load(
          [source(root)],
          new AiProviderRegistry([testProvider]),
        ),
      ).rejects.toThrow(message);
    }
  });

  it("treats a missing providers file as empty and rejects unresolved models", async () => {
    const root = await temporaryWorkspace(
      "version: 1\nmodels:\n  general:\n    provider: primary\n    config:\n      model: x\n",
    );
    await fs.rm(path.join(root, "config", "providers.yaml"));
    await expect(
      WorkspaceAiModelRegistryStore.load(
        [source(root)],
        new AiProviderRegistry([testProvider]),
      ),
    ).rejects.toThrow(/unknown provider/);
  });

  it("keeps the startup snapshot after YAML changes", async () => {
    const root = await temporaryWorkspaceWithConfigs(
      "version: 1\nproviders:\n  primary:\n    type: test\n    config:\n      token: secret\n",
      "version: 1\nmodels:\n  general:\n    provider: primary\n    config:\n      model: before\n",
    );
    const providers = new AiProviderRegistry([testProvider]);
    const store = await WorkspaceAiModelRegistryStore.load(
      [source(root)],
      providers,
    );
    await fs.writeFile(
      path.join(root, "config", "models.yaml"),
      "version: 1\nmodels:\n  general:\n    provider: primary\n    config:\n      model: after\n",
    );
    expect((await store.list())[0].config.model).toBe("before");
  });
});
