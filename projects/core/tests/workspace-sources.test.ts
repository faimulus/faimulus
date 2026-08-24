import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { discoverWorkspaceWorkflows } from "../src";
import { createFaimulusApplication } from "../src/application";
import { WorkspaceConfigurationStore } from "../src/workspace/configuration";
import { resolveWorkspaceSources } from "../src/workspace/sources";

const roots: string[] = [];

async function temporarySource(
  id: string,
  priority: number,
  readonly: boolean,
) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `faimulus-${id}-`));
  roots.push(root);
  return { id, path: root, priority, readonly };
}

async function config(
  root: string,
  filename: string,
  collection: string,
  values: Record<string, unknown>,
) {
  await fs.mkdir(path.join(root, "config"), { recursive: true });
  await fs.writeFile(
    path.join(root, "config", filename),
    `version: 1\n${collection}:\n${Object.entries(values)
      .map(([name, value]) => `  ${name}: ${JSON.stringify(value)}`)
      .join("\n")}\n`,
  );
}

async function workflow(root: string, id: string, value: string) {
  const directory = path.join(root, "workflows", id);
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(
    path.join(directory, "manifest.yaml"),
    `schemaVersion: 1\nid: ${id}\nname: ${value}\ndescription: Test\nflow: flow.yaml\n`,
  );
  await fs.writeFile(
    path.join(directory, "flow.yaml"),
    `version: 1\nstart: echo\nnodes:\n  - id: echo\n    type: script\n    script:\n      source:\n        content: 'export async function main() { return ${JSON.stringify(value)}; }'\nconnections: []\n`,
  );
}

afterEach(async () => {
  await Promise.all(
    roots
      .splice(0)
      .map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});

describe("layered workspace sources", () => {
  it("validates and sorts configured sources", () => {
    const sources = resolveWorkspaceSources(
      [
        { id: "builtin", path: ".", priority: 0, readonly: true },
        {
          id: "application",
          path: ".",
          priority: 10,
          readonly: false,
          writeTarget: true,
        },
      ],
      {},
    );
    expect(sources.map(({ id }) => id)).toEqual(["application", "builtin"]);
    expect(() =>
      resolveWorkspaceSources(
        [
          {
            id: "target",
            path: ".",
            priority: 0,
            readonly: false,
            writeTarget: true,
          },
          { id: "higher", path: ".", priority: 1, readonly: true },
        ],
        {},
      ),
    ).toThrow("strictly highest priority");
    expect(() =>
      resolveWorkspaceSources(undefined, { WORKSPACE_SOURCES: "not-json" }),
    ).toThrow("valid JSON");
  });

  it("merges records and writes overrides into the target", async () => {
    const builtin = await temporarySource("builtin", 0, true);
    const application = {
      ...(await temporarySource("application", 10, false)),
      writeTarget: true,
    };
    await config(builtin.path, "toolsets.yaml", "toolsets", {
      shared: { label: "Builtin" },
      inherited: { label: "Inherited" },
    });
    await config(application.path, "toolsets.yaml", "toolsets", {
      shared: { label: "Application" },
    });
    const store = new WorkspaceConfigurationStore([application, builtin]);
    expect(await store.list("memory")).toEqual({});
    expect(await store.list("toolset")).toEqual({
      inherited: { label: "Inherited" },
      shared: { label: "Application" },
    });
    await store.set("toolset", "inherited", { label: "Override" });
    expect(await store.get("toolset", "inherited")).toEqual({
      label: "Override",
    });
    await store.delete("toolset", "inherited");
    expect(await store.get("toolset", "inherited")).toEqual({
      label: "Inherited",
    });
  });

  it("selects the highest-priority workflow and retains its origin", async () => {
    const builtin = await temporarySource("builtin", 0, true);
    const application = await temporarySource("application", 10, false);
    await workflow(builtin.path, "echo", "Builtin");
    await workflow(application.path, "echo", "Application");
    const workflows = await discoverWorkspaceWorkflows([builtin, application]);
    expect(workflows).toHaveLength(1);
    expect(workflows[0].manifest.name).toBe("Application");
    expect(workflows[0].origin).toEqual({
      sourceId: "application",
      readonly: false,
    });
  });

  it("does not fall back when a higher-priority workflow is invalid", async () => {
    const builtin = await temporarySource("builtin", 0, true);
    const application = await temporarySource("application", 10, false);
    await workflow(builtin.path, "echo", "Builtin");
    await workflow(application.path, "echo", "Application");
    await fs.writeFile(
      path.join(application.path, "workflows", "echo", "flow.yaml"),
      "start: missing\nnodes: []\nconnections: []\n",
    );
    const issues: Array<{ sourceId?: string }> = [];
    const workflows = await discoverWorkspaceWorkflows([builtin, application], {
      strict: false,
      onIssue: (issue) => issues.push(issue),
    });
    expect(workflows).toEqual([]);
    expect(issues).toContainEqual(
      expect.objectContaining({ sourceId: "application" }),
    );
  });

  it("resumes a queued run from its original source after an override is added", async () => {
    const builtin = await temporarySource("builtin", 0, true);
    const application = {
      ...(await temporarySource("application", 10, false)),
      writeTarget: true,
    };
    const data = await temporarySource("data", 0, false);
    await workflow(builtin.path, "echo", "Builtin");
    await workflow(application.path, "echo", "Override");

    const first = await createFaimulusApplication({
      workspaceSources: [builtin],
      runDataDir: data.path,
    });
    const queued = (await first.workflows.enqueue("echo", {})) as {
      id: string;
    };
    await first.close();

    const restarted = await createFaimulusApplication({
      workspaceSources: [application, builtin],
      runDataDir: data.path,
    });
    await restarted.start();
    let completed = await restarted.stores.runs.find(queued.id);
    for (
      let attempt = 0;
      attempt < 100 && completed?.status !== "success";
      attempt++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      completed = await restarted.stores.runs.find(queued.id);
    }
    expect(completed?.result?.finalEnvelope.output).toBe("Builtin");
    await restarted.close();
  });
});
