import Ajv, { type AnySchema } from "ajv";
import type {
  LaunchAuthorization,
  PermissionDecision,
  ToolPolicy,
  WorkflowCapability,
} from "./contracts";
import { FaimulusError } from "../errors";

function matches(schema: unknown, value: unknown): boolean {
  if (schema === undefined) return true;
  try {
    return (
      new Ajv({ strict: false, allErrors: true }).validate(
        schema as AnySchema,
        value,
      ) === true
    );
  } catch (error) {
    throw new FaimulusError(
      "PERMISSION_SCHEMA_INVALID",
      "A workflow permission schema is invalid.",
      "configuration",
      { cause: error },
    );
  }
}

export function matchesTool(
  capabilityTool: string,
  requestedTool: string,
): boolean {
  if (capabilityTool === requestedTool) return true;
  const slash = capabilityTool.indexOf("/");
  return (
    slash > 0 &&
    capabilityTool.slice(slash + 1) === "*" &&
    requestedTool.startsWith(capabilityTool.slice(0, slash + 1)) &&
    requestedTool.length > slash + 1
  );
}

/**
 * Evaluates whether a workflow tool call should be allowed, denied, or require
 * interactive consent.
 *
 * Decision order:
 * 1. The tool must be declared by the workflow and argument constraints must
 *    match the capability schema. If not, the call is denied.
 * 2. Host policy is authoritative for hard-deny. If the host says "deny", the
 *    call is denied even when the workflow declared the tool.
 * 3. If neither side requires consent and the launch does not require grants,
 *    the call is allowed. A current local channel rule may satisfy host "ask",
 *    but not manifest "always-ask" or mandatory launch grants.
 * 4. Otherwise, launch authorization grants are checked for the matching
 *    capability/tool pair, then narrowed by optional argument schema.
 * 5. A matching grant allows the call. When launch grants are mandatory,
 *    a missing or out-of-scope grant is a denial rather than a consent prompt.
 *
 * Notes:
 * - Missing host policy is deliberately treated as "ask".
 * - Provider metadata can suggest policy, but can never grant authority.
 */
export function evaluateToolPermission(values: {
  tool: string;
  arguments: Record<string, unknown>;
  capabilities: readonly WorkflowCapability[];
  hostPolicy?: ToolPolicy;
  authorization?: LaunchAuthorization;
  channelAllows?: (tool: string, capability: WorkflowCapability) => boolean;
}): PermissionDecision {
  const hostAction = values.hostPolicy?.action ?? "ask";
  const capability = values.capabilities.find(
    (item) =>
      matchesTool(item.tool, values.tool) &&
      matches(item.arguments, values.arguments),
  );
  if (!capability)
    return {
      action: "deny",
      reason: "TOOL_NOT_DECLARED",
      tool: values.tool,
      hostAction,
    };
  if (hostAction === "deny")
    return {
      action: "deny",
      reason: "TOOL_DENIED",
      tool: values.tool,
      capabilityId: capability.id,
      hostAction,
      workflowAction: capability.consent === "always-ask" ? "ask" : "allow",
    };
  const workflowAsks = capability.consent === "always-ask";
  const hostAsks = hostAction === "ask";
  if (!values.authorization?.requireGrants && !workflowAsks && !hostAsks)
    return {
      action: "allow",
      reason: "POLICY_ALLOWED",
      tool: values.tool,
      capabilityId: capability.id,
      hostAction,
      workflowAction: "allow",
    };
  if (
    values.authorization?.trigger === "channel" &&
    !values.authorization.requireGrants &&
    !workflowAsks &&
    values.channelAllows?.(values.tool, capability) &&
    !values.capabilities.some(
      (item) =>
        item.consent === "always-ask" &&
        matchesTool(item.tool, values.tool) &&
        matches(item.arguments, values.arguments),
    )
  )
    return {
      action: "allow",
      reason: "CHANNEL_CONSENT_ALLOWED",
      tool: values.tool,
      capabilityId: capability.id,
      hostAction,
      workflowAction: "allow",
    };
  const candidates =
    values.authorization?.grants.filter(
      (grant) =>
        grant.capabilityId === capability.id &&
        matchesTool(grant.tool, values.tool),
    ) ?? [];
  const matchedGrant = candidates.find((grant) =>
    matches(grant.arguments, values.arguments),
  );
  if (matchedGrant)
    return {
      action: "allow",
      reason: "GRANT_MATCHED",
      tool: values.tool,
      capabilityId: capability.id,
      matchedGrant,
      hostAction,
      workflowAction: workflowAsks ? "ask" : "allow",
    };
  return {
    action: values.authorization?.requireGrants ? "deny" : "ask",
    reason:
      candidates.length > 0
        ? "GRANT_SCOPE_MISMATCH"
        : values.authorization?.requireGrants
          ? "GRANT_REQUIRED"
          : workflowAsks
            ? "WORKFLOW_REQUIRES_CONSENT"
            : "HOST_REQUIRES_CONSENT",
    tool: values.tool,
    capabilityId: capability.id,
    hostAction,
    workflowAction: workflowAsks ? "ask" : "allow",
  };
}

/** Returns only tools which a workflow declared and the host did not deny. */
export function visibleWorkflowCapabilities(values: {
  capabilities: readonly WorkflowCapability[];
  policies?: ReadonlyMap<string, ToolPolicy>;
}): WorkflowCapability[] {
  return values.capabilities.filter(({ tool }) => {
    if (values.policies?.get(tool)?.action === "deny") return false;
    const slash = tool.indexOf("/");
    if (slash < 0 || tool.slice(slash + 1) !== "*") return true;
    return values.policies?.get(tool)?.action !== "deny";
  });
}
