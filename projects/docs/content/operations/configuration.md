# Configuration reference

Values below are environment variables unless noted. Empty optional secrets disable the related capability.

## Server

| Variable                           | Default                        | Purpose                                                                                                                                 |
| ---------------------------------- | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| `HOST`                             | `127.0.0.1`                    | Listen address; Compose uses `0.0.0.0`                                                                                                  |
| `PORT`                             | `3000`                         | Listen port                                                                                                                             |
| `LOG_LEVEL`                        | `info`                         | Fastify and workflow log level                                                                                                          |
| `LOG_DIAGNOSTICS`                  | `false`                        | Set to `true` to include workflow node diagnostic messages in failure logs; diagnostics may contain expression text or sensitive values |
| `WORKSPACE_SOURCES`                | current directory source       | JSON array of `{ id, path, priority, readonly, writeTarget? }` workspace sources                                                        |
| `WORKSPACE_DISCOVERY_MODE`         | `strict`                       | `strict` fails startup for invalid workflows/drivers; `degraded` skips invalid packages and reports them through `/ready`               |
| `RUN_DATA_DIR`                     | current directory `data`       | Default directory for SQLite files and generated driver dependency caches                                                               |
| `ASYNC_RUN_CONCURRENCY`            | `1`                            | Maximum simultaneous durable runs                                                                                                       |
| `ASYNC_RUN_RETENTION_DAYS`         | `7`                            | Retention period for terminal run records                                                                                               |
| `ASYNC_CALLBACK_ALLOWED_HOSTS`     | empty                          | Comma-separated exact or wildcard HTTPS callback hosts                                                                                  |
| `ASYNC_CALLBACK_SECRET`            | empty                          | Completion callback HMAC secret                                                                                                         |
| `WORKFLOW_RUNNERS`                 | empty                          | JSON array of authenticated remote runner definitions                                                                                   |
| `TRUSTED_IDENTITY_HEADER`          | empty                          | Identity header accepted only from a trusted reverse proxy                                                                              |
| `APPLICATION_API_KEY`              | required outside tests         | Bearer token for application API and webhook execution requests                                                                         |
| `CHANNEL_PERMISSION_ADMIN_KEY`     | unset                          | Separate server-side bearer token for managing shared local channel permissions; must differ from `APPLICATION_API_KEY`                 |
| `ISOLATE_RESOURCES`                | `false`                        | Enforce ownership and private memory behind a trusted gateway                                                                           |
| `RESOURCE_SERVICE_KEYS`            | `{}`                           | JSON map of stable service IDs to distinct bearer credentials in isolation mode                                                         |
| `ISOLATION_ADMIN_API_KEY`          | empty                          | Separate operator key for authorization management, workflow-only reload, and local channel-host management                             |
| `SCHEDULE_AUTHORITY_URL`           | empty                          | Faimy endpoint queried for fresh schedule authorization in isolation mode                                                               |
| `SCHEDULE_AUTHORITY_TOKEN`         | empty                          | Dedicated bearer credential used when calling the schedule authority                                                                    |
| `HTTP_ALLOWED_PRIVATE_HOSTS`       | empty                          | Comma-separated hostnames that HTTP request nodes may access on private networks                                                        |
| `CHANNEL_ID`                       | `channel-host`                 | Local channel runtime identity                                                                                                          |
| `CHANNEL_SECRET`                   | development placeholder        | Channel-host API and callback HMAC secret; at least 16 characters when channels are enabled                                             |
| `CHANNEL_SECRET_KEY`               | unset                          | Base64-encoded 32-byte key that enables the default encrypted channel store                                                             |
| `CHANNEL_DATA_FILE`                | `RUN_DATA_DIR/channels.sqlite` | Channel instances, encrypted credentials, permission sets, attachments, and selections                                                  |
| `CHANNEL_DATA_DIR`                 | `RUN_DATA_DIR/channels`        | Per-instance channel driver data                                                                                                        |
| `CHANNEL_INTEGRATIONS`             | `[]`                           | JSON array of fixed `{ id, secret, callbackUrl }` integration definitions                                                               |
| `WHATSAPP_PERSONAL_MCP_PROFILES`   | `{}`                           | JSON map of hosted WhatsApp instance IDs to exact [personal MCP tool names](./channels#personal-mcp-tools-in-whatsapp)                  |
| `WORKSPACE_DRIVER_DEPENDENCY_ROOT` | automatic cache                | Explicit preinstalled dependency tree; bypasses automatic locked dependency installation                                                |

`NODE_ENV=test` selects in-memory databases, silent logging, and a test API key in server test paths. Workflow HTTP secret names and `${NAME}` references in workspace configuration resolve from the server environment. These names are application-defined rather than dedicated server settings. The stock workspace does not require any workflow or AI-provider secrets because its provider and model registries are empty.

`ASYNC_RUN_CONCURRENCY` sets the maximum number of active durable runs and must be a positive integer. Additional accepted async runs stay queued until a slot is available. `ASYNC_RUN_RETENTION_DAYS` controls terminal run cleanup and must be a non-negative number. Invalid values stop startup with a configuration error.

Asynchronous HTTP callback delivery runs independently of the workflow queue. Each delivery attempt has a 10-second deadline. Shutdown aborts in-progress delivery without consuming a retry attempt.

Workspace discovery runs at startup. The default `strict` mode requires all configured workflows and drivers to load. `WORKSPACE_DISCOVERY_MODE=degraded` keeps healthy packages available, logs each skipped package, and returns HTTP 503 from `/ready` with sanitized issue summaries.

After startup, `application.workflows.reload()` and [`POST /api/workflows/reload`](../reference/http-api.md#manual-workflow-authorization) rediscover just workflows. `application.workspace.reload()` and [`POST /api/workspace/reload`](../reference/http-api.md#workspace-reload) also reload registry configuration and provider, memory, and channel drivers. Reload is strict even after a degraded startup: a failed candidate leaves the active workspace unchanged. Changed channel drivers are switched before publication; on failure the host attempts to restore their original instances.

Queued, running, paused, and suspended runs keep their selected workflow and runtime dependencies across reloads. A retired generation is released after its last unfinished run or direct continuation is gone. After a process restart, in-memory generations are not restored: recorded runs recover using their original workflow source and the restarted runtime. Full reload updates memory definitions without migrating their data. Changes to `WORKSPACE_SOURCES` or to the process environment require a restart.

`WORKSPACE_SOURCES` is a non-empty JSON array. Relative source paths resolve from the server's current working directory. For example, an application can override selected definitions from a read-only base workspace:

```dotenv
WORKSPACE_SOURCES=[{"id":"application","path":"./workspace","priority":100,"readonly":false,"writeTarget":true},{"id":"builtin","path":"./builtin-workspace","priority":0,"readonly":true}]
```

Sources are ordered by numeric priority, with higher values winning per workflow ID, configuration record name, or driver kind/type. Defining the same identity in equal-priority sources fails startup. A higher-priority definition claims that identity even when it is invalid, so degraded discovery skips it instead of falling back to a lower-priority definition. Sources may be partial and omit any workspace subdirectory or configuration file.

`writeTarget` is optional. At most one non-read-only source may set it to `true`, and that source must have strictly higher priority than every other source. With no write target, configuration-store mutations are disabled; loading and workflow execution remain available. When `WORKSPACE_SOURCES` is absent, the current directory is used as a writable `application` source with priority `0`.

## Workspace configuration

The server loads any present `config/providers.yaml`, `config/models.yaml`, `config/toolsets.yaml`, and `config/memories.yaml` from each workspace source during startup. Present files must use `version: 1`; missing files contribute no records. Provider entries configure loaded provider driver types, model entries map semantic roles to named providers, toolsets configure MCP endpoints and per-tool policy, and memories configure loaded memory driver types. Model configuration values override provider values with the same key. If any models are configured, the `general` role is required.

Model configuration is role-first by design. Workflows and built-in AI nodes request semantic (logical) roles, and this file binds those roles to concrete provider/model combinations for the current deployment. Keep provider-specific model IDs in this file, not in workflow YAML.

All YAML string values support `${NAME}` environment references. References can appear inside larger strings, and `$${NAME}` produces a literal `${NAME}`. A referenced variable must be defined; an empty defined value remains empty and may then fail driver validation. Model, memory, and toolset endpoints expose the active snapshot and do not edit these files. Layered records expose `origin: { sourceId, readonly }` so clients can identify the source that supplied the effective definition.

The stock repository workspace leaves all four registries empty. The provider and memory examples below are structural examples and work only when the matching workspace drivers are installed.

### `providers.yaml`

```yaml
version: 1
providers:
  openrouter:
    type: openrouter
    config:
      apiKey: ${OPENROUTER_API_KEY}
```

### `models.yaml`

```yaml
version: 1
models:
  general:
    provider: openrouter
    config:
      model: ${OPENROUTER_MODEL}
  summarization:
    provider: openrouter
    config:
      model: ${OPENROUTER_SUMMARIZATION_MODEL}
  router:
    provider: openrouter
    config:
      model: ${OPENROUTER_ROUTER_MODEL}
```

The example above maps multiple semantic roles to provider-backed model definitions. Role names are stable workflow contracts; mapped models can differ across environments without changing workflow files.

### `toolsets.yaml`

```yaml
version: 1
toolsets:
  accounting_data:
    label: Accounting data
    enabled: true
    provider:
      type: mcp-streamable-http
      endpointUrl: http://filesystem-mcp:8080/mcp
      requestTimeoutMs: 30000
      authToken: ${ACCOUNTING_MCP_TOKEN}
    policies:
      read_ledger: allow
      post_document: ask
```

OAuth 2.0 with Dynamic Client Registration is also supported for per-user tool discovery and explicitly declared workflow capabilities:

```yaml
version: 1
toolsets:
  evernote:
    label: Evernote
    enabled: false
    provider:
      type: mcp-streamable-http
      endpointUrl: https://mcp.evernote.com/mcp
      auth:
        type: oauth2
        dynamicClientRegistration: true
    policies: {}
```

Per-user bearer connections are also supported for MCP providers that issue a connection token instead of using OAuth. Faimulus stores these tokens encrypted in its run-data directory and requires `MCP_OAUTH_ENCRYPTION_KEY` (a base64-encoded 32-byte key). A redirect URI is required only by OAuth toolsets. The authenticated host should expose `GET`, `PUT`, and `DELETE /api/toolsets/:name/connection` to let users check, save, or remove their own token; `PUT` accepts `{ "token": "…" }` and never returns the token.

```yaml
version: 1
toolsets:
  zapier_gmail:
    label: Zapier Gmail
    description: Gmail actions provided by Zapier MCP.
    enabled: true
    provider:
      type: mcp-streamable-http
      endpointUrl: https://mcp.zapier.com/api/v1/connect
      requestTimeoutMs: 60000
      auth:
        type: bearer
        scope: user
      # Optional; names are MCP tool names returned by tools/list.
      # allowedTools: [gmail_search]
    policies: {}
```

For a deployment-wide token, use a separate record with `provider.authToken: ${ZAPIER_MCP_TOKEN}` and provide `ZAPIER_MCP_TOKEN` in the server's secret environment. A per-user bearer toolset does not fall back to a shared token when the user is disconnected. Use a separate record for each auth scope.

`startupTimeoutMs` and `requestTimeoutMs` are positive integer millisecond values capped at 300000. For HTTP MCP, the startup limit applies to each step of the initialization handshake, and the request limit applies to subsequent calls. `allowedTools` is an optional list of names to retain from dynamic discovery. MCP request failures distinguish authentication, transport, timeout, protocol, and tool execution errors. Faimulus does not retry tool calls automatically.

OAuth toolsets require MCP_OAUTH_ENCRYPTION_KEY (a base64-encoded 32-byte key) and a redirect URI. Dynamic-registration providers use MCP_OAUTH_REDIRECT_URI by default. Static OAuth providers can configure a toolset-specific redirectUri, pre-registered clientId and clientSecret, authorization and token endpoint overrides, requested scopes, and extra authorizationParameters.

Keep client secrets in the Faimulus environment and reference them from toolsets.yaml; the toolsets API never returns OAuth client credentials or bearer tokens. Faimulus stores each user's OAuth and bearer tokens encrypted in its run-data directory. Configure TRUSTED_IDENTITY_HEADER when requests pass through an authenticated application; only that trusted upstream should set the identity header. Workflow execution resolves a user's token only when the workflow declares a capability for a tool in that enabled toolset. A missing per-user connection stops the run; it never uses the shared credential from another toolset. Tools default to the ask policy unless a tool-specific policy is configured.

### `memories.yaml`

```yaml
version: 1
memories: {}
```

Each configured memory has `type`, optional `description`, and `config`. Both the accepted config keys and the resulting memory kind come from the loaded driver; Faimulus does not provide a built-in `file` memory driver.

## Configuration versioning

Each workspace config file has its own root schema version. Current server releases require `version: 1` for every file and reject mismatches during startup with a validation error.

## Memory

The stock server contains no memory or provider drivers. Applications place trusted TypeScript drivers below a source's `drivers/<memory|provider|channel>/<name>` directory. Each driver directory requires `manifest.yaml` with a relative TypeScript entrypoint and may contain `package.json`. A configured provider or memory whose type was not loaded makes startup fail with an explicit unknown-driver error.

The server validates and compiles drivers at startup and reuses unchanged packages on reload. Third-party dependencies belong in per-driver `package.json` files and must be represented by the shared `drivers/package.json` and `drivers/package-lock.json`. Faimulus installs each dependency version into an application-owned cache below `RUN_DATA_DIR`. Older versions remain available to queued or suspended runs until shutdown. An explicit `WORKSPACE_DRIVER_DEPENDENCY_ROOT` bypasses installation and must not be modified while the server is using it.

Memory definitions and their safe configuration are read-only in the management API and web UI. Workflow nodes may write through drivers that permit it. Applications should overlay writable memory paths with a volume when the rest of the workspace is mounted read-only.

The docs image uses the `DOCS_BASE` Docker build argument, not a runtime environment variable.

Other values in `.env.example` may be consumed by workflow secrets, workspace drivers, or adjacent integration services. They are not server settings unless referenced by deployed workspace configuration.
