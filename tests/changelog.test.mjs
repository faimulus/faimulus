import assert from "node:assert/strict";
import test from "node:test";

import {
  extractChangelog,
  parseChangelog,
  promoteChangelog,
  validateChangelog,
} from "../scripts/changelog.mjs";

const valid = `# Changelog

All notable changes to Faimulus are documented in this file.

## [Unreleased]

### Changed

- Pending change.

## [0.1.1] - 2026-08-06

### Fixed

- Fixed the image build.

## [0.1.0] - 2026-08-05

### Added

- Initial release.

[Unreleased]: https://github.com/faimulus/faimulus/compare/v0.1.1...HEAD
[0.1.1]: https://github.com/faimulus/faimulus/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/faimulus/faimulus/releases/tag/v0.1.0
`;

test("validates a structured changelog", () => {
  const parsed = validateChangelog(valid, "application");
  assert.deepEqual(
    parsed.sections.map(({ version }) => version),
    ["Unreleased", "0.1.1", "0.1.0"],
  );
});

test("rejects malformed sections and release ordering", () => {
  assert.throws(
    () => parseChangelog(valid.replace("## [Unreleased]", "## Pending")),
    /leading '## \[Unreleased\]'/,
  );
  assert.throws(
    () => parseChangelog(valid.replace("### Changed", "### Updates")),
    /Unsupported changelog category/,
  );
  assert.throws(
    () => parseChangelog(valid.replace("- Pending change.", "Pending change.")),
    /must be bullets/,
  );
  assert.throws(
    () =>
      parseChangelog(
        valid.replace("## [0.1.1] - 2026-08-06", "## [0.0.9] - 2026-08-06"),
      ),
    /descending order/,
  );
  assert.throws(
    () =>
      parseChangelog(
        valid.replace("## [0.1.0] - 2026-08-05", "## [0.1.1] - 2026-08-05"),
      ),
    /unique/,
  );
  assert.throws(
    () => parseChangelog(valid.replace("2026-08-06", "2026-02-30")),
    /Invalid changelog date/,
  );
});

test("rejects missing and incorrect comparison links", () => {
  assert.throws(
    () =>
      validateChangelog(valid.replace(/^\[0\.1\.0\].*\n/m, ""), "application"),
    /Missing changelog comparison link/,
  );
  assert.throws(
    () =>
      validateChangelog(
        valid.replace("v0.1.0...v0.1.1", "v0.1.0...v9.0.0"),
        "application",
      ),
    /expected/,
  );
});

test("promotes Unreleased notes and extracts the release body", () => {
  const promoted = promoteChangelog(
    valid,
    "application",
    "0.1.2",
    "2026-08-07",
  );
  assert.match(promoted, /## \[Unreleased\]\n\n## \[0\.1\.2\] - 2026-08-07/);
  assert.match(promoted, /\[Unreleased\]: .*\/compare\/v0\.1\.2\.\.\.HEAD/);
  assert.match(promoted, /\[0\.1\.2\]: .*\/compare\/v0\.1\.1\.\.\.v0\.1\.2/);
  assert.equal(
    extractChangelog(promoted, "application", "0.1.2"),
    "### Changed\n\n- Pending change.\n",
  );
});

test("requires pending notes and a newer promotion version", () => {
  const empty = valid.replace("### Changed\n\n- Pending change.\n", "");
  assert.throws(
    () => promoteChangelog(empty, "application", "0.1.2", "2026-08-07"),
    /Unreleased section is empty/,
  );
  assert.throws(
    () => promoteChangelog(valid, "application", "0.1.1", "2026-08-07"),
    /already contains/,
  );
});

test("uses driver SDK tag names", () => {
  const sdk = valid
    .replaceAll("/compare/v", "/compare/driver-sdk-v")
    .replace("...v0.1.1", "...driver-sdk-v0.1.1")
    .replace("/tag/v0.1.0", "/tag/driver-sdk-v0.1.0");
  validateChangelog(sdk, "driver-sdk");
});
