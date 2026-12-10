import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { createFaimulusApplication } from "../src/application";

it("replaces provider and memory drivers without replacing channels or invalidating old dependencies", async () => {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "faimulus-driver-reload-"),
  );
  const drivers = path.join(root, "drivers");
  const runDataDir = path.join(root, "data");
  const config = path.join(root, "config");
  const workflow = path.join(root, "workflows", "read");
  try {
    await Promise.all([
      fs.mkdir(config),
      fs.mkdir(workflow, { recursive: true }),
    ]);
    const memory = await writeDriver(
      drivers,
      "memory",
      "fixture",
      `
import { readFile } from "node:fs/promises";
export default {
  type: "fixture", displayName: "Fixture", kind: "file",
  supportedScopes: ["named"], configSchema: true,
  async createMemory() {
    return {
      kind: "file", readonly: true,
      async read() {
        const metadata = await readFile(new URL("../../node_modules/fixture-memory/package.json", import.meta.url), "utf8");
        return JSON.parse(metadata).version;
      },
      async write() {},
    };
  },
};
`,
    );
    const channels = await writeDriver(
      drivers,
      "channel",
      "frozen",
      `
export default {
  type: "frozen", displayName: "Frozen", configSchema: true,
  createChannel() {
    return {
      async start() {}, async stop() {},
      async status() { return { state: "ready" }; },
      async handleCompletion() {},
    };
  },
};
`,
    );
    const shared = path.join(drivers, "shared.ts");
    const providerSource = (type: string) => `
import { label } from "../../shared.js";
export default {
  type: "${type}", displayName: "Fixture", configSchema: true,
  async createModel() { return { async execute() { return label; } }; },
};
`;
    await fs.writeFile(shared, 'export const label = "old";');
    const provider = await writeDriver(
      drivers,
      "provider",
      "fixture",
      providerSource("fixture"),
    );
    await writeLockedWorkspace(drivers, memory, "1.0.0");
    await Promise.all([
      fs.writeFile(
        path.join(config, "memories.yaml"),
        "version: 1\nmemories:\n  document: { type: fixture, config: {} }\n",
      ),
      fs.writeFile(
        path.join(config, "providers.yaml"),
        "version: 1\nproviders:\n  local: { type: fixture, config: {} }\n",
      ),
      fs.writeFile(
        path.join(config, "models.yaml"),
        "version: 1\nmodels:\n  general: { provider: local, config: {} }\n",
      ),
      fs.writeFile(
        path.join(workflow, "manifest.yaml"),
        "schemaVersion: 1\nid: read\nname: Read\ndescription: Read the version.\nflow: flow.yaml\n",
      ),
      fs.writeFile(
        path.join(workflow, "flow.yaml"),
        `start: ask
nodes:
  - id: ask
    type: interaction-input
    input: { prompt: { value: Continue? } }
  - id: read
    type: memory-file-read
    input: { memory: { value: document } }
connections:
  - { from: ask, to: read }
`,
      ),
    ]);

    const app = await createFaimulusApplication({
      workspaceSources: [
        { id: "fixture", path: root, priority: 0, readonly: false },
      ],
      runDataDir,
      runDatabaseFile: ":memory:",
      configDatabaseFile: ":memory:",
      environment: { npm_config_offline: "true" },
    });
    try {
      const { finalEnvelope: pending } = await app.workflows.run("read", {});
      if (pending.status !== "suspended")
        throw new Error("Expected an interaction");
      const originalDriver = app.memoryDrivers.get("fixture");
      const originalChannel = app.drivers.channels[0];
      const originalMemory = app.stores.memories.catalog().get("document");
      const originalProvider = app.aiProviders.get("fixture");
      await app.workspace.reload();
      expect(app.memoryDrivers.get("fixture")).toBe(originalDriver);
      expect(app.aiProviders.get("fixture")).toBe(originalProvider);
      expect(app.stores.memories.catalog().get("document")).toBe(
        originalMemory,
      );

      await Promise.all([
        writeLockedWorkspace(drivers, memory, "2.0.0"),
        fs.writeFile(shared, 'export const label = "new";'),
        fs.writeFile(path.join(channels, "manifest.yaml"), "invalid: ["),
      ]);
      await app.workspace.reload();
      expect(app.memoryDrivers.get("fixture")).not.toBe(originalDriver);
      expect(app.aiProviders.get("fixture")).not.toBe(originalProvider);
      expect(app.drivers.channels).toEqual([originalChannel]);
      const models = await app.stores.aiModels.createCatalog(app.aiProviders);
      expect(
        await models.get("general")!.execute({
          input: {},
          nodeId: "test",
          modelRole: "general",
          toolsets: [],
        }),
      ).toBe("new");
      const { finalEnvelope: next } = await app.workflows.run("read", {});
      if (next.status !== "suspended")
        throw new Error("Expected an interaction");
      for (const [continuation, version] of [
        [next, "2.0.0"],
        [pending, "1.0.0"],
      ] as const) {
        const { finalEnvelope } = await app.execution.resume(
          continuation.continuationId,
          "yes",
        );
        expect(finalEnvelope, JSON.stringify(finalEnvelope)).toMatchObject({
          status: "success",
          output: version,
        });
      }

      const active = app.drivers;
      await fs.writeFile(path.join(provider, "index.ts"), "export default 42;");
      await expect(app.workspace.reload()).rejects.toMatchObject({
        code: "WORKSPACE_RELOAD_FAILED",
        details: { section: "drivers" },
      });
      expect(app.drivers).toBe(active);

      await fs.rename(provider, path.join(root, "removed-provider"));
      await expect(app.workspace.reload()).rejects.toMatchObject({
        details: { section: "ai-models" },
      });
      expect(app.drivers).toBe(active);
      await fs.writeFile(
        path.join(config, "models.yaml"),
        "version: 1\nmodels: {}\n",
      );
      await fs.writeFile(
        path.join(config, "providers.yaml"),
        "version: 1\nproviders: {}\n",
      );
      await writeDriver(drivers, "provider", "added", providerSource("added"));
      await app.workspace.reload();
      expect(app.aiProviders.values().map(({ type }) => type)).toEqual([
        "added",
      ]);
    } finally {
      await app.close();
    }
    expect(await fs.readdir(runDataDir)).not.toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^\.workspace-driver-runtime-/),
      ]),
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}, 20_000);

async function writeDriver(
  root: string,
  kind: string,
  type: string,
  code: string,
) {
  const directory = path.join(root, kind, type);
  await fs.mkdir(directory, { recursive: true });
  await Promise.all([
    fs.writeFile(
      path.join(directory, "manifest.yaml"),
      `apiVersion: 1\nkind: ${kind}\ntype: ${type}\nentrypoint: index.ts\n`,
    ),
    fs.writeFile(path.join(directory, "index.ts"), code),
  ]);
  return directory;
}

async function writeLockedWorkspace(
  drivers: string,
  memory: string,
  version: string,
) {
  const name = "fixture-memory";
  const manifest = {
    name: "fixture-drivers",
    private: true,
    workspaces: ["memory/*"],
  };
  await Promise.all([
    fs.writeFile(
      path.join(memory, "package.json"),
      JSON.stringify({ name, version }),
    ),
    fs.writeFile(path.join(drivers, "package.json"), JSON.stringify(manifest)),
    fs.writeFile(
      path.join(drivers, "package-lock.json"),
      JSON.stringify({
        name: manifest.name,
        lockfileVersion: 3,
        packages: {
          "": manifest,
          "memory/fixture": { name, version },
          "node_modules/fixture-memory": {
            resolved: "memory/fixture",
            link: true,
          },
        },
      }),
    ),
  ]);
}
