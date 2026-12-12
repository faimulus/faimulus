import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadWorkspaceDrivers } from "../src/drivers/workspace-drivers";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

describe("workspace TypeScript drivers", () => {
  it("loads healthy kinds, runtime SDK imports, and declared dependencies", async () => {
    const root = await fixture();
    await driver(root, "provider", "healthy", "healthy", providerSource());
    await driver(
      root,
      "provider",
      "yaml",
      "yaml-provider",
      `
        import { parse } from "yaml";
        const configSchema = parse("type: object");
        export default {
          type: "yaml-provider",
          displayName: "YAML provider",
          configSchema,
          async createModel() { return { async execute() { return null; } }; }
        };
      `,
      { yaml: "^2.9.0" },
    );
    await driver(
      root,
      "memory",
      "memory",
      "memory",
      `
        export default {
          type: "memory",
          kind: "file",
          displayName: "Memory",
          supportedScopes: ["named"],
          configSchema: true,
          async createMemory() {
            return { kind: "file", readonly: false, async read() {}, async write() {} };
          }
        };
      `,
    );
    await driver(
      root,
      "channel",
      "channel",
      "channel",
      `
        export default {
          type: "channel",
          displayName: "Channel",
          configSchema: true,
          createChannel() {
            return {
              async start() {},
              async stop() {},
              async status() {
                return { state: "ready" };
              },
            };
          },
        };
      `,
    );

    const dependencyRoot = await dependencies(root);
    const loaded = await loadWorkspaceDrivers({
      workspaceRoot: root,
      runDataDir: path.join(root, "data"),
      dependencyRoot,
    });

    expect(loaded.issues).toEqual([]);
    expect(loaded.providers.map((driver) => driver.type)).toEqual([
      "healthy",
      "yaml-provider",
    ]);
    expect(loaded.memories.map((driver) => driver.type)).toEqual(["memory"]);
    expect(loaded.channels.map((driver) => driver.type)).toEqual(["channel"]);
  }, 20_000);

  it("skips invalid manifests, type errors, undeclared imports, and duplicates", async () => {
    const root = await fixture();
    await driver(
      root,
      "provider",
      "first",
      "duplicate",
      providerSource("duplicate"),
    );
    await driver(
      root,
      "provider",
      "second",
      "duplicate",
      providerSource("duplicate"),
    );
    await driver(
      root,
      "provider",
      "type-error",
      "type-error",
      "const invalid: string = 1; export default invalid;",
    );
    await driver(
      root,
      "provider",
      "undeclared",
      "undeclared",
      'import "yaml"; export default {};',
    );
    const wrongKind = path.join(root, "drivers", "memory", "wrong-kind");
    await fs.mkdir(wrongKind, { recursive: true });
    await fs.writeFile(
      path.join(wrongKind, "manifest.yaml"),
      "apiVersion: 1\nkind: provider\ntype: wrong\nentrypoint: ./driver.ts\n",
    );
    await fs.writeFile(
      path.join(wrongKind, "driver.ts"),
      "export default {};\n",
    );

    const dependencyRoot = await dependencies(root);
    const loaded = await loadWorkspaceDrivers({
      workspaceRoot: root,
      runDataDir: path.join(root, "data"),
      dependencyRoot,
    });

    expect(loaded.providers.map((driver) => driver.type)).toEqual([
      "duplicate",
    ]);
    expect(loaded.issues.map((issue) => issue.stage).sort()).toEqual([
      "compile",
      "manifest",
      "registration",
      "typecheck",
    ]);
  });
});

async function fixture(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "faimulus-drivers-"));
  temporaryDirectories.push(root);
  return root;
}

async function dependencies(root: string): Promise<string> {
  const dependencyRoot = path.join(root, "dependencies");
  await fs.mkdir(dependencyRoot, { recursive: true });
  await fs.symlink(
    path.resolve(process.cwd(), "..", "..", "node_modules"),
    path.join(dependencyRoot, "node_modules"),
    "junction",
  );
  for (const kind of ["memory", "provider", "channel"])
    for (const entry of await fs
      .readdir(path.join(root, "drivers", kind), { withFileTypes: true })
      .catch(() => []))
      if (entry.isDirectory())
        await fs.mkdir(path.join(dependencyRoot, kind, entry.name), {
          recursive: true,
        });
  return dependencyRoot;
}

async function driver(
  root: string,
  kind: "memory" | "provider" | "channel",
  name: string,
  type: string,
  source: string,
  dependencies: Record<string, string> = {},
): Promise<void> {
  const directory = path.join(root, "drivers", kind, name);
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(
    path.join(directory, "manifest.yaml"),
    `apiVersion: 1\nkind: ${kind}\ntype: ${type}\nentrypoint: ./driver.ts\n`,
  );
  await fs.writeFile(path.join(directory, "driver.ts"), source);
  await fs.writeFile(
    path.join(directory, "package.json"),
    JSON.stringify({ private: true, dependencies }),
  );
}

function providerSource(type = "healthy"): string {
  return `
    import { DRIVER_SDK_API_VERSION } from "@faimulus/driver-sdk";
    if (DRIVER_SDK_API_VERSION !== 1) throw new Error("SDK mismatch");
    export default {
      type: "${type}",
      displayName: "Provider",
      configSchema: true,
      async createModel() { return { async execute() { return null; } }; }
    };
  `;
}
