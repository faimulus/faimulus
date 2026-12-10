import { createHash } from "node:crypto";
import { FaimulusError } from "../errors";
import type { Memory, MemoryKind, WorkflowMemoryTarget } from "./contracts";
import { NamedRegistry } from "../workspace/registry";

/** Thrown when a memory name is blank. */
export class InvalidMemoryNameError extends Error {
  constructor(name: string) {
    super(`Memory name must not be blank: ${JSON.stringify(name)}`);
    this.name = "InvalidMemoryNameError";
  }
}

/** Thrown when a memory name is registered more than once. */
export class DuplicateMemoryNameError extends Error {
  constructor(public readonly memoryName: string) {
    super(`Memory '${memoryName}' is already registered`);
    this.name = "DuplicateMemoryNameError";
  }
}

/** Thrown when a requested memory name is not present in the catalog. */
export class MissingMemoryError extends Error {
  constructor(public readonly memoryName: string) {
    super(`Memory '${memoryName}' is not configured`);
    this.name = "MissingMemoryError";
  }
}

/** Thrown when a requested memory kind differs from the configured memory kind. */
export class MemoryKindMismatchError extends Error {
  constructor(
    public readonly memoryName: string,
    public readonly actualKind: MemoryKind,
    public readonly expectedKind: MemoryKind,
  ) {
    super(`Memory '${memoryName}' is ${actualKind}, not ${expectedKind}`);
    this.name = "MemoryKindMismatchError";
  }
}

/** Registers and resolves memory definitions. */
export class MemoryCatalog {
  private readonly memories = new NamedRegistry<Memory>({
    normalizeName: (name) => {
      if (!name.trim()) throw new InvalidMemoryNameError(name);
      return name;
    },
    createDuplicateError: (name) => new DuplicateMemoryNameError(name),
    createMissingError: (name) => new MissingMemoryError(name),
  });

  private readonly access = new Map<
    string,
    { shared?: boolean; supportsPrivateScope?: boolean }
  >();

  constructor(entries: Iterable<readonly [string, Memory]> = []) {
    for (const [name, memory] of entries) this.register(name, memory);
  }

  /** Registers an entry with the memory catalog. */
  register(
    name: string,
    memory: Memory,
    access: { shared?: boolean; supportsPrivateScope?: boolean } = {},
  ): this {
    this.memories.register(name, memory);
    this.access.set(name, access);
    return this;
  }

  /** Returns the requested entry from the memory catalog. */
  get(name: string): Memory;
  /** Returns the requested entry from the memory catalog. */
  get<K extends MemoryKind>(
    name: string,
    kind: K,
  ): Extract<Memory, { kind: K }>;
  /** Returns the requested entry from the memory catalog. */
  get(name: string, kind?: MemoryKind): Memory {
    const memory = this.memories.get(name);
    if (kind && memory.kind !== kind)
      throw new MemoryKindMismatchError(name, memory.kind, kind);
    return memory;
  }

  /** Produces a view bound to a server-resolved identity, including for nested workflows. */
  forOwner(owner?: string): MemoryCatalog {
    const partition = owner && createHash("sha256").update(owner).digest("hex");
    return new MemoryCatalog(
      this.entries().map(([name, memory]) => {
        const access = this.access.get(name);
        if (access?.shared) return [name, memory] as const;
        const bind = (target: WorkflowMemoryTarget): WorkflowMemoryTarget => {
          if (!partition || !access?.supportsPrivateScope)
            throw new FaimulusError(
              "PRIVATE_MEMORY_UNAVAILABLE",
              "Private memory requires an authenticated owner and an owner-aware driver.",
              "forbidden",
            );
          return { ...target, owner: partition };
        };
        const scoped: Memory =
          memory.kind === "file"
            ? {
                kind: "file",
                readonly: memory.readonly,
                read: (target) => memory.read(bind(target)),
                write: (target, content) => memory.write(bind(target), content),
              }
            : {
                kind: "key-value",
                read: (target, key) => memory.read(bind(target), key),
                write: (target, key, value) =>
                  memory.write(bind(target), key, value),
              };
        return [name, scoped] as const;
      }),
    );
  }

  /** Returns a snapshot of entries held by the memory catalog. */
  entries(): Array<readonly [string, Memory]> {
    return this.memories.snapshot();
  }
}
