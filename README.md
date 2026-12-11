# Faimulus <img src="https://img.shields.io/badge/status-BETA-d89b31" alt="BETA badge" />

Build AI-powered applications as explicit, durable workflows that combine model reasoning with deterministic code, tools, memory, and human input.

[![Documentation](https://img.shields.io/badge/Documentation-Read-2563eb?style=for-the-badge)](https://faimulus.github.io/faimulus/)
[![Quick start](https://img.shields.io/badge/Quick_start-Get_running-15803d?style=for-the-badge)](https://faimulus.github.io/faimulus/guide/quick-start)
[![Sample app](https://img.shields.io/badge/Sample_app-Explore-d97706?style=for-the-badge)](https://github.com/faimulus/faimulus-sample-app)
[![npm](https://img.shields.io/badge/npm-Driver_SDK-cb3837?style=for-the-badge&logo=npm)](https://www.npmjs.com/package/@faimulus/driver-sdk)
[![Docker](https://img.shields.io/badge/Docker-Server_image-2496ed?style=for-the-badge&logo=docker)](https://hub.docker.com/r/faimulus/server)

> **Project status: early development (0.x).** Faimulus is usable for experimentation and early integrations, but APIs and workflow schemas may change before 1.0.

## Why Faimulus

| Faimulus emphasizes       | Instead of                    |
| ------------------------- | ----------------------------- |
| Explicit workflow control | Autonomous agent loop         |
| Small focused model calls | Large prompts                 |
| Semantic model roles      | Vendor model IDs in workflows |
| Explicit capabilities     | Unbounded tool access         |
| Durable workflow state    | In-memory agent execution     |
| Replaceable drivers       | Provider coupling             |

Complex prompts tend to accumulate branching logic, validation rules, tool instructions, and context until application behavior becomes difficult to understand and test. Faimulus moves that behavior into versioned workflow graphs made from small, focused steps.

Use models where interpretation or generation adds value, and deterministic nodes where behavior must be predictable. Branches, retries, permissions, interactions, and side effects remain visible in the workflow instead of being hidden in a prompt.

Workflows request semantic model roles such as `general`, `router`, or `classification`, while deployment configuration maps those roles to provider-backed models. Models and infrastructure can change without leaking vendor details into business behavior.

## How It Works

```mermaid
flowchart LR
    A[Webhook, schedule, channel, or workflow] --> B[Workflow runtime]
    B --> C{Explicit graph}
    C --> D[AI reasoning]
    C --> E[Code and validation]
    C --> F[Approved tools]
    C --> G[Human input]
    D --> H[Durable state and events]
    E --> H
    F --> H
    G --> H
    H --> I[Result or callback]
    J[Provider, memory, tool, and channel drivers] --> B
```

The runtime loads workflow packages from a workspace, validates their manifests, and executes each graph from its declared start node. Drivers connect replaceable AI providers, memory backends, toolsets, and messaging channels through stable contracts. Execution state is persisted so runs can pause for interaction and resume without losing progress.

## Key Capabilities

- **Explicit workflow graphs:** YAML workflows with branching, parallel work, mapping, validation, HTTP requests, TypeScript steps, and composition.
- **Controlled AI agents:** invoke models by semantic role and limit tool selection to capabilities declared by the workflow.
- **Durable execution:** persist workflow, session, and application state; pause for user input and resume later.
- **Multiple entry points:** start work through webhooks, schedules, messaging channels, or other workflows, synchronously or asynchronously.
- **Extensible drivers:** add or replace model providers, memory backends, tools, and channels without changing the workflow engine.
- **Observable operation:** stream run events over WebSockets, deliver completion callbacks, and delegate work to remote runners.
- **Permission boundaries:** combine host policy, manifest capabilities, consent rules, and launch grants to constrain tool calls.

## Quick Example

A workflow is ordinary YAML with typed nodes and explicit connections:

```yaml
summary: Classify a support request
start: classify-request

nodes:
  - id: classify-request
    type: llm-prompt
    model:
      role: classification
    input:
      request: { expr: flow.input.request }
    prompt:
      template: Classify the request as billing, technical, or general.

  - id: return-result
    type: script
    input:
      classification: { expr: 'nodes["classify-request"].output' }
    script:
      source:
        content: |
          export async function main(classification) {
            return { classification };
          }

connections:
  - from: classify-request
    to: return-result
```

See the [workflow example](https://faimulus.github.io/faimulus/guide/workflow-example) for a complete graph with model turns, tools, deterministic code, approval, and user interaction.

## Packages and images

| Package                                                                      | Purpose                                                                                               |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `@faimulus/core`                                                             | Application runtime for workflow loading, durable execution, schedules, channels, and remote runners. |
| [`@faimulus/driver-sdk`](https://www.npmjs.com/package/@faimulus/driver-sdk) | Contracts for AI provider, memory, toolset, and channel drivers.                                      |
| [`faimulus/server`](https://hub.docker.com/r/faimulus/server)                | Published Fastify HTTP/WebSocket server and control-plane API image.                                  |
| [`@faimulus/docs`](https://faimulus.github.io/faimulus/)                     | Searchable documentation website and static image.                                                    |

Build outputs are written below `dist/projects/` or the ignored VitePress output directory. See the application [changelog](CHANGELOG.md) for notable changes and [RELEASE.md](RELEASE.md) for tag-driven npm and container releases. The independently released driver SDK has its own [changelog](projects/driver-sdk/CHANGELOG.md).

## Development

Install dependencies and validate the workspace:

```sh
npm install
npm run check
npm test
npm run build
```

Run the server locally:

```sh
npm run dev:server
```

The server defaults to `127.0.0.1:3000`. Copy `.env.example` to `.env` before enabling integrations or using Docker Compose.

Run the documentation site locally:

```sh
npm run dev:docs
```

Workflow packages are discovered from every configured `WORKSPACE_SOURCES` directory during server startup. Higher-priority definitions override lower-priority definitions with the same ID. Discovery is strict by default, so invalid packages or drivers stop startup. Set `WORKSPACE_DISCOVERY_MODE=degraded` to start with healthy packages while exposing skipped items through `/ready`.

Use `application.workspace.reload()` or [`POST /api/workspace/reload`](projects/docs/content/reference/http-api.md#workspace-reload) to apply changes to workflows, provider, memory, and channel drivers, and provider, model, memory, and toolset configuration together. The endpoint requires `Authorization: Bearer <APPLICATION_API_KEY>` and reads the configured workspace sources; it does not accept uploads. If any part fails to load, the active configuration stays unchanged. Queued, running, and suspended runs keep their original workflow, catalogs, and driver dependencies for the lifetime of the process. Reload changes memory definitions, not their data.

Only instances of changed channel drivers are restarted. Remove their configured instances before removing a driver. If a replacement cannot start, Faimulus tries to restore the previous driver; any instance it cannot restore is reported as unavailable.

For workflow-only changes, `application.workflows.reload()` and [`POST /api/workflows/reload`](projects/docs/content/reference/http-api.md#manual-workflow-authorization) continue to work without rereading configuration files or drivers. Changes to workspace sources or process environment still require a restart. Adding credentialed toolsets at runtime requires the applicable MCP encryption key and OAuth redirect settings to already be configured.

## Security

Workflow scripts, expressions, MCP servers, mounted drivers, HTTP targets, and model providers are trusted inputs. Tool calls are constrained by host policy, workflow manifest capabilities, and host-issued launch grants; unclassified tools require consent. MCP annotations are hints rather than authorization.

Faimulus does not provide end-user login. For shared instances behind Faimy, enable [resource isolation](projects/docs/content/operations/security-and-recovery.md#resource-isolation-behind-faimy) after configuring the trusted gateway and schedule authority. Workflow authors, installed drivers, and operators still share one trusted runtime; Faimulus is not a sandbox for untrusted workflow code.

## Contributing and Support

- [Create an issue](../../issues/new) to report a problem or share an idea.
- [Open a pull request](../../pulls) to suggest an improvement.
- [Donate with PayPal](https://paypal.me/faimulus) or [support on Ko-fi](https://ko-fi.com/dzaamek) to fund maintenance and new features.

Faimulus is licensed under [Apache-2.0](LICENSE).
