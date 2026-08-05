import { describe, expect, it, vi } from "vitest";
import type { HttpRequestNodeDef } from "../src/workflow/contracts";
import { runWorkflow, type WorkflowDocument } from "../src";

function workflow(node: HttpRequestNodeDef): WorkflowDocument {
  return { start: node.id, nodes: [node], connections: [] };
}

const policy = {
  allowedHosts: ["api.example.test"],
  resolveHostname: async () => ["127.0.0.1"],
};

function node(
  overrides: Partial<HttpRequestNodeDef["http"]> = {},
): HttpRequestNodeDef {
  return {
    id: "request",
    type: "http-request",
    input: {
      url: { value: "https://api.example.test/items" },
      body: { value: { name: "book" } },
    },
    http: { method: "POST", responseType: "json", ...overrides },
  };
}

describe("http-request node", () => {
  it("serializes JSON and returns a structured response", async () => {
    const transport = vi.fn(async (_url: string, init: RequestInit) => {
      expect(init.body).toBe('{"name":"book"}');
      expect(new Headers(init.headers).get("content-type")).toBe(
        "application/json",
      );
      return new Response('{"id":7}', {
        status: 201,
        headers: { "x-request-id": "abc" },
      });
    });
    const result = await runWorkflow(
      workflow(node()),
      {},
      { httpPolicy: policy, httpTransport: transport },
    );
    expect(result.finalEnvelope).toMatchObject({
      status: "success",
      output: {
        status: 201,
        body: { id: 7 },
        headers: { "x-request-id": "abc" },
      },
    });
  });

  it("injects a bearer secret without exposing it in the result", async () => {
    const transport = vi.fn(async (_url: string, init: RequestInit) => {
      expect(new Headers(init.headers).get("authorization")).toBe(
        "Bearer super-secret",
      );
      return new Response("ok", { status: 200 });
    });
    const result = await runWorkflow(
      workflow(
        node({
          responseType: "text",
          auth: { type: "bearer", secret: "token" },
        }),
      ),
      {},
      {
        httpPolicy: policy,
        httpTransport: transport,
        secretResolver: { resolve: async () => "super-secret" },
      },
    );
    expect(JSON.stringify(result)).not.toContain("super-secret");
  });

  it("serializes multipart files with their filename, MIME type, and bearer authentication", async () => {
    const transport = vi.fn(async (_url: string, init: RequestInit) => {
      expect(init.headers).toBeInstanceOf(Headers);
      expect((init.headers as Headers).get("authorization")).toBe(
        "Bearer processor-secret",
      );
      expect((init.headers as Headers).has("content-type")).toBe(false);
      expect(init.body).toBeInstanceOf(FormData);
      const file = (init.body as FormData).get("file") as File;
      expect(file.name).toBe("invoice.pdf");
      expect(file.type).toBe("application/pdf");
      expect(await file.text()).toBe("pdf bytes");
      return Response.json({ markdown: "invoice" });
    });
    const multipart = node({
      bodyType: "multipart",
      auth: { type: "bearer", secret: "document-token" },
    });
    multipart.input = {
      url: { value: "https://api.example.test/convert" },
      body: {
        value: {
          file: {
            data: Buffer.from("pdf bytes").toString("base64"),
            filename: "invoice.pdf",
            contentType: "application/pdf",
          },
        },
      },
    };
    const result = await runWorkflow(
      workflow(multipart),
      {},
      {
        httpPolicy: policy,
        httpTransport: transport,
        secretResolver: { resolve: async () => "processor-secret" },
      },
    );
    expect(result.status).toBe("success");
  });

  it("preserves non-2xx response details and supports allowNon2xx", async () => {
    const transport = async () =>
      new Response('{"error":"bad"}', { status: 503 });
    const failed = await runWorkflow(
      workflow(node()),
      {},
      { httpPolicy: policy, httpTransport: transport },
    );
    expect(failed.finalEnvelope).toMatchObject({
      status: "failure",
      error: {
        code: "HTTP_STATUS_ERROR",
        details: { status: 503, body: { error: "bad" } },
      },
    });
    const accepted = await runWorkflow(
      workflow(node({ allowNon2xx: true })),
      {},
      { httpPolicy: policy, httpTransport: transport },
    );
    expect(accepted.finalEnvelope).toMatchObject({
      status: "success",
      output: { status: 503 },
    });
  });

  it("retries idempotent requests but not POST by default", async () => {
    const getTransport = vi.fn(
      async () => new Response('{"error":true}', { status: 503 }),
    );
    const getNode = node({ method: "GET" });
    getNode.retry = { maxAttempts: 3, backoffMs: 0 };
    await runWorkflow(
      workflow(getNode),
      {},
      { httpPolicy: policy, httpTransport: getTransport },
    );
    expect(getTransport).toHaveBeenCalledTimes(3);

    const postTransport = vi.fn(
      async () => new Response('{"error":true}', { status: 503 }),
    );
    const postNode = node();
    postNode.retry = { maxAttempts: 3, backoffMs: 0 };
    await runWorkflow(
      workflow(postNode),
      {},
      { httpPolicy: policy, httpTransport: postTransport },
    );
    expect(postTransport).toHaveBeenCalledTimes(1);
  });

  it("rejects blocked addresses and invalid JSON", async () => {
    const blocked = await runWorkflow(
      workflow(node()),
      {},
      {
        httpPolicy: { resolveHostname: async () => ["127.0.0.1"] },
        httpTransport: async () => new Response("{}"),
      },
    );
    expect(blocked.finalEnvelope).toMatchObject({
      status: "failure",
      error: { code: "HTTP_TRANSPORT_ERROR" },
    });

    const invalid = await runWorkflow(
      workflow(node()),
      {},
      {
        httpPolicy: policy,
        httpTransport: async () => new Response("not-json"),
      },
    );
    expect(invalid.finalEnvelope).toMatchObject({
      status: "failure",
      error: { code: "HTTP_INVALID_JSON" },
    });
  });

  it("validates every redirect destination", async () => {
    const transport = vi.fn(
      async () =>
        new Response("", {
          status: 302,
          headers: { location: "https://blocked.example.test/secret" },
        }),
    );
    const result = await runWorkflow(
      workflow(node()),
      {},
      { httpPolicy: policy, httpTransport: transport },
    );
    expect(result.finalEnvelope).toMatchObject({
      status: "failure",
      error: { code: "HTTP_TRANSPORT_ERROR" },
    });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("aborts on timeout and enforces the response-size limit", async () => {
    const timed = node({ method: "GET" });
    timed.timeoutMs = 5;
    const timeoutResult = await runWorkflow(
      workflow(timed),
      {},
      {
        httpPolicy: policy,
        httpTransport: async (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener("abort", () =>
              reject(new DOMException("Aborted", "AbortError")),
            );
          }),
      },
    );
    expect(timeoutResult.finalEnvelope).toMatchObject({
      status: "failure",
      error: { code: "HTTP_TIMEOUT" },
    });

    const largeResult = await runWorkflow(
      workflow(node({ responseType: "text" })),
      {},
      {
        httpPolicy: { ...policy, maxResponseBytes: 3 },
        httpTransport: async () => new Response("large"),
      },
    );
    expect(largeResult.finalEnvelope).toMatchObject({
      status: "failure",
      error: { code: "HTTP_RESPONSE_TOO_LARGE" },
    });
  });
});
