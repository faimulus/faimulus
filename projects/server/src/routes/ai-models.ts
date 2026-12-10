import type { FastifyInstance } from "fastify";
import type { AiModelRegistryStore, AiProviderRegistry } from "@faimulus/core";

/** Registers AI model routes with its host application. */
export function registerAiModelRoutes(
  app: FastifyInstance,
  providers: () => AiProviderRegistry,
  store: () => AiModelRegistryStore,
): void {
  app.get("/api/ai/providers", async () =>
    providers()
      .values()
      .map(({ type, displayName, configSchema, ...definition }) => ({
        type,
        displayName,
        configSchema,
        ...("origin" in definition ? { origin: definition.origin } : {}),
      })),
  );
  app.get("/api/ai/models", async () => store().list());
}
