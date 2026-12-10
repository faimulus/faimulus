import type { LocalFaimulusClient } from "@faimulus/core";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { errorBody } from "../../http/errors";

/** Registers host administration separately from channel and webhook authentication. */
export function registerSharedPermissionRoutes(
  app: FastifyInstance,
  client: LocalFaimulusClient,
  isAdmin: (request: FastifyRequest) => boolean,
): void {
  const onRequest = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!isAdmin(request))
      return reply
        .status(401)
        .send(
          errorBody(
            "CHANNEL_PERMISSION_ADMIN_KEY_REQUIRED",
            "A valid channel permission administrator key is required.",
          ),
        );
  };
  const base = "/api/channels/host/shared-permission-sets";
  const sets = client.sharedPermissionSets;
  app.get(base, { onRequest }, async () => sets.list());
  app.post<{ Body: { name: string } }>(
    base,
    { onRequest, schema: { body: stringBody("name") } },
    async ({ body }, reply) => reply.status(201).send(sets.create(body.name)),
  );
  app.patch<{ Params: { setId: string }; Body: { name: string } }>(
    `${base}/:setId`,
    { onRequest, schema: { body: stringBody("name") } },
    async ({ params, body }) => sets.rename(params.setId, body.name),
  );
  app.delete<{ Params: { setId: string } }>(
    `${base}/:setId`,
    { onRequest },
    async ({ params }, reply) => {
      sets.delete(params.setId);
      return reply.status(204).send();
    },
  );
  app.post<{ Params: { setId: string }; Body: { tool: string } }>(
    `${base}/:setId/items`,
    { onRequest, schema: { body: stringBody("tool") } },
    async ({ params, body }, reply) =>
      reply
        .status(201)
        .send(await client.addSharedPermissionItem(params.setId, body.tool)),
  );
  app.delete<{ Params: { setId: string; itemId: string } }>(
    `${base}/:setId/items/:itemId`,
    { onRequest },
    async ({ params }, reply) => {
      sets.deleteItem(params.setId, params.itemId);
      return reply.status(204).send();
    },
  );
  const assignments =
    "/api/channels/host/instances/:instanceId/shared-permission-sets";
  const assignment = `${assignments}/:setId`;
  type AssignmentParams = { instanceId: string; setId: string };
  type Selection = { approvedItemIds: string[] };
  const selectionBody = {
    type: "object",
    required: ["approvedItemIds"],
    properties: {
      approvedItemIds: {
        type: "array",
        items: { type: "string", minLength: 1 },
      },
    },
  };
  app.get<{ Params: { instanceId: string } }>(
    assignments,
    { onRequest },
    async ({ params }) => client.channelSharedPermissionSets(params.instanceId),
  );
  app.post<{ Params: AssignmentParams; Body: Selection }>(
    assignment,
    { onRequest, schema: { body: selectionBody } },
    async ({ params, body }, reply) =>
      reply
        .status(201)
        .send(
          sets.setInstanceSelection(
            params.instanceId,
            params.setId,
            body.approvedItemIds,
            "attach",
          ),
        ),
  );
  app.put<{ Params: AssignmentParams; Body: Selection }>(
    `${assignment}/approvals`,
    { onRequest, schema: { body: selectionBody } },
    async ({ params, body }) =>
      sets.setInstanceSelection(
        params.instanceId,
        params.setId,
        body.approvedItemIds,
        "update",
      ),
  );
  app.delete<{ Params: AssignmentParams }>(
    assignment,
    { onRequest },
    async ({ params }, reply) => {
      client.detachChannelSharedPermissionSet(params.instanceId, params.setId);
      return reply.status(204).send();
    },
  );

  const attachment = `${base}/:setId/workflows/:workflowId`;
  app.put<{ Params: { setId: string; workflowId: string } }>(
    attachment,
    { onRequest },
    async ({ params }) =>
      client.attachSharedPermissionSet(params.setId, params.workflowId),
  );
  app.delete<{ Params: { setId: string; workflowId: string } }>(
    attachment,
    { onRequest },
    async ({ params }, reply) => {
      sets.detach(params.setId, params.workflowId);
      return reply.status(204).send();
    },
  );
}

function stringBody(field: "name" | "tool") {
  return {
    type: "object",
    additionalProperties: false,
    required: [field],
    properties: { [field]: { type: "string", minLength: 1 } },
  };
}
