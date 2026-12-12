import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadWorkflow } from "./loader";
import {
  loadWorkflowManifest,
  resolveWorkflowFlowPath,
  validateWorkflowDependencies,
  workflowPackageIdSchema,
  type DiscoveredWorkflow,
} from "./manifest";

export interface WorkflowPackageInput {
  id: string;
  manifestYaml: string;
  flowYaml: string;
  assets?: Record<string, string>;
}

/** Validates the catalog that would result from adding or replacing a package by ID. */
export async function validateWorkflowPackage(
  workflow: WorkflowPackageInput,
  activeWorkflows: readonly DiscoveredWorkflow[],
): Promise<void> {
  if (!workflowPackageIdSchema.safeParse(workflow.id).success)
    throw new Error("Workflow validation request is incomplete.");

  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "faimulus-workflow-validation-"),
  );
  try {
    const directory = path.join(root, workflow.id);
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(
      path.join(directory, "manifest.yaml"),
      workflow.manifestYaml,
      "utf8",
    );
    await fs.writeFile(
      path.join(directory, "flow.yaml"),
      workflow.flowYaml,
      "utf8",
    );
    for (const [assetPath, content] of Object.entries(workflow.assets ?? {})) {
      const normalized = assetPath.replaceAll("\\", "/");
      if (
        !normalized ||
        normalized.startsWith("/") ||
        normalized.includes(":") ||
        normalized
          .split("/")
          .some((part) => !part || part === "." || part === "..") ||
        ["manifest.yaml", "flow.yaml"].includes(normalized.toLowerCase())
      )
        throw new Error(`Workflow asset path '${assetPath}' is unsafe.`);
      const target = path.resolve(directory, normalized);
      const relative = path.relative(directory, target);
      if (relative === ".." || relative.startsWith(`..${path.sep}`))
        throw new Error(
          `Workflow asset path '${assetPath}' is outside the package.`,
        );
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, content, "utf8");
    }
    const manifest = await loadWorkflowManifest(
      path.join(directory, "manifest.yaml"),
    );
    if (manifest.id !== workflow.id)
      throw new Error(
        "Workflow manifest ID does not match the requested package ID.",
      );
    const flowPath = resolveWorkflowFlowPath(directory, manifest.flow);
    const loaded = await loadWorkflow(flowPath, {
      rootDir: directory,
    });
    const candidate: DiscoveredWorkflow = {
      manifest,
      directory,
      flowPath,
      workflow: loaded,
      origin: { sourceId: "validation", readonly: false },
      sourceRelativeFlowPath: manifest.flow,
    };
    validateWorkflowDependencies(
      [
        ...activeWorkflows.filter((entry) => entry.manifest.id !== manifest.id),
        candidate,
      ],
      { strict: true },
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}
