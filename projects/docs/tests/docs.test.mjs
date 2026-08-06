import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

const projectRoot = path.resolve(import.meta.dirname, "..");
const contentRoot = path.join(projectRoot, "content");

async function text(relativePath) {
  return readFile(path.join(contentRoot, relativePath), "utf8");
}

test("required documentation sections exist", async () => {
  for (const relativePath of [
    "guide/quick-start.md",
    "guide/built-in-nodes.md",
    "operations/configuration.md",
    "reference/http-api.md",
    "reference/websocket-events.md",
  ]) {
    assert.ok((await stat(path.join(contentRoot, relativePath))).isFile());
  }
});

test("homepage includes the workflow graph", async () => {
  const homepage = await text("index.md");
  assert.match(homepage, /\/schedule-meeting-workflow\.svg/);
  assert.ok(
    (
      await stat(
        path.join(contentRoot, "public", "schedule-meeting-workflow.svg"),
      )
    ).isFile(),
  );
});

test("documentation links the public Faimulus ecosystem", async () => {
  const config = await text(".vitepress/config.ts");
  const homepage = await text("index.md");
  for (const url of [
    "https://github.com/faimulus/faimulus",
    "https://github.com/faimulus/faimulus-sample-app",
    "https://www.npmjs.com/package/@faimulus/driver-sdk",
    "https://hub.docker.com/r/faimulus/server",
  ]) {
    assert.ok(config.includes(url));
    assert.ok(homepage.includes(url));
  }
});

test("workflow example includes the vertical schedule-meeting graph", async () => {
  const example = await text("guide/workflow-example.md");
  assert.match(example, /\.\.\/schedule-meeting-workflow-vertical\.svg/);
  assert.ok(
    (
      await stat(
        path.join(contentRoot, "schedule-meeting-workflow-vertical.svg"),
      )
    ).isFile(),
  );
});

test("TypeDoc generates public package references", async () => {
  for (const packageName of ["driver-sdk", "core"])
    assert.ok(
      (
        await stat(
          path.join(
            contentRoot,
            "reference",
            "typescript",
            "@faimulus",
            packageName,
            "index.md",
          ),
        )
      ).isFile(),
    );
});

test("configuration reference covers server environment reads", async () => {
  const sourcePaths = [
    "../core/src/application/create.ts",
    "../server/src/main.ts",
    "../server/src/config.ts",
    "../server/src/build-app.ts",
  ];
  const sources = await Promise.all(
    sourcePaths.map((relativePath) =>
      readFile(path.resolve(projectRoot, relativePath), "utf8"),
    ),
  );
  const names = sources.flatMap((source) => [
    ...[...source.matchAll(/environment\["([A-Z][A-Z0-9_]+)"\]/g)].map(
      (match) => match[1],
    ),
    ...[...source.matchAll(/process\.env\.([A-Z][A-Z0-9_]+)/g)].map(
      (match) => match[1],
    ),
  ]);
  const configuration = await text("operations/configuration.md");
  for (const name of new Set(names))
    assert.match(configuration, new RegExp(`\\b${name}\\b`));
});

test("configuration examples include required toolset fields", async () => {
  const configuration = await text("operations/configuration.md");
  assert.match(configuration, /^\s+policies:/m);
  assert.match(configuration, /Faimulus does not provide a built-in `file`/);
});

test("HTTP reference covers manual workflow authorization", async () => {
  const reference = await text("reference/http-api.md");
  assert.match(reference, /\/api\/workflows\/:id\/authorization\/preview/);
  assert.match(reference, /\/api\/workflows\/:id\/authorization/);
  assert.match(reference, /authorizationToken/);
});

test("runner reference covers delegated permission context", async () => {
  const reference = await text("reference/runner-protocol.md");
  for (const field of [
    "permissions",
    "authorization",
    "toolPolicies",
    "consentAvailable",
  ])
    assert.match(reference, new RegExp(`\\b${field}\\b`));
  assert.match(reference, /permission\.decision/);
});
