import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadYaml } from "../src/utils/yaml";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

async function yamlFile(source: string): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "faimulus-yaml-"));
  directories.push(directory);
  const filename = path.join(directory, "config.yaml");
  await fs.writeFile(filename, source);
  return filename;
}

describe("workspace YAML loading", () => {
  it("interpolates nested string values and preserves types", async () => {
    const filename = await yamlFile(`
value: prefix-\${ONE}-\${TWO}
escaped: $\${ONE}
empty: \${EMPTY}
items:
  - \${ONE}
  - enabled: true
`);
    await expect(
      loadYaml(filename, { ONE: "one", TWO: "two", EMPTY: "" }),
    ).resolves.toEqual({
      value: "prefix-one-two",
      escaped: "${ONE}",
      empty: "",
      items: ["one", { enabled: true }],
    });
  });

  it("reports missing variables by file and value path without other values", async () => {
    const filename = await yamlFile(
      "credentials:\n  password: prefix-${MISSING}-do-not-report\n",
    );
    await expect(loadYaml(filename, {})).rejects.toThrow(
      new RegExp(`config\\.yaml.*MISSING.*\\$\\.credentials\\.password`),
    );
    try {
      await loadYaml(filename, {});
    } catch (error) {
      expect(String(error)).not.toContain("do-not-report");
    }
  });

  it("rejects malformed YAML and duplicate keys", async () => {
    const malformed = await yamlFile("value: [");
    await expect(loadYaml(malformed)).rejects.toThrow(
      /Invalid workspace configuration/,
    );
    const duplicate = await yamlFile("value: one\nvalue: two\n");
    await expect(loadYaml(duplicate)).rejects.toThrow(/Map keys/);
  });
});
