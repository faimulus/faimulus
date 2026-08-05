import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createToolsetCatalogFromStdioMcp } from "../src/toolsets/mcp/stdio";

const fixtureServerPath = path.resolve(
  __dirname,
  "fixtures/mcp/fake-stdio-server.js",
);
const activeClosers: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(activeClosers.splice(0).map((close) => close()));
});

describe("createToolsetCatalogFromStdioMcp", () => {
  it("boots stdio servers and wires role-scoped tool access", async () => {
    const setup = await createToolsetCatalogFromStdioMcp([
      {
        name: "email",
        command: process.execPath,
        args: [fixtureServerPath, "email"],
      },
      {
        name: "filesystem",
        command: process.execPath,
        args: [fixtureServerPath, "filesystem"],
      },
    ]);
    activeClosers.push(setup.close);

    const emailServer = setup.catalog.get("email");
    const tools = await emailServer.listTools();
    const result = await emailServer.callTool({
      name: tools[0].name,
      arguments: { value: "invoice-42" },
    });

    expect(tools[0].name).toBe("email_echo");
    expect(result).toEqual({
      role: "email",
      tool: "email_echo",
      args: { value: "invoice-42" },
    });
  });

  it("times out slow MCP requests", async () => {
    const setup = await createToolsetCatalogFromStdioMcp([
      {
        name: "email",
        command: process.execPath,
        args: [fixtureServerPath, "email", "slow"],
        requestTimeoutMs: 50,
      },
    ]);
    activeClosers.push(setup.close);

    await expect(setup.catalog.get("email").listTools()).rejects.toThrow(
      "MCP request timed out for method 'tools/list'",
    );
  });

  it("fails when a server emits malformed JSON", async () => {
    const setup = await createToolsetCatalogFromStdioMcp([
      {
        name: "email",
        command: process.execPath,
        args: [fixtureServerPath, "email", "malformed"],
      },
    ]);
    activeClosers.push(setup.close);

    await expect(setup.catalog.get("email").listTools()).rejects.toThrow(
      "Failed to parse MCP JSON-RPC response",
    );
  });
});
