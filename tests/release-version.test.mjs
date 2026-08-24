import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  bumpVersion,
  compareVersions,
  findLatestVersion,
  synchronizeReleaseVersion,
  validateReleaseVersion,
} from "../scripts/release-version.mjs";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

test("bumps and compares semantic versions", () => {
  assert.equal(bumpVersion("1.2.3", "patch"), "1.2.4");
  assert.equal(bumpVersion("1.2.3", "minor"), "1.3.0");
  assert.equal(bumpVersion("1.2.3", "major"), "2.0.0");
  assert.ok(compareVersions("1.2.4", "1.2.3") > 0);
  assert.equal(compareVersions("1.2.3", "1.2.3"), 0);
  assert.throws(() => bumpVersion("1.2", "patch"), /Invalid release version/);
});

test("uses version zero when no release tag exists", () => {
  const pattern = /^driver-sdk-v(\d+)\.(\d+)\.(\d+)$/;

  assert.equal(findLatestVersion("", pattern), "0.0.0");
  assert.equal(
    findLatestVersion("v2.0.0\ndriver-sdk-v0.3.1\n", pattern),
    "0.3.1",
  );
});

test("synchronizes the coordinated release without changing driver-sdk", async () => {
  const fixture = await createFixture();
  try {
    const sdkBefore = await readFile(
      path.join(fixture, "projects/driver-sdk/package.json"),
      "utf8",
    );
    await synchronizeReleaseVersion(fixture, "1.4.0");

    assert.equal(await validateReleaseVersion(fixture, "1.4.0"), "1.4.0");
    assert.equal(
      await readFile(
        path.join(fixture, "projects/driver-sdk/package.json"),
        "utf8",
      ),
      sdkBefore,
    );
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test("reports every inconsistent release value", async () => {
  const fixture = await createFixture();
  try {
    const serverPath = path.join(fixture, "projects/server/package.json");
    const server = JSON.parse(await readFile(serverPath, "utf8"));
    server.version = "9.0.0";
    server.dependencies["@faimulus/core"] = "8.0.0";
    await writeFile(serverPath, `${JSON.stringify(server, null, 2)}\n`);

    await assert.rejects(
      validateReleaseVersion(fixture),
      /projects\/server\/package.json is 9.0.0, expected 0.0.0[\s\S]*dependency on @faimulus\/core is 8.0.0/,
    );
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test("keeps core out of npm publication", async () => {
  const core = JSON.parse(
    await readFile(path.join(repositoryRoot, "projects/core/package.json")),
  );
  const npmWorkflow = await readFile(
    path.join(repositoryRoot, ".github/workflows/release-npm.yml"),
    "utf8",
  );
  const applicationWorkflow = await readFile(
    path.join(repositoryRoot, ".github/workflows/release-application.yml"),
    "utf8",
  );

  assert.equal(core.private, true);
  assert.doesNotMatch(npmWorkflow, /core-v|@faimulus\/core/);
  assert.match(npmWorkflow, /driver-sdk-v/);
  assert.match(applicationWorkflow, /tags:\r?\n\s+- v\*/);
  assert.doesNotMatch(applicationWorkflow, /npm publish/);
});

test("creates GitHub releases after registry publication", async () => {
  const npmWorkflow = await readFile(
    path.join(repositoryRoot, ".github/workflows/release-npm.yml"),
    "utf8",
  );
  const applicationWorkflow = await readFile(
    path.join(repositoryRoot, ".github/workflows/release-application.yml"),
    "utf8",
  );

  assert.match(
    npmWorkflow,
    /create-github-release:[\s\S]*?needs: publish[\s\S]*?permissions:\r?\n\s+contents: write/,
  );
  assert.match(npmWorkflow, /changelog\.mjs extract driver-sdk/);
  assert.match(npmWorkflow, /--notes-file/);
  assert.doesNotMatch(npmWorkflow, /--generate-notes/);
  assert.match(npmWorkflow, /gh release create/);
  assert.match(npmWorkflow, /--latest=false/);

  assert.match(
    applicationWorkflow,
    /create-github-release:[\s\S]*?needs: publish-server[\s\S]*?permissions:\r?\n\s+contents: write/,
  );
  assert.match(applicationWorkflow, /changelog\.mjs extract application/);
  assert.match(applicationWorkflow, /--notes-file/);
  assert.doesNotMatch(applicationWorkflow, /--generate-notes/);
  assert.match(applicationWorkflow, /gh release create/);
  assert.match(applicationWorkflow, /--latest(?:\s|$)/);
  assert.match(
    applicationWorkflow,
    /update-dockerhub-description:[\s\S]*?needs: publish-server/,
  );
});

test("release helpers promote and commit curated changelogs", async () => {
  const helper = await readFile(
    path.join(repositoryRoot, "scripts/release-tag.mjs"),
    "utf8",
  );

  assert.match(
    helper,
    /promoteChangelogFile\([\s\S]*?"application"[\s\S]*?"CHANGELOG\.md"/,
  );
  assert.match(
    helper,
    /promoteChangelogFile\([\s\S]*?"driver-sdk"[\s\S]*?projects\/driver-sdk\/CHANGELOG\.md/,
  );
  assert.match(
    helper,
    /release: driver-sdk v\$\{nextVersion\}[\s\S]*?push[\s\S]*?--atomic/,
  );
});

async function createFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "faimulus-release-"));
  const manifests = {
    "package.json": { name: "workspace", version: "0.0.0" },
    "projects/core/package.json": { name: "core", version: "0.0.0" },
    "projects/server/package.json": {
      name: "server",
      version: "0.0.0",
      dependencies: { "@faimulus/core": "0.0.0" },
    },
    "projects/docs/package.json": { name: "docs", version: "0.0.0" },
    "projects/driver-sdk/package.json": { name: "sdk", version: "0.1.0" },
    "package-lock.json": {
      version: "0.0.0",
      packages: {
        "": { version: "0.0.0" },
        "projects/core": { version: "0.0.0" },
        "projects/server": {
          version: "0.0.0",
          dependencies: { "@faimulus/core": "0.0.0" },
        },
        "projects/docs": { version: "0.0.0" },
      },
    },
  };
  await Promise.all(
    Object.entries(manifests).map(async ([relativePath, manifest]) => {
      const target = path.join(root, relativePath);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, `${JSON.stringify(manifest, null, 2)}\n`);
    }),
  );
  return root;
}
