import type { MemoryDriverDefinition } from "./contracts";

/** Registers and resolves memory driver definitions. */
export class MemoryDriverRegistry {
  private readonly definitions = new Map<string, MemoryDriverDefinition>();

  constructor(definitions: Iterable<MemoryDriverDefinition> = []) {
    for (const definition of definitions) this.register(definition);
  }

  /** Registers an entry with the memory driver registry. */
  register(definition: MemoryDriverDefinition): this {
    if (!definition.type.trim())
      throw new Error("Memory driver type must not be blank");
    if (this.definitions.has(definition.type))
      throw new Error(
        `Memory driver '${definition.type}' is already registered`,
      );
    this.definitions.set(definition.type, definition);
    return this;
  }

  /** Returns the requested entry from the memory driver registry. */
  get(type: string): MemoryDriverDefinition {
    const definition = this.definitions.get(type);
    if (!definition) throw new Error(`Unknown memory driver '${type}'`);
    return definition;
  }

  /** Performs the values operation for the memory driver registry. */
  values(): MemoryDriverDefinition[] {
    return [...this.definitions.values()];
  }
}
