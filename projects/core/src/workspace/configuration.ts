import fs from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";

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
  constructor(private readonly workspaceRoot: string) {}

  async list(
    kind: WorkspaceConfigurationKind,
  ): Promise<Record<string, unknown>> {
    const document = await this.document(kind);
    return structuredClone(
      (document[files[kind].collection] ?? {}) as Record<string, unknown>,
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
    const document = await this.document(kind);
    const collection = files[kind].collection;
    const records = (document[collection] ?? {}) as Record<string, unknown>;
    records[name] = structuredClone(value);
    document[collection] = records;
    await this.write(kind, document);
    return structuredClone(value);
  }

  async delete(
    kind: WorkspaceConfigurationKind,
    name: string,
  ): Promise<boolean> {
    const document = await this.document(kind);
    const collection = files[kind].collection;
    const records = (document[collection] ?? {}) as Record<string, unknown>;
    if (!(name in records)) return false;
    delete records[name];
    document[collection] = records;
    await this.write(kind, document);
    return true;
  }

  private validateName(name: string): void {
    if (!NAME_PATTERN.test(name))
      throw new Error(
        "Configuration name must start with a letter and contain only lowercase letters, digits, underscores, or hyphens",
      );
  }

  private filename(kind: WorkspaceConfigurationKind): string {
    return path.join(this.workspaceRoot, "config", files[kind].filename);
  }

  private async document(
    kind: WorkspaceConfigurationKind,
  ): Promise<Record<string, unknown>> {
    const filename = this.filename(kind);
    const parsed = YAML.parse(await fs.readFile(filename, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw new Error(`Invalid workspace configuration '${filename}'`);
    return parsed as Record<string, unknown>;
  }

  private async write(
    kind: WorkspaceConfigurationKind,
    document: Record<string, unknown>,
  ): Promise<void> {
    const filename = this.filename(kind);
    const temporary = `${filename}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(temporary, YAML.stringify(document), "utf8");
    await fs.rename(temporary, filename);
  }
}
