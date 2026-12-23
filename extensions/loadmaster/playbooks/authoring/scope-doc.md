# Agent Guide & Template: Scope Document

> **Guide Overview & Operating Contract**
>
> This guide and template govern how to investigate, reason through, and author a **Scope Document**—either collaboratively with a human or autonomously inside a workflow stage—across any requested output format (Markdown file, Word document, webpage, wiki page, or interactive canvas such as Marginal). Read the full guide for boundary principles, operating rules, the annotated template, and format-specific guidance.

## 1. Purpose & Boundary of a Scope Document

A Scope Document establishes a clear commitment boundary before engineering work begins: what problem exists, which user workflows and outcomes the change delivers, how the current system actually behaves in code, what non-functional constraints apply, what stays out of scope, which compatibility contracts govern legacy paths, and what evidence proves completion.

Codebase inspection belongs inside scoping whenever existing behavior, shared feature flags, authentication boundaries, or hidden couplings shape the product decision. Internal module layouts, detailed type signatures, and step-by-step file edits belong in the companion **Implementation Plan** once the scope boundary is settled.

**Flow: Scoping Execution Flow: Collaborative vs. Autonomous Modes** (down)

Execution flow from request intake through code grounding, mode selection, and locked scope.

Nodes:
- `intake` (process): Capture Verbatim Intent — Record the user's exact request, linked issue or ticket claims, and stated constraints verbatim before summarizing.
- `ground` (process): Ground in Repo & Docs — Read repository docs and entry-point code first. Verify current behavior, shared flags, trust boundaries, and latent edge-case bugs with file and line citations.
- `mode` (decision): Check Authoring Mode — Determine whether the user requested interactive collaboration or unattended/autonomous execution.
- `collab_draft` (process): Collaborative: Publish Early Skeleton — Write verified behavior, clear boundaries, and concrete option tradeoffs in the shared draft so the user has a tangible artifact to react to.
- `collab_ask` (process): Batch Real Forks & Ask the User — Ask the user focused, structured questions for genuine product or boundary tradeoffs, supplying criteria and a recommended default.
- `auto_check` (decision): Autonomous: Hard Blocker? — Check whether contradictory requirements, missing credentials/access, or unauthorized external mutations prevent any defensible scope.
- `auto_block` (terminal): Stop & Report Exact Blocker — Surface the concrete blocker, what was verified so far, and the single decision needed to resume.
- `auto_decide` (process): Select Default & Log Assumptions — Choose the cleanest defensible option, state the selection criteria, and record the assumption, blast radius, and reversibility.
- `lock` (process): Lock Scope, Contracts & Evidence — Finalize in-scope commitments, explicit deferrals, legacy-path deletion vs. named compatibility contracts, and outcome-level acceptance evidence.
- `ready` (terminal): Scope Ready for Review / Planning — Hand off for user review or directly into Implementation Planning.

Edges:
- `intake` → `ground`
- `ground` → `mode`
- `mode` → `collab_draft`: Collaborative
- `collab_draft` → `collab_ask`
- `collab_ask` → `lock`: Answers folded into Confirmed Decisions
- `mode` → `auto_check`: Autonomous / Solo
- `auto_check` → `auto_block`: Yes
- `auto_check` → `auto_decide`: No
- `auto_decide` → `lock`
- `lock` → `ready`

## 2. Operating Modes, Core Rules & Writing Standards

Two failure modes commonly undermine scoping: asking vague questions that the codebase already answers, or silently making product commitments disguised as technical facts. The operating rules below calibrate behavior across **Collaborative** and **Autonomous** runs while keeping empirical evidence distinct from product judgment.

### 2.1 Operating Modes

- **Collaborative Mode** *(default when working interactively with a human)*: Inspect the codebase first, publish a grounded initial draft early in the requested output format, and ask the user to resolve genuine product, boundary, or compatibility forks. Present concrete options, evaluation criteria, and your recommended default. Fold answers into *Confirmed Decisions* and re-read the latest draft before editing so human revisions stay intact.
- **Autonomous Mode** *(when instructed to write solo, unattended, or inside an automated workflow stage)*: Answer empirical questions from repository docs, code, and issue history. When multiple defensible scope boundaries exist, evaluate serious options against explicit criteria, adopt your recommended default, and record the choice, rationale, blast radius, and reversibility under *Recorded Assumptions & Default Decisions*. Stop only for missing access, directly contradictory user instructions, or an irreversible external action.

| Dimension | Collaborative Mode (With Human) | Autonomous Mode (Solo / Workflow Stage) |
|---|---|---|
| **Codebase investigation** | Inspect docs and code *before* asking questions so every question surfaces real couplings and verified options. | Inspect docs, code, and issue history thoroughly to answer every empirical question directly from evidence. |
| **Ambiguity & tradeoffs** | Publish a grounded first pass, then batch genuine scope forks and ask the user with options, criteria, and a recommended default. | Compare serious options against named criteria, adopt the recommended default, and log the assumption, blast radius, and reversibility. |
| **Compatibility questions** | Ask the user before retaining an alias, shim, or fallback when a contract is uncertain. | Retain legacy paths only when a named contract is verified in code or docs; otherwise scope clean deletion and flag any uncertainty. |
| **Draft & revision hygiene** | Share an early grounded draft, apply targeted updates, and re-read the latest document before editing so human revisions stay intact. | Produce a complete, self-contained document with zero unresolved placeholders and an empty *Open Questions* list unless blocked. |
| **Stopping condition** | Converge until *Open Questions* are resolved into *Confirmed Decisions* and the user approves the boundary. | Proceed to completion; halt only on missing access, contradictory user mandates, or unauthorized external side effects. |

### 2.2 Core Scoping & Evidence Rules

1. **Anchor in verbatim provenance:** Quote the user's exact request and key issue or ticket statements verbatim at the top so downstream planning and review stay tethered to original intent.
2. **Verify current behavior in code before scoping:** Read repository documentation and relevant code paths first. Cite `path/to/file#Lstart-Lend` for existing behavior, feature flags, trust/auth boundaries, and adjacent couplings or latent bugs that affect scope.
3. **Keep epistemic categories visible:** Distinguish verified code/runtime observations, user-stated requirements, inferences, assumptions, and your recommendations.
4. **Default to deleting superseded paths:** Fixes and refactors delete the old path by default. Scoping a compatibility shim, alias, fallback, or dual path requires naming the concrete contract that demands it: public API, CLI, persisted config/data schema, rolling upgrade boundary, security boundary, or observed production state. Existing tests alone never establish a compatibility contract.
5. **Ground user stories and non-functional requirements when applicable:** Include **User Stories & Target Workflows** whenever user, operator, CLI, or API consumer interactions change, anchoring each story to a concrete actor, trigger, and observable outcome (including key error or edge states). Include **Non-Functional Requirements** whenever latency, scale, reliability/idempotency, security/privacy, observability, or accessibility constrain the solution, stating concrete, measurable targets; omit either section when a purely internal or mechanical fix needs neither.
6. **Define completion by outcome and evidence:** Specify observable user/system behavior, operational checks, or telemetry that prove the work is ready. Closing child tasks or merging PRs tracks execution; readiness requires verified outcome evidence.
7. **Keep internal implementation mechanics in the Implementation Plan:** Focus the Scope Document on *what* changes, *why*, *where the boundary sits*, and *what system couplings constrain the choice*. Place detailed class/module designs, full type definitions, and phase-by-phase edit sequences in the Implementation Plan.

### 2.3 Prose & Formatting Standards

- **Lead with the governing point:** Open with the problem, why it matters, and the recommended scope boundary in reading order.
- **Write direct, affirmative prose:** State what the system does and what the scope includes directly. Avoid reflexive contrastive framing, filler transitions, synonym rotation, and unsupported intensifiers.
- **Use paragraphs for reasoning and lists for coordinate items:** Explain causal chains, couplings, and tradeoffs in clear paragraphs. Use tables or bullet lists for verbatim requirements, in-scope/out-of-scope manifests, option comparisons, and acceptance criteria.
- **Right-size to the task:** Omit sections that carry no signal for small bug fixes or tight follow-ups.

## 3. Annotated Scope Document Template

Scale the template to the size of the work. A tight internal bug fix typically needs Sections 1, 2, 4, 5, and 8 (omitting User Stories, Non-Functional Requirements, and Tradeoffs when they add no signal); user-facing features, operational workflows, API/auth changes, and staged rollouts include Sections 3, 6, and 7 as applicable.

*Scope Document Markdown Template*

```markdown
# Scope: <Concise Feature, Fix, or Capability Title>

- **Status:** Draft | In Review | Approved
- **Authoring Mode:** Collaborative | Autonomous
- **Owner / DRI:** <Name or handle>
- **Target Repository:** `<owner/repo>` (base ref: `<branch or commit>`)
- **Tracking Issue / Parent Work:** <Issue or ticket link and parent epic or project if applicable, or `None`>

## 1. Problem & Governing Recommendation
<State the concrete user, operator, or system problem in 2–4 sentences, why it matters now, and the recommended scope boundary. Put the conclusion first so a reviewer immediately sees what is being proposed and how large the change is.>

## 2. Verbatim Requirements & Provenance
> "<Exact quote from the user's prompt or issue description>" — <Source / Date>

> "<Additional verbatim requirement or constraint>" — <Source / Date>

## 3. User Stories & Target Workflows *(Optional — include when user, operator, CLI, or API workflows change)*
<Describe the concrete end-to-end journeys this scope enables. Omit for purely internal refactors or mechanical backend fixes.>

- **US-1 (<Short workflow title>):** As `<actor / role>`, when `<trigger or situation>`, I can `<action or capability>` so that `<observable outcome>`.
  - *Key experience & edge/failure behavior:* <What the actor sees on success, empty state, or actionable failure.>
- **US-2 (<Short workflow title>):** As `<actor / role>`, when `<trigger or situation>`, I can `<action or capability>` so that `<observable outcome>`.
  - *Key experience & edge/failure behavior:* <What the actor sees on success, empty state, or actionable failure.>

## 4. Verified Current Behavior & System Couplings
<Explain how the system actually behaves today based on code and docs inspection, citing `path/to/file#Lstart-Lend`. Call out shared feature flags, authentication/trust gates, upstream/downstream consumers, and any existing edge-case defects discovered while tracing the path.>

## 5. Scope Boundary & Compatibility Stance

### In Scope (Committed Outcomes)
- **<Outcome 1>:** <Observable behavior or capability delivered by this work.>
- **<Outcome 2>:** <Observable behavior or capability delivered by this work.>

### Out of Scope / Deferred
- **<Excluded item 1>:** <Why it stays outside this boundary and which issue or backlog item owns it, if any.>
- **<Excluded item 2>:** <Why it stays outside this boundary.>

### Legacy Paths & Compatibility Contracts
- **Paths retired / deleted:** <List flags, shims, or legacy branches removed cleanly by this change.>
- **Named compatibility contracts preserved (if any):** <State `None — clean replacement` by default. If retaining an alias, fallback, or dual path, name the exact contract: public API, CLI flag, persisted config/data schema, rolling upgrade boundary, security boundary, or observed production state.>

## 6. Non-Functional Requirements *(Optional — include dimensions that constrain this work; omit or mark N/A otherwise)*
<State concrete, testable constraints with clear bounds or thresholds. Keep only the dimensions relevant to this scope.>

- **Performance, Latency & Scale:** <Response-time targets, payload/row ceilings, batch bounds, or concurrency expectations.>
- **Reliability, Idempotency & Degradation:** <Retry safety, partial-failure handling, state durability, or graceful fallback rules.>
- **Security, Privacy & Trust Boundaries:** <AuthN/AuthZ rules, secret/PII redaction, tenant isolation, audit trail, or untrusted-input boundaries.>
- **Observability & Operability:** <Required structured logs, metrics, traces, health signals, or operator diagnostics.>
- **Accessibility & Platform Support:** <Keyboard/screen-reader expectations, supported OS/browser/CLI environments, or localization needs.>

## 7. Key Tradeoffs & Decisions
*Omit when only one straightforward boundary exists.*

**Evaluation criteria:** <e.g., blast radius, pre-release safety, user-visible clarity, operational reversibility>

| Option | Summary | Benefits | Costs / Risks |
|---|---|---|---|
| **Option A (Recommended)** | <Short description> | <Concrete strengths> | <Concrete cost introduced> |
| **Option B** | <Short description> | <Concrete strengths> | <Concrete cost introduced> |

### Confirmed Decisions *(Collaborative Mode)* / Recorded Assumptions & Default Decisions *(Autonomous Mode)*
- **Decision / Assumption 1:** <Chosen option, governing reason, blast radius if wrong, and how easily it can be reversed. Include date or conversation reference when confirmed by the user.>

## 8. Acceptance Criteria & Readiness Evidence
<List the concrete, observable outcomes and verification evidence required to accept delivery. Distinguish live/operational readiness from task closure.>

- [ ] **<Criterion 1 — User Story / System Behavior>:** <Exact condition and how it is verified.>
- [ ] **<Criterion 2 — Non-Functional / Edge-Case Gate>:** <Exact condition and how it is verified.>
- [ ] **<Criterion 3 — Documentation / Release Notes>:** <User-visible docs or release-note context required, or `No user-visible docs impact`.>

## 9. Open Questions
*Keep empty once scope is locked or when completing an Autonomous run without hard blockers.*
1. **<Question title>:** <Concrete decision needed, affected system coupling, options, and recommended default.>

## 10. Scope Deviation Log
*Updated downstream during planning, implementation, or review whenever the agreed scope is intentionally trimmed or expanded.*
- *None recorded yet.*
```

## 4. Adapting Across Output Formats (Markdown, Docs, Webpages & Canvases)

The Scope Document's structure and evidentiary bar apply regardless of where the artifact lives; adapt presentation details to match the requested output medium:

| Requested Format | How to Present Core Scope Elements |
|---|---|
| **Markdown / Repo File** | Use blockquotes for verbatim requirements, `path/to/file#Lstart-Lend` references for verified behavior, Markdown tables for option tradeoffs, and task checkboxes for acceptance evidence. |
| **Word / Rich Document** | Open with a highlighted recommendation callout box, place verbatim asks in styled quote blocks, use clean comparison tables for tradeoffs, and keep section headings scannable for stakeholders. |
| **Webpage / HTML** | Lead with a concise summary banner (scope boundary + affected repos), render decision or eligibility gates as a visual flow diagram, and group deferred items and acceptance checks clearly. |
| **Collaborative Canvas / Live Doc** | Publish sections incrementally so the reviewer can react early, include one visual diagram where gating or state transitions matter, and re-read the current document state before applying targeted edits so inline human changes remain intact. |
