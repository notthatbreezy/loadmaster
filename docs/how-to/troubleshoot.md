# Troubleshoot a run

Use history to inspect the failed visit before retrying. Keep the exact error,
run ID, state ID, and relevant input fields; redact private prompts, URLs, and
credentials before sharing them.

## Plugin installed but canvas unavailable

Restart Copilot or reload extensions and enable one Loadmaster provider.
The host must expose `createCanvas`, `joinSession`, and `defineWorkflow` from
the GitHub or Microsoft extension SDK namespace. Missing exports or
initialization failures are explicit. A successful marketplace install alone
does not establish API compatibility.

## Task waiting or human checkpoint pending

A `session_task` waits for completion from its owning session. Read the stage
instructions and output schema, then complete using the current stage token.
For `humanOnly` checkpoints, select an option in the canvas yourself.
Raw Resume cannot approve the checkpoint. Stale tokens require inspecting the
current gate rather than resubmitting the old completion.

## PR read fails

Check `gh auth status` for the URL's host and confirm the URL satisfies the
[host policy](../explanation/trust.md#outbound-hosts).
Authentication, permission, invalid input, certificate, and malformed payload
errors fail explicitly. Fix the named cause before resuming or re-arming.

Transient reads have at most four attempts per operation, resetting on every
poll. Transport/server retries use bounded backoff; rate-limit hints can extend
the delay within a 65-second in-poll wait budget. Longer required delays fail
with the retry time. A default single-PR watch fails if reads exhaust retries;
the reviewer watcher has a bounded cursor-preserving recovery path.

## Watch exhausted, halted, or quiet

An exhausted single-PR poll budget is `blocked`, not success.
Inspect and retain the paired head/discussion cursor before re-arming.
A halted run can be resumed from history. An unchanged baseline poll is
expected to stay quiet; use PR Reviewer Watch for an initial verification pass.

In a portfolio, inspect per-target success times and errors. One PR's failure
does not terminate the other targets. Check trusted owner routing metadata if
events reach the coordinator but not the intended owner.

## Lifecycle review or report blocked

Confirm review models are available in your host and the mandatory/add-on
specialist roster completed. Check revision pins, report references, and
review/remediation bounds. Preserve human escalation instead of inventing a
clean verdict. Explicit Marginal destinations need the integration or a
handoff; they never silently fall back to Markdown.

## Catalog initialization times out

Another local process or an unrelated listener can occupy the derived loopback
port. Let the live owner exit and retry; the initialization lock never steals
the port. Keep one Copilot home local to one machine.
Never delete data merely to clear a timeout.
