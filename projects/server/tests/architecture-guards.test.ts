import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const sourceRoot = path.resolve(__dirname, "../src");

function files(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const absolute = path.join(directory, entry.name);
    return entry.isDirectory()
      ? files(absolute)
      : entry.isFile() && absolute.endsWith(".ts")
        ? [absolute]
        : [];
  });
}

function importSpecifiers(source: string): string[] {
  const pattern =
    /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?)\s+from\s+"([^"]+)"/g;
  const imports: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) imports.push(match[1]);
  return imports;
}

describe("server architecture guards", () => {
  it("does not contain reusable services, stores, or registries", () => {
    const violations = files(sourceRoot)
      .map((file) => path.relative(sourceRoot, file).replace(/\\/g, "/"))
      .filter((file) => /(?:service|store|registry)\.ts$/.test(file));
    expect(violations).toEqual([]);
  });

  it("imports core only through published package entry points", () => {
    const violations = files(sourceRoot).flatMap((file) =>
      importSpecifiers(fs.readFileSync(file, "utf8"))
        .filter(
          (specifier) =>
            specifier.includes("@faimulus/core/src") ||
            specifier.includes("projects/core") ||
            specifier.includes("/core/src/"),
        )
        .map(
          (specifier) =>
            `${path.relative(sourceRoot, file).replace(/\\/g, "/")} -> ${specifier}`,
        ),
    );
    expect(violations).toEqual([]);
  });
});
