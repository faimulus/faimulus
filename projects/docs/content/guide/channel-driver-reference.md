# Channel driver implementation reference

This page contains the detailed operational API, adapter example, discovery rules, and migration procedure. Start with the [channel-driver overview](./channel-drivers) for the lifecycle and trust model.

The server loads trusted driver packages at startup and runs all enabled
channel instances in one process. A driver defines one channel type, such as
`whatsapp`; an instance is one configured account or endpoint of that type.
To add or change a channel driver without restarting the server, call
[`POST /api/workspace/reload`](../reference/http-api.md#workspace-reload) with the appropriate reload credential. The host checks
existing instance configuration against the replacement schema and restarts
only affected enabled instances. Removing a driver requires deleting all of
its configured instances, including disabled ones. A failed cutover rolls
back to the previous driver where possible; any instance that cannot be
restored is listed in `error.details.unavailableInstances`.

During cutover the host drains in-flight calls and temporarily rejects new
submissions and interaction responses from affected drivers. A replacement's
`start()` must not depend on these calls succeeding before activation. Drivers
still run with server privileges; reload does not sandbox them.

## Run and manage channels

Generate and retain a 32-byte data-encryption key:

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
```

Set the result as `CHANNEL_SECRET_KEY`. Set `CHANNEL_SECRET` to a separate long
random value for signed channel callback payloads. Then start the application:

```sh
docker compose up --build
```

Open `http://localhost:8080/channels`. The catalog page creates and enables
instances. The instance page renders the driver's JSON Schema, status,
diagnostics, pairing information, and actions. Dangerous actions require
confirmation. Disabling an instance stops it but retains its configuration,
credentials, and operational data.

The server's channel management endpoints are:

- `GET /api/channels/host/drivers`
- `GET` and `POST /api/channels/host/instances`
- `GET`, `PUT`, and `DELETE /api/channels/host/instances/:id`
- `POST /api/channels/host/instances/:id/actions/:action`
- `GET /api/channels/host/workflows`
- `POST /api/channels/host/instances/:id/messages`
- `POST /api/channels/host/callbacks`

These administration endpoints follow the application's current trusted-network
authentication posture. Do not expose them directly to an untrusted network.

## Create a workspace driver

Use a lower-kebab-case type of at most 63 characters. The default TypeScript
export must be a `ChannelDriverDefinition`, and its `type` must exactly match
`manifest.yaml`:

```ts
import type {
  ChannelDriverDefinition,
  ChannelInstance,
  ChannelStatus,
} from "@faimulus/driver-sdk";

const driver: ChannelDriverDefinition = {
  type: "example",
  displayName: "Example",
  configSchema: {
    type: "object",
    additionalProperties: false,
    required: ["workflowId", "endpoint"],
    properties: {
      workflowId: {
        type: "string",
        "x-faimulus-control": "workflow",
      },
      endpoint: { type: "string", minLength: 1 },
    },
  },
  actions: [
    {
      id: "reconnect",
      label: "Reconnect",
      description: "Reconnect this channel endpoint.",
    },
  ],
  createChannel(context): ChannelInstance {
    let status: ChannelStatus = { state: "starting" };
    return {
      async start() {
        status = { state: "ready", message: "Listening." };
        await context.publishStatus(status);
      },
      async stop() {
        status = { state: "stopped" };
      },
      async status() {
        return status;
      },
      async executeAction(action) {
        if (action !== "reconnect") throw new Error("Unknown action");
      },
      async handleCompletion(completion) {
        // Correlate completion.messageId with durable driver state and deliver output.
        void completion;
      },
    };
  },
};

export default driver;
```

## Driver lifecycle and context

The server validates configuration against `configSchema` before storing it.
`enabled` belongs to the channel runtime and must not be part of driver configuration.
Configuration updates stop and recreate the instance; the driver should acquire
resources in `start()` and release them in `stop()`.

The `ChannelDriverContext` is scoped to one instance:

- `instanceId` is the stable account namespace.
- `config` is the validated JSON configuration.
- `store` is durable, namespaced JSON key/value storage.
- `secrets` is durable, namespaced AES-256-GCM encrypted string storage.
- `dataDirectory` is the only location for driver-owned operational databases.
- `listWorkflows()` supplies workflow choices.
- `submitMessage()` starts an idempotent workflow run and returns its run ID and status.
- `resolveInteractionRequest()` submits an aggregated response to a suspended run.
- `publishStatus()` and `publishEvent()` expose JSON-only state to the server.
- `signal` is aborted when the instance is being stopped.

### Private WhatsApp account linking

Only a trusted, in-process driver with type `whatsapp` can attach a verified
private sender to an account-linked run. Drivers that omit identity metadata
keep their existing channel-only access. The HTTP integration routes are not
an alternative ingress for this metadata.

For each real incoming provider event:

1. Verify the event came from the instance's authenticated WhatsApp
   connection. Reject outbound/self messages and stale/replayed provider
   events. Derive `{ senderId, conversationType }` from provider metadata.
   `senderId` is a stable canonical WhatsApp sender identifier (at most
   256 characters), not a mutable display name, quoted-message author, phone
   number extracted from text, or a group address. Normalize equivalent
   provider IDs consistently; do not guess aliases. Use `"private"` only for
   a verified one-to-one conversation, `"group"` for groups, and omit
   identity entirely if sender or conversation type cannot be verified.
2. Before evaluating text, processing interaction replies or selecting a
   workflow, call `context.handleAccountLinkMessage?.(text, identity)` with
   the raw message text. For `"linked"` or `"rejected"`, stop processing
   and never send the message or code to a workflow, publish it as an event
   or log it. The driver can acknowledge the result without repeating the
   code or identifying the Faimy account. If the host lacks the handler,
   consume the reserved `/faimy-link` command as unsupported. Never
   acknowledge a pairing in a group.
3. Use `context.submitMessage({ messageId, workflowId, input }, identity)`.
   Keep identity separate from workflow input. Correlate each stable
   provider message ID with its verified reply destination; linked results
   and questions must go back only to the same private conversation. Never
   forward them to a group or to another sender.
4. On an interaction reply, derive identity again from that reply's provider
   event. Correlate the reply with the stored question for the same private
   chat, then call
   `context.resolveInteractionRequest(requestId, response, identity)`.
   The host rejects a wrong/unverified sender or group without consuming the
   interaction. Do not reuse identity from the original question for a reply.

The WhatsApp bot's own connection or QR setup is separate from linking the
sender's Faimy account. Keep instance IDs and the channel encryption key stable
while links are in use. Delete and recreate an instance if repurposing it for a
different bot account, so existing links cannot follow the old instance ID.

Submission input, action input/results, events, statuses, and completion data
must remain JSON-serializable. Persist a message-to-run correlation before or
immediately after `submitMessage()`. Treat `handleCompletion()` as idempotent:
the channel runtime deduplicates callbacks, but retry-safe delivery is still required
around process failures.

Drivers may publish `outboundTargetSchema` and `outboundMessageSchema` and
implement `sendMessage()` to start conversations. The server validates both JSON
values and deduplicates the caller's `requestId` before returning the driver
message receipt. Drivers that implement `handleInteractionRequest()` must durably
correlate the request with its conversation before sending questions. Grouped
questions are returned as one object keyed by question ID. Channel requests
always return to their originating instance and default to private and
non-broadcasted. A concurrent direct or channel response is atomically claimed,
so the first valid response wins.

Status presentation supports instructions, warnings, identities, and PNG/SVG
QR images. Action descriptors can include `description`, `dangerous`, and an
input JSON Schema. The generic UI currently renders object properties whose
types are string, number/integer, boolean, enum, or arrays of primitive values.

An instance start or action failure affects that instance only. In contrast, in
strict discovery mode (the default), an invalid manifest, unsafe entrypoint,
duplicate type, or load failure prevents server startup so a deployment cannot
silently omit a driver.

## Add a trusted workspace driver

Application-owned channel drivers use the shared workspace TypeScript contract:

```text
workspace/drivers/channel/example/
|-- manifest.yaml
|-- package.json
`-- driver.ts
```

Lock dependencies for every driver kind at the shared driver root:

```text
workspace/drivers/
|-- package.json
|-- package-lock.json
|-- memory/
|-- provider/
`-- channel/
```

Mount the workspace read-only:

```yaml
services:
  server:
    environment:
      WORKSPACE_SOURCES: '[{"id":"application","path":"/app/workspace","priority":0,"readonly":true}]'
    volumes:
      - type: bind
        source: ./workspace
        target: /app/workspace
        read_only: true
```

At startup and during workspace reload, Faimulus installs missing locked
production dependencies into an application-owned cache below `RUN_DATA_DIR`.
Unchanged versions are reused, and older versions stay available to runs
using an earlier snapshot. Set `WORKSPACE_DRIVER_DEPENDENCY_ROOT` only to use a
preinstalled tree instead. Driver and dependency lifecycle code is fully trusted
and runs with the server's process permissions. Registry access is required when
a new dependency hash is first installed.
