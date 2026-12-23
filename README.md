# Loadmaster

**Loadmaster** is a repository-independent GitHub Copilot marketplace plugin with a visual canvas and reusable YAML state-machine workflow engine. It uses the host-provided Copilot extension SDK's experimental Dynamic Workflows (`defineWorkflow`) and React Flow (`@xyflow/react`).

Define typed, reusable state machines in YAML once, run them in any compatible Copilot session (chat or project, GitHub or GitHub Enterprise Cloud, or completely repo-free), review agent-authored proposals visually before saving or launching, and replay full session run history with folded polling waterfalls.

## Install

In a compatible Copilot host, run:

```bash
copilot plugin marketplace add notthatbreezy/loadmaster
copilot plugin install loadmaster@loadmaster
```

Restart Copilot or reload extensions, then ask it to open **Loadmaster Workflows** and select **Getting Started**. No npm build or environment variables are needed. The marketplace carries a ready-to-run runtime in `extensions/loadmaster/`. These public commands become usable once this repository is published; local preparation alone does not publish it.

Update with `copilot plugin update loadmaster@loadmaster`, then restart/reload. Uninstall with `copilot plugin uninstall loadmaster@loadmaster`. Editable workflows and saved Loadmaster data stay outside the plugin installation and survive updates and uninstall.

## Try Getting Started

After installing Loadmaster, ask Copilot to open **Loadmaster Workflows**, select **Getting Started**, and start a run. Use the default topic, "How a state machine works", or enter your own; choose `brief` for a few sentences or `example` for an explanation with a concrete example.

The workflow asks your owning Copilot session to show the explanation in chat, then pauses at a human-only checkpoint. Read the explanation in chat and select **Approve & Finish**, or enter a fresh feedback note and select **Request Revision**. Each revision carries your topic, teaching format, previous draft, and current feedback to Copilot. An empty note requests another draft without repeating earlier feedback. The approved explanation is returned as the run's structured result; a reported blocker ends the run as failed.

This sample uses your session's active Copilot model and may consume model credits. It requires a compatible Copilot host and Loadmaster; it needs no repository, GitHub CLI authentication, external APIs, code edits, or additional agents.

## Prerequisites

- **GitHub Copilot host** with Canvas Extensions and experimental Dynamic Workflows support. Loadmaster uses the actual host-provided `@github/copilot-sdk/extension` or `@microsoft/copilot-sdk/extension`; it checks `createCanvas`, `joinSession`, and `defineWorkflow` before registering. A missing namespace permits trying the other namespace. Missing exports or initialization failures are surfaced explicitly.
- **Node.js 22+** for contributor builds/tests. Marketplace and prebuilt ZIP installs use the same host-provided extension runtime; neither needs a separate Node.js/npm installation.
- **GitHub CLI (`gh`)** authenticated for any host you plan to watch with the PR polling workflows (`github.com` and valid `<tenant>.ghe.com` hosts work without configuration; see [GitHub PR Host Policy](#github-pr-host-policy)). Getting Started needs no `gh`.

Local verification used GitHub Copilot CLI **1.0.126-4** and Node.js **26.13.0**: marketplace add/install/update/uninstall from a clean local Git archive in an isolated home, byte-identical rebuilding, and packaged entrypoint registration through a mock SDK transport. The installed SDK's actual Microsoft-namespace `createCanvas`, `joinSession`, and `defineWorkflow` exports and declarations were checked; Dynamic Workflows remains experimental.

Live SDK session/RPC execution, visual canvas rendering, GitHub-namespace host injection, and Git-backed marketplace download/update remain unverified. Getting Started is covered by interpreter tests; the local installation check makes no model or GitHub API calls. Ordinary Copilot CLI versions without canvas/workflow support cannot run Loadmaster even if plugin installation succeeds.

## Installation

### ZIP fallback

1. Extract the release archive so the `loadmaster/` directory sits at `~/.copilot/extensions/loadmaster/` (or `$COPILOT_HOME/extensions/loadmaster/`).
   Verify that `loadmaster/extension.mjs`, `loadmaster/canvas/`, `loadmaster/workflow-seeds/`, `loadmaster/playbooks/`, and `loadmaster/THIRD_PARTY_NOTICES.md` are present.
2. Disable/uninstall any marketplace copy to avoid duplicate providers, then reload extensions in your GitHub Copilot host. Follow the migration procedure below before replacing an existing user install.

### Contributors: build from source

```bash
npm ci
npm run build
npm run typecheck
npm test -- --maxWorkers=2
npm run package:stage
npm run package:check
```

Use your configured approved npm feed; no SDK npm dependency is installed. `typecheck` discovers the host's SDK declarations; contributors may supply `COPILOT_SDK_PATH` when their host is installed elsewhere. Normal builds write only ignored `dist/`. `package:stage` builds from source and replaces the generated `extensions/loadmaster/` tree with the extension, canvas, six workflow seeds, both playbook sets, and third-party notices. Release text uses LF line endings across platforms. `package:check` rebuilds and compares every byte and filename, failing on stale or extra packaged files. Run it before committing release assets.

For a contributor-only user install, `npm run install:user` rebuilds and uses the same release-file staging logic, preserving legacy mutable directories and custom files. It replaces bundled files at their shipped paths, so back up edited bundled playbooks first. Disable any marketplace copy before reloading. For isolated testing, use a temporary `COPILOT_HOME`; normal users do not need this setting.

### Data and migration from a previous user install

Loadmaster keeps its editable global catalog, workflow revisions, seed manifest, and fallback session traces/portfolios under `~/.copilot/loadmaster/` (or `$COPILOT_HOME/loadmaster/`). Existing session workspace traces remain at `<session workspace>/files/loadmaster/runs/`. Bundled seeds and playbooks stay inside the read-only installation. User-owned playbooks copied during migration are preserved at `loadmaster/playbooks/` for reference; the runtime's built-in playbook tool uses the shipped playbooks.

Before switching an old ZIP/npm install to marketplace:

1. Stop using the old provider and back up the entire `~/.copilot/extensions/loadmaster/` directory, including `workflows/`, revisions, `.bundled-digests.json`, `artifacts/sessions/` (traces and portfolios), and any customized playbooks/files. Keep existing session workspace traces where they are. Complete or stop any active runs through their owning sessions before switching providers.
2. Disable the old extension in the host, or close Copilot and move the whole old directory to `~/.copilot/loadmaster-legacy/`, outside extension discovery. Keep this specific backup location until migration succeeds. This works even when the old install is disabled or moved before the new plugin first starts.
3. Install the marketplace plugin and restart/reload. Before seeding, it copies legacy `workflows/`, `artifacts/`, and `playbooks/` from either supported old location into `loadmaster/`, leaving every original untouched. Migration starts when legacy workflow/catalog or trace data files exist; freshly extracted ZIP playbooks alone do not mark a migration complete. Identical existing files are accepted; differing new/old data stops startup with a named conflict. Preserve both copies and reconcile the destination before restarting. No legacy code is registered.
4. Inspect your catalog and saved run data, then keep or archive the old backup outside extension discovery. Other custom files remain in that backup. Enable only one Loadmaster provider.

Migration and initial catalog seeding share one process-level initialization lock for each Copilot home, including the first journal read. The lock uses an exclusively bound loopback socket, releases automatically when its owner exits or crashes, and waits at most 30 seconds for another owner. It never steals a live lock. An occupied derived port, including an unrelated local listener, produces an explicit timeout; retry after that listener exits. No workflow data travels over this socket. The lock coordinates processes on one machine; sharing a Copilot home concurrently across machines is unsupported.

A destination-relative migration journal makes interrupted copies restartable even if the old directory moves between the two supported locations. Earlier journal keys using either path separator are normalized on read. Copies use sibling staging files and atomic no-replace hard-link publication, keeping partial bytes away from live targets and preserving genuine conflicts. Restart cleans up the recorded staging file and resumes an interrupted copy or recognizes complete bytes published before a receipt was recorded. This requires a local data filesystem supporting hard links; unsupported publication fails explicitly and leaves original/staged data intact. Digests are streamed and historical file contents are copied one file at a time.

Once migration is complete, it prevents old files from returning after you delete or edit the new copies. Remembered bundled workflows that you remove stay removed on upgrade; customized YAML is never replaced, and unmodified stock updates archive the previous revision. Preserve the migration journal and seed manifest with your data backups. To intentionally reset a removed seed, restore its YAML from the packaged `workflow-seeds/` directory. Updating or uninstalling the marketplace plugin leaves this data untouched; removing user data is a separate manual decision.

Workflows, trace prompts/results, portfolio URLs, and review artifacts can contain private information. Keep them out of Git and release archives. Installation and local catalog use send no data to a Loadmaster service. Running Getting Started uses your Copilot model; PR workflows make authenticated `gh` requests to the validated GitHub host; other workflow actions use the host's capabilities and permissions.

## Opening Loadmaster

Ask Copilot to open the **Loadmaster Workflows** canvas (canvas ID `loadmaster`), or invoke any Loadmaster tool (`loadmaster_guide`, `loadmaster_run`, `loadmaster_history`, `loadmaster_control`). From the canvas you can inspect state graphs, launch workflows through JSON-Schema-generated forms, review agent-proposed YAML diffs, confirm human-only gates, and replay run history.

## Optional custom actions

See [Git Branch Review Watch](docs/how-to/git-branch-watch.md) for the optional explicitly trusted Git example, and [Custom TypeScript actions](docs/reference/custom-actions.md) for the public v1 contract and local author/install/update/revoke flow. Executable plugins have full local privileges; workflow YAML never grants trust.

## Core Design

- **Declarative YAML + JSON Schema Inputs**: Workflows declare full JSON Schema `inputs.schema` (validated via Ajv) and a closed v1 state union (`action`, `decision`, `wait`, `checkpoint`, `session_task`, `agent_pool`, `submachine`, `terminal`) with zero JavaScript `eval`.
- **Durable Execution on Copilot Dynamic Workflows**: Every state visit is journaled in the host session database via visit-keyed `ctx.step` (`v1:<bundleDigest>:<subPath>:<stateId>:<ordinal>`). Resuming a paused or halted run replays already-journaled step outputs instead of re-executing completed steps, while an unjournaled crash before step completion may re-run the interrupted step on resume.
- **Model-Agnostic Owning-Session Wakeup**: Instead of hardcoding a model inside workflows, `session.wake` (and the reusable `session-wake@1` submachine) wakes the **owning Copilot session** via `session.send` with a safe templated prompt, preserving your active model, conversation context, and tools. Each wake uses a two-phase outbox (`pending` recorded before `session.send`, updated to `admitted` with the returned `messageId` after): replays deduplicate `admitted` wakes without resending, while a crash mid-send replays the `pending` entry (at-least-once delivery) with an explicit `[Loadmaster Event ID: <eventId> — retry after interrupted delivery; ignore if already handled]` header so the owning session can recognize and ignore duplicates. External PR strings interpolated into wake prompts are fenced inside `<untrusted-data>` markers.
- **Agent-First Authoring + Human Visual Review**: Agents author and iterate via `loadmaster_guide`, `loadmaster_validate`, and `loadmaster_propose`. Humans review proposals in the React Flow canvas with a plain-English **Capability & Contract Audit** card, semantic diff badges (`+NEW` / `~MOD`), JSON-Schema-generated launch forms, and **Approve & Save / Approve & Launch**.
- **First-Class Session Execution History**: Combines `session.workflow.listRuns()` with Loadmaster's atomic per-run trace projection, folding repetitive quiet `unchanged + wait` polling cycles in the Visit Waterfall while supporting step-by-step graph replay and one-click **Resume** for halted runs.

## Bundled Starter Workflows

On startup, after legacy migration, Loadmaster seeds the editable global catalog (`~/.copilot/loadmaster/workflows/`) from packaged `workflow-seeds/` without overwriting customized user files, archiving unmodified stock prior versions under `workflows/revisions/<name>/` before upgrading:

The repo-free `getting-started` sample (`workflows/getting-started.yaml`, **v1.0.0**) demonstrates inputs, a teaching-format decision, owning-session explanation, and a human approval/revision checkpoint. The five other starter workflows are:

1. `session-wake` (`workflows/session-wake.yaml`) — reusable submachine that wakes the owning Copilot session with deduplicated receipts and routes `done` / `failed`.
2. `pr-review-watch` (`workflows/pr-review-watch.yaml`) — polls a single PR via host-bound `gh api --hostname <host>` (zero LLM turns on unchanged polls), fingerprints commits + issue comments + inline review comments + reviews + GraphQL review-thread resolution state, wakes the owning session only on changes or merge/close, supports interval or 5-field cron waits, and disarms cleanly via `schedule.stop` or `loadmaster_control`.
3. `pr-reviewer-watch` (`workflows/pr-reviewer-watch.yaml`) — reviewer-side durable PR watcher for an owning review session. Runs an immediate initial verification pass on launch, polls with zero LLM turns on quiet cycles (`pollMinutes` default 30), preserves paired `(headSha, discussionFingerprint)` cursors across transient poll failures, announces terminal failures or poll-budget exhaustion without false success, continues monitoring after approval until merged/closed or explicitly stopped, and gates GitHub writes behind a closed `authority` enum (`report_only` default | `act`) plus explicit current user authorization in the review session.
4. `pr-portfolio-watch` (`workflows/pr-portfolio-watch.yaml`) — watches a mutable multi-PR portfolio inside **one** long-lived Copilot Dynamic Workflows SDK run with independent per-target intervals/cursors, bounded GitHub concurrency (`maxConcurrentPolls`), per-PR error isolation, individual merge/close target retirement, optional deduplicated CI / conflict / merge-readiness transitions (where unknown data never claims `ready`), and coordinator-only wakes carrying trusted registered `ownerSessionId` / `routingKey` metadata.
5. **Agent Implementation Lifecycle** (`dev-feature-lifecycle`, `workflows/dev-feature-lifecycle.yaml`, **v2.0.0**) — end-to-end feature delivery lifecycle owned by the launching session: supports `issue` (or v1 alias `issueUrl`), `roughIdea` (or `brief`), `existingImpl`, and `existingPr` entry; durable versioned scope and type-driven implementation planning with internal-only `skipGates` (`scope`/`plan`) and anti-spec-anchoring provenance; owning-session moderated multi-specialist reviews backed by 13 packaged playbooks (`playbooks/sot-review/` via `loadmaster_review_playbooks`) with engine-owned pass ledgers, code-enforced roster/model/add-on/revision pinning (`full 40-char baseSha/headSha`, `planArtifactVersion`, `findingsReportRef`, `reviewerRoster` with bounded `<=1` replacement), debate bounds, and 5-review / 4-remediation caps (`review.evaluate_verdict`); non-skippable `humanOnly` confirmation gates rendering pinned proposal details before PR publication and every PR update (plus pre-publish live git drift verification); and standalone (30-minute default via `prWatchPollMinutes` / `standalonePollMinutes`) or explicit portfolio-coordinated PR monitoring with active feedback triage.

## Moderated Specialist Review & Human-Only Gates

- **Packaged Specialist Playbooks & Self-Contained Remote Briefs (`loadmaster_review_playbooks`)**: Loadmaster bundles 13 specialist playbooks, `shared-protocol.md` (Toulmin evidence protocol), and `type-driven-development.md` inside `playbooks/sot-review/` (installed alongside the extension without deleting user-owned playbooks). Call `loadmaster_review_playbooks` on the **owning host** (where Loadmaster is installed) with `action: "list" | "compose_panel" | "get_playbook"` to assemble validated non-Anthropic panels (5 mandatory Plan core; 6 mandatory Impl/PR-fix core; max 10 total). `get_playbook` returns an `assembledBrief` containing the specialist playbook, chosen perspective overlay, shared evidence protocol, and Type-Driven Development guide (for `type-safety`) inline with no local relative file dependencies. The owning session sends `assembledBrief` inline to every new or replacement reviewer along with pinned artifacts (or inline/accessible snapshots) and target-host repository coordinates, so remote reviewers never depend on Loadmaster, local skills, optional local canvases, or the owner's filesystem. `shared-protocol` and `type-driven-development` are auto-inlined and are not standalone specialist IDs. Per-specialist written reports and debate notes stay in run/phase/pass-scoped internal working storage (excluded from human-facing docs, gate summaries, external posts, and transcripts).
- **Bundled Authoring Playbooks & Annotated Templates (`playbooks/authoring/`)**: Loadmaster also bundles portable, skill-independent authoring guides and full annotated templates for `scope-doc` (`playbooks/authoring/scope-doc.md`) and `impl-plan` (`playbooks/authoring/impl-plan.md`, which automatically inlines `type-driven-development.md`), exposed via `loadmaster_review_playbooks` with distinct authoring actions (`action: "list_authoring"` and `action: "get_authoring_playbook"` — never mixed with reviewer specialist IDs). Any `session_task` declaring `authoringPlaybook: scope-doc | impl-plan` (wired on `scoping`, `implementation_planning`, `plan_remediation`, and `plan_escalation_remediate` in `dev-feature-lifecycle`) automatically injects the complete untruncated guide in a dedicated trusted section (`## Bundled Authoring Guide (Trusted Workflow Guidance)`) outside `<untrusted-data>`, while retaining per-run `stageInstructionOverrides` and chosen report destinations and failing explicitly if a bundled guide is missing. Zero dependency on `~/.copilot/skills/` at build, install, launch, or replay; if delegating authorship to a remote session, the owner sends the bundled guide inline and never copies guide prose into human-facing documents.
- **Report Placement (`reportDestination` & `artifactDestinations`)**: `dev-feature-lifecycle` supports first-class report placement via `reportDestination: "auto" | "markdown" | "marginal"` (default `"auto"`), optional shared document hints (`reportFileName`, `marginalDocumentId`, `marginalDocumentTitle`), and optional per-stage overrides (`artifactDestinations` keyed by `scope`, `plan`, `planReview`, `implReview`, `prReview`). By default, `"auto"` uses local Markdown in the session's `files/` area unless an optional Marginal canvas integration is available. One evolving document per run holds separate sections (`Scope & Requirements`, `Implementation Plan`, `Plan Review`, `Implementation Review`, `PR Updates & Review`), retaining prior review round dispositions and user edits without invalidating approved Scope/Plan versions.
  - *Engine-enforced*: explicit Marginal (`marginal://...`) vs Markdown (`*.md`) ref validation without silent fallback, rejection of external `http(s)://` URLs and path traversal (`..`), conflicting destination/hint rejection at intake, shared evolving document base-URI identity across primary slots and retries (`lifecycle.pin_document` and `review.evaluate_verdict`), decoupled `reviewedArtifactVersion` vs `findingsReportRef`, and surfacing document + section references on human gate cards.
  - *Agent-driven*: invoking Markdown or optional Marginal tools and verifying the saved ref before stage completion, preserving prior round dispositions and user edits inside sections, relaying explicit `"marginal"` writes from remote hosts through a local coordinator (or blocking for handoff rather than silently switching to Markdown), and keeping per-specialist working notes in internal storage.
- **Deterministic Verdict Enforcement (`review.evaluate_verdict`)**: Evaluates moderated review verdicts in code using an engine-owned per-phase/per-batch review ledger in `TraceStore` — ignoring self-reported pass counters, rejecting disallowed or unconfigured models, missing core or requested add-on specialists, incomplete panels or unreplaced failed reviewers, missing `findingsReportRef` / `reviewerRoster` (`replacedCount <= 1`), report-placement drift, debate bound violations (`<=3` global rounds, `<=2` follow-ups per contested thread), stale full 40-char `baseSha`/`headSha` or `planArtifactVersion` sign-offs, and enforcing the 5-review / 4-remediation pass caps with explicit human escalation (supporting explicit epoch reset on `reset_budget_and_remediate`).
- **Human-Only Confirmation Barriers (`humanOnly: true`)**: Setting `humanOnly: true` on a `checkpoint` state enforces direct user confirmation (`completedBy: "user"`), rejecting agent/tool completion (`loadmaster_complete_stage` returns HTTP 403) and raw Resume auto-completion (even for single-`"resumed"` checkpoints), while rendering pinned proposal details (report destination, shared document + section refs, artifact versions, full base/head SHAs, test evidence, proposed actions, and anchored PR replies) directly in the Loadmaster canvas before approval buttons.
- **Launching `dev-feature-lifecycle` (examples)**: Familiar v1 inputs (`issueUrl`, `roughIdea`, `modelPool`, `prWatchPollMinutes`) remain accepted alongside v2 inputs (`entryMode`, `issueRef`, `brief`, `reviewModels`, `standalonePollMinutes`, `monitoringMode`, `skipGates`, `planAddOnSpecialists`, `implAddOnSpecialists`, `reportDestination`, `reportFileName`, `marginalDocumentId`, `marginalDocumentTitle`, `artifactDestinations`). The default `reviewModels` (`gpt-5`, `gemini-2.5-pro`, `gpt-4.1`) may not all be available on every Copilot host or plan — override `reviewModels` in the Start Run form or `loadmaster_run` inputs with the non-Anthropic model IDs enabled in your host.

```json
{
  "workflowName": "dev-feature-lifecycle",
  "inputs": {
    "issueUrl": "https://github.com/example-org/example-repo/issues/42",
    "reviewModels": ["gpt-5", "gemini-2.5-pro", "gpt-4.1"],
    "prWatchPollMinutes": 30,
    "reportDestination": "markdown",
    "reportFileName": "issue-42-lifecycle.md"
  }
}
```

```json
{
  "workflowName": "dev-feature-lifecycle",
  "inputs": {
    "entryMode": "issue",
    "issueRef": "https://github.com/example-org/example-repo/issues/77",
    "reportDestination": "marginal",
    "marginalDocumentTitle": "Issue 77 — Spec, Plan & Reviews",
    "artifactDestinations": {
      "implReview": { "destination": "markdown", "fileName": "issue-77-impl-review.md" }
    }
  }
}
```

## Multi-PR Portfolio Watch (`pr-portfolio-watch`)

### Launching a Portfolio Run

Start one `pr-portfolio-watch` run in the launching coordinator session via `loadmaster_run`:

```json
{
  "workflowName": "pr-portfolio-watch",
  "inputs": {
    "portfolioName": "Q3 Platform Rollout",
    "defaultPollMinutes": 5,
    "maxConcurrentPolls": 3,
    "stopWhenEmpty": true,
    "signals": { "ci": true, "conflicts": true, "readiness": true },
    "targets": [
      {
        "prUrl": "https://github.com/example-org/example-repo/pull/101",
        "ownerSessionId": "session-owner-101",
        "routingKey": "worker-a",
        "pollMinutes": 5,
        "cursor": {
          "headSha": "0123456789abcdef",
          "discussionFingerprint": "fp-existing-101"
        }
      }
    ]
  }
}
```

### Live Membership & Inspection (`loadmaster_portfolio`)

Manage an active portfolio run in place without restarting it:

- `inspect`: returns per-target `canonicalUrl`, `ownerSessionId`, `routingKey`, `pollMinutes`, `status`, `retiredReason`, `cursor`, `lastPolledAt`, `lastSuccessAt`, `lastErrorAt`, `lastError`, `consecutiveErrors`, `nextDueAt`, and `lastEventId`.
- `add`: registers one or more new PR targets (with canonical URL deduplication and optional seed `cursor`) and wakes `wait_next` within ~1s.
- `remove`: removes a target by `prUrl` without losing audit history.
- `reassign`: changes `ownerSessionId` (and optional `routingKey` / `clearRoutingKey`) while preserving all cursors and poll history.
- `set_interval`: updates `pollMinutes` for a specific `prUrl` or updates `defaultPollMinutes` when `prUrl` is omitted.

### Safe Cutover from Existing Single-PR Watches

1. Inspect each existing single-PR watch run (`loadmaster_history({ runId })`) and record its latest `headSha` and `discussionFingerprint`.
2. Launch `pr-portfolio-watch` with each target's `cursor: { headSha, discussionFingerprint }` seeded from step 1 so unchanged PRs stay quiet while any commits/comments arriving during cutover still fire immediately.
3. Verify the first `poll_portfolio` tick via `loadmaster_portfolio({ runId, action: "inspect" })` (confirming `lastSuccessAt`, `nextDueAt`, and `ownerSessionId` for every PR).
4. Stop the old per-PR watches via `loadmaster_control({ runId: oldRunId, action: "stop_schedule" })` (or `"cancel"`).

## GitHub PR Host Policy

PR intake, preview, polling, portfolio routing, and run labels share one URL validator. It allows **`github.com` and valid `<tenant>.ghe.com` GitHub Enterprise Cloud hosts** without setup. For example, `https://example-tenant.ghe.com/example-org/example-repo/pull/42` works after authenticating `gh` for that host. It requires HTTPS, valid DNS labels, a normal PR path/number, and no URL credentials or unexpected ports. Bare `ghe.com`, nested subdomains, and lookalikes such as `example-tenant.ghe.com.example.test` are rejected.

The host check bounds where PR input can direct outbound authenticated calls. `gh auth` supplies credentials for a host; URL validation establishes whether Loadmaster may contact it. This guard also catches pasted URLs to unrelated services. GitHub Enterprise Cloud is a built-in destination, so ordinary installs need no environment setup.

For custom self-hosted or deliberately restricted environments only, optional `LOADMASTER_ALLOWED_GH_HOSTS` is a comma-separated exact-host **replacement** policy. Include every permitted hostname; subdomains are not implicitly allowed. Empty or invalid overrides do not silently restore wider defaults:

```bash
export LOADMASTER_ALLOWED_GH_HOSTS="github.com,ghe.example.test"
gh auth login --hostname ghe.example.test
```

Verify `gh` authentication for each host you watch:

```bash
gh auth status
```

### Transient Read Retries (`github.pull_request.poll`)

Each read inside `github.pull_request.poll` (PR metadata, paginated issue comments, review comments, reviews, and GraphQL review threads) uses bounded, cancellation-aware retries within the same logical poll:

- **Retryable errors**: temporary transport/network failures (such as `net/http: TLS handshake timeout`, `ECONNRESET`, `ETIMEDOUT`, `i/o timeout`, `unexpected EOF`), transient `5xx` responses (`500`, `502`, `503`, `504`), transient GraphQL query errors, and explicit GitHub rate limits (`429`, `RATE_LIMITED`, or `403` rate-limit/abuse responses).
- **Backoff & per-poll budget**: up to 4 total attempts (1 initial + 3 retries) per read operation within a logical poll, resetting completely on every new poll (no cumulative lifetime budget). Transport/`5xx` retries use exponential backoff (`1s`, `2s`, `4s`, capped at `15s` with up to 20% jitter).
- **Rate-limit lower bounds**: `runGh` runs `gh api` without `-i`/`--include`, so Loadmaster only sees delay hints (`Retry-After` seconds or HTTP-date, `wait N seconds`, or `X-RateLimit-Reset`) when `gh` or a custom client includes them in error text rather than guaranteed HTTP headers. When a valid server delay hint is present, Loadmaster never retries early: delays within the `65s` in-poll wait budget wait at least the indicated duration, and longer delays fail immediately with the retry time. Without a server hint, secondary rate limits wait `60s` once before failing, and unhinted `429`/primary rate limits back off at `15s` / `30s` / `60s`.
- **Fail-fast errors (never retried)**: authentication/permission failures (`401`, non-rate-limit `403`), invalid inputs or `404`/`422`, TLS certificate verification errors (`x509:`, unknown authority, expired/self-signed certs), malformed JSON/GraphQL payloads, and cancellation (`AbortSignal`).
- **Cursor & wake invariants**: retries execute inside the same `ctx.step` visit, so `cursorHeadSha` and `cursorFingerprint` are preserved across failed reads, changes occurring during a transient blip are delivered once, and exhausted retries surface an explicit error naming the operation, attempt count, classification, and underlying cause (`pr-review-watch` still transitions to `failed` if all 4 attempts fail).

## Optional Features & User Data Handling

The marketplace installation contains only shipped runtime assets. See [Data and migration](#data-and-migration-from-a-previous-user-install) for mutable storage paths, backups, and legacy cutover. Never share a live data directory or trace folder as a release archive. Loadmaster has no separate telemetry service; workflow actions can send data through Copilot and authenticated GitHub requests.

Loadmaster ships 13 fixed specialist playbooks and 2 authoring playbooks. Additional user files do not dynamically register specialist IDs. Marketplace updates replace shipped assets, leaving external user data intact. Before uninstalling, complete or stop active runs through their owning sessions. ZIP users remove only the shipped extension after migration, retain `~/.copilot/loadmaster/`, and reload.

## Development Commands

- `npm run typecheck` — strict TypeScript check across engine, extension, and React Flow UI.
- `npm test` — Vitest invariant suite (schema validation, replay determinism, submachine isolation, edited-comment detection, schedule stop, cron/timezone, clean-install packaging).
- `npm run build` — builds ignored `dist/canvas/` (Vite) and `dist/extension.mjs` (esbuild, host SDK external).
- `npm run package:stage` / `npm run package:check` — regenerate / verify checked-in marketplace assets.
- `npm run test:packaged` — execute the packaged entrypoint with an isolated mock SDK transport, checking eager tool/canvas/workflow registration and six seeded workflows without a real session or model call.
- `npm run install:user` — rebuild and install the contributor extension into `~/.copilot/extensions/loadmaster/`.

## Licensing & Third-Party Notices

- Bundled third-party runtime dependency licenses are listed in [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md).
- Loadmaster's own open-source license and copyright header are pending publication review.
