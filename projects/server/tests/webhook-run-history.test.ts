import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "./test-app";

const apps: Array<Awaited<ReturnType<typeof buildApp>>> = [];
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

async function webhookWorkspace(): Promise<string> {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "faimulus-run-history-"),
  );
  directories.push(root);
  const workflow = path.join(root, "workflows", "demo");
  await fs.mkdir(workflow, { recursive: true });
  await fs.writeFile(
    path.join(workflow, "manifest.yaml"),
    `schemaVersion: 1
id: demo
name: Demo
description: Run history test
flow: flow.yaml
webhook:
  endpoints:
    base: async
    async: true
  request:
    type: json
    inputSchema:
      fields:
        - name: message
          type: text
          required: false
`,
    "utf8",
  );
  await fs.writeFile(
    path.join(workflow, "flow.yaml"),
    `start: fail
nodes:
  - id: fail
    type: script
    script:
      source:
        content: "export async function main() { throw new Error('expected'); }"
connections: []
`,
    "utf8",
  );
  return root;
}

async function startFailedRun(app: Awaited<ReturnType<typeof buildApp>>) {
  const accepted = await app.inject({
    method: "POST",
    url: "/api/webhooks/demo/async",
    headers: { authorization: "Bearer application-test-key" },
    payload: {},
  });
  expect(accepted.statusCode).toBe(202);
  const runId = accepted.json().runId as string;
  for (let attempt = 0; attempt < 50; attempt++) {
    const run = await app.inject({ method: "GET", url: `/api/runs/${runId}` });
    if (run.statusCode === 200) return runId;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("run did not finish");
}

describe("GET /api/webhooks/:id/runs/history", () => {
  it("requires an API key and pages through retained terminal runs", async () => {
    const app = await buildApp({ workspaceRoot: await webhookWorkspace() });
    apps.push(app);
    const firstId = await startFailedRun(app);
    const secondId = await startFailedRun(app);

    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/webhooks/demo/runs/history",
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/webhooks/demo/runs",
        })
      ).json(),
    ).toEqual([]);

    const headers = { authorization: "Bearer application-test-key" };
    const firstPage = await app.inject({
      method: "GET",
      url: "/api/webhooks/demo/runs/history?limit=1",
      headers,
    });
    expect(firstPage.statusCode).toBe(200);
    expect(firstPage.json().runs).toHaveLength(1);
    expect(firstPage.json().runs[0].status).toBe("failure");
    expect(firstPage.json().nextCursor).toEqual(expect.any(String));

    const secondPage = await app.inject({
      method: "GET",
      url: `/api/webhooks/demo/runs/history?limit=1&cursor=${encodeURIComponent(firstPage.json().nextCursor)}`,
      headers,
    });
    expect(secondPage.statusCode).toBe(200);
    expect(secondPage.json().runs).toHaveLength(1);
    expect(secondPage.json().runs[0].status).toBe("failure");
    expect(secondPage.json().nextCursor).toBe(null);
    expect(
      new Set([
        firstPage.json().runs[0].runId,
        secondPage.json().runs[0].runId,
      ]),
    ).toEqual(new Set([firstId, secondId]));
  });

  it("rejects malformed cursors", async () => {
    const app = await buildApp({ workspaceRoot: await webhookWorkspace() });
    apps.push(app);
    const response = await app.inject({
      method: "GET",
      url: "/api/webhooks/demo/runs/history?cursor=bad-cursor",
      headers: { authorization: "Bearer application-test-key" },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe("RUN_HISTORY_CURSOR_INVALID");
  });
});
