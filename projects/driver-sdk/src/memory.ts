import { JsonSchema } from "./common";

export interface WorkflowMemoryTarget {
  name: string;
  scope: "named" | "session";
  sessionId?: string;
  /** Server-provided private partition. Never derived from workflow input. */
  owner?: string;
}

export type MemoryKind = "file" | "key-value";
export type MemoryScope = WorkflowMemoryTarget["scope"];

export interface FileMemory {
  readonly kind: "file";
  readonly readonly: boolean;
  read(target: WorkflowMemoryTarget): Promise<string | undefined>;
  write(target: WorkflowMemoryTarget, content: string): Promise<void>;
}

export interface KeyValueMemory {
  readonly kind: "key-value";
  read(target: WorkflowMemoryTarget, key: string): Promise<unknown | undefined>;
  write(
    target: WorkflowMemoryTarget,
    key: string,
    value: unknown,
  ): Promise<void>;
}

export type Memory = FileMemory | KeyValueMemory;

export interface MemoryDriverContext {
  workspaceRoot: string;
}

/** Factory and metadata exported by a memory driver. */
export interface MemoryDriverDefinition<TConfig = unknown> {
  readonly type: string;
  readonly kind: MemoryKind;
  readonly displayName: string;
  readonly configSchema: JsonSchema;
  readonly supportedScopes: readonly MemoryScope[];
  /** Opt in only if all operations enforce a separate owner partition, including from unowned data. */
  readonly supportsPrivateScope?: boolean;
  createMemory(config: TConfig, context: MemoryDriverContext): Promise<Memory>;
}
