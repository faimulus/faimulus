import { describe, expect, it } from "vitest";
import { runnerRegistryFromEnvironmentValue } from "../src";

describe("runner configuration", () => {
  it("uses an empty registry when WORKFLOW_RUNNERS is omitted", () => {
    expect(() => runnerRegistryFromEnvironmentValue()).not.toThrow();
  });

  it("accepts authenticated HTTP runner definitions", () => {
    expect(() =>
      runnerRegistryFromEnvironmentValue(
        JSON.stringify([
          {
            id: "runner-1",
            url: "http://runner:3002",
            token: "secret-token",
          },
        ]),
      ),
    ).not.toThrow();
  });

  it("rejects malformed definitions without including their contents", () => {
    expect(() =>
      runnerRegistryFromEnvironmentValue(
        '[{"id":"runner-1","token":"sensitive"}]',
      ),
    ).toThrow("WORKFLOW_RUNNERS[0] requires string id, url, and token");
  });
});
