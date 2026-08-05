import type {
  CapabilityGrant,
  LaunchAuthorization,
  WorkflowCapability,
  WorkflowTrigger,
} from "../../permissions/contracts";

export function capabilityGrants(
  capabilities: readonly WorkflowCapability[],
  ids: readonly string[],
): CapabilityGrant[] {
  const selected = new Set(ids);
  return capabilities
    .filter(({ id }) => selected.has(id))
    .map(({ id, tool, arguments: argumentScope }) => ({
      capabilityId: id,
      tool,
      arguments: argumentScope,
    }));
}

export function entitledCapabilities(
  capabilities: readonly WorkflowCapability[],
  entitlements: readonly CapabilityGrant[],
): WorkflowCapability[] {
  return capabilities.flatMap((capability) => {
    const entitlement = entitlements.find(
      (grant) =>
        grant.capabilityId === capability.id && grant.tool === capability.tool,
    );
    if (!entitlement) return [];
    const scopes = [capability.arguments, entitlement.arguments].filter(
      (value) => value !== undefined,
    );
    return [
      {
        ...capability,
        arguments:
          scopes.length === 0
            ? undefined
            : scopes.length === 1
              ? scopes[0]
              : { allOf: scopes },
      },
    ];
  });
}

export function launchAuthorization(values: {
  trigger: WorkflowTrigger;
  principal?: LaunchAuthorization["principal"];
  capabilities: readonly WorkflowCapability[];
  grantIds?: readonly string[];
}): LaunchAuthorization {
  return {
    trigger: values.trigger,
    principal: values.principal,
    grants: capabilityGrants(values.capabilities, values.grantIds ?? []),
    issuedAt: new Date().toISOString(),
  };
}
