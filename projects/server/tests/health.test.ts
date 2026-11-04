import { describe, expect, it } from "vitest";
import { buildApp } from "./test-app";

describe("server", () => {
  it("reports health and closes cleanly", async () => {
    const app = await buildApp();
    const response = await app.inject({ method: "GET", url: "/health" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ok" });

    const ready = await app.inject({ method: "GET", url: "/ready" });
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toEqual({ status: "ready" });

    await app.close();
  });

  it("protects the workflow reload route and delegates to runtime reload", async () => {
    const app = await buildApp();
    const unauthorized = await app.inject({
      method: "POST",
      url: "/api/workflows/reload",
    });
    expect(unauthorized.statusCode).toBe(401);

    const response = await app.inject({
      method: "POST",
      url: "/api/workflows/reload",
      headers: { authorization: "Bearer application-test-key" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ count: 0, workflows: [] });
    await app.close();
  });
});
