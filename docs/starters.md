# Built-in workflows

Ask Copilot to open **Loadmaster Workflows** to inspect a workflow before you
start it. For pull request (PR) monitoring, authenticate `gh` for the repository
host and replace the example URLs with your own. The watch prompts ask Copilot
to report changes without posting to GitHub.

## Getting Started

**When to use:** Try a workflow without a repository and practice asking Copilot to revise an explanation.

In [Getting Started](../workflows/getting-started.yaml), choose `brief` for a short explanation or `example` for a concrete example.

```text
Start Getting Started (getting-started) with topic "How a state machine works" and mode "example".
```

Choose a format, read the explanation, then approve or revise it.

```mermaid
flowchart LR
  A[Choose format] --> B[Explain in chat] --> C{Human review}
  C -->|Revise| B
  C -->|Approve| D[Finish]
```

## PR Author Watch

**When to use:** Watch a PR you opened for new reviews or comments and optionally have Copilot address feedback automatically.

[PR Author Watch](../workflows/pr-review-watch.yaml) records the current commit and discussion, then checks every 30 minutes by default. Changes wake your session. To have Copilot act on feedback, separately instruct it and authorize the actions it may take.

```text
Start PR Author Watch (pr-review-watch) for https://github.com/example-org/example-repo/pull/42.
Report changes here only; do not write to GitHub.
```

The watch stays quiet until something changes and ends when the PR merges or closes.

```mermaid
flowchart LR
  A[Poll PR] -->|Unchanged| B[Wait]
  B --> A
  A -->|Updated| C[Notify author] --> B
  A -->|Closed or merged| D[Notify and finish]
```

## PR Reviewer Watch

**When to use:** Track replies and fixes to your review comments and optionally have Copilot approve the PR once it verifies that all feedback is addressed.

[PR Reviewer Watch](../workflows/pr-reviewer-watch.yaml) checks your findings immediately, then polls every 30 minutes by default. The default `authority: report_only` forbids GitHub writes. Approving the verified current revision requires `authority: act` **and** your explicit authorization for that PR in that review session.

```text
Start PR Reviewer Watch (pr-reviewer-watch) for https://github.com/example-org/example-repo/pull/42
with authority "report_only". Verify findings here without GitHub writes.
```

The watch continues after approval so Copilot can check later changes.

```mermaid
flowchart LR
  A[Initial verification] --> B[Wait and poll]
  B -->|Updated| C[Wake reviewer] --> B
  B -->|Unchanged| B
  B -->|Closed or merged| D[Notify and finish]
```

## Multi-PR Portfolio Watch

**When to use:** Track several PRs in one place and send each update to the session responsible for that PR.

[Multi-PR Portfolio Watch](../workflows/pr-portfolio-watch.yaml) checks every five minutes by default, with up to three concurrent reads. Optional checks for CI, conflicts, and readiness start off.

```text
Prepare Multi-PR Portfolio Watch (pr-portfolio-watch) for my PR URLs and confirmed owner session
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

**When to use:** Have Copilot drive a feature from scoping and planning through implementation and review, with optional checkpoints for your approval of the scope and plan.

[Agent Implementation Lifecycle](../workflows/dev-feature-lifecycle.yaml) is an opinionated workflow for agent-driven implementation. Start with an idea or issue, or bring an existing branch or PR.

Its **Society of Thought** approach gives several agents different specialties. They independently review the plan, code, and fixes prompted by PR feedback. The coordinating session checks the evidence, investigates disagreements, and sends fixes back for review. If findings remain unresolved after repeated passes, you decide how to proceed.

By default, you can approve, request changes, or stop at two points: **scope before planning** and **plan before coding**. Add `scope`, `plan`, or both to `skipGates` to skip those approvals. **Publishing the PR and every subsequent update, including replies, always require your confirmation.**

```text
Prepare Agent Implementation Lifecycle (dev-feature-lifecycle) with brief "Improve the help text".
Use available review models and keep all human approvals.
Show proposed inputs only; do not launch, edit code, or publish.
```

**Abbreviated default path from an idea.** Each specialist review can include fixes, another review, and a request for your guidance.

```mermaid
flowchart TB
  A[Define scope] --> B{Approve scope?}
  B -->|Approved or skipped| C[Plan and specialist review]
  C --> D{Approve plan?}
  D -->|Approved or skipped| E[Code and specialist review]
  E --> F{Confirm publication}
  F -->|Approved| G[Publish and monitor PR]
  G -->|Feedback| H[Draft replies or review fixes]
  H --> I{Confirm update}
  I -->|Approved| G
  G -->|Merged or closed| J[Finish]
```

[How review and approval work](explanation/lifecycle-review.md) · [Choose what to save](how-to/lifecycle-reports.md)

## Session Wake

**When to use:** Give a workflow a way to notify the Copilot session that started it.

Import [Session Wake](../workflows/session-wake.yaml) as `session-wake@1` to reuse the same delivery step across workflows.

```text
Draft a workflow that uses Session Wake (session-wake@1) to tell me in chat
when a pull request changes. Report only. Show the diagram without starting it.
```

The helper reports whether delivery succeeded.

```mermaid
flowchart LR
  A[Change details] --> B[Send update to chat]
  B -->|Delivered| C[Confirm delivery]
  B -->|Error| D[Report failure]
```
