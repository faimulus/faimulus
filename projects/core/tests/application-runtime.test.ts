import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFaimulusApplication } from "../src/application";
import { InMemoryWorkflowCheckpointStore, SqliteRunStore } from "../src";

const source = (sourcePath: string) => ({
  id: "application",
  path: sourcePath,
  priority: 0,
  readonly: false,
  writeTarget: true,
});

const roots: string[] = [];

async function workspace(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "faimulus-runtime-"));
  roots.push(root);
  await fs.mkdir(path.join(root, "workflows", "echo"), { recursive: true });
  await fs.mkdir(path.join(root, "config"), { recursive: true });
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
    fs.writeFile(
      path.join(root, "config", "memories.yaml"),
      "version: 1\nmemories: {}\n",
    ),
    fs.writeFile(
      path.join(root, "workflows", "echo", "manifest.yaml"),
      "schemaVersion: 1\nid: echo\nname: Echo\ndescription: Echo input.\nflow: flow.yaml\n",
    ),
    fs.writeFile(
      path.join(root, "workflows", "echo", "flow.yaml"),
      'start: echo\nnodes:\n  - id: echo\n    type: script\n    input:\n      value: { expr: flow.input.value }\n    script:\n      source:\n        content: "export async function main(value) { return value; }"\nconnections: []\n',
    ),
  ]);
  return root;
}

afterEach(async () => {
  await Promise.all(
    roots
      .splice(0)
      .map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});

describe("complete core application runtime", () => {
  it("requires checkpoint storage with an injected run store", async () => {
    const root = await workspace();
    const runs = new SqliteRunStore(":memory:");

    await expect(
      createFaimulusApplication({
        workspaceSources: [source(root)],
        runStore: runs,
        configDatabaseFile: ":memory:",
      }),
    ).rejects.toMatchObject({ code: "CHECKPOINT_STORE_NOT_CONFIGURED" });

    runs.close();
  });

  it("uses independently supplied run and checkpoint stores", async () => {
    const root = await workspace();
    const runs = new SqliteRunStore(":memory:");
    const checkpoints = new InMemoryWorkflowCheckpointStore();
    const app = await createFaimulusApplication({
      workspaceSources: [source(root)],
      runStore: runs,
      checkpointStore: checkpoints,
      configDatabaseFile: ":memory:",
    });

    expect(app.stores.runs).toBe(runs);
    expect(app.stores.checkpoints).toBe(checkpoints);

    await app.close();
    runs.close();
  });

  it("uses the shared launch and async services for direct callers", async () => {
    const root = await workspace();
    const app = await createFaimulusApplication({
      workspaceSources: [source(root)],
      runDatabaseFile: ":memory:",
      configDatabaseFile: ":memory:",
      applicationEventStore: {
        appendEvent: (type, payload) => ({
          version: 1,
          sequence: 1,
          type,
          timestamp: new Date().toISOString(),
          payload,
        }),
        events: () => [],
        latestSequence: () => 0,
      },
    });

    expect(app.launches.get("echo").manifest.id).toBe("echo");
    const result = await app.workflows.run("echo", { value: "hello" });
    expect(result.finalEnvelope).toMatchObject({
      status: "success",
      output: "hello",
    });
    const queued = (await app.workflows.enqueue("echo", {
      value: "queued",
    })) as { workflowReference: string; status: string };
    expect(queued).toMatchObject({
      workflowReference: "application:echo:echo/flow.yaml",
      status: "queued",
    });
    expect(app.scheduler).toBeDefined();
    await app.close();
  });

  it("reloads workflows atomically for new runs and keeps previous run snapshots", async () => {
    const root = await workspace();
    const app = await createFaimulusApplication({
      workspaceSources: [source(root)],
      runDatabaseFile: ":memory:",
      configDatabaseFile: ":memory:",
    });
    try {
      await fs.mkdir(path.join(root, "workflows", "added"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(root, "workflows", "added", "manifest.yaml"),
        "schemaVersion: 1\nid: added\nname: Added\ndescription: Added workflow.\nflow: flow.yaml\n",
      );
      await fs.writeFile(
        path.join(root, "workflows", "added", "flow.yaml"),
        'start: echo\nnodes:\n  - id: echo\n    type: script\n    input:\n      value: { expr: flow.input.value }\n    script:\n      source:\n        content: "export async function main(value) { return value; }"\nconnections: []\n',
      );

      const reloaded = await app.workflows.reload();
      expect(reloaded.map(({ manifest }) => manifest.id)).toEqual([
        "added",
        "echo",
      ]);
      expect(app.launches.get("added").manifest.id).toBe("added");
      expect(
        (await app.workflows.run("added", { value: "fresh" })).finalEnvelope,
      ).toMatchObject({ output: "fresh" });

      await fs.writeFile(
        path.join(root, "workflows", "added", "manifest.yaml"),
        "not: [valid",
      );
      await expect(app.workflows.reload()).rejects.toThrow();
      expect(app.workflows.list().map(({ manifest }) => manifest.id)).toEqual([
        "added",
        "echo",
      ]);
      expect(app.launches.get("added").manifest.id).toBe("added");
    } finally {
      await app.close();
    }
  });
});
