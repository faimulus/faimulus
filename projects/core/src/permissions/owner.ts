import { FaimulusError } from "../errors";
import type { LaunchAuthorization } from "./contracts";

export type ResourcePrincipal = NonNullable<LaunchAuthorization["principal"]>;

/** Encodes the identity namespace as well as the stable identifier. */
export function resourceOwner(principal: ResourcePrincipal): string {
  return JSON.stringify([principal.type, principal.id]);
}

export function requirePrincipal(
  principal: ResourcePrincipal | undefined,
): ResourcePrincipal {
  if (!principal?.id.trim())
    throw new FaimulusError(
      "PRINCIPAL_REQUIRED",
      "A trusted identity or service credential is required.",
      "unauthenticated",
    );
  return principal;
}

/** An undefined viewer is only used when isolation is disabled. */
export function ownsResource<T extends { owner?: string }>(
  viewer: string | undefined,
  record: T | undefined,
): record is T {
  return !!record && (viewer === undefined || record.owner === viewer);
}
