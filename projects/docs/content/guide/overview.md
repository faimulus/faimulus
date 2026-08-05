# Overview

Faimulus core loads workflow packages, validates their manifests and graphs, and owns durable execution, schedules, callbacks, channels, toolset configuration, and interaction queues. The server exposes that shared runtime through HTTP webhooks, management routes, and WebSocket event streams.

## Choose a path

- **Workflow author:** read [workflow packages](./workflow-packages), [graph and expressions](./graph-and-expressions), and [built-in nodes](./built-in-nodes).
- **Operator:** begin with [deployment](/operations/deployment), then review [configuration](/operations/configuration) and [security and recovery](/operations/security-and-recovery).
- **Extension developer:** use [extension points](./extensions), [channel drivers](./channel-drivers), and the [TypeScript API](/reference/typescript/).

## What is authoritative?

This site documents the current source, tests, manifests, and examples. Generated TypeScript pages reflect the public driver and core packages at build time.
