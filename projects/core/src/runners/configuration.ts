import { registerHttpRunners } from "./http";
import { RunnerRegistry } from "./registry";

/** Builds the external runner registry from a WORKFLOW_RUNNERS JSON value. */
export function runnerRegistryFromEnvironmentValue(
  source?: string,
): RunnerRegistry {
  if (!source) return new RunnerRegistry();
  let values: unknown;
  try {
    values = JSON.parse(source);
  } catch {
    throw new Error("WORKFLOW_RUNNERS must be valid JSON");
  }
  if (!Array.isArray(values))
    throw new Error("WORKFLOW_RUNNERS must be a JSON array");
  const configurations = values.map((value, index) => {
    if (!value || typeof value !== "object")
      throw new Error(`WORKFLOW_RUNNERS[${index}] must be an object`);
    const record = value as Record<string, unknown>;
    if (
      typeof record["id"] !== "string" ||
      typeof record["url"] !== "string" ||
      typeof record["token"] !== "string" ||
      !record["token"]
    )
      throw new Error(
        `WORKFLOW_RUNNERS[${index}] requires string id, url, and token`,
      );
    const url = new URL(record["url"]);
    if (url.protocol !== "http:" && url.protocol !== "https:")
      throw new Error(`WORKFLOW_RUNNERS[${index}].url must use HTTP or HTTPS`);
    return {
      id: record["id"],
      url: url.toString(),
      token: record["token"],
    };
  });
  const registry = new RunnerRegistry();
  registerHttpRunners(registry, configurations);
  return registry;
}
