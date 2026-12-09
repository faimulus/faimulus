import type { WorkflowContext } from "../../workflow/contracts";

interface ResourceCache {
  values: Map<string, string>;
  pending: Map<string, Promise<string>>;
}

// Keep in-flight reads out of the workflow context and durable checkpoint.
const caches = new WeakMap<WorkflowContext, ResourceCache>();

export function initializeResourceCache(
  context: WorkflowContext,
  snapshot?: Record<string, string>,
): void {
  caches.set(context, {
    values: new Map(Object.entries(snapshot ?? {})),
    pending: new Map(),
  });
}

export function snapshotResourceCache(
  context: WorkflowContext,
): Record<string, string> | undefined {
  const values = caches.get(context)?.values;
  return values?.size ? Object.fromEntries(values) : undefined;
}

export async function readCachedResource(
  context: WorkflowContext,
  id: string,
  load: () => Promise<string>,
): Promise<string> {
  const cache = caches.get(context);
  if (!cache) throw new Error("Workflow resource cache is unavailable");
  const value = cache.values.get(id);
  if (value !== undefined) return value;

  const pending = cache.pending.get(id);
  if (pending) return pending;

  const read = Promise.resolve().then(load);
  cache.pending.set(id, read);
  try {
    const result = await read;
    cache.values.set(id, result);
    return result;
  } finally {
    cache.pending.delete(id);
  }
}
