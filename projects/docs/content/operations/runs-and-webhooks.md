# Runs and webhooks

## Synchronous runs

`POST /api/runs` accepts a discovered `workflowId` and optional `input` and holds the connection until success, failure, or suspension. This endpoint is useful for development and bounded work. The response is the core workflow result rather than a durable run record.

## Asynchronous runs

`POST /api/runs/async` accepts the same `workflowId` and `input`, plus optional `debug` and `callbackUrl`. It returns `202`, a `Location` header, and a run ID. Poll `GET /api/runs/:id`: active states return `202`; terminal states return `200`.

Async statuses are `queued`, `running`, `paused`, `suspended`, `cancelled`, `success`, and `failure`. Debug runs execute one node at a time and pause for `POST /api/runs/:id/continue`. Cancel with `POST /api/runs/:id/cancel`.

Download a retained run directly by ID with `GET /api/runs/:id/export?format=json|zip` (`json` is the default). Failed-run exports include the persisted failure, node states, run input, ordered event history, and available workflow definition. ZIP exports include uploaded-file bytes stored in the run. Secret-like values and workflow-declared password inputs are redacted. Exports are generated on demand and are available for the configured async run retention period.

See [Debug runs](./debugging) for request examples and pause/resume behavior.

## Manifest webhooks

`GET /api/webhooks` lists discovered workflows that declare a webhook. Each gets `/api/webhooks/<id>` and, when enabled, `/api/webhooks/<id>/async`. JSON requests reserve `debug` and `callbackUrl` as execution controls. Single-file and mixed multipart requests validate configured field, count, byte, total-size, and MIME rules, then pass base64 file data to the workflow. Mixed multipart requests may combine typed text fields with repeated file fields.

`GET /api/webhooks/:id/runs` lists active runs. Faimy and other trusted archive clients can use `GET /api/webhooks/:id/runs/history?limit=100&cursor=...` to page through retained terminal runs. The authenticated history endpoint returns `{ runs, nextCursor }`; `nextCursor` is `null` at the end.

Without resource isolation, both synchronous and asynchronous webhook execution calls use the application API key:

```http
Authorization: Bearer <application-api-key>
```

Set this bearer token through `APPLICATION_API_KEY` in the server environment. With [resource isolation](./security-and-recovery.md#identity-and-ownership) enabled, authenticate webhook launches, run history, and other run requests as the resource owner. Send the application API key with the trusted user identity header, or a provisioned service key for an unattended caller.

Manifest response mappings turn configuration, dependency, workflow, and fallback failures into stable public HTTP status/code/message triples. Preserve `x-request-id` when reporting a failure.

## Workflow catalog

`GET /api/workflows` lists every discovered workflow with its `triggers` (`webhook`, `schedule`, `tool`), whether or not it declares a webhook. An entry for a workflow published as a tool also includes its `toolName`. `GET /api/workflows/:id/graph`, `GET /api/workflows/:id/runs`, and `GET /api/workflows/:id/runs/history` mirror the webhook equivalents for any workflow, so runs started by schedules can be found and opened through `GET /api/runs/:id`. Workflows without a webhook describe their inputs from the schedule input schema.

## Synchronous webhook runs

Synchronous webhook calls are recorded as runs, so their graph state, events, and exports are available for the run retention period. They execute inline and do not wait for async queue capacity, so a synchronous workflow can call another synchronous workflow without deadlocking a small queue. A run interrupted by a server restart is marked failed instead of being replayed. Set `webhook.recordRuns: false` in the manifest for high-volume internal calls that do not need history.

## Completion callbacks

Callbacks must be HTTPS, match `ASYNC_CALLBACK_ALLOWED_HOSTS`, and resolve to public addresses. Terminal bodies are HMAC-SHA256 signed in `X-Faimulus-Signature` using `ASYNC_CALLBACK_SECRET`. Delivery runs outside the workflow queue and makes up to five attempts, each with a 10-second deadline. Polling responses expose delivery state and the last error.

Queued work survives restarts and interrupted running work is requeued. Design workflow side effects for at-least-once execution.
