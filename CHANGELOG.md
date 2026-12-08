# Changelog

All notable changes to the coordinated Faimulus application release are documented in this file. Application releases include core, server, and documentation changes.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Added opt-in, schema-validated workflow state with explicit node bindings, checkpoint persistence, and read/write metadata in workflow graphs.

## [0.2.1] - 2026-12-03

### Added

- Added encrypted per-user OAuth 2.0 and bearer-token connections for remote MCP discovery and declared workflow tool calls, with protected connection routes and trusted identity propagation. OAuth supports both Dynamic Client Registration and pre-registered clients. Workflows report missing connections when the tool is invoked.
- Added support for SSE-encoded JSON-RPC responses from streamable HTTP MCP servers.
- Added JSON Schema Draft 2020-12 support for validating tool arguments from streamable HTTP MCP servers.
- Added `<toolset>/*` workflow capabilities for dynamically discovered tools, subject to host tool policies. HTTP MCP toolsets can also configure a discovery allowlist and separate startup and request timeouts.
- Added the `tool-call-batch` workflow node to execute declared tool calls sequentially and return results in input order. Each call requires an allow policy, and the batch stops if a call cannot proceed or fails.
- Added redacted JSON and ZIP exports for durable runs, plus authenticated cursor-paginated terminal webhook run history.
- Added opt-in workflow failure diagnostics in structured logs with `LOG_DIAGNOSTICS=true`, plus diagnostic logging for MCP OAuth connections and tool input schema failures.
- Added provider-reported AI credit usage to each `agent-request` node in async run snapshots while preserving the run-level aggregate.
- Added runtime workflow reload through `application.workflows.reload()` and the protected `POST /api/workflows/reload` endpoint. Reloads replace workflows atomically, and active runs keep their current workflow snapshot.
- Added `POST /api/workflows/validate` for authenticated callers to check workflow packages and receive validation issues before publishing.
- Added environment-backed defaults for webhook input fields, including prefilled webhook form values.
- Added `HTTP_ALLOWED_PRIVATE_HOSTS` to let HTTP request nodes reach explicitly listed private-network hostnames.
- Added trigger-independent `GET /api/workflows`, `GET /api/workflows/:id/graph`, `GET /api/workflows/:id/runs`, and authenticated `GET /api/workflows/:id/runs/history`, so scheduled and tool-only workflows can be inspected like webhook workflows.
- Added recording of synchronous webhook calls as inspectable runs. They execute inline, outside queue capacity, and can opt out with `webhook.recordRuns: false`.

### Changed

- **Breaking for core integrators:** Custom `RunStore` implementations must provide `findTerminalByWorkflowReferencePrefix` for paginated run history. The `LocalFaimulusClient` constructor now takes a workflow getter, and custom `FaimulusApplication` implementations must provide `workflows.reload()`.
- HTTP MCP tool calls now surface remote `isError` results as workflow failures with the tool's error details. MCP failures distinguish authentication, transport, timeout, protocol, and tool execution errors.

### Fixed

- Handled HTTP `202 Accepted` responses to MCP notifications without waiting for a JSON-RPC response body.
- Propagated run cancellation to in-flight MCP tool calls, including after a workflow resumes.
- Preserved the secret resolver and HTTP policy and transport when resuming workflows, allowing HTTP request nodes after an interaction checkpoint to use their configured authentication and network settings.
- Preserved parallel branches and joins in acyclic workflows containing agent, tool, interaction, or nested workflow nodes, including suspension and resume without repeating completed requests.

## [0.2.0] - 2026-08-31

### Added

- Added prioritized, layered workspace sources with per-definition provenance and optional read-only deployments.

### Changed

- **Breaking:** Replaced the `WORKSPACE_ROOT` environment variable with the `WORKSPACE_SOURCES` JSON array. Existing deployments must define a source whose `path` is the former workspace root; add `writeTarget: true` when configuration mutations must remain enabled.
- **Breaking:** Changed the default `RUN_DATA_DIR` from `<workspace root>/data` to `<current working directory>/data`. Deployments that need existing SQLite state or driver caches must set `RUN_DATA_DIR` explicitly to their previous data directory.
- **Breaking:** Changed `POST /api/runs` and `POST /api/runs/async` to require a discovered `workflowId`; the previous filesystem-relative `flowPath` field is rejected.
- **Breaking:** Replaced path-based exported core contracts with source-aware equivalents: application options and state now use `workspaceSources`; async run records use `workflowReference`; `RunStore.findActiveByFlowPath` became `findActiveByWorkflowReference`; workspace registry loaders and runtime service constructors now accept source-aware arguments; and `DiscoveredWorkflow`, loaded driver, and registry record types include required origin/reference metadata.
- Persisted source-qualified workflow references so queued runs resume against the workflow source from which they were created.

### Removed

- **Breaking:** Removed the exported `workflowRelativePath` helper; use `workflowReferenceKey` and `parseWorkflowReferenceKey` for durable workflow identities.
- **Breaking:** Existing nonterminal asynchronous runs created with the old unqualified `flowPath` storage format are not migrated automatically and cannot be resumed by the source-aware application resolver. Drain or cancel them before upgrading, or migrate their stored workflow references to the new source-qualified format.

## [0.1.6] - 2026-08-07

### Added

- Added directory comparison and snapshot workflow examples.
- Added the repository security policy and automated GitHub Release creation after application publication.

## [0.1.5] - 2026-08-07

### Fixed

- Included the project license in the server container build context.

## [0.1.4] - 2026-08-07

### Added

- Added ecosystem links and expanded provider and agent-message documentation.
- Adopted the Apache License 2.0 across the project.

### Changed

- Updated Docker Hub description publishing and clarified its release credentials.

## [0.1.3] - 2026-08-06

### Added

- Added automated Docker Hub description updates and a dedicated server image README.

## [0.1.2] - 2026-08-06

### Added

- Added a README quick start and linked the sample application guide.

## [0.1.1] - 2026-08-05

### Fixed

- Built the driver SDK before generating application documentation.

## [0.1.0] - 2026-08-05

### Added

- Published the initial coordinated Faimulus core, server, and documentation release.
- Added tag-driven application and driver SDK release tooling.

[Unreleased]: https://github.com/faimulus/faimulus/compare/v0.2.1...HEAD
[0.2.1]: https://github.com/faimulus/faimulus/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/faimulus/faimulus/compare/v0.1.6...v0.2.0
[0.1.6]: https://github.com/faimulus/faimulus/compare/v0.1.5...v0.1.6
[0.1.5]: https://github.com/faimulus/faimulus/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/faimulus/faimulus/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/faimulus/faimulus/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/faimulus/faimulus/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/faimulus/faimulus/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/faimulus/faimulus/releases/tag/v0.1.0
