# Choose lifecycle reports

Use this guide before starting **Agent Implementation Lifecycle**
(`dev-feature-lifecycle`) when you need a predictable location for scope,
planning, and review reports. The workflow can edit code and eventually publish
a PR; reviewing a proposed launch does not authorize those later actions.

## Choose a destination

For portable repository-readable reports, choose `reportDestination: markdown`.
Ask Copilot to prepare a launch proposal without starting it:

```text
Prepare dev-feature-lifecycle for a roughIdea: "Improve the help text".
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

Check document and section references on the human gate card before approval.
The engine validates destination consistency, version pins, and report
references; the owning session must actually save and verify the document.

## Keep working notes separate

Individual specialist reports and debate notes belong in internal,
run/phase/pass-scoped working storage. Human-facing reports contain the
consolidated findings and dispositions. Remote reviewers receive inline
assembled playbooks and accessible artifact snapshots; they should not depend
on your local filesystem.

See [Lifecycle review](../explanation/lifecycle-review.md) for the approval
and remediation model, and [inputs](../reference/inputs.md#dev-feature-lifecycle)
for entry modes and defaults.
