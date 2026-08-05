import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "./test-app";

const temporaryDirectories: string[] = [];

async function workflowRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "faimulus-schedule-"));
  temporaryDirectories.push(root);
  const directory = path.join(root, "echo");
  await fs.mkdir(directory);
  await fs.writeFile(
    path.join(directory, "manifest.yaml"),
    `schemaVersion: 1
id: echo
name: Echo
description: Echo input
flow: flow.yaml
schedule:
  inputSchema:
    fields:
      - name: message
        type: text
        required: true
`,
  );
  await fs.writeFile(
    path.join(directory, "flow.yaml"),
    `start: echo
nodes:
  - id: echo
    type: map
    mapping:
      mode: replace
      template:
        ok: true
connections: []
`,
  );
  return root;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

describe("schedule API", () => {
  it("creates, disables, and deletes a persistent schedule", async () => {
    const root = await workflowRoot();
    const app = await buildApp({
      workflowRoot: root,
      runDataDir: path.join(root, "data"),
    });
    await app.ready();
    try {
      const workflows = await app.inject({
        method: "GET",
        url: "/api/scheduled-workflows",
      });
      expect(workflows.json()).toMatchObject([{ id: "echo" }]);

      const create = await app.inject({
        method: "POST",
        url: "/api/schedules",
        payload: {
          workflowId: "echo",
          input: { message: "hello" },
          timing: {
            type: "once",
            runAtLocal: "2099-01-01T12:00",
            timeZone: "UTC",
          },
        },
      });
      expect(create.statusCode).toBe(201);
      expect(create.json()).toMatchObject({
        workflowId: "echo",
        enabled: true,
        interactionRequest: { private: false, broadcasted: true },
      });
      const id = create.json().id as string;

      const disable = await app.inject({
        method: "PATCH",
        url: `/api/schedules/${id}`,
        payload: {
          enabled: false,
          interactionRequest: { private: true, broadcasted: false },
        },
      });
      expect(disable.json()).toMatchObject({
        id,
        enabled: false,
        interactionRequest: { private: true, broadcasted: false },
      });
      expect(disable.json()).not.toHaveProperty("nextRunAt");
      expect(
        (await app.inject({ method: "GET", url: "/api/schedules" })).json(),
      ).toHaveLength(1);
      expect(
        (
          await app.inject({
            method: "DELETE",
            url: `/api/schedules/${id}`,
          })
        ).statusCode,
      ).toBe(204);
    } finally {
      await app.close();
    }
  });
});
