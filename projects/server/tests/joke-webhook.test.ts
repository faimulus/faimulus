import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "./test-app";

const apps: Array<Awaited<ReturnType<typeof buildApp>>> = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

describe("joke webhook", () => {
  it("returns a sanitized not-found response for an unknown request", async () => {
    const app = await buildApp();
    apps.push(app);

    const response = await app.inject({
      method: "GET",
      url: "/api/interaction-requests/missing",
    });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: {
        code: "INTERACTION_REQUEST_NOT_FOUND",
        message: "Pending interaction request was not found.",
        requestId: expect.any(String),
      },
    });
  });
});
