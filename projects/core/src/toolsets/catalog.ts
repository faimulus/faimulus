import type { Toolset } from "./contracts";
import { NamedRegistry } from "../workspace/registry";
import { FaimulusError } from "../errors";

export type {
  ToolCallRequest,
  ToolDefinition,
  Toolset,
  ToolsetBinding,
} from "./contracts";

/** Signals that a tool invocation suspended pending an external interaction. */
export class ToolsetSuspensionError extends Error {
  constructor(
    public readonly envelope: import("../workflow/contracts").NodeExecutionEnvelope,
  ) {
    super("Toolset invocation suspended");
    this.name = "ToolsetSuspensionError";
  }
}

/** Wraps a tool invocation failure with its stable tool and cause details. */
export class ToolsetInvocationError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "ToolsetInvocationError";
  }
}

/** Thrown when a toolset name does not satisfy catalog naming rules. */
export class InvalidToolsetNameError extends Error {
  constructor(name: string) {
    super(
      `Toolset name must be a non-empty slash-free string: ${JSON.stringify(name)}`,
    );
    this.name = "InvalidToolsetNameError";
  }
}

/** Thrown when a toolset name is registered more than once. */
export class DuplicateToolsetNameError extends Error {
  constructor(public readonly toolsetName: string) {
    super(`Toolset '${toolsetName}' is already registered`);
    this.name = "DuplicateToolsetNameError";
  }
}

/** Thrown when a requested toolset is not present in the catalog. */
export class MissingToolsetError extends FaimulusError {
  constructor(public readonly toolsetName: string) {
    super(
      "TOOLSET_NOT_CONFIGURED",
      `No toolset is registered with name '${toolsetName}'`,
      "configuration",
    );
    this.name = "MissingToolsetError";
  }
}

/** Registers and resolves toolset definitions. */
export class ToolsetCatalog {
  private readonly toolsets = new NamedRegistry<Toolset>({
    normalizeName: (name) => {
      if (name.trim().length === 0 || name.includes("/"))
        throw new InvalidToolsetNameError(name);
      return name;
    },
    createDuplicateError: (name) => new DuplicateToolsetNameError(name),
    createMissingError: (name) => new MissingToolsetError(name),
  });

  constructor(entries: Iterable<readonly [string, Toolset]> = []) {
    for (const [name, toolset] of entries) this.register(name, toolset);
  }

  /** Registers an entry with the toolset catalog. */
  register(name: string, toolset: Toolset): this {
    this.toolsets.register(name, toolset);
    return this;
  }

  /** Returns whether the toolset catalog contains a matching entry. */
  has(name: string): boolean {
    return this.toolsets.has(name);
  }

  /** Returns the requested entry from the toolset catalog. */
  get(name: string): Toolset {
    return this.toolsets.get(name);
  }

  /** Returns a snapshot of entries held by the toolset catalog. */
  entries(): IterableIterator<readonly [string, Toolset]> {
    return this.toolsets.entries();
  }
}
