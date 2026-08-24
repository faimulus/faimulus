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
      payload: { workflowId: "flow" },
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
      payload: { workflowId: "flow" },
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
      payload: { workflowId: "flow" },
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
      payload: { workflowId: "flow", input: { value: "hello" } },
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
      payload: { workflowId: "flow" },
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
      payload: { workflowId: "flow" },
    });
    const arrayResponse = await app.inject({
      method: "POST",
      url: "/api/runs",
      payload: { workflowId: "flow", input: [1, "two"] },
    });
    const nullResponse = await app.inject({
      method: "POST",
      url: "/api/runs",
      payload: { workflowId: "flow", input: null },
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
      payload: { workflowId: "flow", input: { value: "hello" } },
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
        workflowId: "flow",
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
      payload: { workflowId: "flow", extra: true },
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

  it("treats path-shaped input as an unknown workflow id", async () => {
    const root = await makeRoot();
    await writeFlow(root, echoFlow);
    const app = await buildApp({ workflowRoot: root });
    const paths = ["C:/outside/flow.yaml", "../outside/flow.yaml"];

    for (const workflowId of paths) {
      const response = await app.inject({
        method: "POST",
        url: "/api/runs",
        payload: { workflowId },
      });
      expect(response.statusCode).toBe(404);
      expect(response.json()).toMatchObject({
        error: { code: "WORKFLOW_NOT_FOUND" },
      });
    }
    await app.close();
  });

  it("returns not-found for an undiscovered workflow id", async () => {
    const root = await makeRoot();
    await writeFlow(
      root,
      echoFlow.replace("expr: flow.input", "expr: nodes['missing'].output"),
      "transform.yaml",
    );
    const app = await buildApp({ workflowRoot: root });

    const missing = await app.inject({
      method: "POST",
      url: "/api/runs",
      payload: { workflowId: "missing" },
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({
      error: { code: "WORKFLOW_NOT_FOUND" },
    });

    const transformResponse = await app.inject({
      method: "POST",
      url: "/api/runs",
      payload: { workflowId: "transform" },
    });
    expect(transformResponse.statusCode).toBe(200);
    expect(transformResponse.json()).toMatchObject({
      status: "failure",
      finalEnvelope: { error: { code: "EXPRESSION_EVALUATION_FAILED" } },
    });
    await app.close();
  });
});
