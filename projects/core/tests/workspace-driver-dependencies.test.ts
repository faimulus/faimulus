import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareWorkspaceDriverDependencies } from "../src/drivers/workspace-driver-dependencies";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

describe("workspace driver dependencies", () => {
  it("returns undefined when the workspace has no dependency lock", async () => {
    const root = await fixture();
    await expect(
      prepareWorkspaceDriverDependencies({
        workspaceRoot: path.join(root, "workspace"),
        runDataDir: path.join(root, "data"),
      }),
    ).resolves.toBeUndefined();
  });

  it("requires package metadata and lock metadata together", async () => {
    const root = await fixture();
    const drivers = path.join(root, "workspace", "drivers");
    await fs.mkdir(drivers, { recursive: true });
    await fs.writeFile(path.join(drivers, "package.json"), "{}");

    await expect(
      prepareWorkspaceDriverDependencies({
        workspaceRoot: path.join(root, "workspace"),
        runDataDir: path.join(root, "data"),
      }),
    ).rejects.toThrow("require both");
  });

  it("installs once per lock hash and preserves the workspace package layout", async () => {
    const root = await fixture();
    await dependencyWorkspace(root, "1.0.0");
    const install = vi.fn(async (directory: string) => {
      await fs.mkdir(path.join(directory, "node_modules"));
    });
    const options = {
      workspaceRoot: path.join(root, "workspace"),
      runDataDir: path.join(root, "data"),
      install,
    };

    const first = await prepareWorkspaceDriverDependencies(options);
    const second = await prepareWorkspaceDriverDependencies(options);

    expect(second).toBe(first);
    expect(install).toHaveBeenCalledTimes(1);
    expect(
      await fs.readFile(
        path.join(first!, "channel", "example", "package.json"),
        "utf8",
      ),
    ).toContain("example-dependency");
    await expect(
      fs.access(path.join(first!, "node_modules")),
    ).resolves.toBeUndefined();
  });

  it("creates a new cache without evicting dependency versions still in use", async () => {
    const root = await fixture();
    const packagePath = await dependencyWorkspace(root, "1.0.0");
    const install = vi.fn(async (directory: string) => {
      await fs.mkdir(path.join(directory, "node_modules"));
    });
    const options = {
      workspaceRoot: path.join(root, "workspace"),
      runDataDir: path.join(root, "data"),
      install,
    };
    const first = await prepareWorkspaceDriverDependencies(options);
    await fs.writeFile(
      packagePath,
      JSON.stringify({
        private: true,
        dependencies: { "example-dependency": "2.0.0" },
      }),
    );

    const second = await prepareWorkspaceDriverDependencies(options);

    expect(second).not.toBe(first);
    expect(install).toHaveBeenCalledTimes(2);
    await expect(fs.access(first!)).resolves.toBeUndefined();
  });

  it("removes an incomplete cache when installation fails", async () => {
    const root = await fixture();
    await dependencyWorkspace(root, "1.0.0");

    await expect(
      prepareWorkspaceDriverDependencies({
        workspaceRoot: path.join(root, "workspace"),
        runDataDir: path.join(root, "data"),
        install: async () => {
          throw new Error("registry unavailable");
        },
      }),
    ).rejects.toThrow("registry unavailable");

    const cache = path.join(root, "data", ".workspace-driver-dependencies");
    expect(await fs.readdir(cache)).toEqual([]);
  });
});

async function fixture(): Promise<string> {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "faimulus-driver-dependencies-"),
  );
  temporaryDirectories.push(root);
  return root;
}

async function dependencyWorkspace(
  root: string,
  version: string,
): Promise<string> {
  const drivers = path.join(root, "workspace", "drivers");
  const driver = path.join(drivers, "channel", "example");
  await fs.mkdir(driver, { recursive: true });
  await fs.writeFile(
    path.join(drivers, "package.json"),
    JSON.stringify({
      private: true,
      workspaces: ["memory/*", "provider/*", "channel/*"],
    }),
  );
  await fs.writeFile(
    path.join(drivers, "package-lock.json"),
    JSON.stringify({ name: "drivers", lockfileVersion: 3, packages: {} }),
  );
  const packagePath = path.join(driver, "package.json");
  await fs.writeFile(
    packagePath,
    JSON.stringify({
      private: true,
      dependencies: { "example-dependency": version },
    }),
  );
  return packagePath;
}
