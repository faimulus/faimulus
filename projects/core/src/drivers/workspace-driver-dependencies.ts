import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

const KINDS = ["memory", "provider", "channel"] as const;
const CACHE_DIRECTORY = ".workspace-driver-dependencies";
const COMPLETE_MARKER = ".complete";

export interface PrepareWorkspaceDriverDependenciesOptions {
  workspaceRoot: string;
  runDataDir: string;
  environment?: NodeJS.ProcessEnv;
  install?: (directory: string) => Promise<void>;
}

/**
 * Installs a workspace's locked driver dependencies into a content-addressed
 * cache below the writable run-data directory.
 */
export async function prepareWorkspaceDriverDependencies(
  options: PrepareWorkspaceDriverDependenciesOptions,
): Promise<string | undefined> {
  const driversRoot = path.join(options.workspaceRoot, "drivers");
  const packagePath = path.join(driversRoot, "package.json");
  const lockPath = path.join(driversRoot, "package-lock.json");
  const packageExists = await exists(packagePath);
  const lockExists = await exists(lockPath);
  if (!packageExists && !lockExists) return undefined;
  if (!packageExists || !lockExists)
    throw new Error(
      "Workspace driver dependencies require both drivers/package.json and drivers/package-lock.json",
    );

  const files = await dependencyFiles(driversRoot, packagePath, lockPath);
  const hash = createHash("sha256");
  const inputs = await Promise.all(
    files.map(async (file) => ({
      relative: path.relative(driversRoot, file),
      content: await fs.readFile(file),
    })),
  );
  for (const { relative, content } of inputs) {
    hash.update(relative);
    hash.update("\0");
    hash.update(content);
    hash.update("\0");
  }

  const cacheRoot = path.join(options.runDataDir, CACHE_DIRECTORY);
  const digest = hash.digest("hex");
  const referenceFile = path.join(cacheRoot, `${digest}.ref`);
  const cached = await readCacheReference(referenceFile);
  if (cached) return cached;

  await fs.mkdir(cacheRoot, { recursive: true });
  // npm may create absolute workspace junctions on Windows. The install's
  // directory must stay at the same path after it has been published.
  const dependencyRoot = await fs.mkdtemp(path.join(cacheRoot, "install-"));
  try {
    for (const { relative, content } of inputs) {
      const destination = path.join(dependencyRoot, relative);
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.writeFile(destination, content);
    }
    await (
      options.install ??
      ((directory) => installDependencies(directory, options.environment ?? {}))
    )(dependencyRoot);
    const marker = path.join(dependencyRoot, COMPLETE_MARKER);
    await fs.writeFile(marker, path.basename(dependencyRoot));
    try {
      await fs.link(marker, referenceFile);
    } catch (error) {
      if (!isAlreadyExists(error)) throw error;
      const winner = await readCacheReference(referenceFile);
      if (!winner) throw error;
      await fs.rm(dependencyRoot, { recursive: true, force: true });
      return winner;
    }
    return dependencyRoot;
  } catch (error) {
    await fs.rm(dependencyRoot, { recursive: true, force: true });
    throw error;
  }
}

/** Removes one managed install and its content-addressed references. */
export async function removeWorkspaceDriverDependencies(
  directory: string,
): Promise<void> {
  const cacheRoot = path.dirname(directory);
  const basename = path.basename(directory);
  if (
    path.basename(cacheRoot) !== CACHE_DIRECTORY ||
    !/^install-[a-zA-Z0-9]+$/.test(basename)
  )
    throw new Error("Invalid workspace driver dependency install path");
  for (const entry of await fs.readdir(cacheRoot)) {
    if (!/^[a-f0-9]{64}\.ref$/.test(entry)) continue;
    const reference = path.join(cacheRoot, entry);
    if ((await readCacheReference(reference)) === directory)
      await fs.rm(reference, { force: true });
  }
  await fs.rm(directory, { recursive: true, force: true });
}

async function readCacheReference(
  referenceFile: string,
): Promise<string | undefined> {
  let directory: string;
  try {
    directory = await fs.readFile(referenceFile, "utf8");
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
  if (!/^install-[a-zA-Z0-9]+$/.test(directory))
    throw new Error("Invalid workspace driver dependency cache reference");
  return path.join(path.dirname(referenceFile), directory);
}

async function dependencyFiles(
  driversRoot: string,
  packagePath: string,
  lockPath: string,
): Promise<string[]> {
  const files = [packagePath, lockPath];
  for (const kind of KINDS) {
    const kindRoot = path.join(driversRoot, kind);
    for (const entry of await directories(kindRoot)) {
      const driverPackage = path.join(kindRoot, entry.name, "package.json");
      if (await exists(driverPackage)) files.push(driverPackage);
    }
  }
  return files.sort((left, right) => left.localeCompare(right));
}

async function directories(directory: string) {
  try {
    return (await fs.readdir(directory, { withFileTypes: true })).filter(
      (entry) => entry.isDirectory(),
    );
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
}

async function installDependencies(
  directory: string,
  environment: NodeJS.ProcessEnv,
): Promise<void> {
  const windows = process.platform === "win32";
  const command = windows ? "cmd.exe" : "npm";
  const args = [
    "ci",
    "--omit=dev",
    "--no-audit",
    "--no-fund",
    "--prefer-offline",
  ];
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      command,
      windows ? ["/d", "/c", "npm.cmd", ...args] : args,
      {
        cwd: directory,
        env: { ...process.env, ...environment },
        stdio: "inherit",
      },
    );
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else
        reject(
          new Error(
            `Workspace driver dependency installation failed${
              signal ? ` with signal ${signal}` : ` with exit code ${code}`
            }`,
          ),
        );
    });
  });
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  );
}

function isAlreadyExists(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error.code === "EEXIST" || error.code === "ENOTEMPTY")
  );
}
