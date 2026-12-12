import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { builtinModules } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  isAiProviderDefinition,
  isChannelDriverDefinition,
  isMemoryDriverDefinition,
  isRecord,
  parseDriverManifest,
} from "../driver-contracts";
import type {
  AiProviderDefinition,
  ChannelDriverDefinition,
  DriverKind,
  DriverManifest,
  MemoryDriverDefinition,
} from "@faimulus/driver-sdk";
import { build, type Plugin } from "esbuild";
import ts from "typescript";
import { parse as parseYaml } from "yaml";
import type { WorkspaceOrigin } from "../workspace/sources";
import { removeWorkspaceDriverDependencies } from "./workspace-driver-dependencies";

const MANIFEST = "manifest.yaml";
const KINDS = ["memory", "provider", "channel"] as const;
const SERVER_MODULES = new Set(["@faimulus/driver-sdk"]);
const NODE_MODULES = new Set(
  builtinModules.flatMap((name) => [name, `node:${name}`]),
);

export interface WorkspaceDriverIssue {
  sourceId?: string;
  kind: DriverKind;
  driverName: string;
  type?: string;
  manifestPath: string;
  stage: "manifest" | "typecheck" | "compile" | "load" | "registration";
  cause: string;
}

export interface LoadedWorkspaceDrivers {
  providers: readonly (AiProviderDefinition & { origin: WorkspaceOrigin })[];
  memories: readonly (MemoryDriverDefinition & { origin: WorkspaceOrigin })[];
  channels: readonly (ChannelDriverDefinition & { origin: WorkspaceOrigin })[];
  issues: readonly WorkspaceDriverIssue[];
}

interface DriverPackage {
  manifest: DriverManifest;
  driverName: string;
  driverDirectory: string;
  dependencyDirectory: string;
  manifestPath: string;
  entrypointPath: string;
  dependencies: ReadonlySet<string>;
}

export interface LoadWorkspaceDriversOptions {
  workspaceRoot: string;
  runDataDir: string;
  dependencyRoot?: string;
  onIssue?: (issue: WorkspaceDriverIssue) => void;
  origin?: WorkspaceOrigin;
  acceptDriver?: (kind: DriverKind, type: string) => boolean;
  cache?: WorkspaceDriverCache;
}

type LoadedDriver =
  | {
      kind: "provider";
      definition: LoadedWorkspaceDrivers["providers"][number];
    }
  | { kind: "memory"; definition: LoadedWorkspaceDrivers["memories"][number] }
  | { kind: "channel"; definition: LoadedWorkspaceDrivers["channels"][number] };

/** Owns the compiled driver generations and their dependency installs. */
export class WorkspaceDriverCache {
  readonly packages = new Map<
    string,
    {
      fingerprint: string;
      inputs: readonly string[];
      driver: LoadedDriver;
    }
  >();
  private readonly outputs = new Map<
    string,
    { dependencyRoot?: string; drivers: Set<LoadedDriver["definition"]> }
  >();
  private readonly dependencies = new Set<string>();
  private directory?: Promise<string>;

  constructor(private readonly runDataDir: string) {}

  root(): Promise<string> {
    return (this.directory ??= fs
      .mkdir(this.runDataDir, { recursive: true })
      .then(() =>
        fs.mkdtemp(path.join(this.runDataDir, ".workspace-driver-runtime-")),
      )
      .catch((error: unknown) => {
        this.directory = undefined;
        throw error;
      }));
  }

  trackDependencies(directory: string | undefined): void {
    if (directory) this.dependencies.add(directory);
  }

  trackOutput(directory: string, dependencyRoot: string | undefined): void {
    this.outputs.set(directory, { dependencyRoot, drivers: new Set() });
  }

  trackDriver(directory: string, driver: LoadedDriver["definition"]): void {
    this.outputs.get(directory)!.drivers.add(driver);
  }

  /** Called between reloads, after all users of the removed snapshots finish. */
  async prune(snapshots: readonly LoadedWorkspaceDrivers[]): Promise<void> {
    const active = new Set(
      snapshots.flatMap(({ providers, memories, channels }) => [
        ...providers,
        ...memories,
        ...channels,
      ]),
    );
    for (const [key, { driver }] of this.packages)
      if (!active.has(driver.definition)) this.packages.delete(key);
    for (const [directory, { drivers }] of this.outputs) {
      if ([...drivers].some((driver) => active.has(driver))) continue;
      await fs.rm(directory, { recursive: true, force: true });
      this.outputs.delete(directory);
    }
    const usedDependencies = new Set(
      [...this.outputs.values()].map(({ dependencyRoot }) => dependencyRoot),
    );
    for (const directory of this.dependencies) {
      if (usedDependencies.has(directory)) continue;
      await removeWorkspaceDriverDependencies(directory);
      this.dependencies.delete(directory);
    }
  }

  async close(): Promise<void> {
    if (!this.directory) return;
    const root = await this.directory.catch(() => undefined);
    if (root) await fs.rm(root, { recursive: true, force: true });
    this.packages.clear();
    this.outputs.clear();
    this.dependencies.clear();
  }
}

/** Reads valid driver manifests without compiling or loading their packages. */
export async function discoverWorkspaceDriverClaims(
  workspaceRoot: string,
): Promise<Array<{ kind: DriverKind; type: string }>> {
  const claims: Array<{ kind: DriverKind; type: string }> = [];
  const driversRoot = path.join(workspaceRoot, "drivers");
  for (const kind of KINDS) {
    const kindDirectory = path.join(driversRoot, kind);
    let entries;
    try {
      entries = await fs.readdir(kindDirectory, { withFileTypes: true });
    } catch (error) {
      if (isNotFound(error)) continue;
      throw error;
    }
    for (const entry of entries.filter((candidate) =>
      candidate.isDirectory(),
    )) {
      try {
        const manifest = parseManifest(
          parseYaml(
            await fs.readFile(
              path.join(kindDirectory, entry.name, MANIFEST),
              "utf8",
            ),
          ),
          kind,
        );
        claims.push({ kind, type: manifest.type });
      } catch {
        // The full loader reports malformed manifests with source context.
      }
    }
  }
  return claims;
}

/** Discovers, validates, compiles, and loads trusted workspace TypeScript drivers. */
export async function loadWorkspaceDrivers(
  options: LoadWorkspaceDriversOptions,
): Promise<LoadedWorkspaceDrivers> {
  const driversRoot = path.join(options.workspaceRoot, "drivers");
  const issues: WorkspaceDriverIssue[] = [];
  const packages = await discoverPackages(
    driversRoot,
    options.dependencyRoot,
    (value) => report(value, issues, options.onIssue),
    options.acceptDriver,
  );
  if (!packages.length)
    return { providers: [], memories: [], channels: [], issues };

  let outputRoot: string | undefined;

  const providers: Array<AiProviderDefinition & { origin: WorkspaceOrigin }> =
    [];
  const memories: Array<MemoryDriverDefinition & { origin: WorkspaceOrigin }> =
    [];
  const channels: Array<ChannelDriverDefinition & { origin: WorkspaceOrigin }> =
    [];
  const types = new Set<string>();

  for (const driverPackage of packages) {
    const key = `${driverPackage.manifest.kind}\0${driverPackage.manifest.type}`;
    if (types.has(key)) {
      report(
        driverIssue(
          driverPackage,
          "registration",
          "Duplicate driver kind and type",
        ),
        issues,
        options.onIssue,
      );
      continue;
    }
    types.add(key);
    const cacheKey = `${options.origin?.sourceId ?? "application"}\0${driverPackage.manifestPath}`;
    const cached = options.cache?.packages.get(cacheKey);
    let driver: LoadedDriver;
    let stage: WorkspaceDriverIssue["stage"] = "typecheck";
    try {
      const knownInputs = cached?.inputs ?? [];
      const original = options.cache
        ? await driverFingerprint(driverPackage, knownInputs)
        : undefined;
      if (cached && cached.fingerprint === original) {
        driver = cached.driver;
      } else {
        const typeInputs = typecheck(driverPackage);
        stage = "compile";
        outputRoot ??= await createOutputRoot(options);
        const { outputFile, inputs: bundleInputs } = await compile(
          driverPackage,
          outputRoot,
        );
        const inputs = [...typeInputs, ...bundleInputs];
        if (
          options.cache &&
          original !== (await driverFingerprint(driverPackage, knownInputs))
        )
          throw new Error(
            "Driver files changed during compilation; retry the reload",
          );
        const fingerprint = options.cache
          ? await driverFingerprint(driverPackage, inputs)
          : undefined;
        stage = "load";
        driver = await loadDriver(outputFile, driverPackage, options.origin);
        options.cache?.trackDriver(outputRoot, driver.definition);
        if (fingerprint !== undefined)
          options.cache!.packages.set(cacheKey, {
            fingerprint,
            inputs,
            driver,
          });
      }
    } catch (error) {
      report(
        driverIssue(driverPackage, stage, errorMessage(error)),
        issues,
        options.onIssue,
      );
      continue;
    }
    switch (driver.kind) {
      case "provider":
        providers.push(driver.definition);
        break;
      case "memory":
        memories.push(driver.definition);
        break;
      case "channel":
        channels.push(driver.definition);
        break;
    }
  }
  return { providers, memories, channels, issues };
}

async function createOutputRoot(
  options: LoadWorkspaceDriversOptions,
): Promise<string> {
  const parent = path.join(
    options.cache ? await options.cache.root() : options.runDataDir,
    ".compiled-drivers",
    options.origin?.sourceId ?? "application",
  );
  await fs.mkdir(parent, { recursive: true });
  const outputRoot = await fs.mkdtemp(path.join(parent, "generation-"));
  options.cache?.trackOutput(outputRoot, options.dependencyRoot);
  await linkDependencyTree(outputRoot, options.dependencyRoot);
  return outputRoot;
}

async function loadDriver(
  outputFile: string,
  driverPackage: DriverPackage,
  origin: WorkspaceOrigin | undefined,
): Promise<LoadedDriver> {
  const exported = await importDefault(outputFile);
  const { kind } = driverPackage.manifest;
  switch (kind) {
    case "provider":
      return {
        kind,
        definition: withOrigin(parseProvider(exported, driverPackage), origin),
      };
    case "memory":
      return {
        kind,
        definition: withOrigin(parseMemory(exported, driverPackage), origin),
      };
    case "channel":
      return {
        kind,
        definition: withOrigin(parseChannel(exported, driverPackage), origin),
      };
  }
}

async function driverFingerprint(
  driverPackage: DriverPackage,
  inputs: readonly string[],
): Promise<string> {
  const { driverDirectory, dependencyDirectory, dependencies } = driverPackage;
  const hash = createHash("sha256");
  if (dependencies.size) hash.update(dependencyDirectory);
  const files = new Set(await packageFiles(driverDirectory));
  // Keep relative imports shared outside the package in the cache key too.
  for (const input of inputs)
    if (!input.split(path.sep).includes("node_modules")) files.add(input);
  for (const file of [...files].sort()) {
    hash.update(file);
    hash.update("\0");
    try {
      hash.update(
        createHash("sha256")
          .update(await fs.readFile(file))
          .digest(),
      );
    } catch (error) {
      if (!isNotFound(error)) throw error;
      hash.update("missing");
    }
  }
  return hash.digest("hex");
}

async function packageFiles(directory: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const filename = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await packageFiles(filename)));
    else if (entry.isFile()) files.push(filename);
  }
  return files;
}

function withOrigin<T extends object>(
  value: T,
  origin: WorkspaceOrigin | undefined,
): T & { origin: WorkspaceOrigin } {
  return Object.assign(value, {
    origin: origin ?? { sourceId: "application", readonly: false },
  });
}

async function discoverPackages(
  driversRoot: string,
  dependencyRoot: string | undefined,
  onIssue: LoadWorkspaceDriversOptions["onIssue"],
  acceptDriver: LoadWorkspaceDriversOptions["acceptDriver"],
): Promise<DriverPackage[]> {
  const packages: DriverPackage[] = [];
  for (const kind of KINDS) {
    const kindDirectory = path.join(driversRoot, kind);
    let entries;
    try {
      entries = await fs.readdir(kindDirectory, { withFileTypes: true });
    } catch (error) {
      if (isNotFound(error)) continue;
      throw error;
    }
    for (const entry of entries
      .filter((candidate) => candidate.isDirectory())
      .sort((left, right) => left.name.localeCompare(right.name))) {
      const driverDirectory = path.join(kindDirectory, entry.name);
      const manifestPath = path.join(driverDirectory, MANIFEST);
      try {
        const manifest = parseManifest(
          parseYaml(await fs.readFile(manifestPath, "utf8")),
          kind,
        );
        if (acceptDriver && !acceptDriver(manifest.kind, manifest.type))
          continue;
        const entrypointPath = await resolveEntrypoint(
          driverDirectory,
          manifest.entrypoint,
        );
        const relativeDirectory = path.relative(driversRoot, driverDirectory);
        const dependencyDirectory = dependencyRoot
          ? path.join(dependencyRoot, relativeDirectory)
          : driverDirectory;
        packages.push({
          manifest,
          driverName: entry.name,
          driverDirectory,
          dependencyDirectory,
          manifestPath,
          entrypointPath,
          dependencies: await declaredDependencies(driverDirectory),
        });
      } catch (error) {
        onIssue?.({
          kind,
          driverName: entry.name,
          manifestPath,
          stage: "manifest",
          cause: errorMessage(error),
        });
      }
    }
  }
  return packages;
}

function parseManifest(
  value: unknown,
  expectedKind: DriverKind,
): DriverManifest {
  const manifest = parseDriverManifest(value);
  if (manifest.kind !== expectedKind)
    throw new Error(
      `Manifest kind must match parent directory '${expectedKind}'`,
    );
  return manifest;
}

async function resolveEntrypoint(
  driverDirectory: string,
  entrypoint: string,
): Promise<string> {
  if (path.isAbsolute(entrypoint))
    throw new Error("Manifest entrypoint must be relative");
  const realDirectory = await fs.realpath(driverDirectory);
  const unresolved = path.resolve(driverDirectory, entrypoint);
  const resolved = await fs.realpath(unresolved);
  const relative = path.relative(realDirectory, resolved);
  if (
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  )
    throw new Error(
      "Manifest entrypoint must stay inside the driver directory",
    );
  if (path.extname(resolved) !== ".ts")
    throw new Error("Manifest entrypoint must be a TypeScript .ts file");
  if (!(await fs.stat(resolved)).isFile())
    throw new Error("Manifest entrypoint must be a regular file");
  return resolved;
}

async function declaredDependencies(
  driverDirectory: string,
): Promise<ReadonlySet<string>> {
  const packagePath = path.join(driverDirectory, "package.json");
  let source: string;
  try {
    source = await fs.readFile(packagePath, "utf8");
  } catch (error) {
    if (isNotFound(error)) return new Set();
    throw error;
  }
  const value = JSON.parse(source) as unknown;
  if (!isRecord(value))
    throw new Error("Driver package.json must be an object");
  const dependencies = value["dependencies"];
  if (dependencies === undefined) return new Set();
  if (!isRecord(dependencies))
    throw new Error("Driver package.json dependencies must be an object");
  for (const [name, version] of Object.entries(dependencies))
    if (!nonEmptyString(name) || !nonEmptyString(version))
      throw new Error(
        "Driver dependencies must use non-empty names and versions",
      );
  return new Set(Object.keys(dependencies));
}

function typecheck(driverPackage: DriverPackage): string[] {
  const compilerOptions: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    esModuleInterop: true,
    allowImportingTsExtensions: true,
    types: ["node"],
    typeRoots: [
      ...typeRoots(driverPackage.dependencyDirectory),
      ...typeRoots(__dirname),
    ],
  };
  const host = ts.createCompilerHost(compilerOptions);
  host.resolveModuleNames = (names, containingFile) =>
    names.map((name) => {
      if (SERVER_MODULES.has(name))
        return resolveTypeScriptModule(name, __filename, compilerOptions, host);
      if (
        isBareImport(name) &&
        isInside(driverPackage.driverDirectory, containingFile)
      ) {
        const dependency = packageName(name);
        if (!driverPackage.dependencies.has(dependency)) return undefined;
        return resolveTypeScriptModule(
          name,
          path.join(driverPackage.dependencyDirectory, "__driver__.ts"),
          compilerOptions,
          host,
        );
      }
      return resolveTypeScriptModule(
        name,
        containingFile,
        compilerOptions,
        host,
      );
    });
  const program = ts.createProgram(
    [driverPackage.entrypointPath],
    compilerOptions,
    host,
  );
  const diagnostics = ts.getPreEmitDiagnostics(program);
  if (!diagnostics.length)
    return program
      .getSourceFiles()
      .filter((file) => !program.isSourceFileFromExternalLibrary(file))
      .map((file) => path.resolve(file.fileName));
  throw new Error(
    ts.formatDiagnostics(diagnostics, {
      getCanonicalFileName: (filename) => filename,
      getCurrentDirectory: () => process.cwd(),
      getNewLine: () => "\n",
    }),
  );
}

function resolveTypeScriptModule(
  name: string,
  containingFile: string,
  options: ts.CompilerOptions,
  host: ts.ModuleResolutionHost,
): ts.ResolvedModule | undefined {
  return ts.resolveModuleName(name, containingFile, options, host)
    .resolvedModule;
}

function typeRoots(start: string): string[] {
  const roots: string[] = [];
  let current = path.resolve(start);
  while (true) {
    roots.push(path.join(current, "node_modules", "@types"));
    const parent = path.dirname(current);
    if (parent === current) return roots;
    current = parent;
  }
}

async function compile(
  driverPackage: DriverPackage,
  outputRoot: string,
): Promise<{ outputFile: string; inputs: string[] }> {
  const outputDirectory = path.join(
    outputRoot,
    driverPackage.manifest.kind,
    driverPackage.driverName,
  );
  await fs.mkdir(outputDirectory, { recursive: true });
  await linkDriverNodeModules(
    outputDirectory,
    driverPackage.dependencyDirectory,
  );
  const outputFile = path.join(outputDirectory, "index.mjs");
  const result = await build({
    entryPoints: [driverPackage.entrypointPath],
    outfile: outputFile,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node24",
    sourcemap: true,
    metafile: true,
    plugins: [dependencyPolicy(driverPackage)],
    logLevel: "silent",
  });
  return {
    outputFile,
    inputs: Object.keys(result.metafile.inputs).map((file) =>
      path.resolve(file),
    ),
  };
}

function dependencyPolicy(driverPackage: DriverPackage): Plugin {
  return {
    name: "workspace-driver-dependencies",
    setup(context) {
      context.onResolve({ filter: /^[^./]|^@/ }, async (args) => {
        if (args.pluginData?.workspaceDependency) return null;
        if (SERVER_MODULES.has(args.path) || NODE_MODULES.has(args.path))
          return { path: args.path, external: true };
        if (!isInside(driverPackage.driverDirectory, args.importer))
          return null;
        const dependency = packageName(args.path);
        if (!driverPackage.dependencies.has(dependency))
          return {
            errors: [
              {
                text: `Package '${dependency}' is not declared in this driver's dependencies`,
              },
            ],
          };
        const resolved = await context.resolve(args.path, {
          resolveDir: driverPackage.dependencyDirectory,
          kind: args.kind,
          pluginData: { workspaceDependency: true },
        });
        if (resolved.errors.length) return resolved;
        if (await containsNativeAddon(packageDirectory(resolved.path)))
          return { path: args.path, external: true };
        return resolved;
      });
    },
  };
}

async function containsNativeAddon(directory: string): Promise<boolean> {
  const pending = [directory];
  while (pending.length) {
    const current = pending.pop()!;
    let entries;
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch (error) {
      if (isNotFound(error)) continue;
      throw error;
    }
    for (const entry of entries) {
      if (entry.name === "node_modules") continue;
      const candidate = path.join(current, entry.name);
      if (entry.isDirectory()) pending.push(candidate);
      else if (entry.isFile() && path.extname(entry.name) === ".node")
        return true;
    }
  }
  return false;
}

function packageDirectory(resolvedPath: string): string {
  let current = path.dirname(resolvedPath);
  while (true) {
    const parent = path.dirname(current);
    const grandparent = path.dirname(parent);
    if (
      path.basename(parent) === "node_modules" ||
      (path.basename(parent).startsWith("@") &&
        path.basename(grandparent) === "node_modules")
    )
      return current;
    if (parent === current) return path.dirname(resolvedPath);
    current = parent;
  }
}

async function linkDependencyTree(
  outputRoot: string,
  dependencyRoot: string | undefined,
): Promise<void> {
  if (!dependencyRoot) return;
  const modules = path.join(dependencyRoot, "node_modules");
  if (await exists(modules))
    await fs.symlink(
      modules,
      path.join(outputRoot, "node_modules"),
      "junction",
    );
}

async function linkDriverNodeModules(
  outputDirectory: string,
  dependencyDirectory: string,
): Promise<void> {
  const modules = path.join(dependencyDirectory, "node_modules");
  if (await exists(modules))
    await fs.symlink(
      modules,
      path.join(outputDirectory, "node_modules"),
      "junction",
    );
}

async function importDefault(outputFile: string): Promise<unknown> {
  const loaded = (await import(pathToFileURL(outputFile).href)) as unknown;
  return isRecord(loaded) ? loaded["default"] : undefined;
}

function parseProvider(
  value: unknown,
  driverPackage: DriverPackage,
): AiProviderDefinition {
  if (
    !isAiProviderDefinition(value) ||
    value.type !== driverPackage.manifest.type
  )
    throw new Error(
      "Provider default export does not implement the driver contract",
    );
  return value as unknown as AiProviderDefinition;
}

function parseMemory(
  value: unknown,
  driverPackage: DriverPackage,
): MemoryDriverDefinition {
  if (
    !isMemoryDriverDefinition(value) ||
    value.type !== driverPackage.manifest.type
  )
    throw new Error(
      "Memory default export does not implement the driver contract",
    );
  return value as unknown as MemoryDriverDefinition;
}

function parseChannel(
  value: unknown,
  driverPackage: DriverPackage,
): ChannelDriverDefinition {
  if (
    !isChannelDriverDefinition(value) ||
    value.type !== driverPackage.manifest.type
  )
    throw new Error(
      "Channel default export does not implement the driver contract",
    );
  return value as unknown as ChannelDriverDefinition;
}

function driverIssue(
  driverPackage: DriverPackage,
  stage: WorkspaceDriverIssue["stage"],
  cause: string,
): WorkspaceDriverIssue {
  return {
    kind: driverPackage.manifest.kind,
    driverName: driverPackage.driverName,
    type: driverPackage.manifest.type,
    manifestPath: driverPackage.manifestPath,
    stage,
    cause,
  };
}

function report(
  value: WorkspaceDriverIssue,
  issues: WorkspaceDriverIssue[],
  onIssue: LoadWorkspaceDriversOptions["onIssue"],
): void {
  issues.push(value);
  onIssue?.(value);
}

function packageName(specifier: string): string {
  const [first, second] = specifier.split("/");
  return first.startsWith("@") ? `${first}/${second ?? ""}` : first;
}

function isBareImport(specifier: string): boolean {
  return (
    !specifier.startsWith(".") &&
    !path.isAbsolute(specifier) &&
    !NODE_MODULES.has(specifier)
  );
}

function isInside(directory: string, candidate: string): boolean {
  if (!candidate) return false;
  const relative = path.relative(
    path.resolve(directory),
    path.resolve(candidate),
  );
  return (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && !!value.trim();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
