import { FaimulusError } from "../../errors";
import { matchesTool } from "../../permissions/evaluator";
import { createLocalCredentialedMcpToolset } from "../../toolsets/mcp/http";
import type {
  ToolsetRecord,
  ToolsetRegistryStore,
} from "../../workspace/toolsets/contracts";
import {
  isPersonalMcpTool,
  personalMcpToolKinds,
  type ChannelAccountLinks,
} from "../channels/account-links";
import type { PermissionDecision } from "../../permissions/contracts";
import type { RuntimeLogger } from "../logging";
import type { McpOAuthService } from "../toolsets/mcp/oauth";
import type { ExecutionToolsetCatalogContext } from "./service";

export type ChannelMcpCredentials = Pick<
  McpOAuthService,
  "accessToken" | "isCurrentAccessToken" | "bearerToken"
>;

export function channelMcpDecisionLog(
  logger: RuntimeLogger,
  runId: string,
  instanceId: string,
) {
  const logged = new Set<string>();
  return (fields: {
    tool?: string;
    toolset?: string;
    result: string;
    reason: string;
  }) => {
    const key = JSON.stringify(fields);
    if (logged.has(key)) return;
    logged.add(key);
    logger.debug(
      { runId, instanceId, ...fields },
      "WhatsApp personal MCP decision",
    );
  };
}

export function logChannelMcpWorkflowDecision(
  log: ReturnType<typeof channelMcpDecisionLog> | undefined,
  { action, reason, tool }: PermissionDecision,
) {
  if (action !== "allow" && isPersonalMcpTool(tool))
    log?.({
      tool,
      result: action === "ask" ? "consent_required" : "denied",
      reason,
    });
}

export function logUnavailableChannelMcpToolsets(
  context: ExecutionToolsetCatalogContext,
  records: readonly ToolsetRecord[],
  credentialsAvailable: boolean,
) {
  const account = context.channelAccount;
  if (!account) return;
  const byName = new Map(records.map((record) => [record.name, record]));
  for (const [tool, kind] of personalMcpToolKinds) {
    if (
      !context.permissions?.some((capability) =>
        matchesTool(capability.tool, tool),
      )
    )
      continue;
    const toolset = tool.slice(0, tool.indexOf("/"));
    const record = byName.get(toolset);
    if (
      !account.permissions.some(
        (capability) =>
          !capability.id.startsWith("shared:") &&
          matchesTool(capability.tool, tool),
      )
    )
      account.log({
        tool,
        result: "denied",
        reason: "channel_permission_missing",
      });
    else if (!record?.enabled)
      account.log({
        toolset,
        result: "unavailable",
        reason: "toolset_unavailable",
      });
    else if (record.provider.auth?.type !== kind)
      account.log({ tool, result: "denied", reason: "toolset_not_allowed" });
    else if (!credentialsAvailable)
      account.log({
        toolset,
        result: "unavailable",
        reason: "credentials_unavailable",
      });
  }
}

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
  const report = (result: string, reason: string, name?: string) => {
    const tool = record.name + "/" + name;
    account.log({
      ...(isPersonalMcpTool(tool) ? { tool } : { toolset: record.name }),
      result,
      reason,
    });
  };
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

  const grant = (name?: string, current = record) => {
    if (
      !encryptedTransport ||
      !current.enabled ||
      current.provider.auth?.type !== auth?.type ||
      current.provider.endpointUrl !== record.provider.endpointUrl
    ) {
      if (!current.enabled) report("unavailable", "toolset_unavailable", name);
      else report("denied", "toolset_not_allowed", name);
      return undefined;
    }
    const permissions = account.filterPermissions(credentialPermissions);
    const tools = available.filter((tool) => {
      const shortName = tool.slice(record.name.length + 1);
      if (name !== undefined && name !== shortName) return false;
      if (
        current.provider.allowedTools &&
        !current.provider.allowedTools.includes(shortName)
      ) {
        report("denied", "toolset_not_allowed", shortName);
        return false;
      }
      return permissions.some((capability) =>
        matchesTool(capability.tool, tool),
      );
    });
    return links.permission(
      account.instanceId,
      account.binding,
      tools,
      (tool, reason) => account.log({ tool, result: "denied", reason }),
    );
  };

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
      if (!current) {
        report("unavailable", "toolset_unavailable", name);
        throw accessUnavailable();
      }
      const permission = grant(name, current);
      if (!permission) throw accessUnavailable();
      const { principalId } = permission;
      let token: string | undefined;
      try {
        token =
          auth.type === "oauth2"
            ? await credentials.accessToken(record.name, principalId)
            : credentials.bearerToken(record.name, principalId);
      } catch {
        // Credential lookup errors can contain provider diagnostics. Keep them
        // out of workflow results and runtime logs for a delegated connection.
      }
      if (!token) {
        report("unavailable", "credentials_unavailable", name);
        throw accessUnavailable();
      }
      let verified: ReturnType<typeof grant>;
      try {
        verified = grant(name, current);
      } catch {
        report("unavailable", "authorization_check_failed", name);
        throw accessUnavailable();
      }
      if (!verified) throw accessUnavailable();
      if (verified.principalId !== principalId) {
        report("denied", "link_changed", name);
        throw accessUnavailable();
      }
      if (auth.type === "oauth2") {
        let currentToken = false;
        try {
          currentToken = credentials.isCurrentAccessToken(
            record.name,
            principalId,
            token,
          );
        } catch {
          // Do not expose credential service errors.
        }
        if (!currentToken) {
          report("unavailable", "credentials_unavailable", name);
          throw accessUnavailable();
        }
      }
      report("allowed", "credentials_authorized", name);
      return token;
    },
    (name) => !!grant(name),
    context.logger,
    (code, name) => {
      switch (code) {
        case "MCP_TRANSPORT_ERROR":
        case "MCP_REQUEST_TIMEOUT":
        case "MCP_SERVICE_UNAVAILABLE":
          report("unavailable", "toolset_unavailable", name);
          break;
        case "MCP_AUTHENTICATION_FAILED":
          report("denied", "provider_authentication_rejected", name);
          break;
        case "MCP_TOOL_NOT_FOUND":
          report("unavailable", "tool_unavailable", name);
          break;
      }
    },
  );
}

function accessUnavailable() {
  return new FaimulusError(
    "MCP_PERSONAL_ACCESS_UNAVAILABLE",
    "This personal MCP tool is not connected or allowed for this WhatsApp link.",
    "forbidden",
  );
}
