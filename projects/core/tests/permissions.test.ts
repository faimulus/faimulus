import { describe, expect, it } from "vitest";
import {
  evaluateToolPermission,
  visibleWorkflowCapabilities,
} from "../src/permissions/evaluator";
import {
  FaimulusError,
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
