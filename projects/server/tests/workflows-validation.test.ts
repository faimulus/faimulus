import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthorizationStore } from "@faimulus/core";
import type { FaimulusApplication } from "@faimulus/core/application";
import { registerWorkflowRoutes } from "../src/routes/workflows";

const manifestYaml = `schemaVersion: 1
id: validation-test
name: Validation test
description: Validation fixture
flow: flow.yaml
`;

const validFlowYaml = `summary: Validation test
version: 1
start: ask
nodes:
  - id: ask
    type: agent-request
    maxSteps: 1
    prompt:
      template: Ask
connections: []
`;

describe("workflow validation route", () => {
  const apps: ReturnType<typeof Fastify>[] = [];

  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  async function request(
    flowYaml: string,
    {
      assets = {},
      active = [],
      proposedManifest = manifestYaml,
    }: {
      assets?: Record<string, string>;
      active?: { id: string; tool: string; calls?: string }[];
      proposedManifest?: string;
    } = {},
  ) {
    const app = Fastify();
    apps.push(app);
    const authorizationStore = {
      authenticateApiKey: vi.fn(() => ({
        principal: { id: "test", type: "user" },
      })),
    } as unknown as AuthorizationStore;
    const application = {
      workflows: {
        list: vi.fn(() =>
          active.map(({ id, tool, calls }) => ({
            manifest: { id, tool: { name: tool } },
            workflow: {
              nodes: calls ? [{ type: "workflow", workflow: calls }] : [],
            },
          })),
        ),
        reload: vi.fn(async () => []),
      },
    } as unknown as FaimulusApplication;
    registerWorkflowRoutes(app, {
      application,
      authorizationStore,
      trustedIdentityHeader: "x-test-user",
    });
    return app.inject({
      method: "POST",
      url: "/api/workflows/validate",
      headers: { "x-test-user": "test-user" },
      payload: {
        id: "validation-test",
        manifestYaml: proposedManifest,
        flowYaml,
        assets,
      },
    });
  }

  it("accepts a package that the runtime loader accepts", async () => {
    const response = await request(validFlowYaml);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ valid: true, issues: [] });
  });

  it.each([
    ["missing agent maxSteps", validFlowYaml.replace("    maxSteps: 1\n", "")],
    [
      "empty HTTP auth",
      `start: request\nnodes:\n  - id: request\n    type: http-request\n    http: { method: GET, auth: {} }\n    input: { url: { value: https://example.test } }\nconnections: []\n`,
    ],
    [
      "unsupported HTTP auth type",
      `start: request\nnodes:\n  - id: request\n    type: http-request\n    http: { method: GET, auth: { type: api-key, secret: TOKEN } }\n    input: { url: { value: https://example.test } }\nconnections: []\n`,
    ],
    [
      "workflow node missing reference",
      `start: child\nnodes:\n  - id: child\n    type: workflow\nconnections: []\n`,
    ],
    [
      "missing referenced prompt asset",
      `start: ask\nnodes:\n  - id: ask\n    type: agent-request\n    maxSteps: 1\n    prompt: { inline: prompt.md }\nconnections: []\n`,
    ],
  ])("rejects %s", async (_name, flowYaml) => {
    const response = await request(flowYaml);
    expect(response.statusCode).toBe(200);
    expect(response.json().valid).toBe(false);
    expect(response.json().issues.length).toBeGreaterThan(0);
  });

  it("returns the invalid node field path for required-field failures", async () => {
    const response = await request(
      validFlowYaml.replace("    maxSteps: 1\n", ""),
    );
    expect(response.json().issues).toContainEqual(
      expect.objectContaining({ fieldPath: "maxSteps" }),
    );
  });

  it.each([
    ["bearer", "{ type: bearer, secret: TOKEN }"],
    [
      "basic",
      "{ type: basic, usernameSecret: USER, passwordSecret: PASSWORD }",
    ],
    ["header", "{ type: header, name: X-Token, secret: TOKEN }"],
  ])("accepts %s HTTP authentication", async (_name, auth) => {
    const flow = `start: request\nnodes:\n  - id: request\n    type: http-request\n    http: { method: GET, auth: ${auth} }\n    input: { url: { value: 'https://example.test' } }\nconnections: []\n`;
    const response = await request(flow);
    expect(response.json()).toEqual({ valid: true, issues: [] });
  });

  it("rejects missing referenced script assets", async () => {
    const flow = `start: run\nnodes:\n  - id: run\n    type: script\n    script: { source: { inline: scripts/run.ts } }\nconnections: []\n`;
    const response = await request(flow);
    expect(response.json().valid).toBe(false);
    expect(response.json().issues[0].message).toContain("run.ts");
  });

  it("checks workflow node references against the active workflow catalog", async () => {
    const flow = `start: child\nnodes:\n  - id: child\n    type: workflow\n    workflow: book/convert\nconnections: []\n`;
    const valid = await request(flow, {
      active: [{ id: "convert", tool: "book/convert" }],
    });
    expect(valid.json()).toEqual({ valid: true, issues: [] });
    const invalid = await request(flow);
    expect(invalid.json().valid).toBe(false);
    expect(invalid.json().issues[0].message).toContain(
      "unknown composable workflow",
    );
  });

  it("rejects a candidate that closes a cycle with an active workflow", async () => {
    const response = await request(
      "start: child\nnodes:\n  - id: child\n    type: workflow\n    workflow: existing\nconnections: []\n",
      {
        active: [{ id: "existing", tool: "existing", calls: "candidate" }],
        proposedManifest:
          manifestYaml +
          "tool:\n  name: candidate\n  description: Test\n  inputSchema: { type: object }\n",
      },
    );
    expect(response.json()).toMatchObject({
      valid: false,
      issues: [
        {
          message: expect.stringContaining(
            "Workflow dependency cycle detected",
          ),
        },
      ],
    });
  });

  it("checks dependants against the replacement, not the old workflow", async () => {
    const response = await request(validFlowYaml, {
      active: [
        { id: "validation-test", tool: "previous-tool" },
        { id: "existing", tool: "existing", calls: "previous-tool" },
      ],
    });
    expect(response.json()).toMatchObject({
      valid: false,
      issues: [
        {
          message: expect.stringContaining(
            "unknown composable workflow 'previous-tool'",
          ),
        },
      ],
    });
  });

  it("rejects unsafe asset paths", async () => {
    const response = await request(validFlowYaml, {
      assets: { "../escape.md": "unsafe" },
    });
    expect(response.json().valid).toBe(false);
    expect(response.json().issues[0].message).toContain("unsafe");
  });
});
