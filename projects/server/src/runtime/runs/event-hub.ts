import type { Server } from "node:http";
import type { Duplex } from "node:stream";
import type { FastifyBaseLogger } from "fastify";
import { websocketFrame, websocketUpgradeResponse } from "../../http/websocket";
import {
  FaimulusError,
  ownsResource,
  RunEvent,
  RunEventBus,
  RunStore,
  toPublicRun,
} from "@faimulus/core";
import type { IdentityHeaders, ResourceAccess } from "../authorization/access";

/** Implements run event hub. */
export class RunEventHub {
  private readonly clients = new Map<string, Set<Duplex>>();
  constructor(
    private readonly store: RunStore,
    private readonly events: RunEventBus,
    private readonly log?: FastifyBaseLogger,
    private readonly access?: ResourceAccess,
  ) {}

  /** Attaches the run event hub to its event sources. */
  attach(server: Server): void {
    this.events.subscribe((event) => this.broadcast(event));
    server.on("upgrade", (request, socket) => {
      const match = new URL(
        request.url ?? "/",
        "http://localhost",
      ).pathname.match(/^\/api\/runs\/([^/]+)\/events$/);
      const key = request.headers["sec-websocket-key"];
      if (!match) return;
      socket.on("error", (error) => {
        this.log?.warn(
          { err: error, component: "run-events" },
          "run event websocket failed",
        );
      });
      void this.handleUpgrade(match[1], key, socket, request.headers).catch(
        (error) => {
          if (
            error instanceof FaimulusError &&
            error.category === "unauthenticated"
          ) {
            socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
            return;
          }
          this.log?.error(
            { err: error, component: "run-events" },
            "run event websocket upgrade failed",
          );
          socket.destroy();
        },
      );
    });
  }

  private async handleUpgrade(
    encodedRunId: string,
    key: string | string[] | undefined,
    socket: Duplex,
    headers: IdentityHeaders,
  ): Promise<void> {
    if (typeof key !== "string") {
      this.log?.warn(
        { component: "run-events" },
        "run event websocket rejected without key",
      );
      socket.destroy();
      return;
    }
    const viewer = this.access?.viewer(headers);
    const runId = decodeURIComponent(encodedRunId);
    const run = await this.store.find(runId);
    if (socket.destroyed) return;
    if (!ownsResource(viewer, run)) {
      socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
      return;
    }
    socket.write(websocketUpgradeResponse(key));
    const set = this.clients.get(runId) ?? new Set<Duplex>();
    set.add(socket);
    this.clients.set(runId, set);
    this.log?.debug(
      { component: "run-events", asyncRunId: runId, clientCount: set.size },
      "run event websocket connected",
    );
    socket.write(
      websocketFrame(
        JSON.stringify({
          version: 1,
          sequence: run.latestEventSequence,
          runId,
          type: "snapshot",
          timestamp: new Date().toISOString(),
          payload: {
            run: toPublicRun(run, undefined, {
              includeDiagnostics: process.env.NODE_ENV !== "production",
            }),
          },
        }),
      ),
    );
    const close = () => {
      set.delete(socket);
      if (!set.size) this.clients.delete(runId);
      this.log?.debug(
        { component: "run-events", asyncRunId: runId, clientCount: set.size },
        "run event websocket disconnected",
      );
    };
    socket.on("close", close);
    socket.on("error", close);
    socket.on("end", close);
  }

  /** Broadcasts  to active subscribers. */
  broadcast(event: RunEvent): void {
    const message = websocketFrame(JSON.stringify(event));
    for (const socket of this.clients.get(event.runId) ?? [])
      if (!socket.destroyed)
        try {
          socket.write(message);
        } catch (error) {
          this.log?.warn(
            {
              err: error,
              component: "run-events",
              asyncRunId: event.runId,
              eventType: event.type,
            },
            "run event websocket write failed",
          );
        }
  }
}
