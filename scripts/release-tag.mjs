import { execFileSync } from "node:child_process";

import {
  bumpVersion,
  compareVersions,
  findLatestVersion,
  parseVersion,
  synchronizeReleaseVersion,
  validateReleaseVersion,
} from "./release-version.mjs";
import { promoteChangelogFile } from "./changelog.mjs";

const TARGET_CONFIG = {
  "driver-sdk": {
    pattern: /^driver-sdk-v(\d+)\.(\d+)\.(\d+)$/,
    prefix: "driver-sdk-v",
  },
};

const target = process.argv[2];
const bump = process.argv[3] ?? "patch";

if (target !== "application" && !TARGET_CONFIG[target]) {
  fail(
    `Unknown release target "${target ?? ""}". Use application or driver-sdk.`,
  );
}

if (
  !["patch", "minor", "major"].includes(bump) &&
  !/^\d+\.\d+\.\d+$/.test(bump)
) {
  fail(
    `Unsupported version bump "${bump}". Use patch, minor, major, or explicit x.y.z.`,
  );
}

const dirty = runCapture("git", ["status", "--porcelain"]).trim();
if (dirty.length > 0) {
  fail("Git worktree must be clean before creating a release tag.");
}

if (target === "application") {
  await releaseApplication(bump);
} else {
  await releaseDriverSdk(bump);
}

async function releaseApplication(requestedVersion) {
  const currentVersion = await validateReleaseVersion(process.cwd());
  const nextVersion = /^\d+\.\d+\.\d+$/.test(requestedVersion)
    ? requestedVersion
    : bumpVersion(currentVersion, requestedVersion);
  parseVersion(nextVersion);
  if (compareVersions(nextVersion, currentVersion) <= 0) {
    fail(
      `Release version ${nextVersion} must be greater than ${currentVersion}.`,
    );
  }

  const branch = runCapture("git", ["branch", "--show-current"]).trim();
  if (!branch) fail("Application releases require a checked-out branch.");
  const tag = `v${nextVersion}`;
  ensureTagDoesNotExist(tag);

  await promoteChangelogFile(
    process.cwd(),
    "application",
    nextVersion,
    releaseDate(),
  );
  await synchronizeReleaseVersion(process.cwd(), nextVersion);
  await validateReleaseVersion(process.cwd(), nextVersion);
  verifyWorkspace();

  const versionFiles = [
    "package.json",
    "package-lock.json",
    "projects/core/package.json",
    "projects/server/package.json",
    "projects/docs/package.json",
    "CHANGELOG.md",
  ];
  run("git", ["add", "--", ...versionFiles]);
  run("git", ["commit", "-m", `release: v${nextVersion}`]);
  run("git", ["tag", "-a", tag, "-m", `release: v${nextVersion}`]);
  run("git", [
    "push",
    "--atomic",
    "origin",
    `HEAD:${branch}`,
    `refs/tags/${tag}`,
  ]);

  console.log(`Created and pushed application release ${tag}.`);
}

async function releaseDriverSdk(requestedVersion) {
  const { pattern, prefix } = TARGET_CONFIG["driver-sdk"];
  const latest = findLatestTag(pattern);
  const nextVersion = /^\d+\.\d+\.\d+$/.test(requestedVersion)
    ? requestedVersion
    : bumpVersion(latest, requestedVersion);
  const tag = `${prefix}${nextVersion}`;
  ensureTagDoesNotExist(tag);

  const branch = runCapture("git", ["branch", "--show-current"]).trim();
  if (!branch) fail("Driver SDK releases require a checked-out branch.");
  await promoteChangelogFile(
    process.cwd(),
    "driver-sdk",
    nextVersion,
    releaseDate(),
  );
  verifyWorkspace();
  run("git", ["add", "--", "projects/driver-sdk/CHANGELOG.md"]);
  run("git", ["commit", "-m", `release: driver-sdk v${nextVersion}`]);
  run("git", ["tag", "-a", tag, "-m", `release: driver-sdk v${nextVersion}`]);
  run("git", [
    "push",
    "--atomic",
    "origin",
    `HEAD:${branch}`,
    `refs/tags/${tag}`,
  ]);

  console.log(`Created and pushed driver SDK release ${tag}.`);
}

function releaseDate() {
  return new Date().toISOString().slice(0, 10);
}

function verifyWorkspace() {
  run("npm", ["run", "check"]);
  run("npm", ["run", "test"]);
  run("npm", ["run", "build"]);
}

function ensureTagDoesNotExist(tag) {
  if (runCapture("git", ["tag", "--list", tag]).trim()) {
    fail(`Release tag ${tag} already exists.`);
  }
}

function findLatestTag(pattern) {
  const output = runCapture("git", [
    "tag",
    "--list",
    "--sort=-version:refname",
  ]);
  return findLatestVersion(output, pattern);
}

function run(command, args) {
  const resolved = resolveCommand(command);
  execFileSync(resolveCommand(command), args, {
    cwd: process.cwd(),
    stdio: "inherit",
    shell: isWindowsCmdCommand(resolved),
  });
}

function runCapture(command, args) {
  const resolved = resolveCommand(command);
  return execFileSync(resolveCommand(command), args, {
    cwd: process.cwd(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    shell: isWindowsCmdCommand(resolved),
  });
}

function resolveCommand(command) {
  return process.platform === "win32" && command === "npm"
    ? "npm.cmd"
    : command;
}

function isWindowsCmdCommand(command) {
  return process.platform === "win32" && /\.cmd$/iu.test(command);
}

function fail(message) {
  console.error(message);
  process.exit(1);
}
