import { buildApp } from "./build-app";
import type { FastifyInstance } from "fastify";
import path from "node:path";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 3000;

function resolvedLogLevel(): string {
  return (
    process.env.LOG_LEVEL ??
    (process.env.NODE_ENV === "test" ? "silent" : "info")
  );
}

function readPort(value: string | undefined): number {
  if (value === undefined) return DEFAULT_PORT;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(
      `PORT must be an integer between 1 and 65535; received '${value}'`,
    );
  }
  return port;
}

async function main(): Promise<void> {
  let app: FastifyInstance | undefined;
  try {
    app = await buildApp();
    const host = process.env.HOST ?? DEFAULT_HOST;
    const port = readPort(process.env.PORT);
    const workspaceRoot = path.resolve(
      process.env.WORKSPACE_ROOT ?? process.cwd(),
    );

    const shutdown = async (signal: "SIGINT" | "SIGTERM"): Promise<void> => {
      if (app) {
        app.log.info({ signal }, "server shutdown requested");
        await app.close();
      }
    };
    let shutdownPromise: Promise<void> | undefined;
    const requestShutdown = (signal: "SIGINT" | "SIGTERM"): void => {
      shutdownPromise ??= shutdown(signal).catch((error) => {
        app?.log.error({ err: error, signal }, "server shutdown failed");
        process.exitCode = 1;
      });
    };
    process.once("SIGINT", () => requestShutdown("SIGINT"));
    process.once("SIGTERM", () => requestShutdown("SIGTERM"));

    await app.listen({ host, port });
    app.log.info(
      {
        host,
        port,
        workspaceRoot,
        logLevel: resolvedLogLevel(),
      },
      "server listening",
    );
  } catch (error) {
    if (app) {
      app.log.error({ err: error }, "server startup failed");
      try {
        await app.close();
      } catch (closeError) {
        app.log.error(
          { err: closeError },
          "server cleanup after startup failure failed",
        );
      }
    } else {
      console.error("server startup failed", error);
    }
    process.exitCode = 1;
  }
}

void main();
