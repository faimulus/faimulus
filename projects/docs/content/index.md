---
layout: home

hero:
  name: Faimulus
  text: Don't build one complex prompt. Build a workflow instead.
  tagline: Combine AI reasoning with deterministic code, tools, memory, validation, and explicit control flow.
  actions:
    - theme: brand
      text: Get started
      link: /guide/quick-start
    - theme: alt
      text: Understand the architecture
      link: /guide/architecture

features:
  - title: Make behavior explicit
    details: Put decisions, validation, retries, approvals, and failure paths in a workflow you can inspect and evolve.
  - title: Use AI where it helps
    details: Let models reason through ambiguity while deterministic code and tools handle the parts that must be predictable.
  - title: Stay in control
    details: Observe each step, persist execution state, and choose exactly where people and external systems enter the flow.
---

<figure class="home-workflow-graph">
  <img src="/schedule-meeting-workflow.svg" alt="Schedule meeting workflow graph showing request understanding, calendar checks, approval, event creation, and user responses">
  <figcaption>A schedule-meeting workflow combines AI decisions, tools, code, approval, and user interaction in one explicit graph.</figcaption>
</figure>

Define typed workflow graphs, run them durably, and connect AI models, tools, webhooks, schedules, and messaging channels. Faimulus is an npm-based platform that keeps application behavior visible and controlled as AI-powered systems grow beyond a single prompt. Start with the [quick start](/guide/quick-start), or use the navigation above to explore operator, extension, API, and contributor documentation.

## Faimulus ecosystem

- **[GitHub repository](https://github.com/faimulus/faimulus):** source code, issues, and releases.
- **[Sample app](https://github.com/faimulus/faimulus-sample-app):** a complete application and ready-to-run workspace.
- **[npm package](https://www.npmjs.com/package/@faimulus/driver-sdk):** contracts for custom providers, memories, toolsets, and channels.
- **[Docker image](https://hub.docker.com/r/faimulus/server):** the published Faimulus server runtime.

> [!IMPORTANT]
> **Project status: early development (0.x).** Faimulus is usable for experimentation and early integrations, but APIs and workflow schemas may change before 1.0.

> [!WARNING]
> Workflow scripts and expressions execute trusted project code. Faimulus is not a sandbox for untrusted tenants or workflow authors.
