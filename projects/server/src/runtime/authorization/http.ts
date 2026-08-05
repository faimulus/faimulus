import { timingSafeEqual } from "node:crypto";
import type { LaunchAuthorization } from "@faimulus/core";

export interface WebhookPrincipalBinding {
  workflowId: string;
  token: string;
  grants: string[];
}

/** Extracts an upstream-authenticated user from trusted HTTP headers. */
export function trustedProxyPrincipal(
  headers: Record<string, string | string[] | undefined>,
  identityHeader?: string,
): LaunchAuthorization["principal"] | undefined {
  if (!identityHeader) return undefined;
  const value = headers[identityHeader.toLowerCase()];
  const id = Array.isArray(value) ? value[0] : value;
  return id?.trim() ? { id: id.trim(), type: "user" } : undefined;
}

/** Resolves a webhook principal from an HTTP bearer credential. */
export function webhookPrincipal(
  authorizationHeader: string | undefined,
  workflowId: string,
  bindings: readonly WebhookPrincipalBinding[],
): WebhookPrincipalBinding | undefined {
  if (!authorizationHeader?.startsWith("Bearer ")) return undefined;
  const supplied = Buffer.from(authorizationHeader.slice(7));
  return bindings.find((binding) => {
    if (binding.workflowId !== workflowId) return false;
    const wanted = Buffer.from(binding.token);
    return (
      supplied.length === wanted.length && timingSafeEqual(supplied, wanted)
    );
  });
}
