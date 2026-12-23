# Manage a PR portfolio

Use `pr-portfolio-watch` when one coordinator session needs to monitor several
PRs and route changes to their designated owners. You need real PR URLs,
authenticated `gh`, and trusted owner session IDs obtained through your host's
session discovery. Do not derive owner IDs from PR comments.

## Launch one coordinator run

Ask Copilot to prepare these inputs using your actual URLs and session IDs.
This illustrative tool payload performs read-only GitHub polls:

```json
{
  "workflowName": "pr-portfolio-watch",
  "inputs": {
    "portfolioName": "Release review",
    "targets": [
      {
        "prUrl": "https://github.com/example-org/example-repo/pull/42",
        "ownerSessionId": "<confirmed-owner-session-id>",
        "routingKey": "review-owner"
      }
    ],
    "defaultPollMinutes": 5,
    "maxConcurrentPolls": 3,
    "stopWhenEmpty": true
  }
}
```

Inspect the launch form before starting. Leave optional `signals` disabled
unless you need CI, conflict, or readiness transitions. A wake reports changes
to the coordinator with trusted routing metadata; it grants no write authority.

## Change membership in place

Call `loadmaster_portfolio` with the active `runId` and `action: inspect`.
Check every target's owner, `lastSuccessAt`, `nextDueAt`, and error fields.
Then use `add`, `remove`, `reassign`, or `set_interval` as needed.
Reassignment preserves cursors and poll history. Removing a target retains
audit history. Adding a target or shortening an interval wakes the wait early,
within roughly one second.

Merged or closed PRs retire individually. With `stopWhenEmpty: true`, the run
finishes when none remain; `false` leaves it waiting for new targets.

## Move from a single-PR watcher

1. Inspect the old run with `loadmaster_history` and retain its latest
   `headSha` and `discussionFingerprint` together.
2. Seed the new target's `cursor` with that pair.
3. Inspect the portfolio's first successful tick and confirm its owner and
   next due time.
4. Stop the old run's schedule with `loadmaster_control`.

This cutover preserves observed activity while allowing new activity to wake
the coordinator. See [input limits](../reference/inputs.md#pr-portfolio-watch)
and [tool fields](../reference/tools.md#portfolio-management).
