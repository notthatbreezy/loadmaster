# Starter inputs

This reference describes the six shipped YAML contracts. The linked YAML and
the installed launch form provide complete field schemas. Example URLs and
session IDs in the guides are placeholders.

## getting-started

[YAML](../../workflows/getting-started.yaml). `topic` defaults to
`How a state machine works` (1–200 characters).
`mode` is `brief` or `example`, default `example`.
The human review options are **Approve & Finish** and **Request Revision**.

## pr-review-watch

[PR Author Watch](../../workflows/pr-review-watch.yaml). Required: `prUrl`.
`pollMinutes` defaults to 30, minimum 0.25.
`lastReviewedHeadSha` defaults to empty (capture current baseline);
hidden `lastDiscussionFingerprint` defaults to `baseline`.
The poll state has an 800-visit budget; exhaustion is `blocked`.

## pr-reviewer-watch

[PR Reviewer Watch](../../workflows/pr-reviewer-watch.yaml). Required: `prUrl`.
Interval and cursor defaults match PR Author Watch. Launch performs an initial
verification pass even when the baseline matches.
`authority` is `report_only` (default) or `act`.
`act` still requires current explicit user authorization in the review session.
Runtime poll failures preserve the cursor through a bounded recovery path;
terminal errors and exhaustion notify the owning session.

## pr-portfolio-watch

[YAML](../../workflows/pr-portfolio-watch.yaml). Required: `targets`,
containing 1–100 unique canonical PR URLs and trusted `ownerSessionId` values.
Each target may include `routingKey`, `pollMinutes`, and a paired
`cursor: { headSha, discussionFingerprint }`.

| Field | Default / range |
|---|---|
| `portfolioName` | Optional, 1–80 characters |
| `defaultPollMinutes` | 5; 0.25–1440 |
| Per-target `pollMinutes` | Inherits default; 0.25–1440 |
| `maxConcurrentPolls` | 3; integer 1–5 |
| `stopWhenEmpty` | `true` |
| `signals.ci`, `.conflicts`, `.readiness` | All `false` |
| `wakeDeliveryMode` | `immediate`; also `enqueue` |

Failures are isolated per PR. Unknown readiness never reports ready.

## dev-feature-lifecycle

[YAML](../../workflows/dev-feature-lifecycle.yaml).
**Agent Implementation Lifecycle** uses the catalog name `dev-feature-lifecycle`.
These fields describe version 3.0.0 of the built-in workflow.

| Field | Meaning / default |
|---|---|
| `entryMode` | `issue`, `roughIdea`, `existingImpl`, `existingPr`; inferred from supplied entry context when omitted |
| `issueRef` | Issue URL/reference for issue entry |
| `brief` | Feature problem, goals, and constraints for rough-idea entry |
| `repoPath`, `branch` | Confirmed repository/worktree and branch; required for existing implementation entry |
| `prUrl` | Required for existing PR entry |
| `baseBranch` | `main`; confirm the intended base |
| `skipGates` | `[]`; only `scope` / `plan` permitted |
| `reviewModels` | Default pool: `gpt-5`, `gemini-2.5-pro`, `gpt-4.1`; override with enabled non-Anthropic models |
| `reviewReasoningEffort` | `medium`; also `low`, `high` |
| `planAddOnSpecialists`, `implAddOnSpecialists` | `[]`; closed allowed specialist sets in YAML |
| `remediateOn` | `must-fix`; also `should-fix` |
| `monitoringMode` | `standalone`; optional `portfolio` |
| `portfolioCoordinatorSessionId` | Required in portfolio mode; optional `portfolioRunId` identifies an active run |
| `prWatchPollMinutes` | 30; 0.25–1440 |
| `reviewOutputInstructions` | Optional free text, up to 3,000 characters. Omit it or leave it blank to let the session choose how to present the work. |

Partial or stage-specific instructions apply only to the details you specify.
The session still references local evidence. Reporting preferences never
authorize publication or pull request updates.

Compatibility aliases: `issueUrl` for `issueRef`, `roughIdea` for `brief`, and
`modelPool` for `reviewModels`.
Publication and PR-update gates always require direct human confirmation.
See [review enforcement](../explanation/lifecycle-review.md).

## session-wake

[Session Wake](../../workflows/session-wake.yaml) is a reusable helper imported as `session-wake@1`.
Required: `prUrl`, `newHeadSha`, `changedSummary`, and nonempty `promptTemplate`.
`previousHeadSha` and `newDiscussionFingerprint` default to empty strings.
Returns `headSha`, `discussionFingerprint`, and `wakeReceipt` on success.
