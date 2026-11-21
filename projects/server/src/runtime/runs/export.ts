import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import { deflateRawSync } from "node:zlib";
import {
  toPublicRun,
  type AsyncRunRecord,
  type RunEvent,
} from "@faimulus/core";

const REDACTED = "[REDACTED]";
const SECRET_PARTS = [
  "password",
  "passwd",
  "secret",
  "apikey",
  "authorization",
  "credential",
];

export interface RunExportArtifact {
  body: Buffer;
  contentType: "application/json" | "application/zip";
  filename: string;
}

interface ExportFile {
  path: string;
  filename: string;
  mimeType?: string;
  declaredSize?: number;
  sourcePath?: string;
  runRecordPath?: string;
  bytes?: Buffer;
}

interface WorkflowExportDefinition {
  source: "run" | "current-at-export" | "unavailable";
  definition: unknown | null;
  passwordInputNames?: readonly string[];
}

/** Builds a redacted JSON or ZIP artifact from the durable run record. */
export function exportRun(
  run: AsyncRunRecord,
  events: RunEvent[],
  workflow: WorkflowExportDefinition,
  format: "json" | "zip",
  includeDiagnostics: boolean,
): RunExportArtifact {
  const assets: ExportFile[] = [];
  const usedPaths = new Set<string>();
  const contentPaths = new Map<string, string>();
  const publicRun = toPublicRun(run, undefined, { includeDiagnostics });
  const exportedRun = prepareFiles(
    publicRun,
    "/run",
    assets,
    usedPaths,
    contentPaths,
    format,
  );
  const inputs = prepareFiles(
    run.input,
    "/inputs",
    assets,
    usedPaths,
    contentPaths,
    format,
  );
  const exportedEvents = prepareFiles(
    events,
    "/events",
    assets,
    usedPaths,
    contentPaths,
    format,
  );
  const exportedWorkflow =
    workflow.definition === null ? null : structuredClone(workflow.definition);

  const passwordNames = new Set(
    (workflow.passwordInputNames ?? []).map(compact),
  );
  redact(exportedRun, passwordNames);
  redact(inputs, passwordNames);
  redact(exportedEvents, passwordNames);
  redact(exportedWorkflow, passwordNames);

  const envelope = {
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    format,
    workflowId: workflowIdFromReference(run.workflowReference),
    runId: run.id,
    workflow: {
      source: workflow.source,
      definition: exportedWorkflow,
    },
    run: exportedRun,
    inputs: run.input === undefined ? null : inputs,
    events: exportedEvents,
    coverage: coverage(
      workflow,
      run.input !== undefined,
      events.length > 0,
      assets,
      format,
    ),
  };
  const json = Buffer.from(`${JSON.stringify(envelope, null, 2)}\n`, "utf8");
  const filename = `${safeName(envelope.workflowId)}-${safeName(run.id)}`;
  if (format === "json")
    return {
      body: json,
      contentType: "application/json",
      filename: `${filename}.json`,
    };

  const entries: Array<{ path: string; bytes: Buffer }> = [
    { path: "run.json", bytes: json },
    ...assets.flatMap((asset) =>
      asset.bytes ? [{ path: asset.path, bytes: asset.bytes }] : [],
    ),
  ];
  return {
    body: createZip(entries),
    contentType: "application/zip",
    filename: `${filename}.zip`,
  };
}

function prepareFiles(
  value: unknown,
  pointer: string,
  assets: ExportFile[],
  usedPaths: Set<string>,
  contentPaths: Map<string, string>,
  format: "json" | "zip",
  depth = 0,
): unknown {
  if (depth > 16 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value))
    return value.map((item, index) =>
      prepareFiles(
        item,
        `${pointer}/${index}`,
        assets,
        usedPaths,
        contentPaths,
        format,
        depth + 1,
      ),
    );

  const source = value as Record<string, unknown>;
  const contentKey = ["data", "base64", "content"].find(
    (key) => typeof source[key] === "string",
  );
  const filename = firstString(source, "filename", "original_filename", "name");
  const mimeType = firstString(
    source,
    "mimeType",
    "contentType",
    "content_type",
    "type",
  );
  if (filename && contentKey) {
    const bytes = decodeContent(String(source[contentKey]), source.size);
    const digest = createHash("sha256").update(bytes).digest("hex");
    const key = `${source.path ?? ""}\u0000${filename}\u0000${digest}`;
    let assetPath = contentPaths.get(key);
    if (!assetPath) {
      assetPath = uniquePath(`inputs/${safeName(filename)}`, usedPaths);
      contentPaths.set(key, assetPath);
      assets.push({
        path: assetPath,
        filename,
        mimeType,
        ...(typeof source.size === "number"
          ? { declaredSize: source.size }
          : {}),
        ...(typeof source.path === "string" ? { sourcePath: source.path } : {}),
        runRecordPath: pointer,
        bytes,
      });
    }
    const copy: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(source)) {
      if (key === contentKey) continue;
      copy[key] = prepareFiles(
        child,
        `${pointer}/${escapePointer(key)}`,
        assets,
        usedPaths,
        contentPaths,
        format,
        depth + 1,
      );
    }
    copy["exportAsset"] = {
      path: assetPath,
      runRecordPath: pointer,
      bytesIncludedInJson: false,
      bytesIncludedInZip: format === "zip",
    };
    return copy;
  }

  const copy: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(source))
    copy[key] = prepareFiles(
      child,
      `${pointer}/${escapePointer(key)}`,
      assets,
      usedPaths,
      contentPaths,
      format,
      depth + 1,
    );
  if (filename && typeof source.path === "string" && source.path.trim()) {
    const key = `metadata\u0000${source.path}\u0000${filename}`;
    let assetPath = contentPaths.get(key);
    if (!assetPath) {
      assetPath = uniquePath(`inputs/${safeName(filename)}`, usedPaths);
      contentPaths.set(key, assetPath);
      assets.push({
        path: assetPath,
        filename,
        mimeType,
        ...(typeof source.size === "number"
          ? { declaredSize: source.size }
          : {}),
        sourcePath: source.path,
        runRecordPath: pointer,
      });
    }
    copy["exportAsset"] = {
      path: assetPath,
      runRecordPath: pointer,
      bytesIncludedInJson: false,
      bytesIncludedInZip: false,
    };
  }
  return copy;
}

function decodeContent(value: string, declaredSize: unknown): Buffer {
  let encoded = value.trim();
  if (/^data:/i.test(encoded)) {
    const comma = encoded.indexOf(",");
    if (comma >= 0) encoded = encoded.slice(comma + 1);
  }
  const compactValue = encoded
    .replace(/\s/g, "")
    .replace(/-/g, "+")
    .replace(/_/g, "/");
  if (
    /^[A-Za-z0-9+/]*={0,2}$/.test(compactValue) &&
    compactValue.length % 4 !== 1
  ) {
    try {
      const decoded = Buffer.from(compactValue, "base64");
      if (typeof declaredSize === "number" && decoded.length !== declaredSize) {
        const text = Buffer.from(value, "utf8");
        if (text.length === declaredSize) return text;
      }
      return decoded;
    } catch {
      // Fall through and preserve the value as UTF-8 text.
    }
  }
  return Buffer.from(value, "utf8");
}

function redact(value: unknown, passwordNames: ReadonlySet<string>): void {
  if (Array.isArray(value)) {
    value.forEach((item) => redact(item, passwordNames));
    return;
  }
  if (!value || typeof value !== "object") return;
  const object = value as Record<string, unknown>;
  for (const [key, child] of Object.entries(object)) {
    const normalized = compact(key);
    const secret =
      SECRET_PARTS.some((part) => normalized.includes(part)) ||
      (normalized.includes("token") &&
        !normalized.includes("count") &&
        !normalized.includes("usage") &&
        normalized !== "inputtokens" &&
        normalized !== "outputtokens") ||
      passwordNames.has(normalized);
    if (secret) object[key] = REDACTED;
    else redact(child, passwordNames);
  }
}

function coverage(
  workflow: WorkflowExportDefinition,
  hasInput: boolean,
  hasEvents: boolean,
  files: ExportFile[],
  format: "json" | "zip",
) {
  const fileNotes = [
    ...(format === "json" && files.some((file) => !!file.bytes)
      ? ["Uploaded file bytes are available in the ZIP export."]
      : []),
    ...(files.some((file) => !file.bytes)
      ? ["Some file metadata was present without recoverable file content."]
      : []),
  ];
  return {
    workflowDefinition: {
      available: workflow.definition !== null,
      source: workflow.source,
      ...(workflow.definition === null
        ? { note: "Workflow definition was unavailable at export time." }
        : {}),
    },
    inputs: {
      available: hasInput,
      ...(hasInput ? { sourcePath: "/inputs" } : {}),
    },
    eventHistory: {
      available: hasEvents,
      ...(hasEvents ? { sourcePath: "/events" } : {}),
      ...(!hasEvents
        ? { note: "The run has no persisted event timeline." }
        : {}),
    },
    uploadedFiles: {
      metadataIncluded: true,
      contentIncluded: format === "zip" && files.some((file) => !!file.bytes),
      count: files.length,
      assets: files.map((file) => ({
        path: file.path,
        filename: file.filename,
        ...(file.mimeType ? { mimeType: file.mimeType } : {}),
        ...(file.declaredSize === undefined
          ? {}
          : { declaredSize: file.declaredSize }),
        ...(file.sourcePath ? { sourcePath: file.sourcePath } : {}),
        ...(file.runRecordPath ? { runRecordPath: file.runRecordPath } : {}),
        contentAvailable: !!file.bytes,
        includedInZip: format === "zip" && !!file.bytes,
      })),
      ...(fileNotes.length ? { note: fileNotes.join(" ") } : {}),
    },
  };
}

function createZip(entries: Array<{ path: string; bytes: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  const now = new Date();
  const dosTime =
    (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const dosDate =
    ((now.getFullYear() - 1980) << 9) |
    ((now.getMonth() + 1) << 5) |
    now.getDate();

  for (const entry of entries) {
    const name = Buffer.from(entry.path, "utf8");
    const compressed = deflateRawSync(entry.bytes);
    const crc = crc32(entry.bytes);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.bytes.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, name, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(entry.bytes.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);
    offset += local.length + name.length + compressed.length;
  }

  const centralSize = centralParts.reduce(
    (size, part) => size + part.length,
    0,
  );
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, ...centralParts, end]);
}

let crcTable: Uint32Array | undefined;
function crc32(value: Buffer): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let current = n;
      for (let k = 0; k < 8; k++)
        current = current & 1 ? 0xedb88320 ^ (current >>> 1) : current >>> 1;
      crcTable[n] = current >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const byte of value) crc = crcTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function firstString(
  value: Record<string, unknown>,
  ...keys: string[]
): string | undefined {
  for (const key of keys) {
    const candidate = value[key];
    if (typeof candidate === "string" && candidate.trim()) return candidate;
  }
  return undefined;
}

function safeName(value: string): string {
  const safe = value
    .replace(/[\\/]/g, "-")
    .replace(/[^A-Za-z0-9._-]/g, "-")
    .replace(/^\.+/, "");
  return safe || "workflow-run";
}

function uniquePath(preferred: string, used: Set<string>): string {
  if (used.add(preferred)) return preferred;
  const slash = preferred.lastIndexOf("/");
  const dot = preferred.lastIndexOf(".");
  const stem = dot > slash ? preferred.slice(0, dot) : preferred;
  const suffix = dot > slash ? preferred.slice(dot) : "";
  let index = 2;
  let candidate: string;
  do candidate = `${stem}-${index++}${suffix}`;
  while (!used.add(candidate));
  return candidate;
}

function workflowIdFromReference(reference: string): string {
  const first = reference.indexOf(":");
  const second = reference.indexOf(":", first + 1);
  if (first < 0 || second < 0) return "workflow-run";
  try {
    return decodeURIComponent(reference.slice(first + 1, second));
  } catch {
    return "workflow-run";
  }
}

function compact(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function escapePointer(value: string): string {
  return value.replace(/~/g, "~0").replace(/\//g, "~1");
}
