import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: {
    alias: {
      "@faimulus/core/application": path.resolve(
        __dirname,
        "../core/src/application/index.ts",
      ),
      "@faimulus/core": path.resolve(__dirname, "../core/src/index.ts"),
    },
  },
  test: { include: ["tests/**/*.test.ts"] },
});
