import { createServer, type Server } from "node:http";
import type { Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { ApplicationEventHub } from "../src/communication/events/hub";
import {
  ApplicationEventJournal,
  RunEventBus,
  SqliteApplicationEventStore,
  type ApplicationEvent,
  type ApplicationEventType,
} from "@faimulus/core";
import { RunEventHub } from "../src/runtime/runs/event-hub";
import type { RunEvent, RunStore } from "@faimulus/core";

const servers: Server[] = [];
const sockets: WebSocket[] = [];
const connections = new Set<Socket>();

afterEach(async () => {
  sockets.splice(0).forEach((socket) => socket.close());
  connections.forEach((socket) => socket.destroy());
  connections.clear();
  await Promise.all(
    servers
      .splice(0)
      .map(
        (server) =>
          new Promise<void>((resolve, reject) =>
            server.close((error) => (error ? reject(error) : resolve())),
          ),
      ),
  );
});

function testServer(): Server {
  const server = createServer();
  server.on("connection", (socket) => {
    connections.add(socket);
    socket.on("close", () => connections.delete(socket));
  });
  return server;
}

async function listen(server: Server): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No port");
  return address.port;
}

async function connect(
  port: number,
  path: string,
): Promise<{ socket: WebSocket; initial: Promise<unknown> }> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  sockets.push(socket);
  const initial = nextMessage(socket);
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve(), { once: true });
    socket.addEventListener("error", () => reject(new Error("Socket error")), {
      once: true,
    });
  });
  return { socket, initial };
}

function nextMessage<T>(socket: WebSocket): Promise<T> {
  return new Promise<T>((resolve) =>
    socket.addEventListener(
      "message",
      (message) => resolve(JSON.parse(String(message.data)) as T),
      { once: true },
    ),
  );
}

describe("WebSocket event routing", () => {
  it("sends global snapshots and action events to every application client", async () => {
    const store = new SqliteApplicationEventStore(":memory:");
    const journal = new ApplicationEventJournal(store);
    const server = testServer();
    const hub = new ApplicationEventHub(journal, async () => ({
      pendingInteractions: [{ requestId: "pending" }],
    }));
    hub.attach(server);
    const port = await listen(server);
    const first = await connect(port, "/api/events");
    const second = await connect(port, "/api/events");

    expect(await first.initial).toMatchObject({
      type: "snapshot",
      payload: { pendingInteractions: [{ requestId: "pending" }] },
    });
    expect(await second.initial).toMatchObject({
      type: "snapshot",
    });

    const firstRequired = nextMessage<ApplicationEvent>(first.socket);
    const secondRequired = nextMessage<ApplicationEvent>(second.socket);
    journal.publish("interaction-request.required", {
      requestId: "new-action",
    });
    await expect(firstRequired).resolves.toMatchObject({
      type: "interaction-request.required",
    });
    await expect(secondRequired).resolves.toMatchObject({
      type: "interaction-request.required",
    });
    store.close();
  });

  it("excludes legacy run and schedule events from application replay", async () => {
    const store = new SqliteApplicationEventStore(":memory:");
    const journal = new ApplicationEventJournal(store);
    const required = store.appendEvent("interaction-request.required", {
      requestId: "pending",
    });
    store.appendEvent("run.started" as ApplicationEventType, {
      runId: "legacy-run",
    });
    store.appendEvent("schedule.updated" as ApplicationEventType, {
      scheduleId: "legacy-schedule",
    });
    const resolved = store.appendEvent("interaction-request.resolved", {
      requestId: "pending",
    });
    const server = testServer();
    const hub = new ApplicationEventHub(journal, async () => ({
      pendingInteractions: [],
    }));
    hub.attach(server);
    const port = await listen(server);
    const socket = await connect(
      port,
      `/api/events?after=${required.sequence}`,
    );

    expect(await socket.initial).toEqual(resolved);
    store.close();
  });

  it("sends workflow progress only to sockets for the matching run", async () => {
    const store = {
      find: async (id: string) => ({
        id,
        latestEventSequence: 0,
        nodeStates: {},
      }),
    } as unknown as RunStore;
    const server = testServer();
    const events = new RunEventBus();
    const hub = new RunEventHub(store, events);
    hub.attach(server);
    const port = await listen(server);
    const first = await connect(port, "/api/runs/run-one/events");
    const second = await connect(port, "/api/runs/run-two/events");
    await first.initial;
    await second.initial;

    const matching = nextMessage<RunEvent>(first.socket);
    let unrelatedReceived = false;
    second.socket.addEventListener(
      "message",
      () => {
        unrelatedReceived = true;
      },
      { once: true },
    );
    events.broadcast({
      version: 1,
      sequence: 1,
      runId: "run-one",
      type: "node.started",
      timestamp: new Date().toISOString(),
      payload: { nodeId: "work" },
    });

    await expect(matching).resolves.toMatchObject({
      runId: "run-one",
      type: "node.started",
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(unrelatedReceived).toBe(false);
  });
});
