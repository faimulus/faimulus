# Graph and expressions

## Inputs and context

Each node resolves its `input` before execution. A field contains exactly one of:

```yaml
input:
  fixed:
    value: 42
  derived:
    expr: context.nodes.fetch.output.items
  proposal:
    fromState: meetingProposal
```

`fromState` is a [declared state](./state-and-interaction#declared-workflow-state)
binding. It is an alternative to `value` and `expr`, not a JavaScript expression.

- `fromInput: question` reads a field of this workflow invocation's original input.
  For a child workflow, that means the arguments passed by its caller.
- `fromPrevious: text` reads a field from the output of the single active
  predecessor. It fails when no predecessor has run (such as at workflow entry)
  or when multiple incoming branches are active. At a join, reference a
  specific node by ID or read declared state.
- Both accept `true` for the whole input or output. A string selects one own
  field, not a path or expression. A missing field is an error; `null` is a value.
- `fromResource: voice` reads a named [lazy resource](#lazy-resources).

Expressions can read these bindings:

- `flow.input` contains the workflow input.
- `nodes` maps node IDs to their output and metadata.
- `previous` contains the preceding node output, or is `null`.
- `context` is the complete workflow context, including `input`, `store`, `tools`, `nodes`, `history`, and `loops`.

They run as trusted JavaScript expressions in the host process. Treat workflow authors as code authors.

## Lazy resources

Declare resources at the workflow's top level, separately from `nodes` and
`connections`. For example, configure a file memory named `voice-file` pointing
at `VOICE.md`, then use it to shape the final reply:

```yaml
resources:
  voice:
    type: memory-file-read
    input:
      memory: { value: voice-file }
start: draft
nodes:
  - id: draft
    type: map
    input:
      question: { fromInput: question }
    mapping:
      template:
        text: { $expr: input.question }
  - id: reply
    type: llm-prompt
    input:
      draft: { fromPrevious: text }
      style: { fromResource: voice }
    prompt:
      template: |
        Write the final reply using the draft input.
        Follow the style instructions in the style input.
connections:
  - { from: draft, to: reply }
```

Resources currently support only `memory-file-read`. Their arguments can
use `value` or `fromInput`. The first consumer loads the resource; concurrent
consumers share that read. Successful text is cached per workflow invocation,
including across suspension. A child invocation has its own cache. After
resuming, already loaded resources retain their saved contents; a resource
that has not yet been used is read from memory when first needed.

## Scheduling

The graph starts at `start`. A node becomes ready when its active predecessors complete. Independent ready nodes may run concurrently; sequential node types and controlled agent cycles constrain execution. Route-bearing envelopes activate only matching routed connections. A `join` waits for active incoming branches, not branches excluded by routing.

In acyclic workflows, adding an `agent-request`, `tool-call`, `interaction-input`, or nested `workflow` node preserves parallel scheduling of independent branches. These nodes run one at a time after active parallel work finishes so suspension checkpoints retain completed outputs. Resuming restores completed nodes and continues all active branches without repeating upstream requests. Workflows containing controlled agent cycles use explicit traversal of one matching outgoing connection at a time.

## Envelopes

Every node returns one status:

- `success` carries `output`, optional `route`, and metadata.
- `failure` carries a structured `error` and stops the affected execution.
- `suspended` carries a continuation ID and optional interaction question or approval request.

Node `inputSchema` and `outputSchema` are runtime validation boundaries. AI nodes without output schemas produce validation warnings because unstructured model output is harder to compose safely.

## Timeouts and retries

All node definitions inherit `timeoutMs` and `retry`. `maxAttempts` includes the first attempt; `backoffMs` delays retries. Side-effecting nodes must be idempotent when retried. HTTP requests additionally apply method-aware retry and redirect policy.

## Cycles

Ordinary graph cycles are rejected. Agent loops are explicit: `agent-request` is a cycle controller with a required `maxSteps`; `tool-call`, `interaction-input`, workflow state nodes, and related participants may appear in that controlled cycle.
