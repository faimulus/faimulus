import path from "node:path";
import { Worker } from "node:worker_threads";
import ts from "typescript";
import { diagnosticErrorMessage } from "../../errors";
import { decode, encode } from "./wire.js";

class ScriptTimeoutError extends Error {}

type ScriptReply =
  | { ok: true; output: ReturnType<typeof encode> }
  | { ok: false; message: string };

/**
 * Splits a function parameter list while respecting nested syntax and quoted
 * commas. This supports typed/defaulted parameters without requiring a full AST.
 */
function splitFunctionParams(params: string): string[] {
  const output: string[] = [];
  let current = "";
  let braceDepth = 0;
  let bracketDepth = 0;
  let parenDepth = 0;
  let quote: "'" | '"' | "`" | null = null;

  for (let i = 0; i < params.length; i += 1) {
    const ch = params[i];
    const previous = i > 0 ? params[i - 1] : "";

    if (quote) {
      current += ch;
      if (ch === quote && previous !== "\\") {
        quote = null;
      }
      continue;
    }

    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      current += ch;
      continue;
    }

    if (ch === "{") braceDepth += 1;
    if (ch === "}") braceDepth -= 1;
    if (ch === "[") bracketDepth += 1;
    if (ch === "]") bracketDepth -= 1;
    if (ch === "(") parenDepth += 1;
    if (ch === ")") parenDepth -= 1;

    if (
      ch === "," &&
      braceDepth === 0 &&
      bracketDepth === 0 &&
      parenDepth === 0
    ) {
      output.push(current.trim());
      current = "";
      continue;
    }

    current += ch;
  }

  if (current.trim()) {
    output.push(current.trim());
  }

  return output;
}

/** Extracts named parameters from the supported exported `main` declarations. */
function extractMainParameterNames(source: string): string[] {
  const patterns = [
    /export\s+async\s+function\s+main\s*\(([^)]*)\)/m,
    /export\s+function\s+main\s*\(([^)]*)\)/m,
    /export\s+const\s+main\s*=\s*async\s*\(([^)]*)\)\s*=>/m,
    /export\s+const\s+main\s*=\s*\(([^)]*)\)\s*=>/m,
  ];

  for (const pattern of patterns) {
    const match = source.match(pattern);
    if (!match) {
      continue;
    }

    const rawParams = splitFunctionParams(match[1]);
    return rawParams
      .map((param) =>
        param
          .replace(/^\.\.\./, "")
          .split(":")[0]
          .split("=")[0]
          .trim(),
      )
      .filter(
        (name) =>
          name.length > 0 && !name.startsWith("{") && !name.startsWith("["),
      );
  }

  return [];
}

/** Transpiles workflow TypeScript to CommonJS for execution in the VM wrapper. */
function compileTypeScriptToCommonJs(source: string, filePath: string): string {
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      esModuleInterop: true,
      strict: false,
    },
    fileName: filePath,
    reportDiagnostics: true,
  });

  if (transpiled.diagnostics?.length) {
    const diagnostics = transpiled.diagnostics
      .map((diag) => ts.flattenDiagnosticMessageText(diag.messageText, "\n"))
      .join("; ");
    throw new Error(`Failed to transpile script ${filePath}: ${diagnostics}`);
  }

  return transpiled.outputText;
}

/** Executes script source and returns its raw output without an envelope. */
export async function executeRawScript(
  source: string,
  filePath: string,
  inputs: Record<string, unknown>,
): Promise<unknown> {
  return executeRawScriptOutput(source, filePath, inputs);
}

/**
 * Gives trusted scripts their own event loop so both synchronous execution
 * and outstanding asynchronous work can be stopped.
 */
async function executeRawScriptOutput(
  source: string,
  filePath: string,
  inputs: Record<string, unknown>,
  timeoutMs = 30_000,
  signal?: AbortSignal,
): Promise<unknown> {
  signal?.throwIfAborted();
  const started = performance.now();
  const filename = path.resolve(filePath);
  const compiled = compileTypeScriptToCommonJs(source, filename);
  const paramNames = extractMainParameterNames(source);
  const args =
    paramNames.length > 0
      ? paramNames.map((name) => inputs[name])
      : Object.values(inputs);

  const workerData = { compiled, filename, args: encode(args) };
  const timeoutError = new ScriptTimeoutError(
    `Script timed out after ${timeoutMs}ms`,
  );
  const remaining = timeoutMs - (performance.now() - started);
  if (remaining <= 0) throw timeoutError;
  const worker = new Worker(path.join(__dirname, "worker.js"), { workerData });
  let timeout: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const reply = await new Promise<ScriptReply>((resolve, reject) => {
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", (code) =>
        reject(
          new Error(`Script worker exited without a result (code ${code}).`),
        ),
      );
      timeout = setTimeout(() => reject(timeoutError), remaining);
      if (signal) {
        onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
      }
    });
    if (!reply.ok) throw new Error(reply.message);
    return decode(reply.output);
  } finally {
    if (timeout) clearTimeout(timeout);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
    await worker.terminate();
  }
}

/**
 * Executes a script with a wall-clock timeout and converts compile, runtime,
 * timeout, and success outcomes into the standard node envelope.
 */
export async function executeScript(
  source: string,
  filePath: string,
  inputs: Record<string, unknown>,
  timeoutMs = 30_000,
  signal?: AbortSignal,
): Promise<import("../../workflow/contracts").NodeExecutionEnvelope> {
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();

  try {
    const output = await executeRawScriptOutput(
      source,
      filePath,
      inputs,
      timeoutMs,
      signal,
    );
    const completedAtMs = Date.now();
    return {
      status: "success",
      output,
      metadata: {
        durationMs: completedAtMs - startedAtMs,
        startedAt,
        completedAt: new Date(completedAtMs).toISOString(),
        executor: "script",
      },
    };
  } catch (error) {
    const completedAtMs = Date.now();
    const diagnosticMessage = diagnosticErrorMessage(error);
    const timedOut = error instanceof ScriptTimeoutError;
    return {
      status: "failure",
      error: {
        code: timedOut ? "TIMEOUT" : "SCRIPT_EXECUTION_FAILED",
        category: "internal",
        message: timedOut
          ? "Script execution timed out."
          : "Script execution failed.",
        diagnosticMessage,
      },
      metadata: {
        durationMs: completedAtMs - startedAtMs,
        startedAt,
        completedAt: new Date(completedAtMs).toISOString(),
        executor: "script",
      },
    };
  }
}
