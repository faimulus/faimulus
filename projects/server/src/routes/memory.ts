import type { FastifyInstance } from "fastify";
import {
  FaimulusError,
  type MemoryDriverRegistry,
  type MemoryRegistryStore,
} from "@faimulus/core";
import { errorBody } from "../http/errors";

/** Registers memory routes with its host application. */
export function registerMemoryRoutes(
  app: FastifyInstance,
  drivers: () => MemoryDriverRegistry,
  store: () => MemoryRegistryStore,
): void {
  app.get("/api/memory/drivers", async () =>
    drivers()
      .values()
      .map((definition) => ({
        type: definition.type,
        kind: definition.kind,
        displayName: definition.displayName,
        supportedScopes: [...definition.supportedScopes],
        configSchema: definition.configSchema,
        ...("origin" in definition ? { origin: definition.origin } : {}),
      })),
  );

  app.get("/api/memories", async () => store().list());

  app.get<{ Params: { name: string } }>(
    "/api/memories/:name/content",
    async (request, reply) => {
      let memory;
      try {
        memory = store().catalog().get(request.params.name);
      } catch (error) {
        throw new FaimulusError(
          "MEMORY_NOT_FOUND",
          "Memory was not found.",
          "not-found",
          { cause: error },
        );
      }
      if (memory.kind !== "file")
        return reply
          .status(501)
          .send(
            errorBody(
              "MEMORY_CONTENT_UNSUPPORTED",
              `Content inspection is not supported for ${memory.kind} memory.`,
            ),
          );
      try {
        return {
          kind: memory.kind,
          readonly: memory.readonly,
          content:
            (await memory.read({
              name: request.params.name,
              scope: "named",
            })) ?? null,
        };
      } catch (error) {
        throw new FaimulusError(
          "MEMORY_CONTENT_FAILED",
          "Memory content could not be read.",
          "internal",
          { cause: error },
        );
      }
    },
  );
}
