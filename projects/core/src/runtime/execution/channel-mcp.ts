import { FaimulusError } from "../../errors";
import { matchesTool } from "../../permissions/evaluator";
import { createLocalCredentialedMcpToolset } from "../../toolsets/mcp/http";
import type {
  ToolsetRecord,
  ToolsetRegistryStore,
} from "../../workspace/toolsets/contracts";
import {
  personalMcpToolKinds,
  type ChannelAccountLinks,
} from "../channels/account-links";
import type { McpOAuthService } from "../toolsets/mcp/oauth";
import type { ExecutionToolsetCatalogContext } from "./service";

export type ChannelMcpCredentials = Pick<
  McpOAuthService,
  "accessToken" | "isCurrentAccessToken" | "bearerToken"
>;

/** Builds only a local tool adapter; no credential is resolved during catalog creation. */
export function channelMcpToolset(
  record: ToolsetRecord,
  registry: ToolsetRegistryStore,
  context: ExecutionToolsetCatalogContext,
  links: ChannelAccountLinks,
  credentials: ChannelMcpCredentials,
) {
  const account = context.channelAccount;
  const auth = record.provider.auth;
  if (!account || !auth) return undefined;
  const endpoint = new URL(record.provider.endpointUrl);
  const encryptedTransport =
    endpoint.protocol === "https:" ||
    (endpoint.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname));
  // Use the run's original grants: the general permission filter may deduplicate
  // a direct channel approval against an equivalent workflow-shared entry.
  // Only manifest capabilities and direct channel approvals can use personal credentials.
  const credentialPermissions = account.permissions.filter(
    ({ id }) => !id.startsWith("shared:"),
  );
  const available = [...personalMcpToolKinds]
    .filter(
      ([tool, kind]) =>
        kind === auth.type &&
        tool.startsWith(record.name + "/") &&
        credentialPermissions.some((capability) =>
          matchesTool(capability.tool, tool),
        ),
    )
    .map(([name]) => name);

  function grant(name?: string, current = record) {
    if (
      !account ||
      !encryptedTransport ||
      !current.enabled ||
      current.provider.auth?.type !== auth?.type ||
      current.provider.endpointUrl !== record.provider.endpointUrl
    )
      return undefined;
    const permissions = account.filterPermissions(credentialPermissions);
    const tools = available.filter((tool) => {
      const shortName = tool.slice(record.name.length + 1);
      return (
        (name === undefined || name === shortName) &&
        (!current.provider.allowedTools ||
          current.provider.allowedTools.includes(shortName)) &&
        permissions.some((capability) => matchesTool(capability.tool, tool))
      );
    });
    return links.permission(account.instanceId, account.binding, tools);
  }

  return createLocalCredentialedMcpToolset(
    {
      name: record.name,
      url: record.provider.endpointUrl,
      startupTimeoutMs: record.provider.startupTimeoutMs,
      requestTimeoutMs: record.provider.requestTimeoutMs,
      allowedTools: available.map((tool) => tool.slice(record.name.length + 1)),
      signal: context.signal,
    },
    async (name) => {
      const current = await registry.get(record.name);
      if (!current) throw accessUnavailable();
      const permission = grant(name, current);
      if (!permission) throw accessUnavailable();
      const { principalId } = permission;
      try {
        const token =
          auth.type === "oauth2"
            ? await credentials.accessToken(record.name, principalId)
            : credentials.bearerToken(record.name, principalId);
        if (
          token &&
          grant(name, current)?.principalId === principalId &&
          (auth.type !== "oauth2" ||
            credentials.isCurrentAccessToken(record.name, principalId, token))
        )
          return token;
      } catch {
        // Credential lookup errors can contain provider diagnostics. Keep them
        // out of workflow results and runtime logs for a delegated connection.
      }
      throw accessUnavailable();
    },
    (name) => !!grant(name),
    context.logger,
  );
}

function accessUnavailable() {
  return new FaimulusError(
    "MCP_PERSONAL_ACCESS_UNAVAILABLE",
    "This personal MCP tool is not connected or allowed for this WhatsApp link.",
    "forbidden",
  );
}
