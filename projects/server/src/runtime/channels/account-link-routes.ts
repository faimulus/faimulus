import { FaimulusError, type ChannelAccountLinks } from "@faimulus/core";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ResourceAccess } from "../authorization/access";

declare module "fastify" {
  interface FastifyContextConfig {
    logRequests?: boolean;
  }
}

type InstanceParams = { Params: { instanceId: string } };
const path = "/api/channels/whatsapp/:instanceId/account-link";

export function registerChannelAccountLinkRoutes(
  app: FastifyInstance,
  links: ChannelAccountLinks,
  access: ResourceAccess,
): void {
  function principal(request: FastifyRequest, startInstanceId?: string) {
    const user = access.principal(request.headers);
    if (user?.type !== "user") {
      if (startInstanceId !== undefined)
        request.log.info(
          {
            requestId: request.id,
            instanceId: startInstanceId,
            operation: "start",
            result: "rejected",
            reason: "principal_required",
          },
          "WhatsApp personal MCP pairing",
        );
      throw new FaimulusError(
        "PRINCIPAL_REQUIRED",
        "A trusted user identity is required.",
        "unauthenticated",
      );
    }
    return user.id;
  }

  app.post<InstanceParams>(`${path}/start`, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const { instanceId } = request.params;
    const pairing = links.start(
      instanceId,
      principal(request, instanceId),
      request.id,
    );
    return reply.status(201).send(pairing);
  });
  app.get<InstanceParams>(
    path,
    { config: { logRequests: false } },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      return links.status(request.params.instanceId, principal(request));
    },
  );
  app.put<InstanceParams & { Body: { allowedTools: string[] } }>(
    path,
    {
      schema: {
        body: {
          type: "object",
          required: ["allowedTools"],
          additionalProperties: false,
          properties: {
            allowedTools: {
              type: "array",
              maxItems: 3,
              uniqueItems: true,
              items: { type: "string", minLength: 1, maxLength: 128 },
            },
          },
        },
      },
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      return links.setTools(
        request.params.instanceId,
        principal(request),
        request.body.allowedTools,
      );
    },
  );
  app.delete<InstanceParams>(path, async (request, reply) => {
    links.disconnect(request.params.instanceId, principal(request));
    return reply.status(204).send();
  });
}
