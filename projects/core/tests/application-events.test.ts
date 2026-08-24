import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFaimulusApplication } from "../src/application";
import {
  ApplicationEventJournal,
  SqliteApplicationEventStore,
  type ApplicationEventStore,
  type RuntimeLogger,
} from "../src";

const source = (sourcePath: string) => ({
  id: "application",
  path: sourcePath,
  priority: 0,
  readonly: false,
  writeTarget: true,
});

const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "faimulus-events-"),
  );
  temporaryDirectories.push(directory);
  return directory;
}

async function applicationRoot(): Promise<string> {
  const root = await temporaryDirectory();
  await fs.mkdir(path.join(root, "workflows"), { recursive: true });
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
  ]);
  return root;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

describe("application event persistence", () => {
  it("does not close an injected event store", async () => {
    const root = await applicationRoot();
    const close = vi.fn();
    const store: ApplicationEventStore & { close(): void } = {
      appendEvent: vi.fn(),
      events: () => [],
      latestSequence: () => 0,
      close,
    };
    const app = await createFaimulusApplication({
      workspaceSources: [source(root)],
      runDataDir: path.join(root, "data"),
      runDatabaseFile: ":memory:",
      configDatabaseFile: ":memory:",
      applicationEventStore: store,
    });

    await app.close();

    expect(close).not.toHaveBeenCalled();
  });

  it("releases the default event database during shutdown", async () => {
    const root = await applicationRoot();
    const runDataDir = path.join(root, "data");
    const app = await createFaimulusApplication({
      workspaceSources: [source(root)],
      runDataDir,
      configDatabaseFile: ":memory:",
    });

    await app.close();

    await expect(
      fs.rm(path.join(runDataDir, "runs.sqlite"), { force: true }),
    ).resolves.toBeUndefined();
  });

  it("persists, replays, and publishes journal events", () => {
    const store = new SqliteApplicationEventStore(":memory:");
    const journal = new ApplicationEventJournal(store);
    const received: string[] = [];
    const unsubscribe = journal.subscribe((event) => received.push(event.type));
    const event = journal.publish("interaction-request.required", {
      requestId: "request-1",
    });
    expect(journal.events()).toEqual([event]);
    expect(journal.latestSequence()).toBe(event.sequence);
    expect(received).toEqual(["interaction-request.required"]);
    unsubscribe();
    store.close();
  });

  it("isolates and logs subscriber failures", () => {
    const store = new SqliteApplicationEventStore(":memory:");
    const error = vi.fn();
    const log: RuntimeLogger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error,
      child: () => log,
    };
    const journal = new ApplicationEventJournal(store, log);
    const received = vi.fn();
    journal.subscribe(() => {
      throw new Error("subscriber failed");
    });
    journal.subscribe(received);

    expect(() =>
      journal.publish("interaction-request.required", {
        requestId: "request-1",
      }),
    ).not.toThrow();
    expect(received).toHaveBeenCalledOnce();
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({
        err: expect.any(Error),
        component: "application-events",
        eventSequence: 1,
      }),
      "application event subscriber failed",
    );
    store.close();
  });
});
