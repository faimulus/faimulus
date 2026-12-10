import type { CreateFaimulusApplicationOptions } from "@faimulus/core/application";

type ScheduleSource = NonNullable<
  CreateFaimulusApplicationOptions["scheduleAuthorizationSource"]
>;

export function httpScheduleAuthorization(
  endpoint: string | undefined,
  token: string | undefined,
): ScheduleSource | undefined {
  if (!endpoint && !token) return undefined;
  if (!endpoint || !token)
    throw new Error(
      "Schedule authority URL and token must be configured together",
    );
  const url = new URL(endpoint);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password
  )
    throw new Error(
      "Schedule authority URL must use HTTP(S) without embedded credentials",
    );

  return async (principal, workflow) => {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(5_000),
      body: JSON.stringify({
        principal,
        workflowId: workflow.manifest.id,
        sourceId: workflow.origin.sourceId,
      }),
    });
    if (!response.ok)
      throw new Error("Schedule authority did not return a decision");
    const result = (await response.json()) as Awaited<
      ReturnType<ScheduleSource>
    > | null;
    if (
      !result ||
      typeof result.active !== "boolean" ||
      typeof result.allowed !== "boolean" ||
      !Array.isArray(result.grants) ||
      !result.grants.every(
        (grant) =>
          grant &&
          typeof grant.capabilityId === "string" &&
          typeof grant.tool === "string" &&
          (grant.arguments === undefined ||
            typeof grant.arguments === "boolean" ||
            (grant.arguments !== null &&
              typeof grant.arguments === "object" &&
              !Array.isArray(grant.arguments))),
      )
    )
      throw new Error("Invalid schedule authority decision");
    return result;
  };
}
