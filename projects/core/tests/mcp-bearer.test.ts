import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { McpOAuthService } from "../src/runtime/toolsets/mcp/oauth";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

describe("encrypted MCP bearer connections", () => {
  it("isolates users, replaces and removes tokens, and never stores plaintext", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-bearer-"));
    directories.push(directory);
    const filename = path.join(directory, "credentials.sqlite");
    const secret = "zapier-long-lived-connection-token";
    const service = new McpOAuthService(
      filename,
      Buffer.alloc(32, 7).toString("base64"),
      undefined,
    );

    expect(service.bearerStatus("zapier_gmail", "alice")).toEqual({
      connected: false,
    });
    expect(service.saveBearerToken("zapier_gmail", "alice", secret)).toEqual({
      connected: true,
    });
    expect(service.bearerToken("zapier_gmail", "alice")).toBe(secret);
    expect(service.bearerToken("zapier_gmail", "bob")).toBeUndefined();
    service.saveBearerToken("zapier_gmail", "alice", "replacement-token");
    expect(service.bearerToken("zapier_gmail", "alice")).toBe(
      "replacement-token",
    );
    service.disconnectBearer("zapier_gmail", "alice");
    expect(service.bearerStatus("zapier_gmail", "alice")).toEqual({
      connected: false,
    });
    service.close();

    const database = await fs.readFile(filename, "utf8");
    expect(database).not.toContain(secret);
    expect(database).not.toContain("replacement-token");
  });

  it("rejects empty, multiline, and oversized tokens", () => {
    const service = new McpOAuthService(
      ":memory:",
      Buffer.alloc(32, 7).toString("base64"),
      undefined,
    );
    expect(() => service.saveBearerToken("zapier", "alice", "  ")).toThrow(
      "MCP connection token must be a non-empty single-line value of at most 8192 characters.",
    );
    expect(() => service.saveBearerToken("zapier", "alice", "a\nb")).toThrow(
      "MCP connection token must be a non-empty single-line value of at most 8192 characters.",
    );
    expect(() =>
      service.saveBearerToken("zapier", "alice", "x".repeat(8193)),
    ).toThrow(
      "MCP connection token must be a non-empty single-line value of at most 8192 characters.",
    );
    service.close();
  });
});
