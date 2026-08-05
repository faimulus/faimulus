import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const sourceRoot = path.resolve(__dirname, "../src");

function collectTypeScriptFiles(directory: string): string[] {
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectTypeScriptFiles(absolute));
      continue;
    }
    if (entry.isFile() && absolute.endsWith(".ts")) files.push(absolute);
  }
  return files;
}

function importSpecifiers(source: string): string[] {
  const pattern =
    /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?)\s+from\s+"([^"]+)"/g;
  const imports: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) imports.push(match[1]);
  return imports;
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, "/");
}

describe("architecture guards", () => {
  it("keeps application composition out of the root API", () => {
    const source = fs.readFileSync(path.join(sourceRoot, "index.ts"), "utf8");
    expect(source).not.toContain("createFaimulusApplication");
    expect(importSpecifiers(source)).not.toContain("./application");
  });

  it("keeps core isolated from the server project", () => {
    const violations: string[] = [];
    for (const file of collectTypeScriptFiles(sourceRoot)) {
      const source = fs.readFileSync(file, "utf8");
      for (const specifier of importSpecifiers(source)) {
        if (
          specifier.includes("@faimulus/server") ||
          specifier.includes("projects/server") ||
          specifier === "fastify"
        )
          violations.push(
            `${normalizePath(path.relative(sourceRoot, file))} -> ${specifier}`,
          );
      }
    }

    expect(violations).toEqual([]);
  });

  it("prevents feature modules from depending on application composition", () => {
    const violations: string[] = [];
    for (const file of collectTypeScriptFiles(sourceRoot)) {
      const relative = normalizePath(path.relative(sourceRoot, file));
      const isApplicationModule =
        relative.startsWith("application/") ||
        relative === "app.ts" ||
        relative === "index.ts";
      if (isApplicationModule) continue;

      const source = fs.readFileSync(file, "utf8");
      for (const specifier of importSpecifiers(source)) {
        const referencesApplication =
          specifier.includes("/application/") ||
          specifier.startsWith("./application/") ||
          specifier.startsWith("../application/") ||
          /(?:^|\/)app$/.test(specifier);
        if (referencesApplication)
          violations.push(`${relative} -> ${specifier}`);
      }
    }

    expect(violations).toEqual([]);
  });
});
