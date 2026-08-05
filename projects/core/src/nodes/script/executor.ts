import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import ts from "typescript";
import { diagnosticErrorMessage } from "../../errors";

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
 * Creates an isolated VM global, evaluates the compiled module, and invokes
 * its exported `main` function with inputs matched to parameter names.
 */
async function executeRawScriptOutput(
  source: string,
  filePath: string,
  inputs: Record<string, unknown>,
): Promise<unknown> {
  const compiled = compileTypeScriptToCommonJs(source, filePath);
  const localRequire = createRequire(filePath);

  const script = new vm.Script(
    `(function (exports, module, require, __dirname, __filename) {${compiled}\n})`,
    { filename: filePath },
  );

  const vmContext = vm.createContext({
    console,
    fetch: globalThis.fetch,
    FormData: globalThis.FormData,
    Blob: globalThis.Blob,
    URL,
    TextEncoder,
    TextDecoder,
    setTimeout,
    clearTimeout,
    Buffer,
  });

  const wrapper = script.runInContext(vmContext, { timeout: 2000 }) as (
    exports: Record<string, unknown>,
    module: { exports: Record<string, unknown> },
    require: NodeJS.Require,
    __dirname: string,
    __filename: string,
  ) => void;

  const moduleRef = { exports: {} as Record<string, unknown> };
  wrapper(
    moduleRef.exports,
    moduleRef,
    localRequire,
    path.dirname(filePath),
    filePath,
  );

  const mainFn = moduleRef.exports.main;
  if (typeof mainFn !== "function") {
    throw new Error(`Script ${filePath} must export a 'main' function`);
  }

  const paramNames = extractMainParameterNames(source);
  const args =
    paramNames.length > 0
      ? paramNames.map((name) => inputs[name])
      : Object.values(inputs);

  return await (mainFn as (...params: unknown[]) => Promise<unknown> | unknown)(
    ...args,
  );
}

/**
 * Executes a script with a wall-clock timeout and converts compile, runtime,
 * timeout, and success outcomes into the standard node envelope.
 */
export async function executeScript(
  source: string,
  filePath: string,
  inputs: Record<string, unknown>,
  timeoutMs = 30000,
): Promise<import("../../workflow/contracts").NodeExecutionEnvelope> {
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();

  try {
    let timeout: NodeJS.Timeout | undefined;
    const output = await Promise.race([
      executeRawScriptOutput(source, filePath, inputs),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          reject(new Error(`Script timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]).finally(() => {
      if (timeout) clearTimeout(timeout);
    });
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
    const timedOut = diagnosticMessage.includes("timed out");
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
