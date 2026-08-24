import { describe, expect, it } from "vitest";
import {
  capabilityGrants,
  ChannelIntegrationRegistry,
  entitledCapabilities,
  firstRunAt,
  launchAuthorization,
  localDateTimeToUtc,
  parseChannelIntegrations,
  workflowReferenceKey,
  type DiscoveredWorkflow,
} from "../src";

describe("shared runtime boundaries", () => {
  it("constructs launch grants and intersects entitlement scopes", () => {
    const capabilities = [
      { id: "read", tool: "store/read", arguments: { path: "public" } },
      { id: "write", tool: "store/write" },
    ];
    expect(capabilityGrants(capabilities, ["read"])).toEqual([
      {
        capabilityId: "read",
        tool: "store/read",
        arguments: { path: "public" },
      },
    ]);
    expect(
      entitledCapabilities(capabilities, [
        {
          capabilityId: "read",
          tool: "store/read",
          arguments: { owner: "current" },
        },
      ]),
    ).toEqual([
      {
        ...capabilities[0],
        arguments: {
          allOf: [{ path: "public" }, { owner: "current" }],
        },
      },
    ]);
    expect(
      launchAuthorization({
        trigger: "manual",
        capabilities,
        grantIds: ["write"],
      }),
    ).toMatchObject({
      trigger: "manual",
      grants: [{ capabilityId: "write", tool: "store/write" }],
    });
  });

  it("validates channel integrations and resolves callback secrets", () => {
    const values = parseChannelIntegrations(
      JSON.stringify([
        {
          id: "support",
          secret: "a-sufficiently-long-secret",
          callbackUrl: "https://channels.example/callback",
        },
      ]),
    );
    const registry = new ChannelIntegrationRegistry(values);
    expect(registry.callbackSecret("support")).toBe(
      "a-sufficiently-long-secret",
    );
    expect(
      () =>
        new ChannelIntegrationRegistry([
          { id: "INVALID", secret: "short", callbackUrl: "file:///tmp/x" },
        ]),
    ).toThrow("Invalid channel integration id");
  });

  it("converts schedule wall-clock times and portable workflow paths", () => {
    expect(localDateTimeToUtc("2026-01-15T10:30", "Europe/Prague")).toBe(
      "2026-01-15T09:30:00.000Z",
    );
    expect(
      firstRunAt({
        type: "once",
        runAtLocal: "2026-01-15T10:30",
        timeZone: "Europe/Prague",
      }),
    ).toBe("2026-01-15T09:30:00.000Z");
    expect(
      workflowReferenceKey({
        origin: { sourceId: "builtin", readonly: true },
        manifest: { id: "example" },
        sourceRelativeFlowPath: "example/flow.yaml",
      } as DiscoveredWorkflow),
    ).toBe("builtin:example:example/flow.yaml");
  });
});
