# Trust, cost, and limits

Loadmaster provides orchestration and visible contracts. The Copilot host
provides models, session tools, and permissions. Workflow input and external
PR text remain untrusted data, even when presented by a trusted workflow.

## Review before authorizing

Agent-authored YAML passes through validation and a visual proposal.
The **Capabilities** section summarizes what the workflow can do.
Human-only gates require direct user confirmation; an agent cannot complete
them through `loadmaster_complete_stage` or bypass them with raw Resume.

PR watchers read GitHub and send session context. Their prompts can lead to
further work, so explicitly constrain that work when observing only.
`pr-reviewer-watch` defaults to `report_only`; GitHub writes require both
`act` and current explicit authorization in the owning review session.
Lifecycle publication and every PR update have non-skippable human gates.

The six built-in workflows require no action plugins. Approving a
[custom action](../reference/custom-actions.md) lets its code run with your
local privileges, including file, network, and subprocess access. Review the
code and configuration before granting trust. YAML cannot grant it for you.

## Outbound hosts

The shared PR URL validator accepts HTTPS URLs on `github.com` and valid
single-tenant `<tenant>.ghe.com` GitHub Enterprise Cloud hosts. It rejects URL
credentials, unexpected ports, bare `ghe.com`, nested tenant subdomains, and
lookalikes. Authentication in `gh` and permission to contact a host are separate
checks.

An optional exact-host override replaces the default policy. It belongs to
deliberately restricted or self-hosted environments; ordinary installs need no
environment setup. See [configuration](../reference/storage.md#optional-configuration).

## Data and model cost

Installation and local catalog use send no data to a Loadmaster service.
There is no separate Loadmaster telemetry service. Running tasks uses Copilot;
PR workflows make authenticated `gh` requests; other actions use host
capabilities and permissions.

YAML, prompts, results, PR URLs, traces, and review reports can contain private
information. Keep live data directories out of Git and release archives.
Marketplace updates and uninstall leave external saved data intact.

Quiet PR polls use no model turns. Wakes, teaching tasks, specialist reviews,
and remediation can consume model credits. Choose available models and sensible
poll intervals. The lifecycle's default model pool may be unavailable in your
host; an input default does not guarantee model access.

## Compatibility and bounded work

Canvas Extensions and Dynamic Workflows support are required, and Dynamic
Workflows is experimental. Ordinary hosts without those APIs cannot run
Loadmaster even if plugin installation succeeds. Live compatibility must be
checked in your chosen host.

Single-PR watches have bounded visit counts; exhaustion is reported as blocked.
Lifecycle reviews have bounded debate and remediation with human escalation.
Unknown GitHub readiness data never claims `ready`. Replay can repeat an
interrupted, unjournaled step or an interrupted send, so orchestration alone
does not provide exactly-once external side effects.
