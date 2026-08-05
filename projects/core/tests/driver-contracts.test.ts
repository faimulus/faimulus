import { DRIVER_SDK_API_VERSION } from "@faimulus/driver-sdk";
import { describe, expect, it } from "vitest";
import {
  isAiProviderDefinition,
  isChannelDriverDefinition,
  isDriverKind,
  isMemoryDriverDefinition,
  parseDriverManifest,
} from "../src/driver-contracts";

describe("driver contract helpers", () => {
  it("validates manifests and driver definitions from the core public API", () => {
    expect(DRIVER_SDK_API_VERSION).toBe(1);

    expect(
      parseDriverManifest({
        apiVersion: 1,
        kind: "provider",
        type: "example-provider",
        entrypoint: "driver.ts",
      }),
    ).toEqual({
      apiVersion: 1,
      kind: "provider",
      type: "example-provider",
      entrypoint: "driver.ts",
    });

    expect(isDriverKind("memory")).toBe(true);

    expect(
      isAiProviderDefinition({
        type: "provider",
        displayName: "Provider",
        configSchema: true,
        createModel: async () => ({ execute: async () => null }),
      }),
    ).toBe(true);

    expect(
      isMemoryDriverDefinition({
        type: "memory",
        kind: "file",
        displayName: "Memory",
        supportedScopes: ["named"],
        configSchema: true,
        createMemory: async () => ({
          kind: "file",
          readonly: false,
          read: async () => undefined,
          write: async () => undefined,
        }),
      }),
    ).toBe(true);

    expect(
      isChannelDriverDefinition({
        type: "channel",
        displayName: "Channel",
        configSchema: true,
        createChannel: () => ({
          start: async () => undefined,
          stop: async () => undefined,
          status: async () => ({ state: "ready" }),
        }),
      }),
    ).toBe(true);
  });
});
