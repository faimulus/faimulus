import Fastify, { type FastifyBaseLogger } from "fastify";
import type { CreateFaimulusApplicationOptions } from "@faimulus/core/application";

/** Fastify- and HTTP-specific server options. */
export interface ServerHttpOptions {
  applicationApiKey?: string;
  channelPermissionAdminKey?: string;
  logLevel?: string;
  logStream?: NodeJS.WritableStream;
  channelSecret?: string;
  trustedIdentityHeader?: string;
  isolateResources?: boolean;
  isolationAdminApiKey?: string;
}

/** Options used to configure the core runtime and HTTP adapter. */
export interface BuildAppOptions {
  runtime?: CreateFaimulusApplicationOptions;
  http?: ServerHttpOptions;
}

type FastifyOptions = NonNullable<Parameters<typeof Fastify>[0]>;

export const DEFAULT_CHANNEL_SECRET = "change-this-channel-secret";

/** Configuration values for resolved app. */
export interface ResolvedAppConfig {
  logger: FastifyOptions["logger"];
  channelSecret: string;
  channelPermissionAdminKey?: string;
  trustedIdentityHeader?: string;
  isolateResources: boolean;
  isolationAdminApiKey?: string;
}

function defaultLogLevel(): string {
  return process.env.NODE_ENV === "test" ? "silent" : "info";
}

function resolveLogger(options: ServerHttpOptions): FastifyOptions["logger"] {
  const loggerOptions: Record<string, unknown> = {
    level: options.logLevel ?? process.env.LOG_LEVEL ?? defaultLogLevel(),
    redact: {
      paths: [
        "req.headers.authorization",
        "req.headers.cookie",
        "req.headers.x-faimy-user-id",
        "request.headers.authorization",
        "request.headers.cookie",
        "request.headers.x-faimy-user-id",
        "authorization",
        "token",
        "password",
        "secret",
        "signature",
        "*.authorization",
        "*.token",
        "*.password",
        "*.secret",
        "*.signature",
        "*.x-faimy-user-id",
      ],
      censor: "[Redacted]",
    },
  };
  if (options.logStream) loggerOptions.stream = options.logStream;
  return loggerOptions as FastifyOptions["logger"];
}

/** Resolves Fastify- and HTTP-specific environment configuration. */
export function resolveAppConfig(input: BuildAppOptions): ResolvedAppConfig {
  const options = input.http ?? {};
  const environment = input.runtime?.environment ?? process.env;
  const channelSecret =
    options.channelSecret ??
    environment.CHANNEL_SECRET ??
    DEFAULT_CHANNEL_SECRET;
  return {
    logger: resolveLogger(options),
    trustedIdentityHeader:
      options.trustedIdentityHeader ?? environment.TRUSTED_IDENTITY_HEADER,
    isolateResources:
      options.isolateResources ??
      input.runtime?.isolateResources ??
      environment.ISOLATE_RESOURCES === "true",
    isolationAdminApiKey:
      options.isolationAdminApiKey ?? environment.ISOLATION_ADMIN_API_KEY,
    channelSecret,
    channelPermissionAdminKey:
      options.channelPermissionAdminKey ??
      process.env.CHANNEL_PERMISSION_ADMIN_KEY,
  };
}

/** Emits the structured request-start log shared by all HTTP routes. */
export function logRequestStart(request: {
  method: string;
  url: string;
  log: FastifyBaseLogger;
}): void {
  request.log.info(
    { method: request.method, path: requestPath(request.url) },
    "request started",
  );
}

/** Emits request completion details, including elapsed time and response status. */
export function logRequestCompletion(
  request: { method: string; url: string; log: FastifyBaseLogger },
  statusCode: number,
  durationMs: number,
): void {
  const context = {
    method: request.method,
    path: requestPath(request.url),
    statusCode,
    durationMs,
  };
  if (statusCode >= 500) request.log.error(context, "request completed");
  else if (statusCode >= 400) request.log.warn(context, "request completed");
  else request.log.info(context, "request completed");
}

function requestPath(url: string): string {
  try {
    return new URL(url, "http://localhost").pathname;
  } catch {
    return "<invalid-url>";
  }
}
