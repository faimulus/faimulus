import dns from "node:dns/promises";
import net from "node:net";
import {
  describeError,
  diagnosticErrorMessage,
  FaimulusError,
  type FaimulusErrorCategory,
} from "../../errors";
import type { HttpMethod, HttpRequestNodeDef } from ".";
import type {
  NodeExecutionEnvelope,
  NodeExecutionMetadata,
} from "../../workflow/contracts";

/** Resolves named secrets without exposing their storage mechanism to nodes. */
export interface SecretResolver {
  resolve(name: string): string | Promise<string>;
}
/** Injectable transport used by production fetch calls and deterministic tests. */
export type HttpTransport = (
  url: string,
  init: RequestInit,
) => Promise<Response>;
/**
 * Network boundary applied before every request and redirect. Private network
 * targets remain blocked unless explicitly allowed by host or CIDR.
 */
export interface HttpRequestPolicy {
  allowedHosts?: string[];
  /** Exact hosts permitted to resolve to private addresses without restricting other destinations. */
  allowedPrivateHosts?: string[];
  allowedCidrs?: string[];
  allowHttp?: boolean;
  allowedPorts?: number[];
  maxResponseBytes?: number;
  maxRedirects?: number;
  resolveHostname?: (hostname: string) => Promise<string[]>;
}

/** Runtime services that may be supplied by the workflow runner. */
export interface HttpExecutionDependencies {
  secretResolver?: SecretResolver;
  httpPolicy?: HttpRequestPolicy;
  httpTransport?: HttpTransport;
}

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const IDEMPOTENT = new Set<HttpMethod>([
  "GET",
  "HEAD",
  "PUT",
  "DELETE",
  "OPTIONS",
]);

function metadata(started: number, attempts: number): NodeExecutionMetadata {
  return {
    durationMs: Date.now() - started,
    completedAt: new Date().toISOString(),
    executor: "http-request",
    attempts,
  };
}

function fail(
  code: string,
  message: string,
  details?: unknown,
  meta?: NodeExecutionMetadata,
  category?: FaimulusErrorCategory,
  diagnosticMessage?: string,
): NodeExecutionEnvelope {
  return {
    status: "failure",
    error: {
      code,
      message,
      ...(category ? { category } : {}),
      ...(details === undefined ? {} : { details }),
      ...(diagnosticMessage ? { diagnosticMessage } : {}),
    },
    metadata: meta,
  };
}

function ipv4Number(address: string): number | undefined {
  if (net.isIP(address) !== 4) return undefined;
  return address
    .split(".")
    .reduce((value, part) => (value * 256 + Number(part)) >>> 0, 0);
}

/** Checks whether an IPv4 address belongs to a configured CIDR range. */
function inCidr(address: string, cidr: string): boolean {
  const [network, bitsText] = cidr.split("/");
  const value = ipv4Number(address),
    base = ipv4Number(network);
  const bits = Number(bitsText);
  if (
    value === undefined ||
    base === undefined ||
    !Number.isInteger(bits) ||
    bits < 0 ||
    bits > 32
  )
    return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (value & mask) === (base & mask);
}

/** Identifies loopback, link-local, private, and otherwise unsafe destinations. */
function isBlockedAddress(address: string): boolean {
  if (net.isIP(address) === 6) {
    const value = address.toLowerCase();
    return (
      value === "::" ||
      value === "::1" ||
      value.startsWith("fc") ||
      value.startsWith("fd") ||
      value.startsWith("fe8") ||
      value.startsWith("fe9") ||
      value.startsWith("fea") ||
      value.startsWith("feb")
    );
  }
  return [
    "0.0.0.0/8",
    "10.0.0.0/8",
    "100.64.0.0/10",
    "127.0.0.0/8",
    "169.254.0.0/16",
    "172.16.0.0/12",
    "192.0.0.0/24",
    "192.168.0.0/16",
    "198.18.0.0/15",
    "224.0.0.0/4",
    "240.0.0.0/4",
  ].some((cidr) => inCidr(address, cidr));
}

/**
 * Enforces protocol, port, host, DNS, and address policy. This runs again for
 * redirected URLs to prevent a public URL redirecting into a protected network.
 */
async function validateUrl(url: URL, policy: HttpRequestPolicy): Promise<void> {
  if (
    url.protocol !== "https:" &&
    !(policy.allowHttp && url.protocol === "http:")
  )
    throw new Error("Only HTTPS destinations are allowed");
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  if (policy.allowedPorts?.length && !policy.allowedPorts.includes(port))
    throw new Error(`Destination port ${port} is not allowed`);
  const hostAllowed = (policy.allowedHosts ?? []).some(
    (host) => host.toLowerCase() === url.hostname.toLowerCase(),
  );
  if (policy.allowedHosts?.length && !hostAllowed)
    throw new Error(`Destination host '${url.hostname}' is not allowed`);
  const privateHostAllowed = (policy.allowedPrivateHosts ?? []).some(
    (host) => host.toLowerCase() === url.hostname.toLowerCase(),
  );
  const addresses = net.isIP(url.hostname)
    ? [url.hostname]
    : await (
        policy.resolveHostname ??
        (async (host) =>
          (await dns.lookup(host, { all: true })).map((entry) => entry.address))
      )(url.hostname);
  if (addresses.length === 0)
    throw new Error(`Destination host '${url.hostname}' did not resolve`);
  for (const address of addresses) {
    const explicitlyAllowed =
      hostAllowed ||
      privateHostAllowed ||
      (policy.allowedCidrs ?? []).some((cidr) => inCidr(address, cidr));
    if (isBlockedAddress(address) && !explicitlyAllowed)
      throw new Error(`Destination address '${address}' is blocked`);
  }
}

function queryString(value: unknown): URLSearchParams {
  if (value === undefined) return new URLSearchParams();
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("HTTP input.query must be an object");
  const result = new URLSearchParams();
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined || item === null) continue;
    for (const entry of Array.isArray(item) ? item : [item])
      result.append(key, String(entry));
  }
  return result;
}

/** Applies caller headers and resolves configured authentication secrets. */
async function headersFor(
  node: HttpRequestNodeDef,
  input: Record<string, unknown>,
  resolver?: SecretResolver,
): Promise<Headers> {
  const headers = new Headers();
  if (input.headers !== undefined) {
    if (
      !input.headers ||
      typeof input.headers !== "object" ||
      Array.isArray(input.headers)
    )
      throw new Error("HTTP input.headers must be an object");
    for (const [name, value] of Object.entries(input.headers))
      headers.set(name, String(value));
  }
  const auth = node.http.auth;
  if (!auth) return headers;
  if (!resolver)
    throw new FaimulusError(
      "SECRET_RESOLVER_UNAVAILABLE",
      "HTTP authentication is not configured.",
      "configuration",
    );
  const resolveSecret = async (name: string): Promise<string> => {
    try {
      return await resolver.resolve(name);
    } catch (error) {
      throw new FaimulusError(
        "SECRET_NOT_CONFIGURED",
        `Secret '${name}' is not configured.`,
        "configuration",
        { cause: error },
      );
    }
  };
  if (auth.type === "bearer")
    headers.set("authorization", `Bearer ${await resolveSecret(auth.secret)}`);
  else if (auth.type === "basic")
    headers.set(
      "authorization",
      `Basic ${Buffer.from(`${await resolveSecret(auth.usernameSecret)}:${await resolveSecret(auth.passwordSecret)}`).toString("base64")}`,
    );
  else headers.set(auth.name, await resolveSecret(auth.secret));
  return headers;
}

/** Reads a bounded response body and parses it according to the node contract. */
async function readBody(
  response: Response,
  type: "json" | "text",
  maximum: number,
): Promise<unknown> {
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > maximum)
    throw Object.assign(new Error(`HTTP response exceeds ${maximum} bytes`), {
      code: "HTTP_RESPONSE_TOO_LARGE",
    });
  const text = new TextDecoder().decode(bytes);
  if (type === "text") return text;
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error("HTTP response is not valid JSON"), {
      code: "HTTP_INVALID_JSON",
    });
  }
}

/** Converts scalar and base64-backed file values into a multipart request body. */
function multipartBody(value: unknown): FormData {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("HTTP multipart body must be an object");
  }
  const form = new FormData();
  for (const [name, part] of Object.entries(value)) {
    if (part === undefined || part === null) continue;
    if (typeof part !== "object" || Array.isArray(part)) {
      form.append(name, String(part));
      continue;
    }
    const file = part as {
      data?: unknown;
      filename?: unknown;
      contentType?: unknown;
      mimeType?: unknown;
    };
    const contentType = file.contentType ?? file.mimeType;
    if (
      typeof file.data !== "string" ||
      typeof file.filename !== "string" ||
      typeof contentType !== "string"
    ) {
      throw new Error(
        `HTTP multipart file '${name}' must contain base64 data, filename, and contentType`,
      );
    }
    const bytes = Buffer.from(file.data, "base64");
    form.append(name, new Blob([bytes], { type: contentType }), file.filename);
  }
  return form;
}

/** Restricts retries to transport, timeout, throttling, and server failures. */
function retryable(envelope: NodeExecutionEnvelope): boolean {
  if (envelope.status !== "failure") return false;
  const status = (envelope.error.details as { status?: unknown } | undefined)
    ?.status;
  return (
    envelope.error.code === "HTTP_TRANSPORT_ERROR" ||
    envelope.error.code === "HTTP_TIMEOUT" ||
    status === 429 ||
    (typeof status === "number" && status >= 500)
  );
}

/**
 * Executes the HTTP node with URL-policy enforcement, manual redirect checks,
 * bounded response reading, timeout handling, and exponential retry backoff.
 */
export async function executeHttpRequest(
  node: HttpRequestNodeDef,
  input: Record<string, unknown>,
  dependencies: HttpExecutionDependencies = {},
): Promise<NodeExecutionEnvelope> {
  const started = Date.now();
  const policy = dependencies.httpPolicy ?? {};
  const attempts = node.retry?.maxAttempts ?? 1;
  const mayRetry =
    IDEMPOTENT.has(node.http.method) || node.http.retryNonIdempotent === true;
  let last: NodeExecutionEnvelope | undefined;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      if (typeof input.url !== "string" || !input.url)
        return fail(
          "HTTP_CONFIGURATION_ERROR",
          "HTTP input.url must be a non-empty string",
          undefined,
          metadata(started, attempt),
        );
      let url = new URL(input.url);
      for (const [key, value] of queryString(input.query))
        url.searchParams.append(key, value);
      const headers = await headersFor(
        node,
        input,
        dependencies.secretResolver,
      );
      let body: BodyInit | undefined;
      if (
        input.body !== undefined &&
        node.http.method !== "GET" &&
        node.http.method !== "HEAD"
      ) {
        const bodyType = node.http.bodyType ?? "json";
        if (bodyType === "json") {
          body = JSON.stringify(input.body);
          if (!headers.has("content-type"))
            headers.set("content-type", "application/json");
        } else if (bodyType === "multipart") {
          body = multipartBody(input.body);
          headers.delete("content-type");
        } else body = String(input.body);
      }
      const controller = new AbortController();
      const timeout = setTimeout(
        () => controller.abort(),
        node.timeoutMs ?? 30000,
      );
      let redirects = 0;
      let response: Response;
      try {
        while (true) {
          await validateUrl(url, policy);
          response = await (dependencies.httpTransport ?? fetch)(
            url.toString(),
            {
              method: node.http.method,
              headers,
              body,
              signal: controller.signal,
              redirect: "manual",
            },
          );
          if (
            ![301, 302, 303, 307, 308].includes(response.status) ||
            node.http.followRedirects === false
          )
            break;
          const location = response.headers.get("location");
          if (!location) break;
          if (
            ++redirects > (node.http.maxRedirects ?? policy.maxRedirects ?? 5)
          )
            throw Object.assign(new Error("Maximum HTTP redirects exceeded"), {
              code: "HTTP_REDIRECT_LIMIT",
            });
          url = new URL(location, url);
        }
      } finally {
        clearTimeout(timeout);
      }
      const parsed = await readBody(
        response!,
        node.http.responseType ?? "json",
        policy.maxResponseBytes ?? DEFAULT_MAX_BYTES,
      );
      const output = {
        status: response!.status,
        headers:
          node.http.includeHeaders === false
            ? {}
            : Object.fromEntries(response!.headers.entries()),
        body: parsed,
      };
      if (response!.status < 200 || response!.status >= 300) {
        if (node.http.allowNon2xx)
          return {
            status: "success",
            output,
            metadata: metadata(started, attempt),
          };
        last = fail(
          "HTTP_STATUS_ERROR",
          `HTTP request returned status ${response!.status}`,
          output,
          metadata(started, attempt),
        );
      } else
        return {
          status: "success",
          output,
          metadata: metadata(started, attempt),
        };
    } catch (error) {
      const aborted = error instanceof Error && error.name === "AbortError";
      const descriptor = describeError(error, {
        code: aborted
          ? "HTTP_TIMEOUT"
          : ((error as { code?: string })?.code ?? "HTTP_TRANSPORT_ERROR"),
        message: aborted
          ? `HTTP request timed out after ${node.timeoutMs ?? 30000}ms`
          : "The HTTP dependency could not be reached.",
        category: "dependency",
        includeDiagnostics: true,
      });
      last = fail(
        descriptor.code,
        descriptor.message,
        descriptor.details,
        metadata(started, attempt),
        descriptor.category,
        descriptor.diagnosticMessage ?? diagnosticErrorMessage(error),
      );
    }
    if (!mayRetry || !retryable(last) || attempt === attempts) break;
    await new Promise((resolve) =>
      setTimeout(resolve, (node.retry?.backoffMs ?? 0) * 2 ** (attempt - 1)),
    );
  }
  return last!;
}
