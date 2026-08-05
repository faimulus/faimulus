import fs from "node:fs/promises";
import path from "node:path";

const project = process.argv[2];
if (!project || !/^[a-z0-9-]+$/.test(project))
  throw new Error("A valid project name is required");

const root = path.resolve(import.meta.dirname, "..");
const projectRoot = path.join(root, "projects", project);
await fs.access(path.join(projectRoot, "package.json"));

await Promise.all([
  fs.rm(path.join(projectRoot, "dist"), { recursive: true, force: true }),
  fs.rm(path.join(root, "dist", "projects", project), {
    recursive: true,
    force: true,
  }),
  fs.rm(path.join(root, "dist", "projects", `${project}.tsbuildinfo`), {
    force: true,
  }),
]);
