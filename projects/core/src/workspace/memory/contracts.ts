import type { MemoryCatalog } from "../../memory/catalog";
import type { MemoryKind, MemoryScope } from "@faimulus/driver-sdk";
import type { WorkspaceOrigin } from "../sources";

/** Persisted representation of memory. */
export interface MemoryRecord {
  name: string;
  type: string;
  kind: MemoryKind;
  supportedScopes: readonly MemoryScope[];
  description?: string;
  visibility?: "private" | "shared";
  config: Record<string, unknown>;
  origin: WorkspaceOrigin;
}

/** Persistence contract for memory registry. */
export interface MemoryRegistryStore {
  list(): Promise<MemoryRecord[]>;
  catalog(): MemoryCatalog;
  close(): void | Promise<void>;
}
