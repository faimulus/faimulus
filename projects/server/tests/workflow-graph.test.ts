import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "./test-app";

let app: FastifyInstance | undefined;
const directories: string[] = [];

afterEach(async () => {
  await app?.close();
  app = undefined;
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

describe("GET /api/webhooks/:id/workflow", () => {
  it("exposes inferred JSON input fields for webhook forms", async () => {
    app = await buildApp({
      workflowRoot: path.resolve(
        "../..",
        "tests",
        "fixtures",
        "directory-workflows",
      ),
    });
    const response = await app.inject({
      method: "GET",
      url: "/api/webhooks/directory-snapshot/workflow",
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.request).toMatchObject({
      contentType: "application/json",
    });
    expect(body.request.inputFields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "directoryPath",
          type: "text",
          required: true,
        }),
        expect.objectContaining({
          name: "snapshotKey",
          type: "text",
          required: true,
        }),
      ]),
    );
    expect(body.request.inputFields).toHaveLength(2);
    expect(body.nodes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "agent-request" }),
        expect.objectContaining({ type: "tool-call" }),
        expect.objectContaining({ type: "memory-file-write" }),
      ]),
    );
  });

  it("returns a sanitized 404 for an unknown webhook", async () => {
    app = await buildApp({
      workflowRoot: path.resolve(
        "../..",
        "tests",
        "fixtures",
        "directory-workflows",
      ),
    });
    const response = await app.inject({
      method: "GET",
      url: "/api/webhooks/unknown/workflow",
    });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: {
        code: "WORKFLOW_NOT_FOUND",
        message: "Workflow was not found.",
        requestId: expect.any(String),
      },
    });
  });

  it("treats a missing workflows directory as an empty partial source", async () => {
    app = await buildApp({ workflowRoot: path.resolve("missing-workflows") });
    expect((await app.inject({ url: "/api/webhooks" })).json()).toEqual([]);
  });

  it("skips workflows with no manifest in lenient mode", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "faimulus-server-"));
    directories.push(root);
    const workflow = path.join(root, "unregistered");
    await fs.mkdir(workflow);
    await fs.writeFile(path.join(workflow, "flow.yaml"), "invalid", "utf8");

    app = await buildApp({
      workflowRoot: root,
      workspaceDiscoveryMode: "degraded",
    });

    const response = await app.inject({ method: "GET", url: "/api/webhooks" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([]);
    const ready = await app.inject({ method: "GET", url: "/ready" });
    expect(ready.statusCode).toBe(503);
    expect(ready.json()).toMatchObject({
      status: "degraded",
      issues: [
        {
          kind: "workflow",
          name: "unregistered",
          stage: "discovery",
        },
      ],
    });
  });

  it("fails startup for a missing manifest in strict discovery mode", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "faimulus-server-"));
    directories.push(root);
    const workflow = path.join(root, "unregistered");
    await fs.mkdir(workflow);
    await fs.writeFile(path.join(workflow, "flow.yaml"), "invalid", "utf8");

    await expect(
      buildApp({ workflowRoot: root, workspaceDiscoveryMode: "strict" }),
    ).rejects.toThrow("missing manifest.yaml");
  });

  it("does not expose a valid workflow without webhook configuration", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "faimulus-server-"));
    directories.push(root);
    const workflow = path.join(root, "internal");
    await fs.mkdir(workflow);
    await fs.writeFile(
      path.join(workflow, "flow.yaml"),
      `start: result
nodes:
  - id: result
    type: map
    mapping:
      mode: replace
      template: { ok: true }
connections: []
`,
      "utf8",
    );
    await fs.writeFile(
      path.join(workflow, "manifest.yaml"),
      `schemaVersion: 1
id: internal
name: Internal
description: Internal workflow
flow: flow.yaml
`,
      "utf8",
    );
    app = await buildApp({ workflowRoot: root });

    const response = await app.inject({ method: "GET", url: "/api/webhooks" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([]);
  });
});

it("exposes declared state access in workflow graph nodes, not initial values", async () => {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "faimulus-state-graph-"),
  );
  directories.push(root);
  const workflow = path.join(root, "stateful");
  await fs.mkdir(workflow);
  await fs.writeFile(
    path.join(workflow, "manifest.yaml"),
    `schemaVersion: 1
id: stateful
name: Stateful
description: Declared state example
flow: flow.yaml
`,
  );
  await fs.writeFile(
    path.join(workflow, "flow.yaml"),
    `start: writer
state:
  proposal:
    schema: { type: string }
    initial: private-initial-value
nodes:
  - id: writer
    type: map
    mapping: { template: ready }
    writeState:
      proposal: { from: output }
  - id: reader
    type: map
    input:
      proposal: { fromState: proposal }
    mapping: { template: ready }
connections:
  - { from: writer, to: reader }
`,
  );
  app = await buildApp({ workflowRoot: root });
  const response = await app.inject({ url: "/api/workflows/stateful/graph" });
  expect(response.statusCode).toBe(200);
  expect(response.json().nodes).toMatchObject([
    { id: "writer", writes: ["proposal"] },
    { id: "reader", reads: ["proposal"] },
  ]);
  expect(response.body).not.toContain("private-initial-value");
});
