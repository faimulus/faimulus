import fs from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";
import { validateWorkflow } from "./validator";
import type { WorkflowDocument, WorkflowNode } from "./contracts";
import { NodeRegistry } from "../nodes/registry";
import { createBuiltInNodeRegistry } from "../nodes";
import { FaimulusError } from "../errors";
import { workflowStateSchema } from "./state";
import { workflowResourceSchema } from "../nodes/common";

export { createBuiltInNodeRegistry } from "../nodes";

/** Options used to configure load workflow. */
export interface LoadWorkflowOptions {
  rootDir?: string;
  nodeRegistry?: NodeRegistry;
}

/** Thrown when workflow loading would escape its configured root directory. */
export class WorkflowPathBoundaryError extends FaimulusError {
  constructor() {
    super(
      "FLOW_PATH_OUTSIDE_ROOT",
      "Workflow path is outside the configured root.",
      "forbidden",
    );
    this.name = "WorkflowPathBoundaryError";
  }
}

const workflowSchema = z
  .object({
    summary: z.string().optional(),
    description: z.string().optional(),
    version: z.union([z.number(), z.string()]).optional(),
    start: z.string().trim().min(1),
    nodes: z
      .array(
        z
          .object({
            id: z.string().trim().min(1),
            type: z.string().trim().min(1),
          })
          .passthrough(),
      )
      .min(1),
    connections: z
      .array(
        z
          .object({
            from: z.string().trim().min(1),
            to: z.string().trim().min(1),
            route: z.string().trim().min(1).optional(),
          })
          .strict(),
      )
      .default([]),
    state: workflowStateSchema.optional(),
    resources: z.record(z.string().min(1), workflowResourceSchema).optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

function assertPathWithinRoot(rootDir: string, targetPath: string): void {
  const relative = path.relative(rootDir, targetPath);
  if (
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  )
    throw new WorkflowPathBoundaryError();
}

/**
 * Resolves both the requested path and its real filesystem target beneath the
 * workflow root, preventing `..` traversal and symlink escapes.
 */
async function resolveBoundedPath(
  rootDir: string,
  targetPath: string,
): Promise<string> {
  const absolutePath = path.resolve(targetPath);
  assertPathWithinRoot(rootDir, absolutePath);
  const realPath = await fs.realpath(absolutePath);
  assertPathWithinRoot(rootDir, realPath);
  return realPath;
}

/**
 * Parses a workflow, delegates concrete node parsing and resource loading to
 * the registry, then validates the fully resolved workflow graph.
 */
export async function loadWorkflow(
  flowPath: string,
  options: LoadWorkflowOptions = {},
): Promise<WorkflowDocument> {
  const rootDir = options.rootDir
    ? await fs.realpath(path.resolve(options.rootDir))
    : undefined;
  const resolvedFlowPath = rootDir
    ? await resolveBoundedPath(rootDir, flowPath)
    : flowPath;
  const document = YAML.parseDocument(
    await fs.readFile(resolvedFlowPath, "utf8"),
  );
  if (document.errors.length > 0)
    throw new Error(
      `Failed to parse flow YAML: ${document.errors.map((error) => error.message).join("; ")}`,
    );

  const raw = workflowSchema.parse(document.toJS());
  const registry = options.nodeRegistry ?? createBuiltInNodeRegistry();
  const parsedNodes = raw.nodes.map((node) =>
    registry.get(node.type).schema.parse(node),
  ) as WorkflowNode[];
  const flowDir = path.dirname(resolvedFlowPath);
  const nodes: WorkflowNode[] = [];
  for (const node of parsedNodes) {
    const definition = registry.get(node.type);
    if (!definition.load) {
      nodes.push(node);
      continue;
    }
    nodes.push(
      (await definition.load(node, {
        flowPath: resolvedFlowPath,
        readText: async (relativePath) => {
          const unresolvedPath = path.resolve(flowDir, relativePath);
          const absolutePath = rootDir
            ? await resolveBoundedPath(rootDir, unresolvedPath)
            : unresolvedPath;
          return {
            content: await fs.readFile(absolutePath, "utf8"),
            path: absolutePath,
          };
        },
      })) as WorkflowNode,
    );
  }
  const workflow = { ...raw, nodes } as WorkflowDocument;
  validateWorkflow(workflow, registry);
  return workflow;
}
