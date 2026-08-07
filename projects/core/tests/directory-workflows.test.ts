import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  AiModelCatalog,
  loadWorkflow,
  MemoryCatalog,
  ToolsetCatalog,
  runWorkflow,
} from "../src";
import type {
  AgentCapableModel,
  FileMemory,
  ToolCallRequest,
  WorkflowMemoryTarget,
} from "@faimulus/driver-sdk";

class FileStore implements FileMemory {
  readonly kind = "file" as const;
  readonly readonly = false;
  content?: string;
  async read(_target: WorkflowMemoryTarget) {
    return this.content;
  }
  async write(_target: WorkflowMemoryTarget, content: string) {
    this.content = content;
  }
}

const workflowsRoot = path.resolve(
  __dirname,
  "../../../tests/fixtures/directory-workflows",
);
const snapshotPath = path.join(
  workflowsRoot,
  "directory-snapshot",
  "flow.yaml",
);
const comparePath = path.join(workflowsRoot, "directory-compare", "flow.yaml");

function scan(
  entries: Array<{ path: string; size: number; ctime: number; mtime: number }>,
) {
  return JSON.stringify({
    schemaVersion: 1,
    directoryPath: "/input",
    capturedAt: "2026-07-15T10:00:00.000Z",
    complete: true,
    entryCount: entries.length,
    entries,
    warnings: [],
  });
}

function options(
  callTool: (request: ToolCallRequest) => Promise<unknown>,
  store: FileMemory,
  executeAgentTurn = vi.fn().mockResolvedValue({
    type: "tool-calls",
    calls: [
      {
        id: "scan-1",
        name: "filesystem/fs_snapshot",
        arguments: { path: "/input" },
      },
    ],
  }),
) {
  const model = { execute: vi.fn(), executeAgentTurn } as AgentCapableModel;
  return {
    modelCatalog: new AiModelCatalog([["general", model]]),
    toolsetCatalog: new ToolsetCatalog([
      [
        "filesystem",
        {
          listTools: async () => [
            {
              name: "fs_snapshot",
              description: "Capture directory metadata",
              inputSchema: { type: "object" },
            },
          ],
          callTool,
        },
      ],
    ]),
    memoryCatalog: new MemoryCatalog([["directory-snapshot", store]]),
    permissions: [
      { id: "filesystem-snapshot", tool: "filesystem/fs_snapshot" },
    ],
    toolPolicies: new Map([
      [
        "filesystem/fs_snapshot",
        { tool: "filesystem/fs_snapshot", action: "allow" as const },
      ],
    ]),
  };
}

describe("directory snapshot workflows", () => {
  it("persists an agent-selected scan and calculates a deterministic diff", async () => {
    const snapshot = await loadWorkflow(snapshotPath, {
      rootDir: workflowsRoot,
    });
    const compare = await loadWorkflow(comparePath, { rootDir: workflowsRoot });
    const store = new FileStore();
    const baseline = [
      { path: "a.txt", size: 1, ctime: 1, mtime: 1 },
      { path: "removed.txt", size: 2, ctime: 2, mtime: 2 },
    ];
    const current = [
      { path: "a.txt", size: 3, ctime: 1, mtime: 4 },
      { path: "added.txt", size: 5, ctime: 5, mtime: 5 },
    ];
    const callTool = vi
      .fn()
      .mockResolvedValueOnce(scan(baseline))
      .mockResolvedValueOnce(scan(current));
    const runOptions = options(callTool, store);

    const captured = await runWorkflow(
      snapshot,
      { directoryPath: "/input", snapshotKey: "project" },
      runOptions,
    );
    expect(captured.status).toBe("success");
    expect(captured.finalEnvelope).toMatchObject({
      output: { snapshotKey: "project", entryCount: 2, complete: true },
    });
    expect(JSON.parse(store.content!)).toMatchObject({
      snapshotKey: "project",
    });

    const compared = await runWorkflow(
      compare,
      { directoryPath: "/input", snapshotKey: "project" },
      runOptions,
    );
    expect(compared.status).toBe("success");
    expect(compared.finalEnvelope).toMatchObject({
      output: {
        summary: { added: 1, removed: 1, modified: 1, totalChanged: 3 },
        changes: {
          added: [{ path: "added.txt" }],
          removed: [{ path: "removed.txt" }],
          modified: [{ path: "a.txt", changedFields: ["size", "mtime"] }],
        },
      },
    });
    expect(callTool).toHaveBeenCalledTimes(2);
    expect(callTool).toHaveBeenNthCalledWith(1, {
      name: "fs_snapshot",
      arguments: { path: "/input" },
    });
  });

  it("rejects incomplete scans without persisting them", async () => {
    const workflow = await loadWorkflow(snapshotPath, {
      rootDir: workflowsRoot,
    });
    const store = new FileStore();
    const callTool = vi.fn().mockResolvedValue(
      JSON.stringify({
        schemaVersion: 1,
        directoryPath: "/input",
        capturedAt: "2026-07-15T10:00:00.000Z",
        complete: false,
        entryCount: 0,
        entries: [],
        warnings: [{ code: "max_entries_reached" }],
      }),
    );
    const result = await runWorkflow(
      workflow,
      { directoryPath: "/input", snapshotKey: "project" },
      options(callTool, store),
    );
    expect(result.status).toBe("failure");
    expect(store.content).toBeUndefined();
  });

  it("fails when the agent does not select fs_snapshot", async () => {
    const workflow = await loadWorkflow(snapshotPath, {
      rootDir: workflowsRoot,
    });
    const result = await runWorkflow(
      workflow,
      { directoryPath: "/input", snapshotKey: "project" },
      options(
        vi.fn(),
        new FileStore(),
        vi.fn().mockResolvedValue({ type: "final", output: "done" }),
      ),
    );
    expect(result.status).toBe("failure");
    expect(result.finalEnvelope).toMatchObject({
      error: {
        message: "Script execution failed.",
        diagnosticMessage: expect.stringContaining("did not call fs_snapshot"),
      },
    });
  });

  it("rejects an agent-selected path that differs from the request", async () => {
    const workflow = await loadWorkflow(snapshotPath, {
      rootDir: workflowsRoot,
    });
    const callTool = vi.fn();
    const result = await runWorkflow(
      workflow,
      { directoryPath: "/input", snapshotKey: "project" },
      options(
        callTool,
        new FileStore(),
        vi.fn().mockResolvedValue({
          type: "tool-calls",
          calls: [
            {
              id: "scan-wrong",
              name: "filesystem/fs_snapshot",
              arguments: { path: "/other" },
            },
          ],
        }),
      ),
    );
    expect(result.status).toBe("failure");
    expect(result.finalEnvelope).toMatchObject({
      error: {
        message: "Script execution failed.",
        diagnosticMessage: expect.stringContaining("unexpected path"),
      },
    });
    expect(callTool).not.toHaveBeenCalled();
  });

  it("fails before scanning for invalid keys and missing baselines", async () => {
    const snapshot = await loadWorkflow(snapshotPath, {
      rootDir: workflowsRoot,
    });
    const compare = await loadWorkflow(comparePath, { rootDir: workflowsRoot });
    const callTool = vi.fn();
    const store = new FileStore();
    const invalid = await runWorkflow(
      snapshot,
      { directoryPath: "/input", snapshotKey: "bad/key" },
      options(callTool, store),
    );
    expect(invalid.status).toBe("failure");
    const missing = await runWorkflow(
      compare,
      { directoryPath: "/input", snapshotKey: "missing" },
      options(callTool, store),
    );
    expect(missing.finalEnvelope).toMatchObject({
      error: {
        code: "MEMORY_FILE_NOT_FOUND",
        message: expect.stringContaining(
          "Run Directory snapshot successfully with the same snapshot key",
        ),
      },
    });
    expect(callTool).not.toHaveBeenCalled();
  });
});
