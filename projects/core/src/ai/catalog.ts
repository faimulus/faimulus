import type { AiModel } from "./contracts";
import { AI_MODEL_ROLES } from "./contracts";
import { NamedRegistry } from "../workspace/registry";
import { FaimulusError } from "../errors";

/** Pattern enforced for custom and built-in AI model role names. */
export const AI_MODEL_ROLE_PATTERN = /^[a-z][a-z0-9_-]{0,62}$/;

/** Trims and validates an AI model role before it is used as a catalog key. */
export function normalizeAiModelRole(role: string): string {
  const normalized = role.trim();
  if (!AI_MODEL_ROLE_PATTERN.test(normalized))
    throw new InvalidAiModelRoleError(role);
  return normalized;
}

/** Thrown when an AI model role does not satisfy catalog naming rules. */
export class InvalidAiModelRoleError extends Error {
  constructor(role: string) {
    super(`AI model role must be a non-empty string: ${JSON.stringify(role)}`);
    this.name = "InvalidAiModelRoleError";
  }
}

/** Thrown when a model is registered for an occupied role. */
export class DuplicateAiModelRoleError extends Error {
  constructor(public readonly role: string) {
    super(`AI model role '${role}' is already registered`);
    this.name = "DuplicateAiModelRoleError";
  }
}

/** Thrown when neither the requested role nor the general fallback is registered. */
export class MissingAiModelError extends FaimulusError {
  constructor(public readonly role: string) {
    super(
      "AI_MODEL_NOT_CONFIGURED",
      `No AI model is registered for role '${role}'`,
      "configuration",
    );
    this.name = "MissingAiModelError";
  }
}

/** Registers and resolves AI model definitions. */
export class AiModelCatalog {
  private readonly models = new NamedRegistry<AiModel>({
    normalizeName: normalizeAiModelRole,
    createDuplicateError: (role) => new DuplicateAiModelRoleError(role),
    createMissingError: (role) => new MissingAiModelError(role),
  });

  constructor(entries: Iterable<readonly [string, AiModel]> = []) {
    for (const [role, model] of entries) this.register(role, model);
  }

  /** Registers an entry with the AI model catalog. */
  register(role: string, model: AiModel): this {
    this.models.register(role, model);
    return this;
  }

  /** Returns a snapshot of entries held by the AI model catalog. */
  entries(): Array<readonly [string, AiModel]> {
    return this.models.snapshot();
  }

  /** Returns whether the AI model catalog contains a matching entry. */
  has(role: string): boolean {
    const normalized = normalizeAiModelRole(role);
    return (
      this.models.has(normalized) || this.models.has(AI_MODEL_ROLES.GENERAL)
    );
  }

  /** Returns the requested entry from the AI model catalog. */
  get(role: string): AiModel {
    const normalized = normalizeAiModelRole(role);
    const model =
      this.models.getOrUndefined(normalized) ??
      this.models.getOrUndefined(AI_MODEL_ROLES.GENERAL);
    if (!model) throw new MissingAiModelError(normalized);
    return model;
  }
}
