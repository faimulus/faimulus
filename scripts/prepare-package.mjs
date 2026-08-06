import fs from "node:fs/promises";
import path from "node:path";

const project = process.argv[2];
if (!project) throw new Error("Project name is required");

const root = path.resolve(import.meta.dirname, "..");
const projectDir = path.join(root, "projects", project);
const sourcePath = path.join(projectDir, "package.json");
const buildDir = path.join(root, "projects", project, "dist");
const outputDir = path.join(root, "dist", "projects", project);
const source = JSON.parse(await fs.readFile(sourcePath, "utf8"));

function preparedExport(value) {
  if (typeof value === "string") return value.replace(/^\.\/dist\//, "./");
  if (Array.isArray(value)) return value.map(preparedExport);
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, preparedExport(entry)]),
  );
}

const manifest = {
  ...source,
  main: "index.js",
  types: "index.d.ts",
};
if (manifest.exports) {
  manifest.exports = preparedExport(manifest.exports);
}
delete manifest.scripts;
delete manifest.devDependencies;
delete manifest.files;

await fs.rm(outputDir, { recursive: true, force: true });
await fs.mkdir(outputDir, { recursive: true });
await fs.cp(buildDir, outputDir, { recursive: true });
await Promise.all(
  (await fs.readdir(outputDir))
    .filter((name) => name.endsWith(".tsbuildinfo"))
    .map((name) => fs.rm(path.join(outputDir, name))),
);
await fs.writeFile(
  path.join(outputDir, "package.json"),
  `${JSON.stringify(manifest, null, 2)}\n`,
);
const readmePath = path.join(projectDir, "README.md");
if (await fs.stat(readmePath).catch(() => undefined)) {
  await fs.copyFile(readmePath, path.join(outputDir, "README.md"));
}
await fs.copyFile(path.join(root, "LICENSE"), path.join(outputDir, "LICENSE"));
