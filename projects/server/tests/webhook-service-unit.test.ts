import { describe, expect, it } from "vitest";
import {
  FaimulusError,
  isConfigurationFailure,
  isDependencyFailure,
  type DiscoveredWorkflow,
  type WorkflowDocument,
} from "@faimulus/core";
import {
  sanitizeNodeConfig,
  workflowGraphDescriptor,
} from "../src/communication/webhooks/descriptors";
import {
  parseSingleFile,
  parseWebhookInput,
} from "../src/communication/webhooks/input";

describe("multipart webhook parsing", () => {
  it("preserves binary file data and reads async control fields", () => {
    const boundary = "test-boundary";
    const binary = Buffer.from([0, 1, 127, 128, 255]);
    const body = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="callbackUrl"\r\n\r\nhttps://hooks.example.com/result\r\n`,
      ),
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="debug"\r\n\r\ntrue\r\n`,
      ),
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="document"; filename="sample.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`,
      ),
      binary,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);

    const parsed = parseSingleFile(
      body,
      `multipart/form-data; boundary="${boundary}"`,
      "document",
    );

    expect(parsed).toMatchObject({
      filename: "sample.bin",
      mimeType: "application/octet-stream",
      callbackUrl: "https://hooks.example.com/result",
      debug: true,
    });
    expect(parsed.data).toEqual(binary);
  });

  it("rejects missing boundaries and ambiguous file fields", () => {
    expect(() => parseSingleFile(Buffer.alloc(0), undefined, "file")).toThrow(
      "Missing multipart boundary",
    );
    const boundary = "duplicate";
    const part = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\n\r\na\r\n`;
    expect(() =>
      parseSingleFile(
        Buffer.from(`${part}${part}--${boundary}--\r\n`),
        `multipart/form-data; boundary=${boundary}`,
        "file",
      ),
    ).toThrow("Exactly one file is required");
    expect(() =>
      parseSingleFile(
        Buffer.from("--different-boundary--\r\n"),
        "multipart/form-data; boundary=declared-boundary",
        "file",
      ),
    ).toThrow("Multipart body does not match its boundary");
  });

  it("parses text and repeated binary files for mixed multipart workflows", () => {
    const boundary = "mixed";
    const first = Buffer.from([0, 1, 255]);
    const second = Buffer.from("hello");
    const body = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="prompt"\r\n\r\nLook at these\r\n`,
      ),
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="attachments"; filename="one.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`,
      ),
      first,
      Buffer.from(
        `\r\n--${boundary}\r\nContent-Disposition: form-data; name="attachments"; filename="two.txt"\r\nContent-Type: text/plain\r\n\r\n`,
      ),
      second,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const workflow = {
      manifest: {
        webhook: {
          request: {
            type: "multipart",
            inputSchema: {
              fields: [{ name: "prompt", type: "textarea", required: false }],
            },
            fileFields: [
              {
                name: "attachments",
                minItems: 0,
                maxItems: 10,
                maxBytes: 25 * 1024 * 1024,
                allowedMimeTypes: ["*/*"],
              },
            ],
            maxTotalBytes: 100 * 1024 * 1024,
          },
        },
      },
    } as DiscoveredWorkflow;

    const parsed = parseWebhookInput(
      workflow,
      body,
      `multipart/form-data; boundary=${boundary}`,
    );

    expect(parsed).toMatchObject({
      input: {
        prompt: "Look at these",
        attachments: [
          {
            filename: "one.bin",
            mimeType: "application/octet-stream",
            size: 3,
            data: first.toString("base64"),
          },
          {
            filename: "two.txt",
            mimeType: "text/plain",
            size: 5,
            data: second.toString("base64"),
          },
        ],
      },
    });
  });
});

describe("environment-backed webhook defaults", () => {
  const request = {
    type: "multipart" as const,
    inputSchema: {
      fields: [
        {
          name: "converterUrl",
          required: false,
          defaultFromEnv: "PDF_CONVERTOR_URL",
        },
      ],
    },
    fileFields: [],
    maxTotalBytes: 1024,
  };
  const environment = { PDF_CONVERTOR_URL: "http://converter.test" };

  it("prefills webhook form descriptors from the configured environment", () => {
    const graph = workflowGraphDescriptor(
      "book-accounting-document",
      {
        summary: "Example",
        start: "start",
        nodes: [],
        connections: [],
      } as unknown as WorkflowDocument,
      request,
      environment,
    );

    expect(graph.request.inputFields).toEqual([
      {
        name: "converterUrl",
        type: "text",
        required: false,
        defaultValue: "http://converter.test",
      },
    ]);
  });

  it("supplies environment defaults when the multipart form omits the field", () => {
    const workflow = {
      manifest: { webhook: { request } },
    } as unknown as DiscoveredWorkflow;

    expect(
      parseWebhookInput(workflow, {}, undefined, environment),
    ).toMatchObject({
      input: { converterUrl: "http://converter.test" },
    });
  });
});

describe("workflow webhook projection", () => {
  const workflow = {
    summary: "Example",
    start: "transform-input",
    nodes: [
      {
        id: "transform-input",
        type: "map",
        input: {
          first: { expr: "flow.input.customer" },
          second: { expr: "flow.input['account-id']" },
        },
        mapping: { template: { visible: true, secret: "hidden" } },
        prompt: "private",
      },
    ],
    connections: [],
  } as unknown as WorkflowDocument;

  it("infers sorted JSON fields and retains useful node configuration", () => {
    const graph = workflowGraphDescriptor("example", workflow, {
      type: "json",
    });
    expect(graph.request.inputFields).toEqual([
      { name: "account-id", type: "text", required: true },
      { name: "customer", type: "text", required: true },
    ]);
    expect(graph.nodes[0]).toMatchObject({
      id: "transform-input",
      label: "Transform Input",
      config: {
        input: {
          first: { expr: "flow.input.customer" },
          second: { expr: "flow.input['account-id']" },
        },
        mapping: {
          template: { visible: true, secret: "[REDACTED]" },
        },
      },
    });
    expect(JSON.stringify(graph)).not.toContain("private");
    expect(JSON.stringify(graph)).not.toContain("hidden");
  });

  it("sanitizes sensitive keys recursively", () => {
    const config = sanitizeNodeConfig({
      id: "node",
      type: "map",
      mapping: {
        template: { safe: "yes", nested: { apiSecret: "no", safe: 1 } },
      },
    } as never);
    expect(config).toEqual({
      mapping: {
        template: {
          safe: "yes",
          nested: { apiSecret: "[REDACTED]", safe: 1 },
        },
      },
    });
  });

  it("preserves credential structure while redacting its values", () => {
    const config = sanitizeNodeConfig({
      id: "request",
      type: "http-request",
      input: {
        url: { value: "https://example.test" },
        headers: {
          value: { Accept: "application/json", Authorization: "Bearer value" },
        },
      },
      http: { method: "GET", auth: { type: "bearer", secret: "API_TOKEN" } },
    } as never);

    expect(config).toEqual({
      input: {
        url: { value: "https://example.test" },
        headers: {
          value: {
            Accept: "application/json",
            Authorization: "[REDACTED]",
          },
        },
      },
      http: {
        method: "GET",
        auth: { type: "bearer", secret: "[REDACTED]" },
      },
    });
  });
});

describe("workflow failure classification", () => {
  it("separates configuration and dependency failures", () => {
    expect(
      isConfigurationFailure(
        new FaimulusError(
          "SECRET_NOT_CONFIGURED",
          "Secret is not configured.",
          "configuration",
        ),
      ),
    ).toBe(true);
    expect(
      isDependencyFailure(
        new FaimulusError(
          "DEPENDENCY_UNAVAILABLE",
          "Dependency is unavailable.",
          "dependency",
        ),
      ),
    ).toBe(true);
    expect(isConfigurationFailure(new Error("invalid input"))).toBe(false);
    expect(isDependencyFailure(new Error("invalid input"))).toBe(false);
  });
});
