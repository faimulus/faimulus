import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AiProviderRegistry } from "@faimulus/core";
import type { AiProviderDefinition } from "@faimulus/driver-sdk";
import { buildApp } from "../src/build-app";

const directories: string[] = [];

const source = (sourcePath: string) => ({
  id: "application",
  path: sourcePath,
  priority: 0,
  readonly: false,
  writeTarget: true,
});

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
    },
  },
  async createModel(config) {
    return { execute: async () => config.model };
  },
};

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

async function temporaryWorkspace(
  providersYaml: string,
  modelsYaml: string,
): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "faimulus-models-"));
  directories.push(root);
  await fs.mkdir(path.join(root, "workflows"));
  await fs.mkdir(path.join(root, "config"));
  await Promise.all([
    fs.writeFile(path.join(root, "config", "providers.yaml"), providersYaml),
    fs.writeFile(path.join(root, "config", "models.yaml"), modelsYaml),
    fs.writeFile(
      path.join(root, "config", "toolsets.yaml"),
      "version: 1\ntoolsets: {}\n",
    ),
    fs.writeFile(
      path.join(root, "config", "memories.yaml"),
      "version: 1\nmemories: {}\n",
    ),
  ]);
  return root;
}

describe("AI model registry API", () => {
  it("starts driverless with empty AI and memory catalogs", async () => {
    const root = await temporaryWorkspace(
      "version: 1\nproviders: {}\n",
      "version: 1\nmodels: {}\n",
    );
    const app = await buildApp({
      runtime: { workspaceSources: [source(root)] },
    });

    expect((await app.inject({ url: "/api/ai/providers" })).json()).toEqual([]);
    expect((await app.inject({ url: "/api/ai/models" })).json()).toEqual([]);
    expect((await app.inject({ url: "/api/memory/drivers" })).json()).toEqual(
      [],
    );
    expect((await app.inject({ url: "/api/memories" })).json()).toEqual([]);
    await app.close();
  });

  it("serves read-only model descriptors and has no mutation routes", async () => {
    const root = await temporaryWorkspace(
      `version: 1
providers:
  primary:
    type: test
    config:
      token: literal-secret
`,
      `version: 1
models:
  general:
    provider: primary
    config:
      model: test/general
`,
    );
    const app = await buildApp({
      runtime: {
        workspaceSources: [source(root)],
        aiProviderRegistry: new AiProviderRegistry([testProvider]),
      },
    });

    expect((await app.inject({ url: "/api/ai/models" })).json()).toEqual([
      {
        role: "general",
        provider: "primary",
        providerType: "test",
        config: { model: "test/general" },
        origin: { sourceId: "application", readonly: false },
      },
    ]);
    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/api/ai/models/general",
          payload: {},
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: "/api/ai/models/general",
        })
      ).statusCode,
    ).toBe(404);
    await app.close();
  });
});
