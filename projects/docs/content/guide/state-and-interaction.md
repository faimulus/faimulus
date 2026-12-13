# State and interaction

## Three state lifetimes

- Node outputs, `store-*` values, and declared workflow state live for one workflow execution.
- `memory-file-*` reads and replaces complete UTF-8 files through configured file memories.
- `memory-value-*` reads and writes JSON values through configured key/value drivers.

Each memory node names an entry from `config/memories.yaml`. `scope` defaults to `named`; session scope requires the workflow call to provide a session ID and the selected driver to support it. Calls to `POST /api/runs` accept `sessionId`, and webhook calls accept `x-session-id`. Local channel runs normally use the instance ID; [account-linked WhatsApp runs](../operations/channels.md#personal-mcp-tools-in-whatsapp) use a separate channel-side session for each link. The fixed-file driver deliberately rejects session scope; the SQLite key-value driver supports both named and session scopes.

- Async run records, events, callbacks, and checkpoints live in the server run store and follow run-retention policy where applicable.

Values crossing a persistence boundary must be JSON-compatible. Use stable, namespaced keys and design writes to tolerate at-least-once execution.

## Declared workflow state

Use declared state for named data shared across steps, branches, or an
interaction. Use `previous` or a node output reference when an input only needs
one nearby result.

```yaml
start: prepare-proposal
state:
  meetingProposal:
    schema:
      type: object
      required: [start]
      properties:
        start: { type: string }
  approved:
    schema: { type: boolean }

nodes:
  - id: prepare-proposal
    type: map
    mapping:
      template: { start: "2027-01-04T10:00:00Z" }
    writeState:
      meetingProposal: { from: output }
  - id: format-approval
    type: map
    input:
      proposal: { fromState: meetingProposal }
    mapping:
      template:
        $expr: "'Schedule the meeting for ' + input.proposal.start + '?'"
  - id: ask-for-approval
    type: interaction-input
    input:
      prompt: { expr: previous.output }
      kind: { value: approval }
    writeState:
      approved: { from: output }
  - id: result
    type: join
    input:
      proposal: { fromState: meetingProposal }
      approved: { fromState: approved }

connections:
  - from: prepare-proposal
    to: format-approval
  - from: prepare-proposal
    to: result
  - from: format-approval
    to: ask-for-approval
  - from: ask-for-approval
    to: result
```

- A field needs a JSON Schema. Add `initial` to its declaration if it should
  have a value at the start of every run. Without it, reading an unset field
  fails with `WORKFLOW_STATE_UNSET`. An explicit `null` is a value, not a
  missing field.
- Each field can have at most one writing node. A node can replace its own
  value on a later loop iteration. All of a node's writes are applied together
  after its output succeeds and validates; a failed or suspended node writes nothing.
- The graph still determines execution order. `fromState` does not add an edge
  or wait for a writer. For parallel branches, write distinct fields and read
  them after the branches have joined.
- Checkpoints preserve state. A child workflow starts with its own state and
  shares only its declared inputs and regular output with the caller. State
  values are not included automatically in prompts, graph metadata, or run outputs.

## Interaction input

`interaction-input` accepts one question or a group. Questions have stable IDs, a `question` or `approval` kind, prompt, optional choices, metadata, and optional tool-call details. If an interaction callback answers immediately, execution continues. Otherwise, a checkpoint is written and the run becomes `suspended`.

Every pending request is stored. Private requests are omitted from the default
pending list, while broadcasted requests appear on the application WebSocket.
Schedules default to public and broadcasted; channel requests default to private
and non-broadcasted. Nested workflow and workflow-tool calls inherit these
settings. Suspended runs embed the complete request in `GET /api/runs/:id`, and
direct request lookup and resolution remain available by ID. Resolving restores
the saved workflow/context and continues from the suspended node. Grouped
responses are objects keyed by question ID.

## Durable execution expectations

Queued async runs survive restart. A run interrupted while executing is requeued, so externally visible side effects can repeat. Callbacks retry, and schedules may perform one catch-up occurrence after downtime. Use idempotency keys at downstream boundaries whenever possible.
