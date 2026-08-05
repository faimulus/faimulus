import { timingSafeEqual } from "node:crypto";
import type {
  ChannelIntegration,
  ChannelIntegrationRegistry,
} from "@faimulus/core";

/** Authenticates a channel integration from an HTTP bearer header. */
export function authenticateChannelIntegration(
  registry: ChannelIntegrationRegistry,
  id: string,
  authorization?: string,
): ChannelIntegration | undefined {
  const integration = registry.get(id);
  const token = authorization?.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length)
    : undefined;
  if (!integration || !token || !secretEquals(token, integration.secret))
    return undefined;
  return integration;
}

function secretEquals(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left);
  const rightBytes = Buffer.from(right);
  return (
    leftBytes.byteLength === rightBytes.byteLength &&
    timingSafeEqual(leftBytes, rightBytes)
  );
}
