# Loadmaster

**Loadmaster** is a user-installed, repository-independent GitHub Copilot canvas extension and reusable YAML state-machine workflow engine backed by `@microsoft/copilot-sdk/extension` Dynamic Workflows (`defineWorkflow`) and React Flow (`@xyflow/react`).

Define typed, reusable state machines in YAML once, run them in any compatible Copilot session (chat or project, `github.com` or configured GitHub Enterprise hosts, or completely repo-free), review agent-authored proposals visually before saving or launching, and replay full session run history with folded polling waterfalls.

## Try Getting Started

After installing Loadmaster, ask Copilot to open **Loadmaster Workflows**, select **Getting Started**, and start a run. Use the default topic, "How a state machine works", or enter your own; choose `brief` for a few sentences or `example` for an explanation with a concrete example.

The workflow asks your owning Copilot session to show the explanation in chat, then pauses at a human-only checkpoint. Read the explanation in chat and select **Approve & Finish**, or enter a fresh feedback note and select **Request Revision**. Each revision carries your topic, teaching format, previous draft, and current feedback to Copilot. An empty note requests another draft without repeating earlier feedback. The approved explanation is returned as the run's structured result; a reported blocker ends the run as failed.

This sample uses your session's active Copilot model and may consume model credits. It requires a compatible Copilot host and Loadmaster; it needs no repository, GitHub CLI authentication, external APIs, code edits, or additional agents.

## Prerequisites

- **GitHub Copilot host** with Canvas Extensions and Dynamic Workflows support (providing `@microsoft/copilot-sdk/extension` at runtime).
- **Node.js 20+** (Node.js 22 LTS recommended; required when building from source or running tests).
- **GitHub CLI (`gh`)** authenticated for any host you plan to watch with the PR polling workflows (`github.com` by default; see [GitHub Enterprise Host Allowlist](#github-enterprise-host-allowlist)).

## Installation

### Option A: Prebuilt Canvas Archive

1. Extract the release archive so the `loadmaster/` directory sits at `~/.copilot/extensions/loadmaster/` (or `$COPILOT_HOME/extensions/loadmaster/`).
   Verify that `loadmaster/extension.mjs`, `loadmaster/canvas/`, `loadmaster/workflow-seeds/`, `loadmaster/playbooks/`, and `loadmaster/THIRD_PARTY_NOTICES.md` are present.
2. Reload extensions in your GitHub Copilot host.

### Option B: Build and Install from Source

```bash
npm ci
npm run build
npm run install:user
```

This builds `dist/canvas/` and `dist/extension.mjs` and installs Loadmaster into `~/.copilot/extensions/loadmaster/` (or `$COPILOT_HOME/extensions/loadmaster/`), placing bundled starter workflows in `workflow-seeds/` and bundled playbooks in `playbooks/`. Customized workflows under `workflows/` are preserved, while edits to bundled `playbooks/` files at the same paths are replaced on update — back those up first before updating. Reload extensions in your GitHub Copilot host after installing.

## Opening Loadmaster

Ask Copilot to open the **Loadmaster Workflows** canvas (canvas ID `loadmaster`), or invoke any Loadmaster tool (`loadmaster_guide`, `loadmaster_run`, `loadmaster_history`, `loadmaster_control`). From the canvas you can inspect state graphs, launch workflows through JSON-Schema-generated forms, review agent-proposed YAML diffs, confirm human-only gates, and replay run history.

## Core Design

- **Declarative YAML + JSON Schema Inputs**: Workflows declare full JSON Schema `inputs.schema` (validated via Ajv) and a closed v1 state union (`action`, `decision`, `wait`, `checkpoint`, `session_task`, `agent_pool`, `submachine`, `terminal`) with zero JavaScript `eval`.
- **Durable Execution on Copilot Dynamic Workflows**: Every state visit is journaled in the host session database via visit-keyed `ctx.step` (`v1:<bundleDigest>:<subPath>:<stateId>:<ordinal>`). Resuming a paused or halted run replays already-journaled step outputs instead of re-executing completed steps, while an unjournaled crash before step completion may re-run the interrupted step on resume.
- **Model-Agnostic Owning-Session Wakeup**: Instead of hardcoding a model inside workflows, `session.wake` (and the reusable `session-wake@1` submachine) wakes the **owning Copilot session** via `session.send` with a safe templated prompt, preserving your active model, conversation context, and tools. Each wake uses a two-phase outbox (`pending` recorded before `session.send`, updated to `admitted` with the returned `messageId` after): replays deduplicate `admitted` wakes without resending, while a crash mid-send replays the `pending` entry (at-least-once delivery) with an explicit `[Loadmaster Event ID: <eventId> — retry after interrupted delivery; ignore if already handled]` header so the owning session can recognize and ignore duplicates. External PR strings interpolated into wake prompts are fenced inside `<untrusted-data>` markers.
- **Agent-First Authoring + Human Visual Review**: Agents author and iterate via `loadmaster_guide`, `loadmaster_validate`, and `loadmaster_propose`. Humans review proposals in the React Flow canvas with a plain-English **Capability & Contract Audit** card, semantic diff badges (`+NEW` / `~MOD`), JSON-Schema-generated launch forms, and **Approve & Save / Approve & Launch**.
- **First-Class Session Execution History**: Combines `session.workflow.listRuns()` with Loadmaster's atomic per-run trace projection, folding repetitive quiet `unchanged + wait` polling cycles in the Visit Waterfall while supporting step-by-step graph replay and one-click **Resume** for halted runs.

## Bundled Starter Workflows

On startup, Loadmaster seeds the editable global catalog (`workflows/`) from `workflow-seeds/` without overwriting customized user files, archiving unmodified stock prior versions under `workflows/revisions/<name>/` before upgrading:

The repo-free `getting-started` sample (`workflows/getting-started.yaml`, **v1.0.0**) demonstrates inputs, a teaching-format decision, owning-session explanation, and a human approval/revision checkpoint. The five other starter workflows are:

1. `session-wake` (`workflows/session-wake.yaml`) — reusable submachine that wakes the owning Copilot session with deduplicated receipts and routes `done` / `failed`.
2. `pr-review-watch` (`workflows/pr-review-watch.yaml`) — polls a single PR via host-bound `gh api --hostname <host>` (zero LLM turns on unchanged polls), fingerprints commits + issue comments + inline review comments + reviews + GraphQL review-thread resolution state, wakes the owning session only on changes or merge/close, supports interval or 5-field cron waits, and disarms cleanly via `schedule.stop` or `loadmaster_control`.
3. `pr-reviewer-watch` (`workflows/pr-reviewer-watch.yaml`) — reviewer-side durable PR watcher for an owning review session. Runs an immediate initial verification pass on launch, polls with zero LLM turns on quiet cycles (`pollMinutes` default 30), preserves paired `(headSha, discussionFingerprint)` cursors across transient poll failures, announces terminal failures or poll-budget exhaustion without false success, continues monitoring after approval until merged/closed or explicitly stopped, and gates GitHub writes behind a closed `authority` enum (`report_only` default | `act`) plus explicit current user authorization in the review session.
4. `pr-portfolio-watch` (`workflows/pr-portfolio-watch.yaml`) — watches a mutable multi-PR portfolio inside **one** long-lived Copilot Dynamic Workflows SDK run with independent per-target intervals/cursors, bounded GitHub concurrency (`maxConcurrentPolls`), per-PR error isolation, individual merge/close target retirement, optional deduplicated CI / conflict / merge-readiness transitions (where unknown data never claims `ready`), and coordinator-only wakes carrying trusted registered `ownerSessionId` / `routingKey` metadata.
5. `dev-feature-lifecycle` (`workflows/dev-feature-lifecycle.yaml`, **v2.0.0**) — end-to-end feature delivery lifecycle owned by the launching session: supports `issue` (or v1 alias `issueUrl`), `roughIdea` (or `brief`), `existingImpl`, and `existingPr` entry; durable versioned scope and type-driven implementation planning with internal-only `skipGates` (`scope`/`plan`) and anti-spec-anchoring provenance; owning-session moderated multi-specialist reviews backed by 13 packaged playbooks (`playbooks/sot-review/` via `loadmaster_review_playbooks`) with engine-owned pass ledgers, code-enforced roster/model/add-on/revision pinning (`full 40-char baseSha/headSha`, `planArtifactVersion`, `findingsReportRef`, `reviewerRoster` with bounded `<=1` replacement), debate bounds, and 5-review / 4-remediation caps (`review.evaluate_verdict`); non-skippable `humanOnly` confirmation gates rendering pinned proposal details before PR publication and every PR update (plus pre-publish live git drift verification); and standalone (30-minute default via `prWatchPollMinutes` / `standalonePollMinutes`) or explicit portfolio-coordinated PR monitoring with active feedback triage.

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

## GitHub Enterprise Host Allowlist

By default, Loadmaster's PR polling actions allow **`github.com` only**. To watch pull requests on a GitHub Enterprise Server or Enterprise Cloud host, set the `LOADMASTER_ALLOWED_GH_HOSTS` environment variable to a comma-separated list of exact hostnames (subdomains are not implicitly matched). Setting `LOADMASTER_ALLOWED_GH_HOSTS` **replaces** the default list rather than appending to it, so include `github.com` alongside your enterprise hostname if you need both:

```bash
export LOADMASTER_ALLOWED_GH_HOSTS="github.com,ghe.example.test"
gh auth login --hostname ghe.example.test
```

> **Migration note for existing GitHub Enterprise users:** If you previously watched pull requests on a non-`github.com` host without setting `LOADMASTER_ALLOWED_GH_HOSTS`, set it to your exact hostname (plus `github.com` if needed) before upgrading.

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

- **Local storage**:
  - Extension files, editable workflow catalog (`workflows/`), archived prior revisions (`workflows/revisions/`), bundled seeds (`workflow-seeds/`), and bundled playbooks (`playbooks/`) live under `~/.copilot/extensions/loadmaster/` (or `$COPILOT_HOME/extensions/loadmaster/`).
  - Run traces and outbox state are stored per session: `<workspacePath>/files/loadmaster/runs/` when the Copilot session has a workspace path, or `~/.copilot/extensions/loadmaster/artifacts/sessions/<sessionId>/runs/` (under `$COPILOT_HOME`) for sessions without a workspace path.
  - No telemetry is sent externally. Do **not** share or archive a live `~/.copilot/extensions/loadmaster/` directory or run-trace folders, as they contain your customized workflows, revisions, and run traces (which may include private inputs, PR metadata, or review summaries).
- **Playbooks**: Loadmaster ships 13 fixed specialist playbooks and 2 authoring playbooks under `playbooks/`. Updating copies bundled playbooks file-by-file, replacing bundled files at the same path while leaving separate user-owned files untouched. Dropping additional files under `playbooks/` does not dynamically register new specialist IDs.
- **Updating**: Replace `extension.mjs`, `canvas/`, `workflow-seeds/`, `playbooks/`, and `THIRD_PARTY_NOTICES.md` (or re-run `npm run build && npm run install:user`), then reload extensions. Customized files in `workflows/` are preserved.
- **Uninstalling**: Stop any active Loadmaster runs, remove `~/.copilot/extensions/loadmaster/`, and reload extensions in your Copilot host. Project/session run traces stored under `<workspacePath>/files/loadmaster/runs/` remain on disk after removing the extension directory and must be deleted separately if you want all run history removed.

## Development Commands

- `npm run typecheck` — strict TypeScript check across engine, extension, and React Flow UI.
- `npm test` — Vitest invariant suite (schema validation, replay determinism, submachine isolation, edited-comment detection, schedule stop, cron/timezone, clean-install packaging).
- `npm run build` — builds `dist/canvas/` (Vite) and `dist/extension.mjs` (esbuild, `@microsoft/copilot-sdk/extension` external).
- `npm run install:user` — installs the built extension into `~/.copilot/extensions/loadmaster/`.

## Licensing & Third-Party Notices

- Bundled third-party runtime dependency licenses are listed in [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md).
- Loadmaster's own open-source license and copyright header are pending publication review.
