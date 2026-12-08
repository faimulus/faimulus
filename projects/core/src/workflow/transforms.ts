import vm from "node:vm";
import type {
  NodeInput,
  NodeExecutionMetadata,
  WorkflowContext,
} from "./contracts";

/** Data contract describing node input context. */
export interface NodeInputContext {
  flow: {
    input: unknown;
  };
  nodes: Record<string, { output: unknown; metadata?: NodeExecutionMetadata }>;
  previous: { output: unknown } | null;
  context?: WorkflowContext;
  readState: (field: string, input: string) => unknown;
}

/** Evaluate sandbox expression. */
export function evaluateSandboxExpression(
  expr: string,
  context: Record<string, unknown>,
  description = "expression",
): unknown {
  try {
    const script = new vm.Script(`(${expr})`);
    return script.runInNewContext(context, { timeout: 1000 });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to evaluate ${description} '${expr}': ${message}`);
  }
}

function evaluateExpression(expr: string, context: NodeInputContext): unknown {
  return evaluateSandboxExpression(expr, {
    flow: context.flow,
    nodes: context.nodes,
    previous: context.previous,
    context: context.context,
  });
}

/** Resolves literal and expression-backed node inputs against execution context. */
export function resolveNodeInput(
  input: NodeInput | undefined,
  context: NodeInputContext,
): Record<string, unknown> {
  const resolved: Record<string, unknown> = {};

  for (const [name, field] of Object.entries(input ?? {})) {
    if (field.fromState !== undefined) {
      resolved[name] = context.readState(field.fromState, name);
      continue;
    }
    if ("value" in field) {
      resolved[name] = field.value;
      continue;
    }

    resolved[name] = evaluateExpression(field.expr, context);
  }

  return resolved;
}
