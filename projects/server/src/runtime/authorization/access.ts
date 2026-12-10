import { timingSafeEqual } from "node:crypto";
import {
  FaimulusError,
  requirePrincipal,
  resourceOwner,
  type AuthorizationStore,
  type ChannelIntegrationRegistry,
  type ResourcePrincipal,
} from "@faimulus/core";
import { trustedProxyPrincipal } from "./http";
import {
  authenticateChannelIntegration,
  channelIntegrationPrincipal,
} from "../channels/authentication";

export type IdentityHeaders = Record<string, string | string[] | undefined>;

export class ResourceAccess {
  constructor(
    readonly enabled: boolean,
    private readonly identityHeader: string | undefined,
    private readonly authorization: AuthorizationStore,
    private readonly adminKey?: string,
    private readonly channels?: ChannelIntegrationRegistry,
  ) {}

  principal(headers: IdentityHeaders): ResourcePrincipal | undefined {
    if (!this.enabled)
      return trustedProxyPrincipal(headers, this.identityHeader);
    const token = bearer(headers);
    const key = token && this.authorization.authenticateApiKey(token);
    const identity = headers[this.identityHeader!.toLowerCase()];
    if (identity !== undefined) {
      return requirePrincipal(
        key &&
          key.principalId === "application" &&
          typeof identity === "string" &&
          !identity.includes(",")
          ? trustedProxyPrincipal(headers, this.identityHeader)
          : undefined,
      );
    }
    const channelId = headers["x-faimulus-channel-id"];
    if (channelId !== undefined)
      return requirePrincipal(
        !key &&
          typeof channelId === "string" &&
          this.channels &&
          authenticateChannelIntegration(
            this.channels,
            channelId,
            token ? `Bearer ${token}` : undefined,
          )
          ? channelIntegrationPrincipal(channelId)
          : undefined,
      );
    return requirePrincipal(
      key && key.principalId !== "application"
        ? { id: key.principalId, type: "service" }
        : undefined,
    );
  }

  viewer(headers: IdentityHeaders): string | undefined {
    return this.enabled
      ? resourceOwner(requirePrincipal(this.principal(headers)))
      : undefined;
  }

  grantsKey(principal: ResourcePrincipal): string {
    return this.enabled ? resourceOwner(principal) : principal.id;
  }

  requireAdmin(headers: IdentityHeaders, scopedKey?: string): void {
    if (!this.enabled) return;
    const token = bearer(headers);
    const supplied = Buffer.from(token ?? "");
    for (const key of [this.adminKey, scopedKey]) {
      if (!key) continue;
      const expected = Buffer.from(key);
      if (
        supplied.length === expected.length &&
        timingSafeEqual(expected, supplied)
      )
        return;
    }
    throw new FaimulusError(
      "ISOLATION_ADMIN_REQUIRED",
      "A separate isolation administrator credential is required.",
      "forbidden",
    );
  }
}

function bearer(headers: IdentityHeaders): string | undefined {
  const value = headers.authorization;
  return typeof value === "string" && value.startsWith("Bearer ")
    ? value.slice(7)
    : undefined;
}
