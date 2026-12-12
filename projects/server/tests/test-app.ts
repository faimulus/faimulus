import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  buildApp as buildServerApp,
  type ServerHttpOptions,
} from "../src/build-app";
import type { CreateFaimulusApplicationOptions } from "@faimulus/core/application";

type TestBuildAppOptions = CreateFaimulusApplicationOptions &
  ServerHttpOptions & {
    workflowRoot?: string;
    workspaceRoot?: string;
  };

export async function buildApp(options: TestBuildAppOptions = {}) {
  if (options.workspaceRoot) return buildServerApp(splitOptions(options));

  const workspaceRoot = await fs.mkdtemp(
    path.join(os.tmpdir(), "faimulus-test-workspace-"),
  );
  const workflowsRoot = path.join(workspaceRoot, "workflows");
  const configRoot = path.join(workspaceRoot, "config");
  await fs.mkdir(configRoot, { recursive: true });
  if (options.workflowRoot) {
    try {
      await copyWorkflowRoot(options.workflowRoot, workflowsRoot);
    } catch (error) {
      if (!isMissing(error)) throw error;
      await fs.mkdir(workflowsRoot, { recursive: true });
    }
  } else {
    await fs.mkdir(workflowsRoot, { recursive: true });
  }
  await packageLooseWorkflows(workflowsRoot);
  await Promise.all([
    fs.writeFile(
      path.join(configRoot, "providers.yaml"),
      "version: 1\nproviders: {}\n",
    ),
    fs.writeFile(
      path.join(configRoot, "models.yaml"),
      "version: 1\nmodels: {}\n",
    ),
    fs.writeFile(
      path.join(configRoot, "toolsets.yaml"),
      "version: 1\ntoolsets: {}\n",
    ),
    fs.writeFile(
      path.join(configRoot, "memories.yaml"),
      "version: 1\nmemories: {}\n",
    ),
  ]);
  const { workflowRoot: _workflowRoot, ...serverOptions } = options;
  try {
    const app = await buildServerApp(
      splitOptions({
        applicationApiKey: "application-test-key",
        ...serverOptions,
        workspaceSources: [source(workspaceRoot)],
      }),
    );
    app.addHook("onClose", async () => {
      await fs.rm(workspaceRoot, { recursive: true, force: true });
    });
    return app;
  } catch (error) {
    await fs.rm(workspaceRoot, { recursive: true, force: true });
    throw error;
  }
}

function splitOptions(options: TestBuildAppOptions) {
  const {
    applicationApiKey,
    channelPermissionAdminKey,
    logLevel,
    logStream,
    channelSecret,
    trustedIdentityHeader,
    isolationAdminApiKey,
    workflowRoot: _workflowRoot,
    workspaceRoot,
    ...runtime
  } = options;
  return {
    runtime: {
      ...runtime,
      ...(workspaceRoot ? { workspaceSources: [source(workspaceRoot)] } : {}),
    },
    http: {
      applicationApiKey,
      channelPermissionAdminKey,
      logLevel,
      logStream,
      channelSecret,
      trustedIdentityHeader,
      isolationAdminApiKey,
    },
  };
}

function source(sourcePath: string) {
  return {
    id: "application",
    path: sourcePath,
    priority: 0,
    readonly: false,
    writeTarget: true,
  };
}

function isMissing(error: unknown): boolean {
  return (
    !!error &&
    typeof error === "object" &&
    "code" in error &&
    error.code === "ENOENT"
  );
}

async function copyWorkflowRoot(source: string, destination: string) {
  const entries = await fs.readdir(source, { withFileTypes: true });
  await fs.mkdir(destination, { recursive: true });
  for (const entry of entries) {
    const sourcePath = path.join(source, entry.name);
    const destinationPath = path.join(destination, entry.name);
    if (entry.isSymbolicLink()) {
      await fs.symlink(
        await fs.readlink(sourcePath),
        destinationPath,
        "junction",
      );
    } else {
      await fs.cp(sourcePath, destinationPath, { recursive: true });
    }
  }
}

async function packageLooseWorkflows(workflowsRoot: string): Promise<void> {
  const entries = await fs.readdir(workflowsRoot, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".yaml")) continue;
    const id = entry.name.slice(0, -".yaml".length);
    const directory = path.join(workflowsRoot, id);
    await fs.mkdir(directory, { recursive: true });
    await fs.copyFile(
      path.join(workflowsRoot, entry.name),
      path.join(directory, "flow.yaml"),
    );
    await fs.writeFile(
      path.join(directory, "manifest.yaml"),
      `schemaVersion: 1\nid: ${id}\nname: ${id}\ndescription: Test workflow\nflow: flow.yaml\n`,
    );
  }
}
