import {
  describeError,
  FaimulusError,
  type ErrorDescriptor,
  type FaimulusErrorCategory,
} from "@faimulus/core";
import type { FastifyInstance } from "fastify";

export interface HttpErrorBody {
  error: {
    code: string;
    message: string;
    requestId?: string;
    details?: unknown;
  };
}

/** Creates the stable public HTTP error envelope. */
export function errorBody(
  code: string,
  message: string,
  requestId?: string,
  details?: unknown,
): HttpErrorBody {
  return {
    error: {
      code,
      message,
      ...(requestId ? { requestId } : {}),
      ...(details === undefined ? {} : { details }),
    },
  };
}

function statusFor(category: FaimulusErrorCategory): number {
  return {
    "invalid-input": 400,
    unauthenticated: 401,
    forbidden: 403,
    "not-found": 404,
    conflict: 409,
    unprocessable: 422,
    configuration: 503,
    dependency: 503,
    internal: 500,
  }[category];
}

function legacyStatus(error: unknown): number | undefined {
  if (!error || typeof error !== "object" || !("statusCode" in error))
    return undefined;
  const value = (error as { statusCode?: unknown }).statusCode;
  return typeof value === "number" ? value : undefined;
}

function categoryForStatus(status: number): FaimulusErrorCategory {
  if (status === 400) return "invalid-input";
  if (status === 401) return "unauthenticated";
  if (status === 403) return "forbidden";
  if (status === 404) return "not-found";
  if (status === 409) return "conflict";
  if (status === 422) return "unprocessable";
  if (status === 503) return "dependency";
  return "internal";
}

function fallbackFor(error: unknown): {
  code: string;
  message: string;
  category: FaimulusErrorCategory;
} {
  const status = legacyStatus(error);
  const validation =
    !!error && typeof error === "object" && "validation" in error;
  if (status === 413)
    return {
      code: "FILE_TOO_LARGE",
      message: "The uploaded body exceeds the configured size limit.",
      category: "invalid-input",
    };
  if (status === 415)
    return {
      code: "UNSUPPORTED_MEDIA_TYPE",
      message: "The request content type is not supported.",
      category: "invalid-input",
    };
  if (validation)
    return {
      code: "INVALID_REQUEST",
      message: "Request body is invalid.",
      category: "invalid-input",
    };
  if (status === 400)
    return {
      code: "INVALID_REQUEST",
      message: "Request body is invalid.",
      category: "invalid-input",
    };
  if (status) {
    const candidate = error as { code?: unknown; message?: unknown };
    const category = categoryForStatus(status);
    return {
      code:
        typeof candidate.code === "string"
          ? candidate.code
          : `${category.replaceAll("-", "_").toUpperCase()}_ERROR`,
      message:
        typeof candidate.message === "string"
          ? candidate.message
          : "Request could not be completed.",
      category,
    };
  }
  return {
    code: "INTERNAL_ERROR",
    message: "An unexpected server error occurred.",
    category: "internal",
  };
}

function responseDescriptor(error: unknown): ErrorDescriptor {
  const fallback = fallbackFor(error);
  const includeDiagnostics =
    process.env.NODE_ENV !== "production" &&
    (error instanceof FaimulusError
      ? error.cause !== undefined
      : legacyStatus(error) === undefined);
  return describeError(error, {
    ...fallback,
    includeDiagnostics,
  });
}

/** Registers centralized error presentation, logging, and correlation. */
export function registerErrorHandler(app: FastifyInstance): void {
  app.addHook("preSerialization", async (request, reply, payload) => {
    if (reply.statusCode < 400 || !payload || typeof payload !== "object")
      return payload;
    const candidate = payload as HttpErrorBody;
    if (!candidate.error || typeof candidate.error !== "object") return payload;
    return {
      ...candidate,
      error: { ...candidate.error, requestId: request.id },
    };
  });

  app.setErrorHandler((error, request, reply) => {
    const descriptor = responseDescriptor(error);
    const explicitStatus = legacyStatus(error);
    const status =
      explicitStatus === 413 || explicitStatus === 415
        ? explicitStatus
        : error instanceof FaimulusError
          ? statusFor(error.category)
          : (explicitStatus ?? statusFor(descriptor.category));
    const context = {
      err: error,
      errorCode: descriptor.code,
      statusCode: status,
      requestId: request.id,
    };
    if (status >= 500) request.log.error(context, "request failed");
    else request.log.warn(context, "request rejected");
    return reply.status(status).send(
      errorBody(
        descriptor.code,
        descriptor.message,
        request.id,
        descriptor.diagnosticMessage
          ? {
              ...(descriptor.details === undefined
                ? {}
                : { context: descriptor.details }),
              cause: descriptor.diagnosticMessage,
            }
          : descriptor.details,
      ),
    );
  });
}
