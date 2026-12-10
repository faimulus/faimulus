import { randomUUID } from "node:crypto";
import {
  FaimulusError,
  launchAuthorization,
  type LaunchAuthorization,
  type WorkflowCapability,
  type ResourcePrincipal,
  resourceOwner,
} from "@faimulus/core";

interface PendingToken {
  workflowId: string;
  principal: ResourcePrincipal;
  authorization: LaunchAuthorization;
  expiresAt: number;
}

/** Process-local, opaque, single-use manual-launch consent tokens. */
export class LaunchAuthorizationTokens {
  private readonly values = new Map<string, PendingToken>();

  /** Performs the issue operation for the launch authorization tokens. */
  issue(values: {
    workflowId: string;
    principal: ResourcePrincipal;
    capabilities: readonly WorkflowCapability[];
    capabilityIds: readonly string[];
  }): { token: string; expiresAt: string } {
    const known = new Set(values.capabilities.map(({ id }) => id));
    if (values.capabilityIds.some((id) => !known.has(id)))
      throw new FaimulusError(
        "CAPABILITY_UNKNOWN",
        "Unknown workflow capability.",
        "invalid-input",
      );
    const token = randomUUID();
    const expiresAt = Date.now() + 5 * 60_000;
    this.values.set(token, {
      workflowId: values.workflowId,
      principal: values.principal,
      authorization: launchAuthorization({
        trigger: "manual",
        principal: values.principal,
        capabilities: values.capabilities,
        grantIds: values.capabilityIds,
      }),
      expiresAt,
    });
    return { token, expiresAt: new Date(expiresAt).toISOString() };
  }

  /** Consumes the next available item. */
  consume(
    token: string,
    workflowId: string,
    principal: ResourcePrincipal,
  ): LaunchAuthorization | undefined {
    const pending = this.values.get(token);
    if (!pending) return undefined;
    if (pending.expiresAt < Date.now()) {
      this.values.delete(token);
      return undefined;
    }
    if (
      pending.workflowId !== workflowId ||
      resourceOwner(pending.principal) !== resourceOwner(principal)
    )
      return undefined;
    this.values.delete(token);
    return pending.authorization;
  }
}
