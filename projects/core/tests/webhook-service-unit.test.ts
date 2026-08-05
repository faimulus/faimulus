import { describe, expect, it } from "vitest";
import {
  DEFAULT_INTERACTION_REQUEST_SETTINGS,
  FaimulusError,
  isConfigurationFailure,
  isDependencyFailure,
} from "../src";

describe("core webhook defaults", () => {
  it("uses non-broadcasted defaults for webhook interactions", () => {
    expect(DEFAULT_INTERACTION_REQUEST_SETTINGS).toEqual({
      private: false,
      broadcasted: false,
    });
  });

  it("classifies workflow failures", () => {
    expect(
      isConfigurationFailure(
        new FaimulusError(
          "SECRET_NOT_CONFIGURED",
          "Secret is not configured.",
          "configuration",
        ),
      ),
    ).toBe(true);
    expect(
      isDependencyFailure(
        new FaimulusError(
          "DEPENDENCY_UNAVAILABLE",
          "Dependency is unavailable.",
          "dependency",
        ),
      ),
    ).toBe(true);
    expect(isConfigurationFailure(new Error("invalid input"))).toBe(false);
    expect(isDependencyFailure(new Error("invalid input"))).toBe(false);
  });
});
