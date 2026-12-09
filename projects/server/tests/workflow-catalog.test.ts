import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "./test-app";

const apps: Array<Awaited<ReturnType<typeof buildApp>>> = [];
const directories: string[] = [];
const headers = { authorization: "Bearer application-test-key" };

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

const flow = `start: work
nodes:
  - id: work
    type: script
    script:
      source:
        content: "export async function main() { return { ok: true }; }"
connections: []
`;

async function writeWorkflow(
  root: string,
  id: string,
  extra: string,
  source = flow,
) {
  const directory = path.join(root, "workflows", id);
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(
    path.join(directory, "manifest.yaml"),
    `schemaVersion: 1\nid: ${id}\nname: ${id}\ndescription: Catalog test\nflow: flow.yaml\n${extra}`,
    "utf8",
  );
  await fs.writeFile(path.join(directory, "flow.yaml"), source, "utf8");
}

async function workspace(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "faimulus-catalog-"));
  directories.push(root);
  await writeWorkflow(
    root,
    "sync-demo",
    `webhook:
  endpoints:
    base: sync
  request:
    type: json
    inputSchema:
      fields:
        - name: message
          type: text
          required: false
`,
  );
  await writeWorkflow(
    root,
    "unrecorded-demo",
    `webhook:
  endpoints:
    base: sync
  recordRuns: false
  request:
    type: json
    inputSchema:
      fields:
        - name: message
          type: text
          required: false
`,
  );
  await writeWorkflow(
    root,
    "scheduled-demo",
    `schedule:
  inputSchema:
    fields:
      - name: topic
        type: text
        required: false
`,
    flow.replace(
      "    script:",
      "    input:\n      style: { fromResource: voice }\n    script:",
    ) +
      `
resources:
  voice:
    type: memory-file-read
    input:
      memory: { fromInput: topic }
      missingMessage: { value: private fallback }
`,
  );
  return root;
}

describe("workflow catalog routes", () => {
  it("lists workflows regardless of trigger and describes their graphs", async () => {
    const app = await buildApp({ workspaceRoot: await workspace() });
    apps.push(app);

    const list = await app.inject({ method: "GET", url: "/api/workflows" });
    expect(list.statusCode).toBe(200);
    const byId = Object.fromEntries(
      (list.json() as Array<{ id: string; triggers: unknown }>).map((item) => [
        item.id,
        item.triggers,
      ]),
    );
    expect(byId["scheduled-demo"]).toEqual({
      webhook: false,
      schedule: true,
      tool: false,
    });
    expect(byId["sync-demo"]).toMatchObject({ webhook: true });

    const graph = await app.inject({
      method: "GET",
      url: "/api/workflows/scheduled-demo/graph",
    });
    expect(graph.statusCode).toBe(200);
    expect(graph.json().nodes).toHaveLength(1);
    expect(graph.json().nodes[0].config.input.style).toEqual({
      fromResource: "voice",
    });
    expect(graph.json().resources).toEqual({
      voice: {
        type: "memory-file-read",
        input: { memory: { fromInput: "topic" } },
      },
    });
    expect(graph.json().request.inputFields[0].name).toBe("topic");
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/workflows/missing/graph",
        })
      ).statusCode,
    ).toBe(404);
  });

  it("records synchronous webhook calls as inspectable runs", async () => {
    const app = await buildApp({ workspaceRoot: await workspace() });
    apps.push(app);

    const response = await app.inject({
      method: "POST",
      url: "/api/webhooks/sync-demo",
      headers,
      payload: { message: "hello" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true });

    const history = await app.inject({
      method: "GET",
      url: "/api/workflows/sync-demo/runs/history",
      headers,
    });
    expect(history.statusCode).toBe(200);
    expect(history.json().runs).toHaveLength(1);
    const run = history.json().runs[0];
    expect(run.status).toBe("success");
    expect(run.nodeStates.work.state).toBe("completed");

    const detail = await app.inject({
      method: "GET",
      url: `/api/runs/${run.runId}`,
    });
    expect(detail.statusCode).toBe(200);
  });

  it("does not record runs when recordRuns is false", async () => {
    const app = await buildApp({ workspaceRoot: await workspace() });
    apps.push(app);

    const response = await app.inject({
      method: "POST",
      url: "/api/webhooks/unrecorded-demo",
      headers,
      payload: {},
    });
    expect(response.statusCode).toBe(200);
    const history = await app.inject({
      method: "GET",
      url: "/api/workflows/unrecorded-demo/runs/history",
      headers,
    });
    expect(history.json().runs).toHaveLength(0);
  });

  it("requires an API key for workflow run history", async () => {
    const app = await buildApp({ workspaceRoot: await workspace() });
    apps.push(app);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/workflows/sync-demo/runs/history",
        })
      ).statusCode,
    ).toBe(401);
  });
});
