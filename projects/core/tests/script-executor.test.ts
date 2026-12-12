import path from "node:path";
import { describe, expect, it } from "vitest";
import { executeScript } from "../src/nodes/script/executor";

const filename = path.resolve("script-fixture.ts");

describe("script worker", () => {
  it("preserves binary values and file metadata across the worker boundary", async () => {
    const file = new File(["text"], "sample.txt", {
      type: "text/plain",
      lastModified: 1,
    });
    const result = await executeScript(
      "export function main(input) { return { ...input, buffer: Buffer.from(input.buffer) }; }",
      filename,
      { input: { file, buffer: Buffer.from("data") } },
    );
    expect(result.status).toBe("success");
    if (result.status !== "success") return;
    const output = result.output as { file: File; buffer: Buffer };
    expect(Buffer.isBuffer(output.buffer)).toBe(true);
    expect(output.buffer.toString()).toBe("data");
    expect(output.file).toBeInstanceOf(File);
    expect(output.file.name).toBe("sample.txt");
    expect(output.file.lastModified).toBe(1);
    expect(await output.file.text()).toBe("text");
  });

  it("returns TIMEOUT for an unfinished asynchronous script", async () => {
    await expect(
      executeScript(
        "export async function main() { await new Promise(resolve => setTimeout(resolve, 2000)); }",
        filename,
        {},
        500,
      ),
    ).resolves.toMatchObject({ status: "failure", error: { code: "TIMEOUT" } });
  });
});
