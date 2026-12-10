import { describe, expect, it } from "vitest";
import {
  evaluateToolPermission,
  visibleWorkflowCapabilities,
} from "../src/permissions/evaluator";
import {
  FaimulusError,
  resolveRunPermissions,
  type LaunchAuthorization,
  type WorkflowCapability,
} from "../src";

const capability: WorkflowCapability = {
  id: "account-read",
  tool: "accounting/read",
  arguments: {
    type: "object",
    additionalProperties: false,
    required: ["account"],
    properties: { account: { const: "sales" } },
  },
};

function authorization(argumentsSchema?: unknown): LaunchAuthorization {
  return {
    trigger: "webhook",
    principal: { id: "documents", type: "service" },
    issuedAt: "2026-07-19T00:00:00.000Z",
    grants: [
      {
        capabilityId: capability.id,
        tool: capability.tool,
        arguments: argumentsSchema,
      },
    ],
  };
}

describe("run permission selection", () => {
  const required = { id: "required", tool: "test/required", required: true };
  const optional = {
    ...capability,
    required: false,
    consent: "always-ask" as const,
  };
  const other = { id: "other", tool: "test/other", required: false };
  const legacy = { id: "legacy", tool: "test/legacy" };
  const manifest = [optional, other, legacy, required];

  it("keeps legacy defaults and selects only explicitly optional capabilities by ID", () => {
    expect(resolveRunPermissions(manifest)).toEqual(manifest);
    expect(resolveRunPermissions(manifest, [])).toEqual([legacy, required]);
    expect(resolveRunPermissions(manifest, ["required", optional.id])).toEqual([
      optional,
      legacy,
      required,
    ]);
    expect(() => resolveRunPermissions(manifest, [optional.tool])).toThrowError(
      expect.objectContaining({ code: "INVALID_PERMISSION_SELECTION" }),
    );
  });

  it("does not broaden scopes, bypass consent, or let an old grant restore an omitted permission", () => {
    const capabilities = resolveRunPermissions([optional], [optional.id]);
    const call = {
      tool: optional.tool,
      arguments: { account: "sales" },
      capabilities,
    };
    expect(
      evaluateToolPermission({
        ...call,
        hostPolicy: { tool: optional.tool, action: "allow" },
      }),
    ).toMatchObject({ action: "ask", reason: "WORKFLOW_REQUIRES_CONSENT" });
    expect(
      evaluateToolPermission({ ...call, arguments: { account: "payroll" } }),
    ).toMatchObject({ reason: "TOOL_NOT_DECLARED" });
    expect(
      evaluateToolPermission({
        ...call,
        hostPolicy: { tool: optional.tool, action: "deny" },
        authorization: authorization(),
      }),
    ).toMatchObject({ reason: "TOOL_DENIED" });
    expect(
      evaluateToolPermission({
        ...call,
        capabilities: resolveRunPermissions([optional], []),
        authorization: authorization(),
      }),
    ).toMatchObject({ reason: "TOOL_NOT_DECLARED" });
  });
});

describe("tool permission evaluation", () => {
  it("denies undeclared tools and host-denied tools", () => {
    expect(
      evaluateToolPermission({
        tool: "accounting/write",
        arguments: {},
        capabilities: [capability],
      }),
    ).toMatchObject({ action: "deny", reason: "TOOL_NOT_DECLARED" });
    expect(
      evaluateToolPermission({
        tool: capability.tool,
        arguments: { account: "sales" },
        capabilities: [capability],
        hostPolicy: { tool: capability.tool, action: "deny" },
        authorization: authorization(),
      }),
    ).toMatchObject({ action: "deny", reason: "TOOL_DENIED" });
  });

  it("defaults unclassified tools to ask and accepts a scoped grant", () => {
    expect(
      evaluateToolPermission({
        tool: capability.tool,
        arguments: { account: "sales" },
        capabilities: [capability],
      }),
    ).toMatchObject({ action: "ask", reason: "HOST_REQUIRES_CONSENT" });
    expect(
      evaluateToolPermission({
        tool: capability.tool,
        arguments: { account: "sales" },
        capabilities: [capability],
        authorization: authorization({
          type: "object",
          properties: { account: { const: "sales" } },
        }),
      }),
    ).toMatchObject({ action: "allow", reason: "GRANT_MATCHED" });
  });

  it("does not let a grant escape its argument scope", () => {
    expect(
      evaluateToolPermission({
        tool: capability.tool,
        arguments: { account: "sales" },
        capabilities: [capability],
        authorization: authorization({
          type: "object",
          properties: { account: { const: "payroll" } },
        }),
      }),
    ).toMatchObject({ action: "ask", reason: "GRANT_SCOPE_MISMATCH" });
  });

  it("does not bypass current schedule grants via host allow or interactive consent", () => {
    const call = {
      tool: capability.tool,
      arguments: { account: "sales" },
      capabilities: [capability],
      hostPolicy: { tool: capability.tool, action: "allow" as const },
    };
    const scheduled = {
      ...authorization(),
      trigger: "schedule" as const,
      requireGrants: true,
    };
    expect(
      evaluateToolPermission({ ...call, authorization: scheduled }).action,
    ).toBe("allow");
    expect(
      evaluateToolPermission({
        ...call,
        authorization: { ...scheduled, grants: [] },
      }),
    ).toMatchObject({ action: "deny", reason: "GRANT_REQUIRED" });
    expect(
      evaluateToolPermission({
        ...call,
        authorization: {
          ...scheduled,
          grants: authorization({
            properties: { account: { const: "payroll" } },
          }).grants,
        },
      }),
    ).toMatchObject({ action: "deny", reason: "GRANT_SCOPE_MISMATCH" });
  });

  it("allows a trailing namespace wildcard to expose only tools from that toolset", () => {
    const wildcard: WorkflowCapability = {
      id: "zapier-actions",
      tool: "zapier_gmail/*",
    };
    const grant: LaunchAuthorization = {
      trigger: "webhook",
      principal: { id: "user-1", type: "user" },
      issuedAt: "2026-07-19T00:00:00.000Z",
      grants: [{ capabilityId: wildcard.id, tool: wildcard.tool }],
    };
    expect(
      evaluateToolPermission({
        tool: "zapier_gmail/find_email",
        arguments: { query: "from:example.com" },
        capabilities: [wildcard],
        hostPolicy: { tool: "zapier_gmail/find_email", action: "allow" },
        authorization: grant,
      }),
    ).toMatchObject({ action: "allow", capabilityId: "zapier-actions" });
    expect(
      evaluateToolPermission({
        tool: "google_gmail/find_email",
        arguments: {},
        capabilities: [wildcard],
        hostPolicy: { tool: "google_gmail/find_email", action: "allow" },
        authorization: grant,
      }),
    ).toMatchObject({ action: "deny", reason: "TOOL_NOT_DECLARED" });
    expect(
      evaluateToolPermission({
        tool: "zapier_gmail/",
        arguments: {},
        capabilities: [wildcard],
        hostPolicy: { tool: "zapier_gmail/", action: "allow" },
        authorization: grant,
      }),
    ).toMatchObject({ action: "deny", reason: "TOOL_NOT_DECLARED" });
  });

  it("lets the workflow tighten an allow policy", () => {
    expect(
      evaluateToolPermission({
        tool: capability.tool,
        arguments: { account: "sales" },
        capabilities: [{ ...capability, consent: "always-ask" }],
        hostPolicy: { tool: capability.tool, action: "allow" },
      }),
    ).toMatchObject({
      action: "ask",
      reason: "WORKFLOW_REQUIRES_CONSENT",
    });
  });

  it("removes denied tools from model-visible capabilities", () => {
    expect(
      visibleWorkflowCapabilities({
        capabilities: [capability],
        policies: new Map([
          [capability.tool, { tool: capability.tool, action: "deny" }],
        ]),
      }),
    ).toEqual([]);
  });

  it("surfaces malformed permission schemas as configuration errors", () => {
    expect(() =>
      evaluateToolPermission({
        tool: capability.tool,
        arguments: { account: "sales" },
        capabilities: [{ ...capability, arguments: { type: "not-a-type" } }],
      }),
    ).toThrowError(
      expect.objectContaining<Partial<FaimulusError>>({
        code: "PERMISSION_SCHEMA_INVALID",
        category: "configuration",
      }),
    );
  });
});
