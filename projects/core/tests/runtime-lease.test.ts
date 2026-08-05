import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteRuntimeLeaseStore } from "../src/runtime/leases";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

describe("runtime leases", () => {
  it("coordinates ownership across database connections", async () => {
    const directory = await fs.mkdtemp(
      path.join(os.tmpdir(), "faimulus-leases-"),
    );
    directories.push(directory);
    const filename = path.join(directory, "state.sqlite");
    const first = new SqliteRuntimeLeaseStore(filename);
    const second = new SqliteRuntimeLeaseStore(filename);

    expect(first.acquire("channel", "one", "server")).toMatchObject({
      ownerId: "server",
    });
    expect(second.acquire("channel", "one", "cli")).toBeUndefined();
    expect(first.renew("channel", "one", "server")).toBeDefined();
    expect(first.release("channel", "one", "server")).toBe(true);
    expect(second.acquire("channel", "one", "cli")).toMatchObject({
      ownerId: "cli",
    });

    second.close();
    first.close();
  });
});
