# Faimulus <img src="https://img.shields.io/badge/status-BETA-d89b31" alt="BETA badge" />

Faimulus is an npm-based platform for building and orchestrating AI-powered applications with explicit, durable workflows. It combines AI models with deterministic code, tools, memory, and external integrations, while keeping the application's behavior defined and controlled by the workflow.

## How you can help

- [Create an issue](../../issues/new) to report a problem or share an idea.
- [Open a pull request](../../pulls) to suggest an improvement.
- [Donate with PayPal](https://paypal.me/faimulus) or [support on Ko-fi](https://ko-fi.com/dzaamek) to help fund ongoing maintenance and new features.

## What Faimulus Is

Faimulus is an application building block rather than a finished end-user product. It lets you define application behavior as versioned workflows made from explicit steps, and use AI models only where model reasoning is useful. This is a good fit for tasks where a single long prompt would be brittle, expensive, or difficult to audit.

A workflow can combine deterministic code with models, memories, and controlled access to external tools. Branching, validation, retries, and tool selection stay visible in the workflow graph instead of being hidden inside a prompt. The result is easier to understand, test, and operate, while prompts remain smaller and models have fewer opportunities to drift.

Faimulus is designed to be easily extended through drivers. Drivers plug new AI providers, memory backends, tool integrations, and messaging channels into the same runtime contracts, so applications can add or replace infrastructure without changing the workflow engine. Drivers can be packaged with the application workspace, making custom integrations versioned, deployable, and testable alongside the workflows that use them.

One principle is especially important in Faimulus: workflows target semantic model roles rather than concrete vendor model IDs.

A workflow can request roles such as general, router, summarization, or classification, while deployment configuration decides which concrete provider-backed model fulfills each role.

This separates workflow intent from model deployment. The workflow describes what kind of model capability it needs, not which model must provide it. Models can therefore be upgraded, replaced, or routed to different providers without changing the workflow itself.

This keeps workflow logic portable, makes model changes safer, and prevents provider-specific naming and deployment details from leaking into business behavior.

## What It Can Do

With the appropriate workflows, drivers, and tools, Faimulus can:

- run multi-step YAML workflows with branching, parallel work, mapping, validation, HTTP requests, and TypeScript steps;
- call AI models by semantic role and build bounded agents that can select approved tools;
- connect to external capabilities through MCP toolsets or custom drivers, with manifest permissions and user-consent policies;
- persist workflow, session, and application state through configurable memory backends;
- pause durable runs for user input and resume them without losing their execution state;
- start work synchronously or asynchronously through webhooks, schedules, messaging channels, or other workflows;
- stream run events over WebSockets, deliver completion callbacks, and delegate work to remote runners; and
- compose small workflows into larger applications while keeping each workflow's inputs, outputs, and capabilities explicit.

Faimulus supplies the orchestration runtime and extension contracts; the workflows, drivers, and tools you give it determine the application it becomes. For example, it can power assistants, document-processing pipelines, scheduled automations, tool-using agents, and interactive business processes.

## Quick start

Explore Faimulus with the [Faimulus sample app](https://github.com/faimulus/faimulus-sample-app).

## Documentation

The complete documentation is published at
<https://faimulus.github.io/faimulus/> and maintained as a VitePress site in
`projects/docs`.

```sh
npm install
npm run dev:docs
```

Open the URL printed by VitePress.

## Development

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

## Startup Troubleshooting

Workflow packages are discovered from `WORKSPACE_ROOT/workflows` during server startup.

- Workspace discovery is strict by default, so invalid workflow packages or drivers stop startup.
  Set `WORKSPACE_DISCOVERY_MODE=degraded` to start with healthy workflows and drivers while
  exposing skipped items through `/ready`.

## Workspaces

- `@faimulus/core` — publishable application runtime for loading, durable execution, schedules, channels, and remote runners.
- `@faimulus/driver-sdk` — unified provider, memory, tool, and channel driver contracts.
- `@faimulus/server` — Fastify HTTP/WebSocket adapter and control-plane API.
- `@faimulus/docs` — searchable documentation website and static image.

Build outputs are written below `dist/projects/` or the ignored VitePress output directory. See [RELEASE.md](RELEASE.md) for tag-driven npm and container releases.

## Security

Workflow scripts, expressions, MCP servers, mounted drivers, HTTP targets, and model providers are trusted inputs. Tool calls are constrained by host policy, workflow manifest capabilities, and host-issued launch grants; unclassified tools require consent. MCP annotations are hints rather than authorization. The management APIs do not provide end-user authentication. Use Faimulus only inside an appropriately protected deployment, and accept `TRUSTED_IDENTITY_HEADER` only from a proxy that strips client-supplied values; it is not a multi-tenant sandbox.

## License

[Apache-2.0](LICENSE)
