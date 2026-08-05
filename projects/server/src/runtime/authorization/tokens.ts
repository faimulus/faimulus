import { randomUUID } from "node:crypto";
import {
  FaimulusError,
  launchAuthorization,
  type LaunchAuthorization,
  type WorkflowCapability,
} from "@faimulus/core";

interface PendingToken {
  workflowId: string;
  principalId: string;
  authorization: LaunchAuthorization;
  expiresAt: number;
}

/** Process-local, opaque, single-use manual-launch consent tokens. */
export class LaunchAuthorizationTokens {
  private readonly values = new Map<string, PendingToken>();

  /** Performs the issue operation for the launch authorization tokens. */
  issue(values: {
    workflowId: string;
    principalId: string;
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
      principalId: values.principalId,
      authorization: launchAuthorization({
        trigger: "manual",
        principal: { id: values.principalId, type: "user" },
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
    principalId: string,
  ): LaunchAuthorization | undefined {
    const pending = this.values.get(token);
    this.values.delete(token);
    if (
      !pending ||
      pending.expiresAt < Date.now() ||
      pending.workflowId !== workflowId ||
      pending.principalId !== principalId
    )
      return undefined;
    return pending.authorization;
  }
}
