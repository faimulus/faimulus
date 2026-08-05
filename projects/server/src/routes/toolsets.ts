import type { FastifyInstance } from "fastify";
import { errorBody } from "../http/errors";
import {
  createToolsetCatalogFromHttpMcp,
  ToolsetRegistryStore,
} from "@faimulus/core";

/** Registers toolset routes with its host application. */
export function registerToolsetRoutes(
  app: FastifyInstance,
  store: ToolsetRegistryStore,
): void {
  app.get("/api/toolsets", async () =>
    (await store.list()).map((record) => ({
      ...record,
      provider: {
        type: record.provider.type,
        endpointUrl: record.provider.endpointUrl,
      },
    })),
  );

  app.get<{ Params: { name: string } }>(
    "/api/toolsets/:name/tools",
    async (request, reply) => {
      const record = await store.get(request.params.name);
      if (!record)
        return reply
          .status(404)
          .send(errorBody("TOOLSET_NOT_FOUND", "Toolset was not found."));
      const remote = await createToolsetCatalogFromHttpMcp([
        {
          name: record.name,
          url: record.provider.endpointUrl,
          headers: record.provider.authToken
            ? { Authorization: `Bearer ${record.provider.authToken}` }
            : undefined,
        },
      ]);
      try {
        const policies = await store.listPolicies();
        const byName = new Map(
          policies
            .filter(({ toolsetName }) => toolsetName === record.name)
            .map((policy) => [policy.toolName, policy]),
        );
        return (await remote.catalog.get(record.name).listTools()).map(
          (tool) => ({
            ...tool,
            policy: byName.get(tool.name)?.action ?? "ask",
          }),
        );
      } finally {
        await remote.close();
      }
    },
  );
}
