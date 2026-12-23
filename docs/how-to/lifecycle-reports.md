# Save plans and review findings

The **Agent Implementation Lifecycle** workflow (`dev-feature-lifecycle`)
records the scope of a change, the implementation plan, review findings, and
decisions about which changes to make. Before starting, choose where Copilot
should save that work so you can review it as the project progresses.

The workflow can edit code and publish a pull request. Reviewing the proposed
settings does not authorize those actions.

## Choose a destination

For portable repository-readable reports, choose `reportDestination: markdown`.
Ask Copilot to prepare a launch proposal without starting it:

```text
Prepare dev-feature-lifecycle with brief "Improve the help text".
Set reportDestination to "markdown" and reportFileName to "help-lifecycle.md".
Use only reviewModels available in this host. Keep all human gates.
Show me the proposed inputs; do not launch, edit code, or publish.
```

For a local Marginal integration, choose `marginal` and an existing document ID
or a title. Explicit `marginal` fails or blocks for handoff if unavailable.
`auto` uses local Marginal when available, otherwise a Markdown file in the
owning session's `files/` area.

## Keep one evolving document

The primary slots are `scope`, `plan`, `planReview`, `implReview`, and `prReview`.
By default, they retain separate sections in one evolving document. Preserve
user edits and earlier round dispositions when updating those sections.

Use `artifactDestinations` for a deliberate per-stage override. For example:

```json
{
  "reportDestination": "markdown",
  "reportFileName": "help-lifecycle.md",
  "artifactDestinations": {
    "implReview": {
      "destination": "markdown",
      "fileName": "help-implementation-review.md"
    }
  }
}
```

Save and verify the document, then check its document and section references
on the human gate card before approval.

## Keep working notes separate

Keep individual specialist reports and debate notes in internal,
run/phase/pass-scoped working storage. Put consolidated findings and
dispositions in the human-facing report.

See [Lifecycle review](../explanation/lifecycle-review.md) for the approval
and remediation model, and [inputs](../reference/inputs.md#dev-feature-lifecycle)
for entry modes and defaults.
