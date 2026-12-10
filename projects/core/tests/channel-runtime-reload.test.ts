import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ChannelDriverDefinition } from "@faimulus/driver-sdk";
import { expect, it, vi } from "vitest";
import {
  ChannelRuntime,
  type FaimulusClient,
} from "../src/runtime/channels/runtime";
import { SqliteChannelStore } from "../src/runtime/channels/store";
import { SqliteRuntimeLeaseStore } from "../src/runtime/leases";
import { silentRuntimeLogger } from "../src/runtime/logging";

it("drains in-flight channel work and queues delivery and edits during the cutover", async () => {
  const outboundStarted = deferred();
  const releaseOutbound = deferred();
  const ingressStarted = deferred();
  const releaseIngress = deferred();
  const startup = deferred();
  const releaseStartup = deferred();
  const old = driver("changing", "old", {
    sendMessage: async () => {
      outboundStarted.resolve();
      await releaseOutbound.promise;
      return { status: "sent", messageId: "old" };
    },
    handleCompletion: vi.fn(async () => {}),
  });
  const stable = driver("stable", "stable");
  const next = driver("changing", "new", {
    start: async () => {
      startup.resolve();
      await releaseStartup.promise;
    },
  });
  const resolve: FaimulusClient["resolve"] = async () => {
    ingressStarted.resolve();
    await releaseIngress.promise;
    await runtime.complete({
      event: "workflow.run.completed",
      channelInstanceId: "changed",
      messageId: "incoming",
      runId: "resolved",
      status: "success",
      result: null,
      error: null,
    });
    return { runId: "resolved", status: "success" };
  };
  const { runtime, store, leases, close } = await fixture(
    [old.definition, stable.definition],
    { resolve },
  );
  try {
    await runtime.create({
      id: "changed",
      type: "changing",
      enabled: true,
      config: {},
    });
    await runtime.create({
      id: "untouched",
      type: "stable",
      enabled: true,
      config: {},
    });

    const sent = runtime.send("changed", request("in-flight"));
    await outboundStarted.promise;
    const resolving = old.contexts[0].resolveInteractionRequest(
      "question",
      "answer",
    );
    await ingressStarted.promise;
    const publish = vi.fn(() => {
      expect(runtime.driverCatalog()).toEqual([
        next.definition,
        stable.definition,
      ]);
    });
    const reload = runtime.reloadDrivers(
      [next.definition, stable.definition],
      publish,
    );
    await expect
      .poll(async () => {
        try {
          await old.contexts[0].submitMessage({
            messageId: "incoming",
            workflowId: "test",
            input: {},
          });
          return false;
        } catch {
          return true;
        }
      })
      .toBe(true);
    expect(old.stop).not.toHaveBeenCalled();

    releaseOutbound.resolve();
    await expect(sent).resolves.toMatchObject({ messageId: "old" });
    releaseIngress.resolve();
    await resolving;
    await startup.promise;
    expect(old.handleCompletion).toHaveBeenCalledOnce();
    expect(old.stop).toHaveBeenCalledOnce();
    expect(publish).not.toHaveBeenCalled();
    expect(leases.acquire("channel", "changed", "competitor")).toBeUndefined();
    expect(runtime.driverCatalog()).toEqual([
      old.definition,
      stable.definition,
    ]);

    const queued = runtime.send("changed", request("during-cutover"));
    const updated = runtime.update("changed", {
      enabled: true,
      config: { edited: true },
    });
    await expect(
      runtime.send("untouched", request("unaffected")),
    ).resolves.toMatchObject({ messageId: "stable" });
    expect(store.instance("changed")?.config).toEqual({});
    expect(next.sendMessage).not.toHaveBeenCalled();
    expect(stable.stop).not.toHaveBeenCalled();
    releaseStartup.resolve();

    await reload;
    await expect(queued).resolves.toMatchObject({ messageId: "new" });
    await expect(updated).resolves.toMatchObject({ config: { edited: true } });
    expect(publish).toHaveBeenCalledOnce();
    expect(stable.definition.createChannel).toHaveBeenCalledOnce();
    await expect(
      runtime.send("changed", request("in-flight")),
    ).resolves.toMatchObject({ messageId: "old" });
  } finally {
    releaseOutbound.resolve();
    releaseIngress.resolve();
    releaseStartup.resolve();
    await close();
  }
});

it("validates all affected configs and rejects removing a disabled configured type", async () => {
  const old = driver("changing", "old");
  const stable = driver("stable", "stable");
  const next = driver("changing", "new");
  const invalid = driver(
    "stable",
    "invalid",
    {},
    { type: "object", required: ["missing"] },
  );
  const { runtime, close } = await fixture([old.definition, stable.definition]);
  const publish = vi.fn();
  try {
    await runtime.create({
      id: "active",
      type: "changing",
      enabled: true,
      config: {},
    });
    await runtime.create({
      id: "disabled",
      type: "stable",
      enabled: false,
      config: {},
    });
    await expect(
      runtime.reloadDrivers([next.definition, invalid.definition], publish),
    ).rejects.toMatchObject({
      details: { reason: "invalid-configuration", instanceId: "disabled" },
    });
    await expect(
      runtime.reloadDrivers([next.definition], publish),
    ).rejects.toMatchObject({
      details: { reason: "driver-in-use", instanceId: "disabled" },
    });
    expect(old.stop).not.toHaveBeenCalled();
    expect(next.definition.createChannel).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  } finally {
    await close();
  }
});

it.each([false, true])(
  "rolls back earlier switches after a failed start (rollback failure: %s)",
  async (failRollback) => {
    const oldStart = vi.fn(async () => {});
    const old = driver("first", "old", { start: oldStart });
    const stable = driver("second", "stable");
    const next = driver("first", "new");
    const broken = driver("second", "broken", {
      status: async () => ({ state: "failed" }),
    });
    const { runtime, close } = await fixture([
      old.definition,
      stable.definition,
    ]);
    const publish = vi.fn();
    try {
      await runtime.create({
        id: "first",
        type: "first",
        enabled: true,
        config: {},
      });
      await runtime.create({
        id: "second",
        type: "second",
        enabled: true,
        config: {},
      });
      if (failRollback)
        oldStart.mockRejectedValueOnce(new Error("Cannot restore"));
      await expect(
        runtime.reloadDrivers([next.definition, broken.definition], publish),
      ).rejects.toMatchObject({
        details: {
          reason: "transition-failed",
          instanceId: "second",
          ...(failRollback ? { unavailableInstances: ["first"] } : {}),
        },
      });
      expect(publish).not.toHaveBeenCalled();
      expect(next.stop).toHaveBeenCalledOnce();
      expect(broken.stop).toHaveBeenCalledOnce();
      expect(runtime.driverCatalog()).toEqual([
        old.definition,
        stable.definition,
      ]);
      await expect(
        runtime.send("second", request("after-rollback")),
      ).resolves.toMatchObject({ messageId: "stable" });
      if (failRollback) {
        expect(runtime.get("first").status).toMatchObject({
          state: "failed",
          message: "The previous channel driver could not be restored.",
        });
        await expect(
          runtime.send("first", request("unavailable")),
        ).rejects.toMatchObject({ code: "CHANNEL_CONFLICT" });
      } else {
        await expect(
          runtime.send("first", request("after-rollback")),
        ).resolves.toMatchObject({ messageId: "old" });
      }
    } finally {
      await close();
    }
  },
);

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function request(requestId: string) {
  return { requestId, target: "target", message: "hello" };
}

function driver(
  type: string,
  label: string,
  handlers: Partial<ReturnType<ChannelDriverDefinition["createChannel"]>> = {},
  configSchema: ChannelDriverDefinition["configSchema"] = true,
) {
  const contexts: Array<
    Parameters<ChannelDriverDefinition["createChannel"]>[0]
  > = [];
  const instance = {
    start: vi.fn(handlers.start ?? (async () => {})),
    stop: vi.fn(handlers.stop ?? (async () => {})),
    status: handlers.status ?? (async () => ({ state: "ready" as const })),
    sendMessage: vi.fn(
      handlers.sendMessage ??
        (async () => ({ status: "sent" as const, messageId: label })),
    ),
    handleCompletion: handlers.handleCompletion ?? vi.fn(async () => {}),
  };
  const definition: ChannelDriverDefinition = {
    type,
    displayName: label,
    configSchema,
    outboundTargetSchema: true,
    outboundMessageSchema: true,
    createChannel: vi.fn((context) => {
      contexts.push(context);
      return instance;
    }),
  };
  return { definition, contexts, ...instance };
}

async function fixture(
  drivers: ChannelDriverDefinition[],
  client: Partial<FaimulusClient> = {},
) {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "faimulus-channel-reload-"),
  );
  const leases = new SqliteRuntimeLeaseStore(":memory:");
  const store = new SqliteChannelStore(
    ":memory:",
    randomBytes(32).toString("base64"),
  );
  const runtime = new ChannelRuntime(
    drivers,
    store,
    {
      workflows: async () => [],
      submit: async () => ({ runId: "submitted", status: "queued" }),
      resolve: async () => ({ runId: "resolved", status: "success" }),
      ...client,
    },
    root,
    silentRuntimeLogger,
    { store: leases, ownerId: "runtime" },
  );
  await runtime.start();
  return {
    runtime,
    store,
    leases,
    close: async () => {
      try {
        await runtime.stop();
      } finally {
        store.close();
        leases.close();
        await fs.rm(root, { force: true, recursive: true });
      }
    },
  };
}
