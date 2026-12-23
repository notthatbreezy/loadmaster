# Watch a pull request

Use this guide when you have a PR URL and want updates in your Copilot session
without writing to GitHub. Authenticate `gh` for the PR's host first; a compatible
Copilot host and Loadmaster must already be available.

## Choose the watcher

Use `pr-review-watch` to capture a baseline and wake your session when commits
or discussion change. Use `pr-reviewer-watch` when you want an immediate initial
review pass as well as continued monitoring. The latter defaults to
`authority: report_only`, which forbids replies, resolutions, and approvals.

Ask Copilot, replacing the example URL with your real PR:

```text
Launch pr-reviewer-watch for https://github.com/example-org/example-repo/pull/42
with authority "report_only" and pollMinutes 30. Verify findings in this
session and report them here. Do not write to GitHub.
```

Confirm the URL, authority, and interval in the launch form. An unchanged poll
uses no model turn; verification after a wake can consume credits.

## Inspect and stop

Open history and select the run. Quiet polling cycles are folded in the Visit
Waterfall. Expand a cycle to inspect the read, cursor, and wait; a cursor records
the last observed head SHA and discussion fingerprint.

To stop recurring checks, ask:

```text
Stop the schedule for this Loadmaster run using loadmaster_control with
action "stop_schedule". Do not change the PR.
```

Supply the run ID from history if the session has several runs.
`pause` suspends the run, `resume` continues it, and `cancel` cancels the run;
[controls](../reference/tools.md) describes the distinction.

## If you authorize writes later

`pr-reviewer-watch` requires both `authority: act` and explicit current user
authorization for this PR in the owning review session. Selecting `act` alone
does not grant permission. Keep `report_only` for observation-only work.
The watcher continues after approval until merge, closure, or an explicit stop.

For host restrictions or read failures, use [troubleshooting](troubleshoot.md)
and [trust and limits](../explanation/trust.md).
