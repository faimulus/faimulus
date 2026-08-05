import { describe, expect, it } from "vitest";
import {
  DEFAULT_SCHEDULE_INTERACTION_REQUEST_SETTINGS,
  parseInteractionBooleanHeader,
} from "../src";

describe("core schedule defaults", () => {
  it("uses broadcasted defaults for schedule interactions", () => {
    expect(DEFAULT_SCHEDULE_INTERACTION_REQUEST_SETTINGS).toEqual({
      private: false,
      broadcasted: true,
    });
  });

  it("parses boolean headers for schedule interactions", () => {
    expect(
      parseInteractionBooleanHeader(
        "x-faimulus-interaction-broadcasted",
        "false",
        true,
      ),
    ).toEqual({ ok: true, value: false });
  });
});
