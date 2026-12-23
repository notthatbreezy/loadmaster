# Built-in workflows

Ask Copilot to open **Loadmaster Workflows** to inspect a workflow before you
start it. For pull request (PR) monitoring, authenticate `gh` for the repository
host and replace the example URLs with your own. The watch prompts ask Copilot
to report changes without posting to GitHub.

## Getting Started

[`getting-started.yaml`](../workflows/getting-started.yaml) asks Copilot to teach a topic. Choose `brief` for a short explanation or `example` for a concrete example.

```text
Launch getting-started with topic "How a state machine works" and mode "example".
```

Choose a format, read the explanation, then approve or revise it.

```mermaid
flowchart LR
  A[Choose format] --> B[Explain in chat] --> C{Human review}
  C -->|Revise| B
  C -->|Approve| D[Finish]
```

## Session Wake

[`session-wake.yaml`](../workflows/session-wake.yaml) is a helper you can call from another workflow to send an update to the Copilot session that started it.

```text
Draft a workflow that uses session-wake@1 to tell me in chat when a pull
request changes. Report only. Show the diagram without starting the workflow.
```

The helper sends the update to the original session and reports whether delivery succeeded.

```mermaid
flowchart LR
  A[Change details] --> B[Send update to chat]
  B -->|Delivered| C[Confirm delivery]
  B -->|Error| D[Report failure]
```

## PR Review Watch

[`pr-review-watch.yaml`](../workflows/pr-review-watch.yaml) captures a baseline and wakes its owning session when commits or discussion change. The default interval is 30 minutes.

```text
Launch pr-review-watch for https://github.com/example-org/example-repo/pull/42.
Report changes here only; do not write to GitHub.
```

Quiet reads wait; updates wake the session; merge or closure ends the watch.

```mermaid
flowchart LR
  A[Poll PR] -->|Unchanged| B[Wait]
  B --> A
  A -->|Updated| C[Wake owner] --> B
  A -->|Closed or merged| D[Notify and finish]
```

## PR Reviewer Watch

[`pr-reviewer-watch.yaml`](../workflows/pr-reviewer-watch.yaml) performs an initial verification pass, then monitors at 30-minute intervals. `authority: report_only` is the default; writes require `act` **and** current explicit authorization.

```text
Launch pr-reviewer-watch for https://github.com/example-org/example-repo/pull/42
with authority "report_only". Verify findings here without GitHub writes.
```

Verify immediately, re-verify on change, and keep watching after approval.

```mermaid
flowchart LR
  A[Initial verification] --> B[Wait and poll]
  B -->|Updated| C[Wake reviewer] --> B
  B -->|Unchanged| B
  B -->|Closed or merged| D[Notify and finish]
```

## Multi-PR Portfolio Watch

[`pr-portfolio-watch.yaml`](../workflows/pr-portfolio-watch.yaml) monitors several PRs in one coordinator run with trusted owner-session routing. Defaults: five-minute intervals, three concurrent reads, optional signals off.

```text
Prepare pr-portfolio-watch for my supplied PR URLs and confirmed owner session
IDs. Keep signals off and route reports only. Show inputs before launching.
```

Poll due targets, route changes, retire closed PRs, and finish when empty by default.

```mermaid
flowchart LR
  A[Poll due targets] -->|Changes| B[Wake coordinator]
  B --> C{Targets remain?}
  A -->|Quiet| D[Wait until due] --> A
  C -->|Yes| D
  C -->|No| E[Finish]
```

## Agent Implementation Lifecycle

[`dev-feature-lifecycle.yaml`](../workflows/dev-feature-lifecycle.yaml) coordinates scope, planning, implementation, specialist review, and PR feedback. Publication and every PR update require human confirmation.

```text
Prepare dev-feature-lifecycle with brief "Improve the help text".
Use available review models and keep all human approvals.
Show proposed inputs only; do not launch, edit code, or publish.
```

**Abbreviated default path:** the full workflow has alternate entry modes, review/remediation loops, escalation, and optional portfolio monitoring.

```mermaid
flowchart TB
  A[Scope and approval] --> B[Plan and review]
  B --> C[Implement and review] --> D{Human publication gate}
  D --> E[Open PR and monitor]
  E -->|Feedback| F[Review fix and human update gate] --> E
  E -->|Merged or closed| G[Finish]
```

[Choose what to save from the plan and reviews](how-to/lifecycle-reports.md).
