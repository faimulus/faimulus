import type { Server } from "node:http";
import type { Duplex } from "node:stream";
import type { FastifyBaseLogger } from "fastify";
import { websocketFrame, websocketUpgradeResponse } from "../../http/websocket";
import {
  ApplicationEventJournal,
  FaimulusError,
  type ApplicationEvent,
} from "@faimulus/core";
import type {
  IdentityHeaders,
  ResourceAccess,
} from "../../runtime/authorization/access";

/** Implements application event hub. */
export class ApplicationEventHub {
  private readonly clients = new Map<
    Duplex,
    { viewer?: string; pending?: Buffer[] }
  >();

  constructor(
    private readonly journal: ApplicationEventJournal,
    private readonly snapshot: (viewer?: string) => Promise<unknown>,
    private readonly log?: FastifyBaseLogger,
    private readonly access?: ResourceAccess,
  ) {}

  /** Attaches the application event hub to its event sources. */
  attach(server: Server): void {
    this.journal.subscribe((event) => this.broadcast(event));
    server.on("upgrade", (request, socket) => {
      const url = new URL(request.url ?? "/", "http://localhost");
      if (url.pathname !== "/api/events") return;
      socket.on("error", (error) => {
        this.log?.warn(
          { err: error, component: "application-events" },
          "application event websocket failed",
        );
      });
      void this.handleUpgrade(
        url,
        request.headers["sec-websocket-key"],
        socket,
        request.headers,
      ).catch((error) => {
        if (
          error instanceof FaimulusError &&
          error.category === "unauthenticated"
        ) {
          socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
          return;
        }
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
    headers: IdentityHeaders,
  ): Promise<void> {
    if (typeof key !== "string") {
      this.log?.warn(
        { component: "application-events" },
        "application event websocket rejected without key",
      );
      socket.destroy();
      return;
    }
    const viewer = this.access?.viewer(headers);
    const client: { viewer?: string; pending?: Buffer[] } = {
      viewer,
      pending: [],
    };
    this.clients.set(socket, client);
    socket.write(websocketUpgradeResponse(key));
    this.log?.debug(
      { component: "application-events", clientCount: this.clients.size },
      "application event websocket connected",
    );
    const cursor = Number(url.searchParams.get("after"));
    const after = Number.isSafeInteger(cursor) && cursor > 0 ? cursor : 0;
    const events = after
      ? this.journal
          .events(after, viewer)
          .filter((event) => visible(event, viewer))
      : [];
    const close = () => {
      this.clients.delete(socket);
      this.log?.debug(
        { component: "application-events", clientCount: this.clients.size },
        "application event websocket disconnected",
      );
    };
    socket.on("close", close);
    socket.on("error", close);
    socket.on("end", close);
    if (events.length) {
      for (const event of events) socket.write(eventFrame(event));
    } else {
      const sequence =
        viewer === undefined ? this.journal.latestSequence() : after;
      const payload = await this.snapshot(viewer);
      if (socket.destroyed) return;
      socket.write(
        websocketFrame(
          JSON.stringify({
            version: 1,
            sequence,
            type: "snapshot",
            timestamp: new Date().toISOString(),
            payload,
          }),
        ),
      );
    }
    for (const message of client.pending ?? []) socket.write(message);
    client.pending = undefined;
  }

  private broadcast(event: ApplicationEvent): void {
    const message = eventFrame(event);
    for (const [socket, client] of this.clients)
      if (!socket.destroyed && visible(event, client.viewer))
        try {
          if (client.pending) client.pending.push(message);
          else socket.write(message);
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

function visible(event: ApplicationEvent, viewer: string | undefined): boolean {
  return viewer === undefined || event.payload.owner === viewer;
}

function eventFrame(event: ApplicationEvent): Buffer {
  const { owner: _owner, ...payload } = event.payload;
  return websocketFrame(JSON.stringify({ ...event, payload }));
}
