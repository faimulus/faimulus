import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSqliteRuntimeStorage } from "../src/persistence/sqlite";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

describe("SQLite runtime storage", () => {
  it("persists all store families and closes shared connections once", async () => {
    const directory = await fs.mkdtemp(
      path.join(os.tmpdir(), "faimulus-sqlite-"),
    );
    directories.push(directory);
    const options = {
      runDatabaseFile: path.join(directory, "runs.sqlite"),
      configDatabaseFile: path.join(directory, "server-config.sqlite"),
      channelDatabaseFile: path.join(directory, "channels.sqlite"),
      channelSecretKey: randomBytes(32).toString("base64"),
    };
    const first = createSqliteRuntimeStorage(options);
    const run = await first.runs.enqueue({
      id: "run-1",
      workflowReference: "echo/flow.yaml",
      input: { value: "persisted" },
      requestId: "request-1",
    });
    const schedule = first.schedules.create({
      workflowId: "echo",
      input: { value: "scheduled" },
      timing: {
        type: "once",
        runAtLocal: "2026-08-01T12:00",
        timeZone: "UTC",
      },
      enabled: true,
      nextRunAt: "2026-08-01T12:00:00.000Z",
      interactionRequest: { private: false, broadcasted: true },
    });
    first.authorization.setGrants("principal-1", [
      { capabilityId: "read", tool: "files/read" },
    ]);
    first.leases.acquire("channel", "support", "owner-1");
    const event = first.applicationEvents.appendEvent(
      "interaction-request.required",
      { requestId: "interaction-1" },
    );
    first.channels!.createInstance({
      id: "support",
      type: "test",
      enabled: true,
      config: {},
    });

    first.close();
    first.close();

    const reopened = createSqliteRuntimeStorage(options);
    await expect(reopened.runs.find(run.id)).resolves.toMatchObject({
      id: "run-1",
      input: { value: "persisted" },
    });
    expect(reopened.schedules.find(schedule.id)).toMatchObject({
      workflowId: "echo",
      input: { value: "scheduled" },
    });
    expect(reopened.authorization.grants("principal-1")).toEqual([
      { capabilityId: "read", tool: "files/read", arguments: undefined },
    ]);
    expect(reopened.applicationEvents.events()).toEqual([event]);
    expect(reopened.channels!.instance("support")).toMatchObject({
      id: "support",
      type: "test",
    });
    reopened.close();
  });
});
