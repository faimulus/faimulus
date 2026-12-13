# Changelog

All notable changes to `@faimulus/driver-sdk` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.2.0] - 2026-12-13

### Added

- Added an optional `signal` to `ToolCallRequest` so toolset drivers can cancel in-flight calls.
- Added an optional `onUsage` callback to `AgentTurnRequest` so AI providers can report usage for agent turns.
- Added optional `MemoryDriverDefinition.supportsPrivateScope` and `WorkflowMemoryTarget.owner` for private memory. Drivers that opt in must use the runtime-provided owner on every read and write to keep each owner's data separate from other owners and from unowned data.
- Added `ChannelMessageIdentity` as an optional second argument to `ChannelDriverContext.submitMessage()` and an optional third argument to `resolveInteractionRequest()`. Added optional `handleAccountLinkMessage()` so trusted hosted WhatsApp drivers can handle account-link commands before workflow submission. Drivers that omit identity metadata keep their existing channel-only access.

## [0.1.3] - 2026-08-07

### Added

- Added package keywords to improve npm discoverability.

### Changed

- Expanded workflow snapshot and comparison contracts used by workspace drivers.

## [0.1.2] - 2026-08-07

### Added

- Added ecosystem links and richer provider tool-call message contracts.
- Adopted the Apache License 2.0 for the package.

## [0.1.1] - 2026-08-06

### Added

- Added the package README and expanded npm package metadata.

## [0.1.0] - 2026-08-05

### Added

- Published the initial workspace-driver SDK with versioned provider, memory, and channel contracts.

[Unreleased]: https://github.com/faimulus/faimulus/compare/driver-sdk-v0.2.0...HEAD
[0.2.0]: https://github.com/faimulus/faimulus/compare/driver-sdk-v0.1.3...driver-sdk-v0.2.0
[0.1.3]: https://github.com/faimulus/faimulus/compare/driver-sdk-v0.1.2...driver-sdk-v0.1.3
[0.1.2]: https://github.com/faimulus/faimulus/compare/driver-sdk-v0.1.1...driver-sdk-v0.1.2
[0.1.1]: https://github.com/faimulus/faimulus/compare/driver-sdk-v0.1.0...driver-sdk-v0.1.1
[0.1.0]: https://github.com/faimulus/faimulus/releases/tag/driver-sdk-v0.1.0
