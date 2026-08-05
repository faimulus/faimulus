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
  for (const file of files) {
    hash.update(path.relative(driversRoot, file));
    hash.update("\0");
    hash.update(await fs.readFile(file));
    hash.update("\0");
  }

  const cacheRoot = path.join(options.runDataDir, CACHE_DIRECTORY);
  const dependencyRoot = path.join(cacheRoot, hash.digest("hex"));
  if (await exists(path.join(dependencyRoot, COMPLETE_MARKER)))
    return dependencyRoot;

  await fs.mkdir(cacheRoot, { recursive: true });
  const temporaryRoot = await fs.mkdtemp(path.join(cacheRoot, ".install-"));
  try {
    for (const file of files) {
      const relative = path.relative(driversRoot, file);
      const destination = path.join(temporaryRoot, relative);
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.copyFile(file, destination);
    }
    await (
      options.install ??
      ((directory) => installDependencies(directory, options.environment ?? {}))
    )(temporaryRoot);
    await fs.writeFile(path.join(temporaryRoot, COMPLETE_MARKER), "");
    try {
      await fs.rename(temporaryRoot, dependencyRoot);
    } catch (error) {
      if (
        !(await exists(path.join(dependencyRoot, COMPLETE_MARKER))) ||
        !isAlreadyExists(error)
      )
        throw error;
      await fs.rm(temporaryRoot, { recursive: true, force: true });
    }
    await removeObsoleteCaches(cacheRoot, dependencyRoot);
    return dependencyRoot;
  } catch (error) {
    await fs.rm(temporaryRoot, { recursive: true, force: true });
    throw error;
  }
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
  const command = process.platform === "win32" ? "npm.cmd" : "npm";
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      command,
      ["ci", "--omit=dev", "--no-audit", "--no-fund"],
      {
        cwd: directory,
        env: environment,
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

async function removeObsoleteCaches(
  cacheRoot: string,
  activeRoot: string,
): Promise<void> {
  for (const entry of await fs.readdir(cacheRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(cacheRoot, entry.name);
    if (candidate !== activeRoot)
      await fs.rm(candidate, { recursive: true, force: true });
  }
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
