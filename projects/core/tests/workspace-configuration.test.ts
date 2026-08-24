import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WorkspaceConfigurationStore } from "../src/workspace/configuration";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

const source = (sourcePath: string) => ({
  id: "application",
  path: sourcePath,
  priority: 0,
  readonly: false,
  writeTarget: true,
});

describe("workspace configuration", () => {
  it("updates named records atomically", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "faimulus-configuration-"),
    );
    directories.push(root);
    await fs.mkdir(path.join(root, "config"));
    await fs.writeFile(
      path.join(root, "config", "models.yaml"),
      "version: 1\nmodels: {}\n",
    );
    const store = new WorkspaceConfigurationStore([source(root)]);

    await store.set("model", "general", {
      provider: "primary",
      config: {},
    });
    expect(await store.get("model", "general")).toEqual({
      provider: "primary",
      config: {},
    });
    expect(await store.delete("model", "general")).toBe(true);
    expect(await store.list("model")).toEqual({});
  });
});
