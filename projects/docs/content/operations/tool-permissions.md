# Tool permissions

Faimulus evaluates every tool call at execution time. Tool discovery is not an
authorization boundary, and workflow input cannot supply a principal or grant.

## Decision order

1. The run must have a matching active capability from the workflow manifest
   or the channel's shared selection. Arguments must match the capability's
   scope.
2. A host policy of `deny` rejects the call. Missing host policy defaults to
   `ask`.
3. `always-ask` in the workflow can tighten an `allow` host policy.
4. A [local channel consent rule](../reference/http-api.md#allow-a-tool-call-without-confirmation)
   can satisfy host `ask` for an already available tool, but cannot override
   `always-ask` or mandatory launch grants.
5. A host-issued launch grant may satisfy `ask` when its capability ID, fully
   qualified tool name, and argument JSON Schema all match.
6. Otherwise the runtime requests exact-call consent, or returns
   `CONSENT_REQUIRED` when the launch has no response route.

Common deny and ask reasons include:

- `TOOL_NOT_DECLARED`: the run has no active capability for the requested tool.
- `TOOL_DENIED`: host policy explicitly denies that fully qualified tool.
- `GRANT_SCOPE_MISMATCH`: a launch grant exists but its argument schema does not match the attempted argument payload.

Provider-supplied MCP annotations are shown as risk hints. They never grant
authority and are not trusted as host policy.

## Manifest example

```yaml
schemaVersion: 1
id: post-document
name: Post document
description: Posts one document and reads its accounting record.
flow: flow.yaml
permissions:
  tools:
    - id: accounting-read
      tool: accounting/read
      arguments:
        type: object
        properties:
          ledger: { const: documents }
      consent: inherit
      required: true
webhook:
  endpoints: { base: sync }
  request: { type: json }
```

Webhook access is protected with the configured `APPLICATION_API_KEY` bearer
token without resource isolation and requires an authenticated user or service
principal with [resource isolation](./security-and-recovery.md#identity-and-ownership).
Workflow-as-tool calls receive no parent grants unless the parent capability
explicitly delegates named child capability IDs.

## Trusted identities

`TRUSTED_IDENTITY_HEADER` enables identity supplied by a trusted reverse proxy.
Do not expose the server directly when this is configured. Manual consent
creates a five-minute, opaque, single-use launch token. Scheduled workflows
snapshot the creator's scoped grants when enabled.
