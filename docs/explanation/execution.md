# Execution and session roles

A Loadmaster run follows a declarative state graph. YAML describes the states,
inputs, and outcomes; the interpreter runs it through the host's experimental
Copilot Dynamic Workflows API. The canvas makes that graph, its capabilities,
and its recorded execution visible.

## Who does the work

The **owning session** is the Copilot conversation that launched the run.
`session.wake` sends it a templated message using the active model, context,
and tools. A `session_task` also parks the run until the session supplies a
structured stage result. Neither mechanism requires a hardcoded model in YAML.

A **human operator** reviews proposed YAML, chooses launch inputs, and confirms
human-only checkpoints. An **individual reviewer** examines a pinned artifact
under a specialist playbook. A **portfolio coordinator** owns a portfolio run
and receives events containing trusted owner-session routing metadata.
These roles can live in different sessions; event routing conveys context,
not authorization.

## Why quiet watches stay quiet

Actions, decisions, and waits execute without model turns. PR reads compare
the head SHA and a fingerprint of discussion, including edited comments and
review-thread resolution. The watcher wakes its owning session on relevant
changes. A reviewer watch also performs an initial verification pass.
Verification and delegated reviews can use credits even when polling does not.

## What replay preserves

Each state visit is journaled through visit-keyed `ctx.step`, incorporating the
definition bundle, submachine path, state ID, and ordinal. Resume reuses completed
step outputs. An interrupted step that never completed its journal entry can
execute again. Imported submachines have isolated visit identities.

Session wakes use a two-phase outbox: record `pending`, send the message, then
record `admitted` with a message ID. Admitted wakes deduplicate on replay.
Interruption during sending can cause at-least-once delivery; retry messages
carry a stable Loadmaster event ID so the session can ignore duplicates.
Workflow authors should account for replay around external side effects.

## What history shows

History combines SDK run records with Loadmaster's atomic per-run trace
projection. The graph replay shows state progression; the Visit Waterfall folds
repeated quiet poll-and-wait cycles. A halted run can be resumed from history.
See [tools and controls](../reference/tools.md) for operational commands and
[storage](../reference/storage.md) for persistence locations.
