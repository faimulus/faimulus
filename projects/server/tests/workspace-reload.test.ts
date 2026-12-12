import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AiProviderRegistry, MemoryDriverRegistry } from "@faimulus/core";
import { expect, it } from "vitest";
import { buildApp } from "./test-app";

it("requires the same isolation administrator credential for both reload endpoints", async () => {
  const app = await buildApp({
    runDatabaseFile: ":memory:",
    configDatabaseFile: ":memory:",
    isolateResources: true,
    trustedIdentityHeader: "x-test-user",
    isolationAdminApiKey: "reload-admin-key",
    apiKeys: [
      {
        principalId: "service:reload-test",
        envVar: "RESOURCE_SERVICE_KEYS",
        name: "Test service",
        token: "reload-service-key",
      },
    ],
  });
  try {
    for (const url of ["/api/workflows/reload", "/api/workspace/reload"]) {
      for (const headers of [
        {},
        { authorization: "Bearer application-test-key" },
        { authorization: "Bearer reload-service-key" },
        {
          authorization: "Bearer application-test-key",
          "x-test-user": "alice",
        },
      ]) {
        const denied = await app.inject({ method: "POST", url, headers });
        expect(denied.statusCode).toBe(403);
        expect(denied.json()).toMatchObject({
          error: { code: "ISOLATION_ADMIN_REQUIRED" },
        });
      }
      const allowed = await app.inject({
        method: "POST",
        url,
        headers: { authorization: "Bearer reload-admin-key" },
      });
      expect(allowed.statusCode).toBe(200);
    }
  } finally {
    await app.close();
  }
});

it("switches channel drivers through the workspace endpoint and reports failed cutovers", async () => {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "faimulus-channel-api-"),
  );
  try {
    const app = await buildApp({
      workspaceRoot: root,
      runDataDir: root,
      applicationApiKey: "reload-test-key",
      channelSecret: "reload-fixture-channel-secret",
      channelSecretKey: randomBytes(32).toString("base64"),
    });
    try {
      const directory = path.join(root, "drivers", "channel", "fixture");
      await fs.mkdir(directory, { recursive: true });
      await fs.writeFile(
        path.join(directory, "manifest.yaml"),
        "apiVersion: 1\nkind: channel\ntype: fixture\nentrypoint: index.ts\n",
      );
      const write = (version: string, start = "") =>
        fs.writeFile(
          path.join(directory, "index.ts"),
          `
export default {
  type: "fixture", displayName: "${version}", configSchema: true,
  createChannel({ listWorkflows }: { listWorkflows(): Promise<readonly { id: string }[]> }) {
    return {
      async start() { ${start} },
      async stop() {},
      async status() { return { state: "ready", message: "${version}" }; },
    };
  },
};
`,
        );
      const reload = () =>
        app.inject({
          method: "POST",
          url: "/api/workspace/reload",
          headers: { authorization: "Bearer reload-test-key" },
        });
      await write("old");
      expect((await reload()).statusCode).toBe(200);
      const instances = "/api/channels/host/instances";
      expect(
        (
          await app.inject({
            method: "POST",
            url: instances,
            payload: { id: "test", type: "fixture", enabled: true, config: {} },
          })
        ).statusCode,
      ).toBe(201);
      const workflow = path.join(root, "workflows", "echo");
      await fs.mkdir(workflow, { recursive: true });
      await Promise.all([
        fs.writeFile(
          path.join(workflow, "manifest.yaml"),
          "schemaVersion: 1\nid: echo\nname: Echo\ndescription: Echo input.\nflow: flow.yaml\n",
        ),
        fs.writeFile(
          path.join(workflow, "flow.yaml"),
          `start: echo
nodes:
  - id: echo
    type: script
    script:
      source:
        content: "export async function main() { return 'echo'; }"
connections: []
`,
        ),
      ]);
      await write(
        "new",
        'if (!(await listWorkflows()).some(({ id }) => id === "echo")) throw new Error("Missing workflow");',
      );
      expect((await reload()).statusCode).toBe(200);

      const expectNew = async () => {
        expect(
          (await app.inject("/api/channels/host/drivers")).json(),
        ).toMatchObject([{ type: "fixture", displayName: "new" }]);
        expect((await app.inject(`${instances}/test`)).json()).toMatchObject({
          status: { state: "ready", message: "new" },
        });
      };
      await expectNew();

      await fs.writeFile(
        path.join(workflow, "manifest.yaml"),
        "schemaVersion: 1\nid: echo\nname: Unpublished\ndescription: Echo input.\nflow: flow.yaml\n",
      );
      await write("broken", 'throw new Error("private-start-error");');
      const failed = await reload();
      expect(failed.statusCode).toBe(503);
      expect(failed.json()).toMatchObject({
        error: {
          code: "WORKSPACE_RELOAD_FAILED",
          details: {
            section: "channels",
            reason: "transition-failed",
            instanceId: "test",
          },
        },
      });
      expect(failed.body).not.toContain("private-start-error");
      await expectNew();
      expect((await app.inject("/api/workflows")).json()).toMatchObject([
        { id: "echo", name: "Echo" },
      ]);

      await fs.rename(directory, path.join(root, "removed"));
      const inUse = await reload();
      expect(inUse.statusCode).toBe(503);
      expect(inUse.json()).toMatchObject({
        error: {
          details: {
            section: "channels",
            reason: "driver-in-use",
            instanceId: "test",
          },
        },
      });
      await expectNew();
      expect(
        (await app.inject({ method: "DELETE", url: `${instances}/test` }))
          .statusCode,
      ).toBe(204);
      expect((await reload()).statusCode).toBe(200);
      expect((await app.inject("/api/channels/host/drivers")).json()).toEqual(
        [],
      );
    } finally {
      await app.close();
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}, 20_000);

it("refreshes the driver catalogs only after an authenticated workspace reload", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "faimulus-driver-api-"));
  try {
    const app = await buildApp({
      workspaceRoot: root,
      applicationApiKey: "reload-test-key",
      runDataDir: root,
    });
    try {
      const directory = path.join(root, "drivers", "memory", "fixture");
      await fs.mkdir(directory, { recursive: true });
      await Promise.all([
        fs.writeFile(
          path.join(directory, "manifest.yaml"),
          "apiVersion: 1\nkind: memory\ntype: fixture\nentrypoint: index.ts\n",
        ),
        fs.writeFile(
          path.join(directory, "index.ts"),
          `
export default {
  type: "fixture", displayName: "Fixture", kind: "file",
  supportedScopes: ["named"], configSchema: true,
  async createMemory() {
    return { kind: "file", readonly: true, async read() { return "fixture"; }, async write() {} };
  },
};
`,
        ),
      ]);
      const list = async () => (await app.inject("/api/memory/drivers")).json();
      const reload = (url: string) =>
        app.inject({
          method: "POST",
          url,
          headers: { authorization: "Bearer reload-test-key" },
        });
      expect((await reload("/api/workflows/reload")).statusCode).toBe(200);
      expect(await list()).toEqual([]);
      expect((await reload("/api/workspace/reload")).statusCode).toBe(200);
      expect(await list()).toMatchObject([{ type: "fixture" }]);
      await fs.rename(directory, path.join(root, "removed"));
      expect((await reload("/api/workspace/reload")).statusCode).toBe(200);
      expect(await list()).toEqual([]);
    } finally {
      await app.close();
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}, 20_000);

it("publishes only validated workspace generations and activates the first credential toolsets", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "faimulus-reload-"));
  const workflow = path.join(root, "workflows", "echo");
  const config = path.join(root, "config");
  try {
    await Promise.all([
      fs.mkdir(workflow, { recursive: true }),
      fs.mkdir(config),
    ]);
    const app = await buildApp({
      workspaceRoot: root,
      runDataDir: root,
      applicationApiKey: "reload-test-key",
      trustedIdentityHeader: "x-test-user",
      mcpOAuthDatabaseFile: ":memory:",
      mcpOAuthEncryptionKey: randomBytes(32).toString("base64"),
      mcpOAuthRedirectUri: "https://example.test/api/oauth/callback",
      aiProviderRegistry: new AiProviderRegistry([
        {
          type: "test",
          displayName: "Test provider",
          configSchema: { type: "object" },
          async createModel() {
            return { execute: async () => "test" };
          },
        },
      ]),
      memoryDriverRegistry: new MemoryDriverRegistry([
        {
          type: "test",
          displayName: "Test file",
          kind: "file",
          supportedScopes: ["named"],
          configSchema: { type: "object" },
          async createMemory() {
            return {
              kind: "file",
              readonly: true,
              async read() {
                return "new content";
              },
              async write() {},
            };
          },
        },
      ]),
    });
    try {
      const url = "/api/workspace/reload";
      const headers = { authorization: "Bearer reload-test-key" };
      const identity = { "x-test-user": "reader" };
      const reload = () => app.inject({ method: "POST", url, headers });
      expect(
        (await app.inject({ method: "POST", url, headers: identity }))
          .statusCode,
      ).toBe(401);

      await Promise.all([
        fs.writeFile(
          path.join(workflow, "manifest.yaml"),
          `schemaVersion: 1
id: echo
name: Echo
description: Return memory content.
flow: flow.yaml
`,
        ),
        fs.writeFile(
          path.join(workflow, "flow.yaml"),
          `start: read
nodes:
  - id: read
    type: memory-file-read
    input: { memory: { value: document } }
connections: []
`,
        ),
        fs.writeFile(
          path.join(config, "memories.yaml"),
          "version: 1\nmemories:\n  document: { type: test, config: {} }\n",
        ),
        fs.writeFile(
          path.join(config, "providers.yaml"),
          "version: 1\nproviders:\n  local: { type: test, config: {} }\n",
        ),
        fs.writeFile(
          path.join(config, "models.yaml"),
          "version: 1\nmodels:\n  general: { provider: local, config: {} }\n",
        ),
        fs.writeFile(
          path.join(config, "toolsets.yaml"),
          "version: 1\ntoolsets: [secret-fixture]\n",
        ),
      ]);

      const rejected = await reload();
      expect(rejected.statusCode).toBe(503);
      expect(rejected.json()).toMatchObject({
        error: {
          code: "WORKSPACE_RELOAD_FAILED",
          details: { section: "toolsets" },
        },
      });
      expect(rejected.body).not.toContain("secret-fixture");
      for (const route of [
        "/api/workflows",
        "/api/ai/models",
        "/api/memories",
        "/api/toolsets",
      ])
        expect((await app.inject(route)).json()).toEqual([]);

      const workflowsOnly = await app.inject({
        method: "POST",
        url: "/api/workflows/reload",
        headers: identity,
      });
      expect(workflowsOnly.statusCode).toBe(200);
      expect(workflowsOnly.json()).toMatchObject({ count: 1 });
      expect((await app.inject("/api/memories")).json()).toEqual([]);

      await fs.writeFile(
        path.join(config, "toolsets.yaml"),
        `version: 1
toolsets:
  files:
    label: Files
    enabled: true
    provider:
      type: mcp-streamable-http
      endpointUrl: https://example.test/files
      auth: { type: bearer, scope: user }
    policies: { list: deny }
  calendar:
    label: Calendar
    enabled: true
    provider:
      type: mcp-streamable-http
      endpointUrl: https://example.test/calendar
      auth: { type: oauth2, dynamicClientRegistration: true }
    policies: {}
`,
      );
      const reloaded = await reload();
      expect(reloaded.statusCode, reloaded.body).toBe(200);
      expect(reloaded.json()).toEqual({ status: "reloaded", workflowCount: 1 });
      expect((await app.inject("/api/ai/models")).json()).toMatchObject([
        { role: "general", provider: "local" },
      ]);
      expect(
        (await app.inject("/api/memories/document/content")).json(),
      ).toMatchObject({
        content: "new content",
      });
      const run = await app.inject({
        method: "POST",
        url: "/api/runs",
        payload: { workflowId: "echo" },
      });
      expect(run.statusCode).toBe(200);
      expect(run.json()).toMatchObject({
        finalEnvelope: { output: "new content" },
      });

      const bearerUrl = "/api/toolsets/files/connection";
      const saved = await app.inject({
        method: "PUT",
        url: bearerUrl,
        headers: identity,
        payload: { token: "fixture-token" },
      });
      expect(saved.json()).toEqual({ connected: true });
      const oauthStatus = await app.inject({
        method: "GET",
        url: "/api/toolsets/calendar/oauth/connection",
        headers: identity,
      });
      expect(oauthStatus.json()).toEqual({ connected: false });

      await fs.rm(path.join(config, "models.yaml"));
      expect((await reload()).statusCode).toBe(200);
      expect((await app.inject("/api/ai/models")).json()).toEqual([]);
      expect(
        (await app.inject({ url: bearerUrl, headers: identity })).json(),
      ).toEqual({
        connected: true,
      });
    } finally {
      await app.close();
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
