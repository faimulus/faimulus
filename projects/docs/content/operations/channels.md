# Channels

## Required configuration

Generate and retain a base64-encoded 32-byte `CHANNEL_SECRET_KEY` for encrypted instance secrets. Set a long random `CHANNEL_SECRET` to the same value on the server integration and channel host. Losing the encryption key makes stored credentials unrecoverable.

## Manage instances

The generic channel-host API lists driver schemas, creates, updates, and deletes instances, enables or disables them, reports status, and executes driver-defined actions such as WhatsApp pairing. Updating an instance stops and recreates its runtime.

### Select tools for a locally hosted channel

Set a separate, random `CHANNEL_PERMISSION_ADMIN_KEY` to manage [shared permission sets and profiles](../reference/http-api.md#local-channel-tool-permissions). Create a set of exact tools, attach it to the published workflows that need it, then choose tools separately for each local channel instance and workflow. Attaching a set or adding a tool does not enable anything by itself. No manifest edit, workflow publication, or driver restart is needed.

The profile still controls manifest permissions separately. A manifest declaration, including a wildcard, takes precedence over a shared item for the same tool, even if the manifest permission is disabled. Shared selections do not grant consent, change the channel principal, or override host policy. User-authenticated MCP tools still need an eligible user identity and connection at execution time; local channel runs do not acquire either from a set.

Each run keeps the effective permissions set at submission, including when a message is redelivered. Removing a shared item or detaching its set revokes that selection for new runs; re-adding it does not restore the previous selection. If a saved **manifest** permission ID is removed from a republished manifest, new submissions still fail until the selection is corrected or removed. External channel integrations do not use these profiles.

To make the same set available across workflows on one local channel, [assign it directly to the channel instance](../reference/http-api.md#direct-shared-tool-set-assignments-to-channel-instances) and approve individual items. This does not change any workflow-specific profile. Unlike profile selections, direct approvals are rechecked on discovery and invocation, so revocation applies even to resumed runs.

## Message flow

1. A driver normalizes a provider event and assigns a stable message ID.
2. The host submits it to the authenticated server integration with workflow ID, instance ID, input, and interaction-response routes.
3. The server derives an idempotency key from channel instance and message IDs and enqueues a durable run.
4. Signed completion or interaction-request callbacks return to the host's fixed internal callback URL.
5. The instance handles the result, asks the user a question, or sends output to a provider.

Callback URLs are server configuration, never caller input. Channel callbacks use `sha256=<hex>` HMAC signatures over the exact JSON body.

## WhatsApp cautions

Baileys is an unofficial WhatsApp Web client. Upstream changes can break it and account restrictions are possible. Use a dedicated account and never use the integration for unsolicited or bulk messaging. A provider send immediately before a crash may repeat because WhatsApp offers no idempotency key.
