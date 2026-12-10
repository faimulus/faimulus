/** Configuration for a channel integration exposed by a host adapter. */
export interface ChannelIntegration {
  id: string;
  secret: string;
  callbackUrl: string;
}

/** Registers and resolves validated channel integration definitions. */
export class ChannelIntegrationRegistry {
  private readonly integrations: ReadonlyMap<string, ChannelIntegration>;

  constructor(values: readonly ChannelIntegration[]) {
    this.integrations = new Map(
      values.map((value) => {
        validateIntegration(value);
        return [value.id, { ...value }];
      }),
    );
    if (this.integrations.size !== values.length)
      throw new Error("Channel integration ids must be unique");
  }

  /** Prevents a channel key from authenticating a different configured identity. */
  assertDistinctCredentials(otherCredentials: readonly string[]): void {
    const keys = new Set(otherCredentials);
    for (const { secret } of this.integrations.values()) {
      if (keys.has(secret))
        throw new Error(
          "Channel integration credentials must be distinct from other credentials in isolation mode",
        );
      keys.add(secret);
    }
  }

  get(id: string): ChannelIntegration | undefined {
    return this.integrations.get(id);
  }

  callbackSecret(id?: string): string | undefined {
    return id ? this.integrations.get(id)?.secret : undefined;
  }
}

/** Parses channel integrations from a JSON environment value. */
export function parseChannelIntegrations(value = "[]"): ChannelIntegration[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("CHANNEL_INTEGRATIONS must be valid JSON");
  }
  if (!Array.isArray(parsed))
    throw new Error("CHANNEL_INTEGRATIONS must be a JSON array");
  return parsed as ChannelIntegration[];
}

function validateIntegration(value: ChannelIntegration): void {
  if (!/^[a-z][a-z0-9-]{0,62}$/.test(value.id))
    throw new Error(`Invalid channel integration id: ${value.id}`);
  if (typeof value.secret !== "string" || value.secret.length < 16)
    throw new Error(
      `Channel integration ${value.id} needs a secret of at least 16 characters`,
    );
  let callback: URL;
  try {
    callback = new URL(value.callbackUrl);
  } catch {
    throw new Error(
      `Channel integration ${value.id} has an invalid callbackUrl`,
    );
  }
  if (
    !["http:", "https:"].includes(callback.protocol) ||
    callback.username ||
    callback.password
  )
    throw new Error(
      `Channel integration ${value.id} callbackUrl must use HTTP(S) without credentials`,
    );
}
