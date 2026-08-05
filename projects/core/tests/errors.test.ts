import { describe, expect, it } from "vitest";
import { describeError, FaimulusError, normalizeError } from "../src";

describe("FaimulusError", () => {
  it("keeps safe presentation separate from diagnostic causes", () => {
    const error = new FaimulusError(
      "DEPENDENCY_UNAVAILABLE",
      "The dependency is unavailable.",
      "dependency",
      { cause: new Error("connect ECONNREFUSED private-host") },
    );

    expect(describeError(error)).toEqual({
      code: "DEPENDENCY_UNAVAILABLE",
      category: "dependency",
      message: "The dependency is unavailable.",
    });
    expect(describeError(error, { includeDiagnostics: true })).toMatchObject({
      diagnosticMessage: "connect ECONNREFUSED private-host",
    });
  });

  it("normalizes arbitrary thrown values to a safe internal failure", () => {
    expect(normalizeError("private failure")).toMatchObject({
      code: "INTERNAL_ERROR",
      category: "internal",
      message: "An unexpected error occurred.",
      cause: "private failure",
    });
  });
});
