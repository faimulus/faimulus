import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const MANIFEST_PATHS = [
  "package.json",
  "projects/core/package.json",
  "projects/server/package.json",
  "projects/docs/package.json",
];

export function parseVersion(version) {
  const match = VERSION_PATTERN.exec(version);
  if (!match) throw new Error(`Invalid release version: ${version}`);
  return match.slice(1).map(Number);
}

export function compareVersions(left, right) {
  const leftParts = parseVersion(left);
  const rightParts = parseVersion(right);
  for (let index = 0; index < leftParts.length; index += 1) {
    if (leftParts[index] !== rightParts[index]) {
      return leftParts[index] - rightParts[index];
    }
  }
  return 0;
}

export function bumpVersion(version, kind) {
  const [major, minor, patch] = parseVersion(version);
  if (kind === "patch") return `${major}.${minor}.${patch + 1}`;
  if (kind === "minor") return `${major}.${minor + 1}.0`;
  if (kind === "major") return `${major + 1}.0.0`;
  throw new Error(`Unsupported version bump: ${kind}`);
}

export function findLatestVersion(tagOutput, pattern) {
  const matching = tagOutput
    .split(/\r?\n/)
    .map((value) => value.trim())
    .filter((value) => value.length > 0)
    .filter((value) => pattern.test(value));

  if (matching.length === 0) return "0.0.0";

  const match = matching[0].match(pattern);
  return `${match[1]}.${match[2]}.${match[3]}`;
}

export async function synchronizeReleaseVersion(root, version) {
  parseVersion(version);
  const manifests = await Promise.all(
    MANIFEST_PATHS.map((relativePath) => readJson(root, relativePath)),
  );
  for (const manifest of manifests) manifest.version = version;
  manifests[2].dependencies["@faimulus/core"] = version;

  const lock = await readJson(root, "package-lock.json");
  lock.version = version;
  lock.packages[""].version = version;
  lock.packages["projects/core"].version = version;
  lock.packages["projects/server"].version = version;
  lock.packages["projects/server"].dependencies["@faimulus/core"] = version;
  lock.packages["projects/docs"].version = version;

  await Promise.all([
    ...MANIFEST_PATHS.map((relativePath, index) =>
      writeJson(root, relativePath, manifests[index]),
    ),
    writeJson(root, "package-lock.json", lock),
  ]);
}

export async function validateReleaseVersion(root, expectedVersion) {
  const [rootManifest, core, server, docs, lock] = await Promise.all([
    ...MANIFEST_PATHS.map((relativePath) => readJson(root, relativePath)),
    readJson(root, "package-lock.json"),
  ]);
  const version = rootManifest.version;
  parseVersion(version);
  const values = {
    "projects/core/package.json": core.version,
    "projects/server/package.json": server.version,
    "projects/docs/package.json": docs.version,
    "projects/server dependency on @faimulus/core":
      server.dependencies["@faimulus/core"],
    "package-lock.json": lock.version,
    "package-lock.json root package": lock.packages[""].version,
    "package-lock.json core package": lock.packages["projects/core"].version,
    "package-lock.json server package":
      lock.packages["projects/server"].version,
    "package-lock.json docs package": lock.packages["projects/docs"].version,
    "package-lock.json server dependency on @faimulus/core":
      lock.packages["projects/server"].dependencies["@faimulus/core"],
  };
  if (expectedVersion !== undefined) values["release tag"] = expectedVersion;

  const mismatches = Object.entries(values)
    .filter(([, value]) => value !== version)
    .map(
      ([label, value]) => `${label} is ${String(value)}, expected ${version}`,
    );
  if (mismatches.length > 0) {
    throw new Error(`Release version mismatch:\n${mismatches.join("\n")}`);
  }
  return version;
}

async function readJson(root, relativePath) {
  return JSON.parse(await readFile(path.join(root, relativePath), "utf8"));
}

async function writeJson(root, relativePath, value) {
  await writeFile(
    path.join(root, relativePath),
    `${JSON.stringify(value, null, 2)}\n`,
  );
}

async function main() {
  const [command, version] = process.argv.slice(2);
  if (command === "check") {
    console.log(await validateReleaseVersion(process.cwd(), version));
    return;
  }
  if (command === "set" && version) {
    await synchronizeReleaseVersion(process.cwd(), version);
    console.log(await validateReleaseVersion(process.cwd(), version));
    return;
  }
  throw new Error("Usage: release-version.mjs check [version] | set <version>");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
