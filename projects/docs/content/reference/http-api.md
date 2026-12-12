# HTTP API

All error responses use `{ "error": { "code": string, "message": string, "requestId": string, "details"?: unknown } }` unless a separately deployed service documents otherwise. The same correlation ID is returned in `x-request-id`. Production omits private diagnostic causes; non-production may include the cause under `details`.

With [resource isolation](../operations/security-and-recovery.md#resource-isolation-behind-faimy) enabled, run, interaction, schedule, and workspace memory inspection requests require an authenticated resource principal. Lists are scoped to that principal, and another owner's records are not found by ID. The application bearer key alone does not identify a user.

## Server health and runs

| Method | Path                     | Result                                                                              |
| ------ | ------------------------ | ----------------------------------------------------------------------------------- |
| `GET`  | `/health`                | `{ "status": "ok" }`                                                                |
| `GET`  | `/ready`                 | `{ "status": "ready" }`, or HTTP 503 with degraded workspace issues                 |
| `POST` | `/api/runs`              | Execute `{ workflowId, input?, authorizationToken?, sessionId? }` synchronously     |
| `POST` | `/api/runs/async`        | Add `debug?`, `callbackUrl?`, and `interactionRequest?`; returns `202` and location |
| `GET`  | `/api/runs/:id`          | Public durable run; `202` while active, `200` terminal, `404` missing               |
| `GET`  | `/api/runs/:id/export`   | Download a redacted run bundle as JSON or ZIP while the run is retained             |
| `POST` | `/api/runs/:id/continue` | Advance a paused debug run                                                          |
| `POST` | `/api/runs/:id/cancel`   | Cancel queued, active, paused, or suspended work                                    |

`workflowId` selects the effective discovered workflow after workspace source priorities are applied. Filesystem paths are not accepted by the run API. A public run includes timestamps, result/error, continuation, callback delivery state, node states, and status URL.

`GET /api/runs/:id/export?format=json|zip` defaults to JSON. It includes the run input, result/error, node states, ordered run events, available workflow definition, and uploaded-file metadata. ZIP exports include file bytes persisted with the run. Secret-like fields and workflow-declared password inputs are redacted. Queued and running runs return `409`; successful, failed, cancelled, paused, and suspended runs can be exported. Run exports are generated from retained run records and expire with them.

Async run `nodeStates` are keyed by workflow node ID. When an `agent-request` provider reports `creditsUsed`, that value appears in the node snapshot's `metadata.creditsUsed`; it is omitted when usage is unavailable. The workflow aggregate remains in `result.metadata.creditsUsed`.

```json
{
  "nodeStates": {
    "agent-node-id": {
      "state": "completed",
      "metadata": { "creditsUsed": 1.25 }
    }
  },
  "result": {
    "metadata": { "creditsUsed": 1.25 }
  }
}
```

Layered workspace descriptors and registry records include `origin: { sourceId, readonly }`. This provenance appears on webhook and schedulable-workflow descriptors, channel workflow descriptors, workspace-loaded driver descriptors, AI models, memories, and toolsets. Programmatically registered drivers may omit it.

Async debug runs move in `paused`/`running` transitions and only advance after `POST /api/runs/:id/continue`.

## Webhooks

| Method | Path                             | Result                                        |
| ------ | -------------------------------- | --------------------------------------------- |
| `GET`  | `/api/webhooks`                  | Manifest-derived webhook descriptors          |
| `GET`  | `/api/webhooks/:id/workflow`     | Return the workflow graph                     |
| `GET`  | `/api/webhooks/:id/runs`         | Active runs for that workflow                 |
| `GET`  | `/api/webhooks/:id/runs/history` | Authenticated, paginated terminal run history |
| `POST` | `/api/webhooks/:id`              | Manifest-selected sync or async execution     |
| `POST` | `/api/webhooks/:id/async`        | Optional additional async endpoint            |

Request shape is manifest-specific JSON or multipart form data. Async acceptance returns `{ runId, status, statusUrl }` with `202` and `Location`.

Terminal run history requires `Authorization: Bearer <api-key>` and accepts optional `limit` (1–500, default 100) and opaque `cursor` query parameters. It returns `{ runs, nextCursor }`; use the next cursor until it is `null`.

## Workflow catalog

| Method | Path                              | Result                                                     |
| ------ | --------------------------------- | ---------------------------------------------------------- |
| `GET`  | `/api/workflows`                  | All workflows with `triggers` (webhook, schedule, tool)    |
| `GET`  | `/api/workflows/:id/graph`        | Workflow graph for any workflow, with or without a webhook |
| `GET`  | `/api/workflows/:id/runs`         | Active runs for that workflow                              |
| `GET`  | `/api/workflows/:id/runs/history` | Authenticated, paginated terminal run history              |

Workflow graph responses include optional node-level `reads` and `writes`
arrays for declared state bindings. The arrays contain field names only, not
the values from any run. They do not change the graph's execution edges.

When a workflow declares lazy resources, its graph includes a top-level
`resources` object keyed by resource name. Entries describe the resource type
and its memory source binding, not other arguments or loaded contents.
`GET /api/workflows` includes `toolName` when the manifest publishes the
workflow as a tool. This name may differ from the workflow ID.

Synchronous webhook calls are recorded as runs unless the manifest sets `webhook.recordRuns: false`.

Example multipart request:

```http
POST /api/webhooks/book-document HTTP/1.1
Authorization: Bearer <application-api-key>
Content-Type: multipart/form-data; boundary=----faimulus

------faimulus
Content-Disposition: form-data; name="prompt"

Summarize the attached files.
------faimulus
Content-Disposition: form-data; name="attachments"; filename="report.pdf"
Content-Type: application/pdf

<binary bytes>
------faimulus--
```

Async webhook interactions default to public and non-broadcasted. Poll `statusUrl`;
a suspended run includes `interactionRequest` with its request ID, questions,
`private`, `broadcasted`, and creation time. Set
`X-Faimulus-Interaction-Private` or
`X-Faimulus-Interaction-Broadcasted` to the literal `true` or `false` to override
those defaults.

Webhook execution calls require `Authorization: Bearer <api-key>`. Without resource isolation, the key from `APPLICATION_API_KEY` grants the application principal access to every declared workflow capability. With isolation enabled, use the application key with the trusted user identity header, or a provisioned service key without a user header.

## Manual workflow authorization

| Method | Path                                       | Result                                                                  |
| ------ | ------------------------------------------ | ----------------------------------------------------------------------- |
| `POST` | `/api/workflows/validate`                  | Validate a workflow package against the active runtime schemas          |
| `POST` | `/api/workflows/reload`                    | Reload workflow packages from configured workspace sources              |
| `GET`  | `/api/workflows/:id/authorization/preview` | Trusted proxy principal and capabilities entitled for the workflow      |
| `POST` | `/api/workflows/:id/authorization`         | Exchange `{ capabilityIds }` for a five-minute, single-use launch token |

The authorization exchange requires a principal from `TRUSTED_IDENTITY_HEADER` and rejects capability IDs outside that principal's grants. Pass the returned token as `authorizationToken` to `POST /api/runs` or `POST /api/runs/async`; it is bound to the workflow and principal.

Without resource isolation, workflow reload requires a valid bearer API key or a trusted identity header. With isolation enabled, use `Authorization: Bearer <ISOLATION_ADMIN_API_KEY>` without an identity header. Discovery is strict and atomic: a failed reload leaves the active workflow set unchanged. Applications using the core runtime can request the same operation with `application.workflows.reload()`.

Workflow validation uses the same loader and node registry as discovery. Submit `{ id, manifestYaml, flowYaml, assets }`, where `assets` maps workflow-relative text-file paths to their contents. The response is `{ valid, issues }`; validation does not publish the package or change the active workflow set.

## Workspace reload

`POST /api/workspace/reload` requires `Authorization: Bearer <APPLICATION_API_KEY>` without resource isolation, or `Authorization: Bearer <ISOLATION_ADMIN_API_KEY>` with isolation enabled. It takes no request body and reloads workflows, registry configuration, and drivers from the configured workspace sources. The equivalent core API is `application.workspace.reload()`.

On success it returns `200` with `{ "status": "reloaded", "workflowCount": 42 }`. An invalid key returns `401 API_KEY_REQUIRED` without isolation or `403 ISOLATION_ADMIN_REQUIRED` with isolation enabled. A failed reload returns `503 WORKSPACE_RELOAD_FAILED` without publishing the candidate. A failed channel cutover can also report `error.details.unavailableInstances` if the server could not restore affected instances. See [workspace configuration](../operations/configuration.md#server) for snapshot behavior and restart requirements.

## Authorization registry

| Method | Path                                       | Result                                                         |
| ------ | ------------------------------------------ | -------------------------------------------------------------- |
| `GET`  | `/api/authorization/principals`            | Principal IDs and their configured grants                      |
| `PUT`  | `/api/authorization/principals/:id/grants` | Replace a principal's grants with `{ grants }`                 |
| `GET`  | `/api/authorization/api-keys`              | Fixed API-key metadata including principal ID and env var name |

## Schedules and interaction requests

| Method   | Path                                       | Result                                                               |
| -------- | ------------------------------------------ | -------------------------------------------------------------------- |
| `GET`    | `/api/scheduled-workflows`                 | Scheduling-eligible descriptors                                      |
| `GET`    | `/api/schedules`                           | All schedules                                                        |
| `GET`    | `/api/schedules/:id`                       | One schedule                                                         |
| `POST`   | `/api/schedules`                           | Create a one-time or interval schedule; `201`                        |
| `PATCH`  | `/api/schedules/:id`                       | Update enabled state, input, or cadence fields accepted by the route |
| `DELETE` | `/api/schedules/:id`                       | Delete; `204`                                                        |
| `GET`    | `/api/interaction-requests?status=pending` | Pending non-private requests                                         |
| `GET`    | `/api/interaction-requests/:id`            | One pending request                                                  |
| `POST`   | `/api/interaction-requests/:id/resolve`    | Resolve with `{ response }` and continue the run                     |

`POST /api/runs/async`, schedule creation, and schedule updates accept
`interactionRequest: { private, broadcasted }`. Direct runs default both fields
to `false`; schedules default to `{ private: false, broadcasted: true }`.
Add `withPrivate=true` to the pending-list query to include private requests.
Add `broadcasted=true` to return only broadcasted requests; both filters can be
combined.

## MCP toolset registry

| Method   | Path                                   | Result                                                            |
| -------- | -------------------------------------- | ----------------------------------------------------------------- |
| `GET`    | `/api/toolsets`                        | Configured HTTP MCP records loaded from `config/toolsets.yaml`    |
| `GET`    | `/api/toolsets/:name/tools`            | Discover remote tools for one configured toolset with host policy |
| `GET`    | `/api/toolsets/:name/connection`       | Current trusted user's bearer connection status                   |
| `PUT`    | `/api/toolsets/:name/connection`       | Save or replace the current user's encrypted bearer token         |
| `DELETE` | `/api/toolsets/:name/connection`       | Remove the current user's bearer connection                       |
| `GET`    | `/api/toolsets/:name/oauth/connection` | Current trusted user's OAuth connection status                    |
| `POST`   | `/api/toolsets/:name/oauth/start`      | Start OAuth and return the browser authorization URL              |
| `POST`   | `/api/toolsets/:name/oauth/callback`   | Complete OAuth using an explicitly named toolset                  |
| `POST`   | `/api/oauth/callback`                  | Complete OAuth using the toolset stored with its state            |
| `DELETE` | `/api/toolsets/:name/oauth/connection` | Disconnect the current trusted user                               |

Records identify a streamable HTTP endpoint and either an authorization-token environment variable, OAuth configuration, or a per-user bearer credential. Toolsets are loaded once at startup from workspace config. OAuth and bearer connection status, save, disconnect, and tool discovery require the configured trusted identity header; OAuth callback is bound to its stored one-time state. Connection-token responses never include the credential.

## Authenticated channel integration

These server routes require `Authorization: Bearer <integration secret>` for the `:channelId` registry entry.

| Method | Path                                                                           | Result                                  |
| ------ | ------------------------------------------------------------------------------ | --------------------------------------- |
| `GET`  | `/api/channel-integrations/:channelId/workflows`                               | Available workflow descriptors          |
| `POST` | `/api/channel-integrations/:channelId/runs`                                    | Enqueue a channel-correlated run; `202` |
| `POST` | `/api/channel-integrations/:channelId/interaction-requests/:requestId/resolve` | Resolve a request scoped to an instance |

Run submissions contain `workflowId`, `channelInstanceId`, `messageId`, `input`,
and optional `interactionRequest`. Channel interactions always return to their
originating channel and default to `{ private: true, broadcasted: false }`. The
server fixes the callback URL from its registry and derives idempotency from
instance/message identity.

## Faimy: link a private WhatsApp sender

These are account self-service routes. The authenticated Faimy proxy must strip
any client-supplied identity header, then set the configured
`TRUSTED_IDENTITY_HEADER` to the same user ID used by the MCP connection API.
With resource isolation enabled, the proxy also supplies the application bearer
credential, as it does for the MCP connection API.
Do not expose Faimulus directly or forward its operator/run-inspection endpoints
to ordinary users. None of the following routes accepts a user ID, sender ID,
or MCP credential from Faimy.

| Method   | Path                                                    | Result                                                                                                           |
| -------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `POST`   | `/api/channels/whatsapp/:instanceId/account-link/start` | `201` with `{ code, expiresAt }`; no body required                                                               |
| `GET`    | `/api/channels/whatsapp/:instanceId/account-link`       | `200` with `{ linked, allowedTools, availableTools, pairingExpiresAt? }`                                         |
| `PUT`    | `/api/channels/whatsapp/:instanceId/account-link`       | Replace consent with `{ "allowedTools": ["google_calendar/list_events"] }`; returns the same status shape as GET |
| `DELETE` | `/api/channels/whatsapp/:instanceId/account-link`       | `204`; delete the caller's link and cancel their pending code for this instance                                  |

Show the authenticated user `/faimy-link <code>` and the target WhatsApp account
for the selected instance. The user sends that exact command in a one-to-one
chat with the instance, not to a group. Codes expire after five minutes, are
single-use, and a new code replaces the caller's previous pending code for the
instance. Do not retain, log, or put a code in a URL. Poll GET until `linked` is
true; it never returns the code or WhatsApp sender ID. A new link has no tool
consent. `availableTools` is the current channel profile, not the status of the
user's Google/YouTube connection or any workflow. Send an empty array to revoke
all tool consent without unlinking. Lists use exact, case-sensitive names; no
wildcards. The connection endpoints in [MCP toolset registry](#mcp-toolset-registry)
still manage provider credentials independently.

Missing trusted identity returns `401`; starting on an unavailable instance
or changing consent without a link returns `404`. Starting while linked
returns `409`; to replace a sender, disconnect first. Invalid tool selections
return `400`. Disconnect is idempotent and does not disconnect the underlying
Google or YouTube account. HTTP channel-integration submissions cannot assert
WhatsApp sender identity or run with personal connections. This feature
requires the [hosted WhatsApp driver contract](../guide/channel-driver-reference#private-whatsapp-account-linking).

## Channel management API

With resource isolation enabled, use the `ISOLATION_ADMIN_API_KEY` bearer credential for these management routes, including the channel workflow catalog. Permission-specific routes can use the separate permission admin key described below. Callbacks always use signature authentication instead.

| Method                   | Path                                               | Result                                                        |
| ------------------------ | -------------------------------------------------- | ------------------------------------------------------------- |
| `GET`                    | `/api/channels/host/drivers`                       | Driver schemas and actions                                    |
| `GET` / `POST`           | `/api/channels/host/instances`                     | List or create instances                                      |
| `GET` / `PUT` / `DELETE` | `/api/channels/host/instances/:id`                 | Read, replace configuration, or remove                        |
| `POST`                   | `/api/channels/host/instances/:id/actions/:action` | Execute a driver action with optional `input`                 |
| `GET`                    | `/api/channels/host/workflows`                     | Workflow descriptors available to channel instances           |
| `POST`                   | `/api/channels/host/instances/:id/messages`        | Send `{ requestId, target, message }`; returns `202`          |
| `POST`                   | `/api/channels/host/callbacks`                     | Signed completion/interaction-request callback; returns `204` |

Channel workflow completions are normally delivered in-process. The callback endpoint requires `X-Faimulus-Signature: sha256=<hex>` over the exact JSON body.

### Local channel tool permissions

Send `Authorization: Bearer <channel-permission-admin-key>` from the trusted backend for the following management calls. Configure the secret with `CHANNEL_PERMISSION_ADMIN_KEY`, not `APPLICATION_API_KEY`, and do not send it to the browser. In isolation mode, `ISOLATION_ADMIN_API_KEY` also serves as the permission admin key if `CHANNEL_PERMISSION_ADMIN_KEY` is unset. Without a permission admin key, shared set management and shared selection changes are unavailable.

Shared set paths below are relative to `/api/channels/host/shared-permission-sets`.

| Method | Relative path                   | Body and response                                                                             |
| ------ | ------------------------------- | --------------------------------------------------------------------------------------------- |
| GET    | (collection)                    | `200`, array of sets with `items` and `attachments`                                           |
| POST   | (collection)                    | `{"name":"Calendar – read"}` → `201`, `{"id":"<set-id>","name":"Calendar – read"}`            |
| PATCH  | `/:setId`                       | `{"name":"Calendar – read only"}` → `200`, updated `{id,name}`                                |
| DELETE | `/:setId`                       | `204`, removes the set and its attachments and selections                                     |
| POST   | `/:setId/items`                 | `{"tool":"calendar/list_events"}` → `201`, `{"id":"<item-id>","tool":"calendar/list_events"}` |
| DELETE | `/:setId/items/:itemId`         | `204`, removes the item and its selections                                                    |
| PUT    | `/:setId/workflows/:workflowId` | No body → `200`, `{"id":"<attachment-id>","workflowId":"briefing"}`                           |
| DELETE | `/:setId/workflows/:workflowId` | `204`, detaches the set and clears selections for that attachment                             |

For example, after creating a set, adding a tool, and attaching the set to two published workflows, the collection returns:

```json
[
  {
    "id": "<set-id>",
    "name": "Calendar – read",
    "items": [{ "id": "<item-id>", "tool": "calendar/list_events" }],
    "attachments": [
      { "id": "<attachment-id>", "workflowId": "briefing" },
      { "id": "<another-attachment-id>", "workflowId": "planning" }
    ]
  }
]
```

Use an exact registered `<toolset>/<tool>` or `workflow/<tool-name>`; the latter uses the name under the published manifest's `tool`, not the workflow ID. Wildcards and bare toolset names return `400`. For user-authenticated MCP toolsets, registration uses host-configured names in `allowedTools`, or exact tool names in `policies` if no allowlist is configured. It does not connect as the administrator. Adding a duplicate tool to the same set returns `409`. Replace a tool by deleting the old item and adding the new one. Repeating an attachment PUT preserves its ID; detaching and attaching again does not.

For Faimy's per-channel editor, use `GET /api/channels/host/workflows` to list published workflows and their active manifest `permissions: [{id,tool,optional}]`. Then use `GET /api/channels/host/instances/:id/workflows/:workflowId/permission-profile` for the selected channel and workflow:

```http
GET /api/channels/host/instances/support/workflows/briefing/permission-profile HTTP/1.1
Authorization: Bearer <channel-permission-admin-key>
```

Example `200` response:

```json
{
  "permissionIds": null,
  "sharedPermissionIds": [],
  "allowWithoutConsent": [],
  "sharedPermissions": [
    {
      "id": "<profile-permission-id>",
      "tool": "calendar/list_events",
      "set": { "id": "<set-id>", "name": "Calendar – read" }
    }
  ]
}
```

Treat the IDs in `sharedPermissions` as opaque. Use those IDs, not the item IDs from set management, for the checkboxes and profile PUT. For example, to keep the default manifest behavior and enable the shared item:

```http
PUT /api/channels/host/instances/support/workflows/briefing/permission-profile HTTP/1.1
Authorization: Bearer <channel-permission-admin-key>
Content-Type: application/json

{"permissionIds":null,"sharedPermissionIds":["<profile-permission-id>"]}
```

PUT requires `permissionIds` (array of manifest IDs or `null`) and accepts optional `sharedPermissionIds` and `allowWithoutConsent` arrays. The `200` response echoes `permissionIds` and only the optional fields supplied in the request, with duplicates removed from those optional arrays. Use `permissionIds: []` to disable the explicitly optional manifest permissions, or `null` to restore manifest defaults. Omitting an optional field keeps its saved value; use `[]` to clear it. An invalid selection or consent rule returns `400` without changing the profile. After a stale shared ID error, reload the profile catalog rather than reusing the old ID. An authorized DELETE on the same path clears all profile fields and returns `204`; it does not change direct Shared Tool Set assignments.

#### Allow a tool call without confirmation

`allowWithoutConsent` is a list of exact, case-sensitive, fully qualified tool names for the channel instance and workflow in the path. Each entry is an `allow` rule for consent only. Use `workflow/<published-tool-name>` for a workflow tool and `<toolset>/<tool>` for an MCP tool. Bare names and wildcards return `400 INVALID_CHANNEL_CONSENT_TOOL`.

For example, if the briefing workflow already has access to `workflow/current-date-time`, allow calls without confirmation on the `support` instance:

```http
PUT /api/channels/host/instances/support/workflows/briefing/permission-profile HTTP/1.1
Authorization: Bearer <channel-permission-admin-key>
Content-Type: application/json

{"permissionIds":null,"allowWithoutConsent":["workflow/current-date-time"]}
```

The `200` response echoes that body. This field replaces the full list: to remove one rule, send the remaining names. To remove the only rule without resetting the rest of the profile:

```http
PUT /api/channels/host/instances/support/workflows/briefing/permission-profile HTTP/1.1
Authorization: Bearer <channel-permission-admin-key>
Content-Type: application/json

{"permissionIds":null,"allowWithoutConsent":[]}
```

In both examples, `null` preserves the default manifest behavior; send the current `permissionIds` instead if the profile has a custom selection to retain. The rule does not make a tool available or override argument scopes, host `deny`, manifest `consent: always-ask`, or MCP identity and connection requirements. Manifest declarations still take precedence over shared selections. The rule applies only to local runs of the selected workflow, not nested workflows, external channel integrations, or web chat. Faimulus rechecks the rule at invocation, including after a run resumes; it does not create a reusable approval grant.

Without resource isolation, the application API key works for profile GET, manifest-only PUT, and DELETE when there are no shared selections or consent rules. PUT with either optional field (including an empty array), and DELETE of a profile with a shared selection or consent rule, require the channel permission administrator key; the application key receives `403` for those changes. With isolation enabled, the application key cannot manage local channel profiles.

### Direct Shared Tool Set assignments to channel instances

All four routes require `Authorization: Bearer <channel-permission-admin-key>`
from the trusted Faimy backend. Do not expose the key to browsers. If the Faimy
gateway uses a method/path allowlist, allow these entries:

| Method | Path                                                                               | Success                                            |
| ------ | ---------------------------------------------------------------------------------- | -------------------------------------------------- |
| GET    | `/api/channels/host/instances/:instanceId/shared-permission-sets`                  | `200`, array of assignments (possibly empty)       |
| POST   | `/api/channels/host/instances/:instanceId/shared-permission-sets/:setId`           | `201`, new assignment                              |
| PUT    | `/api/channels/host/instances/:instanceId/shared-permission-sets/:setId/approvals` | `200`, updated assignment                          |
| DELETE | `/api/channels/host/instances/:instanceId/shared-permission-sets/:setId`           | `204`, empty body, including when already detached |

Use the host instance ID, not the driver type. Use the existing host Shared Tool
Set list to discover set and item IDs. POST and PUT take a JSON body:

```json
{ "approvedItemIds": ["item-read"] }
```

POST assigns the set and approves the selection atomically. PUT replaces the
entire selection; `[]` approves nothing and leaves the set assigned. GET
returns every current item, including items pending approval. Example GET
response (POST and PUT return one object of this shape):

```json
[
  {
    "id": "set-calendar",
    "name": "Calendar",
    "items": [
      { "id": "item-agenda", "tool": "calendar/agenda", "approved": false },
      { "id": "item-read", "tool": "calendar/read", "approved": true }
    ]
  }
]
```

- `400`: malformed JSON body or `INVALID_SHARED_PERMISSION_SELECTION` when an
  ID is stale or belongs to another set. The previous selection is unchanged.
- `401 CHANNEL_PERMISSION_ADMIN_KEY_REQUIRED`: missing or invalid admin key.
- `404 CHANNEL_NOT_FOUND`: instance does not exist.
- `404 SHARED_PERMISSION_SET_NOT_FOUND`: POST or PUT refers to a missing set.
- `404 CHANNEL_SHARED_SET_NOT_FOUND`: PUT refers to a set not assigned to this instance.
- `409 CHANNEL_SHARED_SET_EXISTS`: POST refers to an already assigned set. Use PUT to replace approvals.

New runs from this instance inherit approved tools without a workflow
attachment or republish. New set items start unapproved; deleting and re-adding
the same tool creates a new item ID. Removing an item, deleting the set, or
detaching it does not remove permissions from other valid sources. Host policy,
workflow declarations and scopes, and runtime consent still apply. Direct
approvals are rechecked for tool discovery and invocation, including resumed
runs. Runs with direct capabilities use the built-in runner so these checks
remain on the host.

# Memories

| Method | Path                          | Result                                                              |
| ------ | ----------------------------- | ------------------------------------------------------------------- |
| `GET`  | `/api/memory/drivers`         | Registered memory driver descriptors and JSON schemas               |
| `GET`  | `/api/memories`               | Active memory definitions from `config/memories.yaml`               |
| `GET`  | `/api/memories/:name/content` | Driver-backed named memory content for supported memory definitions |

There are no memory mutation endpoints.

Workflow calls through `POST /api/runs` and `POST /api/runs/async` accept an optional `sessionId`. Webhook endpoints accept the same value in `x-session-id`.
