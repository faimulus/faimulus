import type {
  AiProviderDefinition,
  ChannelDriverDefinition,
  DriverKind,
  DriverManifest,
  JsonSchema,
  MemoryDriverDefinition,
} from "@faimulus/driver-sdk";
import { DRIVER_SDK_API_VERSION } from "@faimulus/driver-sdk";

export { DRIVER_SDK_API_VERSION } from "@faimulus/driver-sdk";

export function isDriverKind(value: unknown): value is DriverKind {
  return value === "provider" || value === "memory" || value === "channel";
}

export function parseDriverManifest(value: unknown): DriverManifest {
  if (!isRecord(value)) throw new Error("Driver manifest must be an object.");
  const keys = Object.keys(value);
  if (
    keys.length !== 4 ||
    !keys.every((key) =>
      ["apiVersion", "kind", "type", "entrypoint"].includes(key),
    )
  ) {
    throw new Error(
      "Driver manifest must contain only apiVersion, kind, type, and entrypoint.",
    );
  }
  if (value["apiVersion"] !== DRIVER_SDK_API_VERSION) {
    throw new Error(
      `Driver manifest apiVersion must be ${DRIVER_SDK_API_VERSION}.`,
    );
  }
  if (!isDriverKind(value["kind"])) {
    throw new Error(
      "Driver manifest kind must be provider, memory, or channel.",
    );
  }
  const type = value["type"];
  if (typeof type !== "string" || !/^[a-z][a-z0-9-]{0,62}$/.test(type)) {
    throw new Error("Driver manifest type is invalid.");
  }
  const entrypoint = value["entrypoint"];
  if (typeof entrypoint !== "string" || entrypoint.trim() === "") {
    throw new Error("Driver manifest entrypoint must be a non-empty string.");
  }
  return {
    apiVersion: DRIVER_SDK_API_VERSION,
    kind: value["kind"],
    type,
    entrypoint,
  };
}

export function isJsonSchema(value: unknown): value is JsonSchema {
  return typeof value === "boolean" || isRecord(value);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isChannelDriverDefinition(
  value: unknown,
): value is ChannelDriverDefinition {
  return (
    isRecord(value) &&
    typeof value["type"] === "string" &&
    typeof value["displayName"] === "string" &&
    isJsonSchema(value["configSchema"]) &&
    typeof value["createChannel"] === "function"
  );
}

export function isMemoryDriverDefinition(
  value: unknown,
): value is MemoryDriverDefinition {
  return (
    isRecord(value) &&
    typeof value["type"] === "string" &&
    typeof value["displayName"] === "string" &&
    typeof value["kind"] === "string" &&
    Array.isArray(value["supportedScopes"]) &&
    isJsonSchema(value["configSchema"]) &&
    typeof value["createMemory"] === "function"
  );
}

export function isAiProviderDefinition(
  value: unknown,
): value is AiProviderDefinition {
  return (
    isRecord(value) &&
    typeof value["type"] === "string" &&
    typeof value["displayName"] === "string" &&
    isJsonSchema(value["configSchema"]) &&
    typeof value["createModel"] === "function"
  );
}
