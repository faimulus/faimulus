import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AiModelCatalog } from "@faimulus/core";
import { buildApp } from "./test-app";

const temporaryDirectories: string[] = [];

async function makeRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "faimulus-server-"));
  temporaryDirectories.push(root);
  return root;
}

async function writeFlow(
  root: string,
  content: string,
  name = "flow.yaml",
): Promise<string> {
  const flowPath = path.join(root, name);
  await fs.mkdir(path.dirname(flowPath), { recursive: true });
  await fs.writeFile(flowPath, content, "utf8");
  return flowPath;
}

const echoFlow = `start: echo
nodes:
  - id: echo
    type: script
    input:
      value:
        expr: flow.input
    script:
      source:
        content: "export async function main(value) { return value; }"
connections: []
`;

function captureLogs() {
  const stream = new PassThrough();
  let buffer = "";
  stream.on("data", (chunk: Buffer | string) => {
    buffer += chunk.toString();
  });
  return {
    stream,
    entries(): Array<Record<string, unknown>> {
      return buffer
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    },
  };
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

describe("POST /api/runs", () => {
  it("fails AI workflows whose requested toolset is not configured", async () => {
    const root = await makeRoot();
    await writeFlow(
      root,
      `start: mail
nodes:
  - id: mail
    type: llm-prompt
    model:
      role: mail_assistant
    toolsetNames: [email]
connections: []
`,
    );
    const modelCatalog = new AiModelCatalog([
      ["mail_assistant", { execute: async () => null }],
    ]);
    const app = await buildApp({ workflowRoot: root, modelCatalog });

    const response = await app.inject({
      method: "POST",
      url: "/api/runs",
      payload: { flowPath: "flow.yaml" },
    });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      error: {
        code: "TOOLSET_NOT_CONFIGURED",
        message: "No toolset is registered with name 'email'",
        requestId: expect.any(String),
      },
    });
    await app.close();
  });

  it("returns HTTP 200 with failure result for node execution failures", async () => {
    const root = await makeRoot();
    await writeFlow(
      root,
      `start: broken
nodes:
  - id: broken
    type: script
    script:
      source:
        content: "export async function main() { throw new Error('secret failure'); }"
connections: []
`,
    );
    const app = await buildApp({ workflowRoot: root });

    const response = await app.inject({
      method: "POST",
      url: "/api/runs",
      payload: { flowPath: "flow.yaml" },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: "failure",
      finalEnvelope: {
        status: "failure",
        error: {
          code: "SCRIPT_EXECUTION_FAILED",
          message: "Script execution failed.",
          diagnosticMessage: expect.stringContaining("secret failure"),
        },
      },
    });
    vi.stubEnv("NODE_ENV", "production");
    const productionResponse = await app.inject({
      method: "POST",
      url: "/api/runs",
      payload: { flowPath: "flow.yaml" },
    });
    expect(productionResponse.body).not.toContain("secret failure");
    expect(
      productionResponse.json().finalEnvelope.error.diagnosticMessage,
    ).toBeUndefined();
    vi.unstubAllEnvs();
    await app.close();
  });

  it("uses the host-injected AI model catalog", async () => {
    const root = await makeRoot();
    await writeFlow(
      root,
      `start: summarize
nodes:
  - id: summarize
    type: llm-prompt
    model:
      role: summarization
    input:
      value:
        expr: flow.input.value
connections: []
`,
    );
    const modelCatalog = new AiModelCatalog([
      [
        "summarization",
        {
          execute: async ({ input }) => ({ summary: input.value }),
        },
      ],
    ]);
    const app = await buildApp({ workflowRoot: root, modelCatalog });

    const response = await app.inject({
      method: "POST",
      url: "/api/runs",
      payload: { flowPath: "flow.yaml", input: { value: "hello" } },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().finalEnvelope.output).toEqual({ summary: "hello" });
    await app.close();
  });

  it("fails AI workflows when the host has no model catalog entry", async () => {
    const root = await makeRoot();
    await writeFlow(
      root,
      `start: summarize
nodes:
  - id: summarize
    type: llm-prompt
    model:
      role: summarization
connections: []
`,
    );
    const app = await buildApp({ workflowRoot: root });

    const response = await app.inject({
      method: "POST",
      url: "/api/runs",
      payload: { flowPath: "flow.yaml" },
    });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      error: {
        code: "AI_MODEL_NOT_CONFIGURED",
        message: "No AI model is registered for role 'summarization'",
        requestId: expect.any(String),
      },
    });
    await app.close();
  });

  it("defaults input to an empty object and accepts arbitrary JSON input", async () => {
    const root = await makeRoot();
    await writeFlow(root, echoFlow);
    const app = await buildApp({ workflowRoot: root });

    const defaultResponse = await app.inject({
      method: "POST",
      url: "/api/runs",
      payload: { flowPath: "flow.yaml" },
    });
    const arrayResponse = await app.inject({
      method: "POST",
      url: "/api/runs",
      payload: { flowPath: "flow.yaml", input: [1, "two"] },
    });
    const nullResponse = await app.inject({
      method: "POST",
      url: "/api/runs",
      payload: { flowPath: "flow.yaml", input: null },
    });

    expect(defaultResponse.statusCode).toBe(200);
    expect(defaultResponse.json().finalEnvelope.output).toEqual({});
    expect(arrayResponse.statusCode).toBe(200);
    expect(arrayResponse.json().finalEnvelope.output).toEqual([1, "two"]);
    expect(nullResponse.statusCode).toBe(200);
    expect(nullResponse.json().finalEnvelope.output).toBeNull();
    await app.close();
  });

  it("emits workflow debug logs for node execution", async () => {
    const root = await makeRoot();
    await writeFlow(root, echoFlow);
    const logs = captureLogs();
    const app = await buildApp({
      workflowRoot: root,
      logLevel: "debug",
      logStream: logs.stream,
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/runs",
      payload: { flowPath: "flow.yaml", input: { value: "hello" } },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers["x-request-id"]).toEqual(expect.any(String));
    await app.close();

    expect(logs.entries()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          level: expect.any(Number),
          msg: "workflow node started",
          nodeId: "echo",
          nodeType: "script",
          reqId: response.headers["x-request-id"],
        }),
        expect.objectContaining({
          level: expect.any(Number),
          msg: "workflow node completed",
          nodeId: "echo",
          nodeType: "script",
          status: "success",
          outputType: "object",
          outputKeys: ["value"],
          reqId: response.headers["x-request-id"],
        }),
      ]),
    );
    expect(JSON.stringify(logs.entries())).not.toContain('"output":');
  });

  it("omits query strings and workflow payload values from logs", async () => {
    const root = await makeRoot();
    await writeFlow(root, echoFlow);
    const logs = captureLogs();
    const app = await buildApp({
      workflowRoot: root,
      logLevel: "debug",
      logStream: logs.stream,
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/runs?token=query-secret-value",
      payload: {
        flowPath: "flow.yaml",
        input: { password: "payload-secret-value" },
      },
    });

    expect(response.statusCode).toBe(200);
    await app.close();
    const serialized = JSON.stringify(logs.entries());
    expect(serialized).not.toContain("query-secret-value");
    expect(serialized).not.toContain("payload-secret-value");
    expect(logs.entries()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          msg: "request started",
          path: "/api/runs",
        }),
      ]),
    );
  });

  it("rejects malformed, incomplete, and over-specified request bodies", async () => {
    const app = await buildApp({ workflowRoot: await makeRoot() });
    const malformed = await app.inject({
      method: "POST",
      url: "/api/runs",
      headers: { "content-type": "application/json" },
      payload: "{",
    });
    const missingPath = await app.inject({
      method: "POST",
      url: "/api/runs",
      payload: {},
    });
    const extraField = await app.inject({
      method: "POST",
      url: "/api/runs",
      payload: { flowPath: "flow.yaml", extra: true },
    });

    for (const response of [malformed, missingPath, extraField]) {
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({
        error: {
          code: "INVALID_REQUEST",
          message: "Request body is invalid.",
          requestId: expect.any(String),
        },
      });
    }
    await app.close();
  });

  it("rejects absolute paths, traversal, symlink escapes, and out-of-root inline files", async () => {
    const root = await makeRoot();
    const outside = await makeRoot();
    await writeFlow(outside, echoFlow);
    await fs.writeFile(
      path.join(outside, "script.ts"),
      "export async function main() { return 1; }",
      "utf8",
    );
    await fs.symlink(outside, path.join(root, "linked"), "junction");
    await writeFlow(
      root,
      `start: escaped
nodes:
  - id: escaped
    type: script
    script:
      source:
        inline: ../${path.basename(outside)}/script.ts
connections: []
`,
      "inline.yaml",
    );
    const app = await buildApp({ workflowRoot: root });
    const paths = [
      path.join(outside, "flow.yaml"),
      `../${path.basename(outside)}/flow.yaml`,
      "linked/flow.yaml",
      "inline.yaml",
    ];

    for (const flowPath of paths) {
      const response = await app.inject({
        method: "POST",
        url: "/api/runs",
        payload: { flowPath },
      });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toEqual({
        error: {
          code: "FLOW_PATH_OUTSIDE_ROOT",
          message: "Workflow path is outside the configured root.",
          requestId: expect.any(String),
        },
      });
    }
    await app.close();
  });

  it("sanitizes missing, invalid, and malformed workflow load failures", async () => {
    const root = await makeRoot();
    await writeFlow(root, "value: [", "invalid.yaml");
    await writeFlow(
      root,
      echoFlow.replace("expr: flow.input", "expr: nodes['missing'].output"),
      "transform.yaml",
    );
    const app = await buildApp({ workflowRoot: root });

    for (const flowPath of ["missing.yaml", "invalid.yaml"]) {
      const response = await app.inject({
        method: "POST",
        url: "/api/runs",
        payload: { flowPath },
      });
      expect(response.statusCode).toBe(422);
      expect(response.json()).toMatchObject({
        error: {
          code: "WORKFLOW_FAILED",
          message: "Workflow could not be loaded or executed.",
          requestId: expect.any(String),
          details: { cause: expect.any(String) },
        },
      });
    }

    const transformResponse = await app.inject({
      method: "POST",
      url: "/api/runs",
      payload: { flowPath: "transform.yaml" },
    });
    expect(transformResponse.statusCode).toBe(200);
    expect(transformResponse.json()).toMatchObject({
      status: "failure",
      finalEnvelope: { error: { code: "EXPRESSION_EVALUATION_FAILED" } },
    });
    await app.close();
  });
});
