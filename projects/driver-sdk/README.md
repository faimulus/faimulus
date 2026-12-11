# @faimulus/driver-sdk

TypeScript contracts for extending [Faimulus](https://faimulus.github.io/faimulus/) with AI provider, memory, toolset, and channel drivers.

The package contains interfaces and types only. Driver implementations remain in your application workspace and are loaded by the Faimulus runtime.

## Installation

```sh
npm install @faimulus/driver-sdk
```

## Driver definitions

Import the contract for the driver type you are implementing:

```ts
import {
  AiProviderDefinition,
  ChannelDriverDefinition,
  MemoryDriverDefinition,
  Toolset,
} from "@faimulus/driver-sdk";
```

An AI provider driver, for example, exports a definition that creates models from validated configuration:

```ts
import type { AiProviderDefinition } from "@faimulus/driver-sdk";

export const provider: AiProviderDefinition = {
  type: "example",
  displayName: "Example AI",
  configSchema: {
    type: "object",
    additionalProperties: false,
  },
  async createModel(config) {
    return {
      async execute(request) {
        return { input: request.input, config };
      },
    };
  },
};
```

Workspace driver manifests target SDK API version 1. Keep the SDK version used to compile a driver compatible with the Faimulus runtime that loads it.

Agent-capable provider drivers receive provider-neutral `AgentMessage` values. A tool result includes `toolCallId`, the workflow-visible tool `name`, and serialized `content`; adapters must preserve the call ID and translate the name to the provider's wire format.

Memory drivers can opt in to private memory with `supportsPrivateScope: true`. Use the runtime-provided `WorkflowMemoryTarget.owner` to keep every read and write for named and session data separate from other owners and from unowned data. A session ID is not a substitute for the owner.

For complete implementations, see the [sample app](https://github.com/faimulus/faimulus-sample-app):

- OpenAI provider
- Anthropic provider
- Google provider
- OpenAI-compatible provider
- File memory

## Faimulus ecosystem

- [GitHub repository](https://github.com/faimulus/faimulus) - source code, issues, and releases
- [Driver SDK changelog](https://github.com/faimulus/faimulus/blob/master/projects/driver-sdk/CHANGELOG.md) - curated changes by SDK release
- [Documentation](https://faimulus.github.io/faimulus/) - workspace layout, configuration, and runtime behavior
- [Sample app](https://github.com/faimulus/faimulus-sample-app) - a complete application and ready-to-run workspace
- [Docker image](https://hub.docker.com/r/faimulus/server) - the published Faimulus server runtime

## License

[Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0)
