# Lifecycle review

**Agent Implementation Lifecycle** (`dev-feature-lifecycle`) guides feature
delivery from an issue, rough idea, existing implementation, or existing PR.
Its launching session coordinates versioned scope and planning, implementation,
specialist review, human approval, publication, and feedback monitoring.
The [workflow overview](../../README.md#agent-implementation-lifecycle) shows an
abbreviated default path; the YAML contains alternate entries, remediation,
escalation, and monitoring branches.

## Evidence-backed specialist panels

Loadmaster packages 13 specialist playbooks. Plan review requires five core
specialists; implementation and PR-feedback review require six. Requested
add-ons must be present, and the panel is capped at ten.
`loadmaster_review_playbooks` assembles self-contained briefs with a shared
evidence protocol and the type-driven-development guide for `type-safety`.

The owning session moderates findings and contested claims. Engine evaluation
checks roster completeness, configured non-Anthropic models, reviewer
replacement bounds, report references, and revision pins. Code enforces up to
three debate rounds, two follow-ups per contested thread, five review passes,
and four remediation passes. Exhaustion leads to explicit human escalation.
Individual working notes remain separate from consolidated human-facing reports.

## Versions are part of approval

Reviews bind to full 40-character base/head SHAs or the plan artifact version.
The engine tracks pass ledgers rather than trusting self-reported counters.
A clean verdict for one revision cannot silently approve a later revision.
Publication also checks live Git drift against the approved implementation.

Human gates display report destinations, document sections, artifact versions,
SHAs, test evidence, proposed actions, and anchored replies. The user can judge
the specific proposal before authorizing publication or an update.

## Monitoring continues the lifecycle

Standalone monitoring uses the owning session, with a 30-minute default
interval. Portfolio mode explicitly opts into a coordinator and trusted owner
routing. Feedback is triaged into replies or remediation; reviewed updates
return through a human-only publication gate.

`skipGates` can omit only the internal scope and plan gates. It cannot omit
publication or PR-update confirmation. Choosing report destinations and
available review models is part of preparing the run; see
[report setup](../how-to/lifecycle-reports.md) and [starter inputs](../reference/inputs.md).
