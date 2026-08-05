---
layout: home

hero:
  name: Faimulus
  text: Workflow orchestration
  tagline: Define typed workflow graphs, run them durably, and connect AI models, tools, webhooks, schedules, and messaging channels.
  actions:
    - theme: brand
      text: Get started
      link: /guide/quick-start
    - theme: alt
      text: Understand the architecture
      link: /guide/architecture

features:
  - title: Author explicit graphs
    details: YAML workflows combine typed nodes, routed connections, expressions, schemas, retries, and composable child workflows.
  - title: Run and observe durably
    details: Fastify services provide synchronous and asynchronous execution, SQLite persistence, callbacks, schedules, checkpoints, and live events.
  - title: Extend your deployment
    details: Add model providers, MCP toolsets and servers, memory backends, and channel drivers.
---

Faimulus is an npm-based platform for building and orchestrating AI-powered applications with explicit, durable workflows. It combines AI models with deterministic code, tools, memory, and external integrations, while keeping the application's behavior defined and controlled by the workflow. Start with the [quick start](/guide/quick-start), or use the navigation above to explore operator, extension, API, and contributor documentation.

> [!WARNING]
> Workflow scripts and expressions execute trusted project code. Faimulus is not a sandbox for untrusted tenants or workflow authors.
