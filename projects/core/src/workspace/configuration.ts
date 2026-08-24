import fs from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import type { Environment } from "../utils/yaml";
import { loadWorkspaceCollection, type WorkspaceSource } from "./sources";

export type WorkspaceConfigurationKind =
  "provider" | "model" | "memory" | "toolset";

const files: Record<
  WorkspaceConfigurationKind,
  { filename: string; collection: string }
> = {
  provider: { filename: "providers.yaml", collection: "providers" },
  model: { filename: "models.yaml", collection: "models" },
  memory: { filename: "memories.yaml", collection: "memories" },
  toolset: { filename: "toolsets.yaml", collection: "toolsets" },
};

const NAME_PATTERN = /^[a-z][a-z0-9_-]{0,62}$/;

/** Atomic CRUD operations for workspace YAML configuration records. */
export class WorkspaceConfigurationStore {
  constructor(
    private readonly workspaceSources: readonly WorkspaceSource[],
    private readonly environment: Environment = {},
  ) {}

  async list(
    kind: WorkspaceConfigurationKind,
  ): Promise<Record<string, unknown>> {
    const entries = await this.entries(kind);
    return Object.fromEntries(
      [...entries].map(([name, entry]) => [name, structuredClone(entry.value)]),
    );
  }

  async get(
    kind: WorkspaceConfigurationKind,
    name: string,
  ): Promise<unknown | undefined> {
    return (await this.list(kind))[name];
  }

  async set(
    kind: WorkspaceConfigurationKind,
    name: string,
    value: unknown,
  ): Promise<unknown> {
    this.validateName(name);
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error(`${kind} configuration must be a JSON object`);
    const target = this.writeTarget();
    const document = await this.targetDocument(kind, target);
    const collection = files[kind].collection;
    const records = (document[collection] ?? {}) as Record<string, unknown>;
    records[name] = structuredClone(value);
    document[collection] = records;
    await this.write(kind, document, target);
    return structuredClone(value);
  }

  async delete(
    kind: WorkspaceConfigurationKind,
    name: string,
  ): Promise<boolean> {
    const entries = await this.entries(kind);
    const visible = entries.get(name);
    if (!visible) return false;
    const target = this.writeTarget();
    if (visible.source.id !== target.id)
      throw new Error(
        `Cannot delete read-only ${kind} configuration '${name}' without a writable override`,
      );
    const document = await this.targetDocument(kind, target);
    const collection = files[kind].collection;
    const records = (document[collection] ?? {}) as Record<string, unknown>;
    if (!(name in records)) return false;
    delete records[name];
    document[collection] = records;
    await this.write(kind, document, target);
    return true;
  }

  private validateName(name: string): void {
    if (!NAME_PATTERN.test(name))
      throw new Error(
        "Configuration name must start with a letter and contain only lowercase letters, digits, underscores, or hyphens",
      );
  }

  private filename(
    kind: WorkspaceConfigurationKind,
    source: WorkspaceSource,
  ): string {
    return path.join(source.path, "config", files[kind].filename);
  }

  private entries(kind: WorkspaceConfigurationKind) {
    return loadWorkspaceCollection(
      this.workspaceSources,
      files[kind].filename,
      files[kind].collection,
      this.environment,
    );
  }

  private async targetDocument(
    kind: WorkspaceConfigurationKind,
    source: WorkspaceSource,
  ): Promise<Record<string, unknown>> {
    const filename = this.filename(kind, source);
    let contents: string;
    try {
      contents = await fs.readFile(filename, "utf8");
    } catch (error) {
      if (isNotFound(error))
        return { version: 1, [files[kind].collection]: {} };
      throw error;
    }
    const parsed = YAML.parse(contents) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw new Error(`Invalid workspace configuration '${filename}'`);
    return parsed as Record<string, unknown>;
  }

  private async write(
    kind: WorkspaceConfigurationKind,
    document: Record<string, unknown>,
    source: WorkspaceSource,
  ): Promise<void> {
    const filename = this.filename(kind, source);
    await fs.mkdir(path.dirname(filename), { recursive: true });
    const temporary = `${filename}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(temporary, YAML.stringify(document), "utf8");
    await fs.rename(temporary, filename);
  }

  private writeTarget(): WorkspaceSource {
    const target = this.workspaceSources.find((source) => source.writeTarget);
    if (!target)
      throw new Error(
        "Workspace configuration is read-only: no write target is configured",
      );
    return target;
  }
}

function isNotFound(error: unknown): boolean {
  return (
    !!error &&
    typeof error === "object" &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}
