import type { AiProviderDefinition } from "@faimulus/driver-sdk";
import { NamedRegistry } from "../workspace/registry";

/** Thrown when an AI provider type is blank. */
export class InvalidAiProviderTypeError extends Error {
  constructor(type: string) {
    super(`AI provider type must not be blank: ${JSON.stringify(type)}`);
    this.name = "InvalidAiProviderTypeError";
  }
}

/** Thrown when an AI provider type is registered more than once. */
export class DuplicateAiProviderTypeError extends Error {
  constructor(public readonly providerType: string) {
    super(`AI provider '${providerType}' is already registered`);
    this.name = "DuplicateAiProviderTypeError";
  }
}

/** Thrown when a requested AI provider is not present in the registry. */
export class MissingAiProviderError extends Error {
  constructor(public readonly providerType: string) {
    super(`Unknown AI provider '${providerType}'`);
    this.name = "MissingAiProviderError";
  }
}

/** Registers and resolves AI provider definitions. */
export class AiProviderRegistry {
  private readonly definitions = new NamedRegistry<AiProviderDefinition>({
    normalizeName: (type) => {
      if (!type.trim()) throw new InvalidAiProviderTypeError(type);
      return type;
    },
    createDuplicateError: (type) => new DuplicateAiProviderTypeError(type),
    createMissingError: (type) => new MissingAiProviderError(type),
  });

  constructor(definitions: Iterable<AiProviderDefinition> = []) {
    for (const definition of definitions) this.register(definition);
  }

  /** Registers an entry with the AI provider registry. */
  register(definition: AiProviderDefinition): this {
    this.definitions.register(definition.type, definition);
    return this;
  }

  /** Returns the requested entry from the AI provider registry. */
  get(type: string): AiProviderDefinition {
    return this.definitions.get(type);
  }

  /** Performs the values operation for the AI provider registry. */
  values(): AiProviderDefinition[] {
    return this.definitions.snapshot().map(([, definition]) => definition);
  }
}
