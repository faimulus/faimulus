import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RuntimeLogger } from "../src";
import { createFaimulusApplication } from "../src/application";
import { ApplicationLifecycle } from "../src/application/lifecycle";

const source = (sourcePath: string) => ({
  id: "application",
  path: sourcePath,
  priority: 0,
  readonly: false,
  writeTarget: true,
});

const roots: string[] = [];

async function application(
  backgroundServices: Array<{
    start(): void | Promise<void>;
    stop(): void | Promise<void>;
  }> = [],
  logger?: RuntimeLogger,
) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "faimulus-lifecycle-"));
  roots.push(root);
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
  return createFaimulusApplication({
    workspaceSources: [source(root)],
    runDataDir: path.join(root, "data"),
    runDatabaseFile: ":memory:",
    configDatabaseFile: ":memory:",
    applicationEventStore: undefined,
    backgroundServices,
    logger,
  });
}

afterEach(async () => {
  await Promise.all(
    roots
      .splice(0)
      .map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});

describe("application lifecycle", () => {
  it("shares concurrent start and close calls and waits for startup before stopping", async () => {
    const calls: string[] = [];
    let markStarting!: () => void;
    let finishStartup!: () => void;
    const starting = new Promise<void>((resolve) => {
      markStarting = resolve;
    });
    const ready = new Promise<void>((resolve) => {
      finishStartup = resolve;
    });
    const app = await application([
      {
        async start() {
          calls.push("start");
          markStarting();
          await ready;
          calls.push("ready");
        },
        stop() {
          calls.push("stop");
        },
      },
    ]);

    const start = app.start();
    expect(app.start()).toBe(start);
    await starting;
    const close = app.close();
    expect(app.close()).toBe(close);
    await expect(app.start()).rejects.toThrow(
      "Application is closing or closed",
    );
    expect(calls).toEqual(["start"]);
    finishStartup();
    await Promise.all([start, close]);
    expect(calls).toEqual(["start", "ready", "stop"]);
  });

  it("closes resources in reverse order only once", async () => {
    const calls: string[] = [];
    const logger: RuntimeLogger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      child: () => logger,
    };
    const lifecycle = new ApplicationLifecycle(
      [],
      [
        () => {
          calls.push("first:close");
        },
        () => {
          calls.push("second:close");
        },
      ],
      logger,
    );

    await lifecycle.close();
    await lifecycle.close();

    expect(calls).toEqual(["second:close", "first:close"]);
  });

  it("rolls back services already started when a later start fails", async () => {
    const calls: string[] = [];
    const error = vi.fn();
    const logger: RuntimeLogger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error,
      child: () => logger,
    };
    const failure = new Error("startup failed");
    const app = await application(
      [
        {
          start: () => {
            calls.push("first:start");
          },
          stop: () => {
            calls.push("first:stop");
          },
        },
        {
          start: () => {
            calls.push("second:start");
            throw failure;
          },
          stop: () => {
            calls.push("second:stop");
          },
        },
      ],
      logger,
    );

    await expect(app.start()).rejects.toThrow("startup failed");
    expect(calls).toEqual(["first:start", "second:start", "first:stop"]);
    expect(error).toHaveBeenCalledWith(
      { err: failure },
      "application background service failed to start",
    );
    await app.close();
  });

  it("attempts every service stop before reporting aggregate failure", async () => {
    const calls: string[] = [];
    const app = await application([
      {
        start: () => undefined,
        stop: () => {
          calls.push("first:stop");
        },
      },
      {
        start: () => undefined,
        stop: () => {
          calls.push("second:stop");
          throw new Error("stop failed");
        },
      },
    ]);
    await app.start();

    await expect(app.close()).rejects.toThrow("Application shutdown failed");
    expect(calls).toEqual(["second:stop", "first:stop"]);
  });

  it("logs lifecycle failures using the structured err field", async () => {
    const error = vi.fn();
    const logger: RuntimeLogger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error,
      child: () => logger,
    };
    const failure = new Error("stop failed");
    const app = await application(
      [
        {
          start: () => undefined,
          stop: () => {
            throw failure;
          },
        },
      ],
      logger,
    );
    await app.start();

    await expect(app.close()).rejects.toThrow("Application shutdown failed");
    expect(error).toHaveBeenCalledWith(
      { err: failure },
      "background service failed to stop",
    );
  });
});
