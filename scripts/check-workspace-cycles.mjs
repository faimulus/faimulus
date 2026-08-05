import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const projectsRoot = path.join(root, "projects");
const manifests = fs
  .readdirSync(projectsRoot, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => path.join(projectsRoot, entry.name, "package.json"))
  .filter((filename) => fs.existsSync(filename))
  .map((filename) => JSON.parse(fs.readFileSync(filename, "utf8")));
const workspaceNames = new Set(manifests.map(({ name }) => name));
const graph = new Map(
  manifests.map((manifest) => [
    manifest.name,
    Object.keys({
      ...manifest.dependencies,
      ...manifest.peerDependencies,
      ...manifest.optionalDependencies,
    }).filter((dependency) => workspaceNames.has(dependency)),
  ]),
);
const visited = new Set();
const active = new Set();

function visit(name, ancestry) {
  if (active.has(name)) {
    const start = ancestry.indexOf(name);
    throw new Error(
      `Workspace dependency cycle: ${[...ancestry.slice(start), name].join(" -> ")}`,
    );
  }
  if (visited.has(name)) return;
  active.add(name);
  for (const dependency of graph.get(name) ?? [])
    visit(dependency, [...ancestry, name]);
  active.delete(name);
  visited.add(name);
}

for (const name of graph.keys()) visit(name, []);
console.log(`No cycles across ${graph.size} workspace packages.`);
