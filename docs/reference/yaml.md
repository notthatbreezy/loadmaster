# YAML and actions

Workflows use `apiVersion: loadmaster/v1`, `kind: StateMachine`,
`metadata.name` and semantic `metadata.version`, `inputs.schema`, `initial`,
and a `states` map. JSON Schema inputs are validated with Ajv.
Optional imports name catalog submachines, such as `session-wake@1`.

## State types

| Type | Contract |
|---|---|
| `action` | Registered action name, bound `with` values, declared outcome transitions |
| `decision` | Declarative `cases`, `defaultOutcome`, and transitions |
| `wait` | `seconds`, `minutes`, or five-field `cron` with optional IANA `timezone`; cooperative wait |
| `checkpoint` | Durable gate, optional named `options`; `humanOnly: true` requires direct user confirmation |
| `session_task` | Owning-session instructions; parks until structured completion |
| `agent_pool` | Parallel cross-model review, non-Anthropic models, bounded count and reasoning effort |
| `submachine` | Imported machine, bound inputs, isolated visit keys |
| `terminal` | `status: succeeded`, `blocked`, or `failed`, optional summary/output |

States can include titles, descriptions, `stage` presentation metadata,
`maxVisits`, and input/output schemas. `stage.category` is `agent`,
`sot_review`, `human_gate`, `watch`, or `action`.

## Bindings

`{ "$bind": "/inputs/topic" }` reads a JSON pointer.
`{ "$template": "Topic: {{inputs.topic}}" }` renders a safe template.
`session.wake` renders `promptTemplate` with `templateValues`;
external strings are fenced as untrusted data. There is no JavaScript `eval`.

## Action families

Deterministic actions include data passing, GitHub PR and portfolio polling,
session wake, schedule stop, lifecycle intake/document pinning, and moderated
review verdict evaluation. Action outcomes must belong to their declared set.

Use `loadmaster_guide` for registered action names, schemas, outcomes, and
plugin diagnostics. [Custom TypeScript actions](custom-actions.md) require
separate local approval. For example, the optional [Git branch watch](../how-to/git-branch-watch.md)
uses two actions in its [workflow YAML](../../examples/git-branch/workflow.yaml).
Built-in contracts are in
[`builtin-actions.ts`](../../src/definition/builtin-actions.ts) and
[`schema.ts`](../../src/definition/schema.ts); the human-readable authoring
guide is in [`guide-text.ts`](../../src/extension/guide-text.ts).

## Authoring sequence

Validate with `loadmaster_validate`, propose with `loadmaster_propose`, and
inspect the graph, proposed changes, and **Capabilities** in the
canvas. **Approve & Save** saves without running. **Approve & Start…** opens
the input form; **Approve & Start** confirms the launch.
Proposal validation does not start a run.
