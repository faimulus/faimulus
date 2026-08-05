import type { AiModelCatalog } from "../../ai/catalog";
import type { AiProviderRegistry } from "../../ai/provider";

/** Persisted representation of AI model. */
export interface AiModelRecord {
  role: string;
  provider: string;
  providerType: string;
  config: Record<string, unknown>;
}

/** Runtime definition of remote AI model. */
export interface RemoteAiModelDefinition {
  role: string;
  provider: string;
  config: Record<string, unknown>;
}

/** Persistence contract for AI model registry. */
export interface AiModelRegistryStore {
  list(): Promise<AiModelRecord[]>;
  createCatalog(providers: AiProviderRegistry): Promise<AiModelCatalog>;
  remoteModels(): Promise<RemoteAiModelDefinition[]>;
  close(): void;
}
