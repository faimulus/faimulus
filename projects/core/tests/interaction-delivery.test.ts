import { describe, expect, it } from "vitest";
import { parseInteractionBooleanHeader } from "../src";

describe("core interaction settings", () => {
  it("parses boolean headers for interaction requests", () => {
    expect(
      parseInteractionBooleanHeader(
        "x-faimulus-interaction-broadcasted",
        "true",
        false,
      ),
    ).toEqual({ ok: true, value: true });
    expect(
      parseInteractionBooleanHeader(
        "x-faimulus-interaction-broadcasted",
        undefined,
        false,
      ),
    ).toEqual({ ok: true, value: false });
    expect(
      parseInteractionBooleanHeader(
        "x-faimulus-interaction-broadcasted",
        "yes",
        false,
      ),
    ).toMatchObject({ ok: false });
  });
});
