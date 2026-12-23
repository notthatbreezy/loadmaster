# Lifecycle review

**Agent Implementation Lifecycle** (`dev-feature-lifecycle`) is an opinionated
workflow for agent-driven implementation. The session that starts it coordinates
the work, independent agents review it, and you decide what gets published.
The [workflow overview](../starters.md#agent-implementation-lifecycle) shows an
abbreviated default path; the YAML contains alternate entries, remediation,
escalation, and monitoring branches.

## How Society of Thought review works

Several agents independently examine the plan, implementation, and fixes
prompted by PR feedback. Each looks for different problems. For example, a
type-safety reviewer might find a missing state while a testing reviewer
checks whether a test would catch it. The coordinating session acts as
moderator: it checks each claim against evidence, asks reviewers to resolve
disagreements, and sends revised work back for another review.

Loadmaster packages 13 specialist playbooks. Plan review requires five core
specialists; implementation and PR-feedback review require six. Requested
add-ons must be present, and the panel is capped at ten.
`loadmaster_review_playbooks` assembles self-contained briefs with a shared
evidence protocol and the type-driven-development guide for `type-safety`.

Engine evaluation
checks roster completeness, configured non-Anthropic models, reviewer
replacement bounds, report references, and revision pins. Code enforces up to
three debate rounds, two follow-ups per contested thread, five review passes,
and four remediation passes. Exhaustion leads to explicit human escalation.
Individual working notes remain separate from consolidated human-facing reports.

## Where you decide

By default, you review the scope before planning and the reviewed plan before
coding. At either step you can approve, request changes, or stop. Set
`skipGates: [scope]` or `skipGates: [plan]` to skip one approval, or
`skipGates: [scope, plan]` to skip both. Specialist reviews still run.
If a review reaches its limit with unresolved findings, you can give guidance
for another round or stop.

Publishing the PR and every PR update always require your confirmation,
even when the update contains only replies to review comments.

## Versions are part of approval

Reviews bind to full 40-character base/head SHAs or the plan artifact version.
The engine tracks pass ledgers rather than trusting self-reported counters.
A clean verdict for one revision cannot silently approve a later revision.
Publication also checks live Git drift against the approved implementation.

Human gates display the reviewed work, artifact versions,
SHAs, test evidence, proposed actions, and anchored replies. The user can judge
the specific proposal before authorizing publication or an update.

## Monitoring continues the lifecycle

Standalone monitoring uses the owning session, with a 30-minute default
interval. Portfolio mode explicitly opts into a coordinator and trusted owner
routing. Feedback is triaged into replies or remediation; reviewed updates
return through a human-only publication gate.

See [optional reporting preferences](../how-to/lifecycle-reports.md)
and [workflow settings](../reference/inputs.md).
