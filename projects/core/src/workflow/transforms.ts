import vm from "node:vm";
import { FaimulusError } from "../errors";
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
  readResource?: (id: string) => Promise<unknown>;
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

function selectInput(
  source: unknown,
  selector: true | string,
  label: string,
): unknown {
  if (selector === true) return source;
  if (
    source !== null &&
    typeof source === "object" &&
    Object.hasOwn(source, selector)
  )
    return (source as Record<string, unknown>)[selector];
  throw new FaimulusError(
    "WORKFLOW_INPUT_FIELD_MISSING",
    `${label}: missing field '${selector}'`,
    "unprocessable",
  );
}

/** Resolves node inputs and waits for any referenced resources. */
export async function resolveNodeInput(
  input: NodeInput | undefined,
  context: NodeInputContext,
): Promise<{ input: Record<string, unknown> }> {
  const resolved = Object.fromEntries(
    Object.keys(input ?? {}).map((name) => [name, undefined]),
  ) as Record<string, unknown>;
  const reads: (() => Promise<void>)[] = [];

  for (const [name, field] of Object.entries(input ?? {})) {
    if (field.fromInput !== undefined) {
      resolved[name] = selectInput(
        context.flow.input,
        field.fromInput,
        `fromInput for '${name}'`,
      );
    } else if (field.fromPrevious !== undefined) {
      if (!context.previous)
        throw new FaimulusError(
          "WORKFLOW_PREVIOUS_UNAVAILABLE",
          `fromPrevious for '${name}' requires exactly one active predecessor`,
          "unprocessable",
        );
      resolved[name] = selectInput(
        context.previous.output,
        field.fromPrevious,
        `fromPrevious for '${name}'`,
      );
    } else if (field.fromResource !== undefined) {
      const readResource = context.readResource;
      if (!readResource) throw new Error("Workflow resources are unavailable");
      const id = field.fromResource;
      reads.push(async () => {
        resolved[name] = await readResource(id);
      });
    } else if (field.fromState !== undefined) {
      resolved[name] = context.readState(field.fromState, name);
    } else if ("value" in field) {
      resolved[name] = field.value;
    } else {
      resolved[name] = evaluateExpression(field.expr, context);
    }
  }

  // Drain all reads even on failure, so no read outlives this node.
  if (reads.length > 0) {
    for (const result of await Promise.allSettled(reads.map((read) => read())))
      if (result.status === "rejected") throw result.reason;
  }
  // An expression may produce a callable input field named "then".
  return { input: resolved };
}
