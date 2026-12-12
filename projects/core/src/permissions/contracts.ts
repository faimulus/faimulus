/** Final action selected by the permission evaluator. */
export type PermissionAction = "allow" | "ask" | "deny";

/** Non-authoritative behavioral hints reported by a tool provider. */
export interface ToolRiskHints {
  readOnly?: boolean;
  destructive?: boolean;
  idempotent?: boolean;
  openWorld?: boolean;
}

/** Host-owned policy for one fully qualified tool name. */
export interface ToolPolicy {
  tool: string;
  action: PermissionAction;
  risk?: ToolRiskHints;
}

/** Capability declared by a workflow manifest. */
export interface WorkflowCapability {
  id: string;
  tool: string;
  arguments?: unknown;
  consent?: "inherit" | "always-ask";
  required?: boolean;
  delegations?: Array<{ workflow: string; capabilities: string[] }>;
}

/** A capability grant issued by the trusted host, never by workflow input. */
export interface CapabilityGrant {
  capabilityId: string;
  tool: string;
  arguments?: unknown;
}

/** Type describing workflow trigger. */
export type WorkflowTrigger =
  "manual" | "webhook" | "schedule" | "channel" | "workflow" | "internal";

/** Immutable identity and consent snapshot attached to one workflow run. */
export interface LaunchAuthorization {
  trigger: WorkflowTrigger;
  principal?: { id: string; type: "user" | "service" | "channel" };
  grants: CapabilityGrant[];
  parentRunId?: string;
  /** Scheduled executions cannot override the verified entitlement with host defaults or approval. */
  requireGrants?: boolean;
  /** Exact consent rules present at a local channel launch; current rules must still match. */
  localChannelConsent?: readonly string[];
  issuedAt: string;
}

/** Type describing permission reason. */
export type PermissionReason =
  | "TOOL_NOT_DECLARED"
  | "TOOL_DENIED"
  | "WORKFLOW_REQUIRES_CONSENT"
  | "HOST_REQUIRES_CONSENT"
  | "GRANT_SCOPE_MISMATCH"
  | "GRANT_REQUIRED"
  | "GRANT_MATCHED"
  | "CHANNEL_CONSENT_ALLOWED"
  | "POLICY_ALLOWED";

/** Auditable result of evaluating all permission layers for one call. */
export interface PermissionDecision {
  action: PermissionAction;
  reason: PermissionReason;
  tool: string;
  capabilityId?: string;
  matchedGrant?: CapabilityGrant;
  hostAction: PermissionAction;
  workflowAction?: "allow" | "ask";
}
