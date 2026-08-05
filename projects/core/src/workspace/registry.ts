type RegistryErrorFactory = (name: string) => Error;

export interface NamedRegistryOptions {
  normalizeName?: (name: string) => string;
  createDuplicateError?: RegistryErrorFactory;
  createMissingError?: RegistryErrorFactory;
}

/**
 * Internal helper for named object registration.
 * Catalog wrappers provide validation and domain-specific error types.
 */
export class NamedRegistry<T> {
  private readonly values = new Map<string, T>();

  constructor(
    private readonly options: NamedRegistryOptions = {},
    entries: Iterable<readonly [string, T]> = [],
  ) {
    for (const [name, value] of entries) this.register(name, value);
  }

  register(name: string, value: T): string {
    const normalized = this.normalize(name);
    if (this.values.has(normalized)) {
      throw (
        this.options.createDuplicateError?.(normalized) ??
        new Error(`Entry '${normalized}' is already registered`)
      );
    }
    this.values.set(normalized, value);
    return normalized;
  }

  has(name: string): boolean {
    return this.values.has(this.normalize(name));
  }

  get(name: string): T {
    const normalized = this.normalize(name);
    const value = this.values.get(normalized);
    if (value === undefined) {
      throw (
        this.options.createMissingError?.(normalized) ??
        new Error(`Entry '${normalized}' is not configured`)
      );
    }
    return value;
  }

  getOrUndefined(name: string): T | undefined {
    return this.values.get(this.normalize(name));
  }

  entries(): IterableIterator<readonly [string, T]> {
    return this.values.entries();
  }

  snapshot(): Array<readonly [string, T]> {
    return [...this.values.entries()];
  }

  private normalize(name: string): string {
    return this.options.normalizeName ? this.options.normalizeName(name) : name;
  }
}
