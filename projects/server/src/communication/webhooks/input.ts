import type { DiscoveredWorkflow, WebhookJsonInputField } from "@faimulus/core";

/** Default maximum request-body size accepted by webhook endpoints. */
export const DEFAULT_BODY_BYTES = 1024 * 1024;
/** Additional byte allowance reserved for multipart framing and headers. */
export const MULTIPART_OVERHEAD_BYTES = 64 * 1024;

/** Data contract describing uploaded file. */
export interface UploadedFile {
  filename: string;
  mimeType: string;
  data: Buffer;
  callbackUrl?: string;
  debug?: boolean;
}

interface ParsedMultipartBody {
  fields: Map<string, string[]>;
  files: Map<string, UploadedFile[]>;
}

function parseMultipartBody(
  body: Buffer,
  contentType: string | undefined,
): ParsedMultipartBody {
  const boundaryMatch = contentType?.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  const boundary = boundaryMatch?.[1] ?? boundaryMatch?.[2];
  if (!boundary)
    throw Object.assign(new Error("Missing multipart boundary"), {
      statusCode: 400,
    });
  const encodedBody = body.toString("latin1");
  const delimiter = `--${boundary}`;
  if (
    !encodedBody.startsWith(delimiter) ||
    !encodedBody.includes(`${delimiter}--`)
  )
    throw Object.assign(
      new Error("Multipart body does not match its boundary"),
      {
        statusCode: 400,
      },
    );
  const parts = encodedBody.split(delimiter).slice(1, -1);
  const fields = new Map<string, string[]>();
  const files = new Map<string, UploadedFile[]>();
  for (const rawPart of parts) {
    const part = rawPart.startsWith("\r\n") ? rawPart.slice(2) : rawPart;
    const headerEnd = part.indexOf("\r\n\r\n");
    if (headerEnd < 0)
      throw Object.assign(new Error("Malformed multipart part"), {
        statusCode: 400,
      });
    const headers = part.slice(0, headerEnd);
    const disposition =
      headers.match(/content-disposition:\s*form-data;([^\r\n]+)/i)?.[1] ?? "";
    const name = disposition.match(/(?:^|;)\s*name="([^"]*)"/i)?.[1];
    const filename = disposition.match(/(?:^|;)\s*filename="([^"]*)"/i)?.[1];
    if (!name) continue;
    let content = part.slice(headerEnd + 4);
    if (content.endsWith("\r\n")) content = content.slice(0, -2);
    if (filename === undefined) {
      const values = fields.get(name) ?? [];
      values.push(Buffer.from(content, "latin1").toString("utf8"));
      fields.set(name, values);
      continue;
    }
    const values = files.get(name) ?? [];
    values.push({
      filename,
      mimeType:
        headers
          .match(/content-type:\s*([^\r\n;]+)/i)?.[1]
          ?.trim()
          .toLowerCase() ?? "application/octet-stream",
      data: Buffer.from(content, "latin1"),
    });
    files.set(name, values);
  }
  return { fields, files };
}

/** Parses a bounded single-file request into the workflow upload contract. */
export function parseSingleFile(
  body: Buffer,
  contentType: string | undefined,
  fileField: string,
): UploadedFile {
  const parsed = parseMultipartBody(body, contentType);
  const files = parsed.files.get(fileField) ?? [];
  if (files.length !== 1)
    throw Object.assign(new Error("Exactly one file is required"), {
      statusCode: 400,
    });
  files[0].callbackUrl =
    parsed.fields.get("callbackUrl")?.at(-1)?.trim() || undefined;
  files[0].debug = parsed.fields.get("debug")?.at(-1)?.trim() === "true";
  return files[0];
}

function invalid(
  status: number,
  code: string,
  message: string,
): Extract<ParsedWebhookInput, { status: number }> {
  return { status, code, message };
}

function mimeAllowed(mimeType: string, allowed: readonly string[]): boolean {
  return allowed.some(
    (pattern) =>
      pattern === "*/*" ||
      pattern === mimeType ||
      (pattern.endsWith("/*") &&
        mimeType.startsWith(pattern.slice(0, pattern.length - 1))),
  );
}

function scalarValue(
  field: WebhookJsonInputField,
  value: string | undefined,
  environment: Record<string, string | undefined>,
): unknown {
  if (value === undefined || value === "")
    return field.defaultFromEnv
      ? environment[field.defaultFromEnv]
      : field.default;
  if (field.type === "number") {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) throw new Error("number");
    return parsed;
  }
  if (field.type === "boolean") {
    if (value !== "true" && value !== "false") throw new Error("boolean");
    return value === "true";
  }
  return value;
}

function encoded(file: UploadedFile) {
  return {
    filename: file.filename,
    mimeType: file.mimeType,
    size: file.data.byteLength,
    data: file.data.toString("base64"),
  };
}

/** Type describing parsed webhook input. */
export type ParsedWebhookInput =
  | {
      input: unknown;
      debug?: boolean;
      callbackUrl?: string;
      file?: UploadedFile;
    }
  | { status: number; code: string; message: string };

/** Parses and validates JSON, multipart, or file webhook input from Fastify. */
export function parseWebhookInput(
  workflow: DiscoveredWorkflow,
  body: unknown,
  contentType?: string,
  environment: Record<string, string | undefined> = process.env,
): ParsedWebhookInput {
  const config = workflow.manifest.webhook!.request;
  if (config.type === "json") {
    const value =
      body && typeof body === "object" && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};
    const { debug, callbackUrl, ...input } = value;
    return {
      input,
      ...(typeof debug === "boolean" ? { debug } : {}),
      ...(typeof callbackUrl === "string" ? { callbackUrl } : {}),
    };
  }
  if (config.type === "multipart") {
    if (!Buffer.isBuffer(body)) {
      const value =
        body && typeof body === "object" && !Array.isArray(body)
          ? (body as Record<string, unknown>)
          : {};
      const input: Record<string, unknown> = {};
      for (const field of config.inputSchema?.fields ?? []) {
        const candidate =
          value[field.name] ??
          (field.defaultFromEnv
            ? environment[field.defaultFromEnv]
            : field.default);
        if (
          field.required &&
          (candidate === undefined ||
            (typeof candidate === "string" && !candidate.trim()))
        )
          return invalid(
            400,
            "REQUIRED_FIELD",
            `Field '${field.name}' is required.`,
          );
        if (candidate !== undefined) input[field.name] = candidate;
      }
      for (const field of config.fileFields) {
        if ((field.minItems ?? 0) > 0)
          return invalid(
            400,
            "INVALID_FILE_COUNT",
            `File field '${field.name}' requires at least ${field.minItems} files.`,
          );
        input[field.name] = [];
      }
      return {
        input,
        ...(typeof value["debug"] === "boolean"
          ? { debug: value["debug"] }
          : {}),
        ...(typeof value["callbackUrl"] === "string"
          ? { callbackUrl: value["callbackUrl"] }
          : {}),
      };
    }
    let parsed: ParsedMultipartBody;
    try {
      parsed = parseMultipartBody(body as Buffer, contentType);
    } catch {
      return invalid(
        400,
        "INVALID_UPLOAD",
        "Valid multipart form data is required.",
      );
    }
    const debugValue = parsed.fields.get("debug")?.at(-1)?.trim();
    const callbackUrl = parsed.fields.get("callbackUrl")?.at(-1)?.trim();
    const input: Record<string, unknown> = {};
    for (const field of config.inputSchema?.fields ?? []) {
      const rawValues = parsed.fields.get(field.name) ?? [];
      if (rawValues.length > 1)
        return invalid(
          400,
          "INVALID_FIELD",
          `Field '${field.name}' must be provided at most once.`,
        );
      let value: unknown;
      try {
        value = scalarValue(field, rawValues[0], environment);
      } catch {
        return invalid(
          400,
          "INVALID_FIELD",
          `Field '${field.name}' has an invalid value.`,
        );
      }
      if (
        field.required &&
        (value === undefined || (typeof value === "string" && !value.trim()))
      )
        return invalid(
          400,
          "REQUIRED_FIELD",
          `Field '${field.name}' is required.`,
        );
      if (value !== undefined) input[field.name] = value;
    }
    let totalBytes = 0;
    for (const field of config.fileFields) {
      const files = parsed.files.get(field.name) ?? [];
      if (files.length < (field.minItems ?? 0) || files.length > field.maxItems)
        return invalid(
          400,
          "INVALID_FILE_COUNT",
          `File field '${field.name}' must contain between ${field.minItems ?? 0} and ${field.maxItems} files.`,
        );
      for (const file of files) {
        if (file.data.byteLength === 0)
          return invalid(
            400,
            "EMPTY_FILE",
            "Uploaded files must not be empty.",
          );
        if (file.data.byteLength > field.maxBytes)
          return invalid(
            413,
            "FILE_TOO_LARGE",
            `An uploaded file exceeds ${Math.ceil(field.maxBytes / 1024 / 1024)} MB.`,
          );
        if (!mimeAllowed(file.mimeType, field.allowedMimeTypes))
          return invalid(
            415,
            "UNSUPPORTED_FILE_TYPE",
            "An uploaded file type is not supported.",
          );
        totalBytes += file.data.byteLength;
      }
      input[field.name] = files.map(encoded);
    }
    if (totalBytes > config.maxTotalBytes)
      return invalid(
        413,
        "UPLOAD_TOO_LARGE",
        `Uploaded files exceed ${Math.ceil(config.maxTotalBytes / 1024 / 1024)} MB in total.`,
      );
    return {
      input,
      ...(debugValue === "true" || debugValue === "false"
        ? { debug: debugValue === "true" }
        : {}),
      ...(callbackUrl ? { callbackUrl } : {}),
    };
  }
  let file: UploadedFile;
  try {
    file = parseSingleFile(body as Buffer, contentType, config.fileField);
  } catch {
    return {
      status: 400,
      code: "INVALID_UPLOAD",
      message: "Exactly one file field is required.",
    };
  }
  if (file.data.byteLength === 0)
    return {
      status: 400,
      code: "EMPTY_FILE",
      message: "The uploaded file is empty.",
    };
  if (file.data.byteLength > config.maxBytes)
    return {
      status: 413,
      code: "FILE_TOO_LARGE",
      message: `The uploaded file exceeds ${Math.ceil(config.maxBytes / 1024 / 1024)} MB.`,
    };
  if (!config.allowedMimeTypes.includes(file.mimeType))
    return {
      status: 415,
      code: "UNSUPPORTED_FILE_TYPE",
      message: "The uploaded file type is not supported.",
    };
  return {
    input: {
      file: {
        filename: file.filename,
        mimeType: file.mimeType,
        data: file.data.toString("base64"),
      },
    },
    debug: file.debug,
    callbackUrl: file.callbackUrl,
    file,
  };
}
