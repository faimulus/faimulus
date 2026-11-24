import { describe, expect, it } from "vitest";
import { createToolsetCatalogFromHttpMcp } from "../src";

const token = process.env.ZAPIER_MCP_TEST_TOKEN;
const endpointUrl =
  process.env.ZAPIER_MCP_TEST_URL ?? "https://mcp.zapier.com/api/v1/connect";
const expectedTools = (process.env.ZAPIER_MCP_EXPECT_TOOLS ?? "")
  .split(",")
  .map((name) => name.trim())
  .filter(Boolean);

describe.skipIf(!token)("optional Zapier MCP integration", () => {
  it("authenticates, initializes, and dynamically discovers configured actions", async () => {
    const connection = await createToolsetCatalogFromHttpMcp([
      {
        name: "zapier",
        url: endpointUrl,
        headers: { Authorization: `Bearer ${token}` },
        startupTimeoutMs: 30_000,
        requestTimeoutMs: 60_000,
      },
    ]);
    try {
      const tools = await connection.catalog.get("zapier").listTools();
      const names = new Set(tools.map(({ name }) => name));
      expect(tools.length).toBeGreaterThan(0);
      for (const expected of expectedTools)
        expect(
          names,
          `Zapier MCP did not expose expected tool '${expected}'`,
        ).toContain(expected);
    } finally {
      await connection.close();
    }
  });
});
