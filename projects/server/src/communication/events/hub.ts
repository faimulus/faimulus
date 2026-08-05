import type { Server } from "node:http";
import type { Duplex } from "node:stream";
import type { FastifyBaseLogger } from "fastify";
import { websocketFrame, websocketUpgradeResponse } from "../../http/websocket";
import { ApplicationEventJournal, type ApplicationEvent } from "@faimulus/core";

/** Implements application event hub. */
export class ApplicationEventHub {
  private readonly clients = new Set<Duplex>();

  constructor(
    private readonly journal: ApplicationEventJournal,
    private readonly snapshot: () => Promise<unknown>,
    private readonly log?: FastifyBaseLogger,
  ) {}

  /** Attaches the application event hub to its event sources. */
  attach(server: Server): void {
    this.journal.subscribe((event) => this.broadcast(event));
    server.on("upgrade", (request, socket) => {
      const url = new URL(request.url ?? "/", "http://localhost");
      if (url.pathname !== "/api/events") return;
      void this.handleUpgrade(
        url,
        request.headers["sec-websocket-key"],
        socket,
      ).catch((error) => {
        this.log?.error(
          { err: error, component: "application-events" },
          "application event websocket upgrade failed",
        );
        socket.destroy();
      });
    });
  }

  private async handleUpgrade(
    url: URL,
    key: string | string[] | undefined,
    socket: Duplex,
  ): Promise<void> {
    if (typeof key !== "string") {
      this.log?.warn(
        { component: "application-events" },
        "application event websocket rejected without key",
      );
      socket.destroy();
      return;
    }
    socket.write(websocketUpgradeResponse(key));
    this.clients.add(socket);
    this.log?.debug(
      { component: "application-events", clientCount: this.clients.size },
      "application event websocket connected",
    );
    const after = Number(url.searchParams.get("after") ?? 0);
    const events =
      Number.isSafeInteger(after) && after > 0
        ? this.journal.events(after)
        : [];
    if (events.length) {
      for (const event of events)
        socket.write(websocketFrame(JSON.stringify(event)));
    } else {
      socket.write(
        websocketFrame(
          JSON.stringify({
            version: 1,
            sequence: this.journal.latestSequence(),
            type: "snapshot",
            timestamp: new Date().toISOString(),
            payload: await this.snapshot(),
          }),
        ),
      );
    }
    const close = () => {
      this.clients.delete(socket);
      this.log?.debug(
        { component: "application-events", clientCount: this.clients.size },
        "application event websocket disconnected",
      );
    };
    socket.on("close", close);
    socket.on("error", (error) => {
      this.log?.warn(
        { err: error, component: "application-events" },
        "application event websocket failed",
      );
      close();
    });
    socket.on("end", close);
  }

  private broadcast(event: ApplicationEvent): void {
    const message = websocketFrame(JSON.stringify(event));
    for (const socket of this.clients)
      if (!socket.destroyed)
        try {
          socket.write(message);
        } catch (error) {
          this.log?.warn(
            {
              err: error,
              component: "application-events",
              eventType: event.type,
            },
            "application event websocket write failed",
          );
        }
  }
}
