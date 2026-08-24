import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { compareVersions, parseVersion } from "./release-version.mjs";

const REPOSITORY_URL = "https://github.com/faimulus/faimulus";
const CATEGORIES = [
  "Added",
  "Changed",
  "Deprecated",
  "Removed",
  "Fixed",
  "Security",
];
const TARGETS = {
  application: {
    filename: "CHANGELOG.md",
    tag: (version) => `v${version}`,
  },
  "driver-sdk": {
    filename: "projects/driver-sdk/CHANGELOG.md",
    tag: (version) => `driver-sdk-v${version}`,
  },
};

export function parseChangelog(contents) {
  const lines = contents.replace(/\r\n/g, "\n").split("\n");
  if (lines[0] !== "# Changelog") {
    throw new Error("Changelog must start with '# Changelog'.");
  }

  const linkStart = lines.findIndex((line) => /^\[[^\]]+\]: /.test(line));
  const contentEnd = linkStart === -1 ? lines.length : linkStart;
  const headingIndexes = [];
  for (let index = 0; index < contentEnd; index += 1) {
    if (lines[index].startsWith("## ")) headingIndexes.push(index);
  }
  if (
    headingIndexes.length === 0 ||
    lines[headingIndexes[0]] !== "## [Unreleased]"
  ) {
    throw new Error(
      "Changelog must contain one leading '## [Unreleased]' section.",
    );
  }

  const sections = headingIndexes.map((start, index) => {
    const heading = lines[start];
    const end = headingIndexes[index + 1] ?? contentEnd;
    const bodyLines = lines.slice(start + 1, end);
    if (heading === "## [Unreleased]") {
      return { version: "Unreleased", date: undefined, bodyLines };
    }
    const match = /^## \[(\d+\.\d+\.\d+)\] - (\d{4}-\d{2}-\d{2})$/.exec(
      heading,
    );
    if (!match)
      throw new Error(`Invalid changelog release heading: ${heading}`);
    parseVersion(match[1]);
    validateDate(match[2]);
    return { version: match[1], date: match[2], bodyLines };
  });

  if (sections.filter(({ version }) => version === "Unreleased").length !== 1) {
    throw new Error("Changelog must contain exactly one Unreleased section.");
  }
  for (const section of sections) validateSection(section);

  const versions = sections.slice(1).map(({ version }) => version);
  if (new Set(versions).size !== versions.length) {
    throw new Error("Changelog release versions must be unique.");
  }
  for (let index = 1; index < versions.length; index += 1) {
    if (compareVersions(versions[index - 1], versions[index]) <= 0) {
      throw new Error(
        "Changelog release versions must be in descending order.",
      );
    }
  }

  const links = new Map();
  for (const line of lines.slice(linkStart === -1 ? lines.length : linkStart)) {
    if (!line.trim()) continue;
    const match = /^\[([^\]]+)\]: (\S+)$/.exec(line);
    if (!match) throw new Error(`Invalid changelog comparison link: ${line}`);
    if (links.has(match[1])) {
      throw new Error(`Duplicate changelog comparison link: ${match[1]}`);
    }
    links.set(match[1], match[2]);
  }
  return { sections, links };
}

export function validateChangelog(contents, targetName) {
  const target = targetFor(targetName);
  const parsed = parseChangelog(contents);
  const releases = parsed.sections.slice(1);
  const expectedNames = new Set([
    "Unreleased",
    ...releases.map(({ version }) => version),
  ]);
  for (const name of expectedNames) {
    if (!parsed.links.has(name)) {
      throw new Error(`Missing changelog comparison link: ${name}`);
    }
  }
  for (const name of parsed.links.keys()) {
    if (!expectedNames.has(name)) {
      throw new Error(`Unexpected changelog comparison link: ${name}`);
    }
  }

  if (releases.length === 0) {
    throw new Error("Changelog must contain at least one released version.");
  }
  const latestTag = target.tag(releases[0].version);
  expectLink(
    parsed,
    "Unreleased",
    `${REPOSITORY_URL}/compare/${latestTag}...HEAD`,
  );
  for (let index = 0; index < releases.length; index += 1) {
    const release = releases[index];
    const currentTag = target.tag(release.version);
    const older = releases[index + 1];
    const expected = older
      ? `${REPOSITORY_URL}/compare/${target.tag(older.version)}...${currentTag}`
      : `${REPOSITORY_URL}/releases/tag/${currentTag}`;
    expectLink(parsed, release.version, expected);
  }
  return parsed;
}

export function promoteChangelog(contents, targetName, version, date) {
  parseVersion(version);
  validateDate(date);
  const target = targetFor(targetName);
  const parsed = validateChangelog(contents, targetName);
  const unreleased = parsed.sections[0];
  if (!sectionHasEntries(unreleased)) {
    throw new Error(`${targetName} changelog Unreleased section is empty.`);
  }
  if (parsed.sections.some((section) => section.version === version)) {
    throw new Error(`Changelog already contains version ${version}.`);
  }
  const latest = parsed.sections[1];
  if (compareVersions(version, latest.version) <= 0) {
    throw new Error(
      `Changelog version ${version} must be greater than ${latest.version}.`,
    );
  }

  const normalized = contents.replace(/\r\n/g, "\n");
  const nextHeading = normalized.indexOf(
    "\n## [",
    normalized.indexOf("## [Unreleased]") + 1,
  );
  const bodyEnd = nextHeading === -1 ? normalized.length : nextHeading;
  const unreleasedBlock = normalized.slice(
    normalized.indexOf("## [Unreleased]") + "## [Unreleased]".length,
    bodyEnd,
  );
  let promoted = `${normalized.slice(0, normalized.indexOf("## [Unreleased]"))}## [Unreleased]\n\n## [${version}] - ${date}${unreleasedBlock}${normalized.slice(bodyEnd)}`;

  const newTag = target.tag(version);
  promoted = promoted.replace(
    /^\[Unreleased\]: .*$/m,
    `[Unreleased]: ${REPOSITORY_URL}/compare/${newTag}...HEAD\n[${version}]: ${REPOSITORY_URL}/compare/${target.tag(latest.version)}...${newTag}`,
  );
  if (!promoted.endsWith("\n")) promoted += "\n";
  validateChangelog(promoted, targetName);
  return promoted;
}

export function extractChangelog(contents, targetName, version) {
  const parsed = validateChangelog(contents, targetName);
  const section = parsed.sections.find(
    (candidate) => candidate.version === version,
  );
  if (!section)
    throw new Error(`Changelog does not contain version ${version}.`);
  return `${section.bodyLines.join("\n").trim()}\n`;
}

export async function validateChangelogFiles(root) {
  for (const [targetName, target] of Object.entries(TARGETS)) {
    validateChangelog(
      await readFile(path.join(root, target.filename), "utf8"),
      targetName,
    );
  }
}

export async function promoteChangelogFile(root, targetName, version, date) {
  const target = targetFor(targetName);
  const filename = path.join(root, target.filename);
  const promoted = promoteChangelog(
    await readFile(filename, "utf8"),
    targetName,
    version,
    date,
  );
  await writeFile(filename, promoted, "utf8");
}

function validateSection(section) {
  const seen = new Set();
  let category;
  for (const line of section.bodyLines) {
    if (!line.trim()) continue;
    const categoryMatch = /^### (.+)$/.exec(line);
    if (categoryMatch) {
      category = categoryMatch[1];
      if (!CATEGORIES.includes(category)) {
        throw new Error(`Unsupported changelog category: ${category}`);
      }
      if (seen.has(category)) {
        throw new Error(`Duplicate changelog category: ${category}`);
      }
      seen.add(category);
      continue;
    }
    if (!category || !line.startsWith("- ")) {
      throw new Error(
        `Changelog entries must be bullets below a supported category: ${line}`,
      );
    }
  }
  for (const categoryName of seen) {
    const heading = `### ${categoryName}`;
    const start = section.bodyLines.indexOf(heading);
    const end = section.bodyLines.findIndex(
      (line, index) => index > start && line.startsWith("### "),
    );
    const categoryLines = section.bodyLines.slice(
      start + 1,
      end === -1 ? undefined : end,
    );
    if (!categoryLines.some((line) => line.startsWith("- "))) {
      throw new Error(`Changelog category ${categoryName} has no entries.`);
    }
  }
  if (section.version !== "Unreleased" && !sectionHasEntries(section)) {
    throw new Error(`Changelog release ${section.version} has no entries.`);
  }
}

function sectionHasEntries(section) {
  return section.bodyLines.some((line) => line.startsWith("- "));
}

function validateDate(value) {
  const date = new Date(`${value}T00:00:00Z`);
  if (
    Number.isNaN(date.valueOf()) ||
    date.toISOString().slice(0, 10) !== value
  ) {
    throw new Error(`Invalid changelog date: ${value}`);
  }
}

function expectLink(parsed, name, expected) {
  const actual = parsed.links.get(name);
  if (actual !== expected) {
    throw new Error(
      `Changelog link ${name} is ${String(actual)}, expected ${expected}.`,
    );
  }
}

function targetFor(targetName) {
  const target = TARGETS[targetName];
  if (!target) {
    throw new Error(`Unknown changelog target: ${targetName ?? ""}`);
  }
  return target;
}

async function main() {
  const [command, targetName, version] = process.argv.slice(2);
  const root = process.cwd();
  if (command === "check" && !targetName) {
    await validateChangelogFiles(root);
    console.log("Changelogs are valid.");
    return;
  }
  const target = targetFor(targetName);
  const filename = path.join(root, target.filename);
  if (command === "promote" && version) {
    const date = new Date().toISOString().slice(0, 10);
    await promoteChangelogFile(root, targetName, version, date);
    console.log(`Promoted ${targetName} changelog to ${version}.`);
    return;
  }
  if (command === "extract" && version) {
    process.stdout.write(
      extractChangelog(await readFile(filename, "utf8"), targetName, version),
    );
    return;
  }
  throw new Error(
    "Usage: changelog.mjs check | promote <application|driver-sdk> <version> | extract <application|driver-sdk> <version>",
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
