import { describe, expect, it, vi } from "vitest";
import type { NodeExecutionContext } from "../src/nodes/registry";
import type { PermissionDecision } from "../src/permissions/contracts";
import { toolCallBatchNodeDefinition } from "../src/nodes/tool-call-batch";

const allowed: PermissionDecision = {
  action: "allow",
  reason: "POLICY_ALLOWED",
  tool: "evernote/get_note",
  hostAction: "allow",
  workflowAction: "allow",
};

function run(
  calls: unknown,
  options: {
    decision?: PermissionDecision;
    available?: string[];
    callTool?: (
      tool: string,
      args: Record<string, unknown>,
    ) => Promise<unknown>;
    maxCalls?: number;
  } = {},
) {
  const authorizeTool = vi.fn(async () => options.decision ?? allowed);
  const callTool = vi.fn(
    options.callTool ?? (async (tool, args) => ({ tool, args })),
  );
  const available = options.available ?? [
    "evernote/get_note",
    "evernote/get_attachment",
  ];
  const context = {
    tools: available.map((name) => ({ name, inputSchema: { type: "object" } })),
  };
  const runtime = { authorizeTool, callTool };
  const node = {
    id: "batch",
    type: "tool-call-batch",
    maxCalls: options.maxCalls,
  };
  const execution = {
    input: { calls },
    context,
    executeBuiltIn: vi.fn(),
    runtime,
  };
  return toolCallBatchNodeDefinition.execute!(
    node as never,
    execution as unknown as NodeExecutionContext,
  );
}

describe("tool-call-batch node", () => {
  it("runs sequentially and returns results in the same order as calls", async () => {
    const order: string[] = [];
    const result = await run(
      [
        { tool: "evernote/get_note", arguments: { noteGuid: "note-1" } },
        {
          tool: "evernote/get_attachment",
          arguments: { resourceGuid: "resource-1" },
        },
      ],
      {
        callTool: async (tool, args) => {
          order.push(String(args.noteGuid ?? args.resourceGuid));
          return { tool };
        },
      },
    );

    expect(result).toMatchObject({
      status: "success",
      output: {
        results: [
          {
            tool: "evernote/get_note",
            arguments: { noteGuid: "note-1" },
            output: { tool: "evernote/get_note" },
          },
          {
            tool: "evernote/get_attachment",
            arguments: { resourceGuid: "resource-1" },
            output: { tool: "evernote/get_attachment" },
          },
        ],
      },
    });
    expect(order).toEqual(["note-1", "resource-1"]);
  });

  it("accepts an empty list and rejects malformed or oversized batches", async () => {
    await expect(run([])).resolves.toMatchObject({
      status: "success",
      output: { results: [] },
    });
    await expect(run([null])).resolves.toMatchObject({
      status: "failure",
      error: { code: "TOOL_CALL_BATCH_INVALID" },
    });
    await expect(
      run([{ tool: "evernote/get_note", arguments: {} }], { maxCalls: 1 }),
    ).resolves.toMatchObject({ status: "success" });
    await expect(
      run(
        [
          { tool: "evernote/get_note", arguments: {} },
          { tool: "evernote/get_note", arguments: {} },
        ],
        { maxCalls: 1 },
      ),
    ).resolves.toMatchObject({
      status: "failure",
      error: { code: "TOOL_CALL_BATCH_LIMIT_EXCEEDED" },
    });
  });

  it("requires a declared tool and refuses host ask or deny decisions", async () => {
    await expect(
      run([{ tool: "evernote/delete_note", arguments: {} }]),
    ).resolves.toMatchObject({
      status: "failure",
      error: { code: "TOOL_CALL_INVALID" },
    });
    await expect(
      run([{ tool: "evernote/get_note", arguments: {} }], {
        decision: {
          ...allowed,
          action: "ask",
          reason: "HOST_REQUIRES_CONSENT",
          hostAction: "ask",
        },
      }),
    ).resolves.toMatchObject({
      status: "failure",
      error: { code: "CONSENT_REQUIRED" },
    });
    await expect(
      run([{ tool: "evernote/get_note", arguments: {} }], {
        decision: {
          ...allowed,
          action: "deny",
          reason: "TOOL_DENIED",
          hostAction: "deny",
        },
      }),
    ).resolves.toMatchObject({
      status: "failure",
      error: { code: "TOOL_DENIED" },
    });
  });

  it("stops before later calls when an invocation fails", async () => {
    const callTool = vi
      .fn()
      .mockResolvedValueOnce({ ok: true })
      .mockRejectedValueOnce(new Error("Evernote failed"))
      .mockResolvedValueOnce({ ok: true });
    const result = await run(
      [
        { tool: "evernote/get_note", arguments: { noteGuid: "note-1" } },
        { tool: "evernote/get_note", arguments: { noteGuid: "note-2" } },
        { tool: "evernote/get_note", arguments: { noteGuid: "note-3" } },
      ],
      { callTool },
    );

    expect(result).toMatchObject({
      status: "failure",
      error: { code: "TOOL_CALL_FAILED" },
    });
    expect(callTool).toHaveBeenCalledTimes(2);
  });
});
