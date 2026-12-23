# Agent Guide & Template: Implementation Plan

> **Guide Overview & Operating Contract**
>
> This guide and template govern how to design, verify, and author an **Implementation Plan** that translates an approved Scope Document (or a bounded engineering request) into a phased, compiler-and-reviewer-ready blueprint—either collaboratively with a human or autonomously inside a workflow stage—across any requested output format (Markdown file, Word document, webpage, wiki page, or interactive canvas such as Marginal). Read the full guide for architectural expectations, engineering guardrails, the annotated template, and format-specific guidance.
>
> **Loadmaster Workflow Integration:** When authoring inside a Loadmaster lifecycle planning or remediation stage, do **not** trigger a separate parallel review from within the planning stage itself—the workflow routes your completed plan artifact directly to its dedicated moderated review stage (`plan_moderated_review`).

## 1. Purpose & Engineering Bar of an Implementation Plan

An Implementation Plan turns an agreed scope into an inspectable, compiler-and-reviewer-ready engineering blueprint. It explains the governing mechanism in reading order, designs trust-boundary parsers and closed domain types so invalid states fail at compile time or boundary admission, names the exact files and legacy paths to modify or delete, sequences work into independently verifiable phases, and maps every planned test to a silent or costly production invariant.

A complete plan enables three downstream consumers without guesswork: a human reviewer approving architectural tradeoffs, independent review passes checking correctness, security, and type safety, and an implementing agent executing phase by phase.

**Sequence: Plan-to-Delivery Lifecycle (Collaborative & Autonomous Paths)**

Actors: User / Reviewer (human), Implementing Agent (impl), Planning Agent (planner), Repo, Docs & Tooling (repo), Independent Plan Review Stage (review)

1. **User / Reviewer → Planning Agent**: Provide approved Scope (or bounded issue) + Mode
   User kicks off planning interactively with the agent or autonomously in an unattended or workflow run.
2. **Planning Agent → Repo, Docs & Tooling**: Read repo docs, call paths, types, & test/build runners
   Planner verifies entry points, existing domain types, package manager/runtime, and exact verification commands before proposing edits.
3. **Planning Agent → Planning Agent**: Design boundary types, deletions, & phased slices
   Planner models external inputs and state transitions with closed types, schedules legacy-path deletions, and breaks work into testable phases.
4. **Planning Agent → User / Reviewer**: [Collaborative] Surface design forks & ask the user
   In collaborative mode, planner presents serious architectural options with criteria and a recommended default, updating the shared draft incrementally.
5. **Planning Agent → Independent Plan Review Stage**: [Workflow Stage Handoff] Complete stage so the workflow's dedicated moderated review stage runs
   In Loadmaster lifecycle runs, complete the planning stage so the workflow's dedicated `plan_moderated_review` stage audits the plan against the Scope (do not launch a separate parallel review from inside the planning stage).
6. **Independent Plan Review Stage → Planning Agent** (return): Return must-fix & should-fix findings
   During plan remediation, planner resolves every verified must-fix gap surgically in the plan, bumps `planArtifactVersion`, and logs any scope impact.
7. **Planning Agent → Implementing Agent** (async): Hand off locked phases, file manifest, & invariant test matrix
   Implementing agent executes each phase in order, running targeted typecheck/test selectors and recording progress per slice.

## 2. Operating Modes, Engineering Guardrails & Writing Standards

Strong implementation plans front-load engineering rigor where mistakes are cheapest to fix: at trust boundaries, state transitions, legacy-path cleanup, and verification design.

### 2.1 Operating Modes

- **Collaborative Mode** *(interactive co-authoring with a human)*: Inspect repository docs, code paths, types, and test runners first. Publish a structured initial plan early in the requested output format, then ask the user to resolve genuine architectural forks, compatibility questions, or dependency tradeoffs—always providing evaluation criteria and a recommended default. Re-read the latest document state before editing and apply targeted updates so human revisions stay intact.
- **Autonomous Mode** *(unattended session or automated workflow stage)*: Verify all empirical code details directly from the repository. Choose the cleanest design that satisfies the Scope invariants, document serious alternatives and recorded assumptions, and produce a complete, execution-ready plan. Stop only if blocked by missing repository access, contradictory Scope mandates, or an unauthorized runtime/package-manager swap.

| Dimension | Collaborative Mode (With Human) | Autonomous Mode (Solo / Workflow Stage) |
|---|---|---|
| **Architectural forks** | Compare serious designs against named criteria and ask the user, providing a clear recommended default before locking phases. | Select the cleanest idiomatic design that satisfies Scope invariants; record evaluated alternatives and assumptions in the plan. |
| **Tooling, runtime & compat** | Ask the user before adding a dependency, changing package manager/runtime, or keeping an unverified compatibility shim. | Keep the repository's existing package manager and runtime; delete superseded paths unless the Scope names a verified contract; stop only if blocked. |
| **Review & iteration** | Share an early grounded draft, apply targeted revisions, and re-read the latest document before editing so human changes stay intact. | Produce a complete, execution-ready plan with exact file paths, symbol anchors, verification selectors, and zero unresolved placeholders. |

### 2.2 Core Engineering Guardrails

1. **Read repo docs and existing conventions first:** Use the repository's established package manager, build scripts, linter, and test runner. Plan documentation and release-note updates whenever user-visible behavior changes.
2. **Push runtime assumptions into compiler-checked types (Type-Driven Design):**
   - Treat external data (RPC/HTTP payloads, CLI/config files, environment vars, DB rows, LLM/tool outputs) as untrusted. Parse once at the boundary into validated domain types returning structured errors, then trust those types internally.
   - Model state machines, lifecycles, and multi-outcome results with closed ADTs, discriminated unions, or typestate so contradictory boolean flags and optional-field bags are unrepresentable.
   - Introduce semantic value types for primitives (IDs, cursors, tokens, SHAs, paths) when invariants or accidental argument transposition carry real risk. Keep type ceremony proportional to the failure it prevents.
   - Enforce exhaustive matching so future variants fail compilation at every incomplete consumer. Eliminate `any`, unchecked casts, non-null assertions, and silent fallback defaults.
   - Derive types from authoritative schemas where one exists.
3. **Delete superseded paths by default:** Explicitly list legacy functions, flags, shims, and files to delete. Retain a compatibility path only when the Scope names a governing contract (public API, CLI, persisted config/data, tagged rolling upgrade, security boundary, or observed production state). Include high-confidence nearby cleanup or flaky-test fixes when tightly coherent with the change, and label them clearly.
4. **Check new dependencies before proposing them:** Prefer existing ecosystem and standard-library capabilities. If a new dependency is warranted, record a brief health check (recent release date, commit activity, adoption, and license/footprint fit).
5. **Sequence into surgical, independently verifiable phases:** Order phases so each slice compiles and passes targeted checks (for example: boundary types & contracts -> core mechanism -> caller migration & old-path deletion -> invariant tests & docs). Name exact files, symbols, and targeted verification commands per phase.
6. **Test what matters—protect silent or costly invariants:**
   - Every planned test must name the specific invariant whose failure would be silent or costly in live production (such as state-transition safety, boundary parser rejection, lease/idempotency guarantees, or an exact bug regression).
   - Omit coverage-percentage padding, trivial accessor/constant checks, and dedicated tests for obvious live external failures (network outages, timeouts, throttling, missing/expired permissions, bad certificates, secret-store or host/platform misconfiguration) unless you name a silent-masking failure the test catches.

### 2.3 Prose & Formatting Standards

- **Walk in reading order:** Present the governing mechanism from entry point through control and data flow before listing file-by-file phase checklists.
- **Write direct, affirmative prose:** State mechanisms, invariants, and tradeoffs directly in clear paragraphs. Avoid reflexive contrastive framing, filler phrasing, and synonym rotation. Use one consistent name per type, component, and state.
- **Scale to the change:** Collapse single-slice bug fixes into a compact 1-phase plan; use multi-phase dependencies and rollout gates for cross-cutting features.

## 3. Annotated Implementation Plan Template

Scale the plan to match the change. A focused bug fix can use a single phase in Section 5 and omit Section 4 when one idiomatic mechanism clearly fits; multi-component features, state-machine changes, and cross-boundary contracts use the full structure.

*Implementation Plan Markdown Template*

````markdown
# Implementation Plan: <Feature or Fix Title>

- **Status:** Draft | In Review | Approved | Implementing
- **Authoring Mode:** Collaborative | Autonomous
- **Approved Scope:** <Link, file path, or title of approved Scope Document, or inline summary for small fixes>
- **Target Repo & Base Commit:** `<owner/repo>` @ `<commit SHA or branch>`
- **Toolchain & Runner:** `<package manager / build / typecheck / test command>`

## 1. Architectural Overview & Governing Mechanism
<Explain in reading order how the change works from the user, CLI, RPC, or scheduler entry point through control flow, state transitions, and persistence. Connect the mechanism directly to the committed outcomes, user stories, and non-functional requirements in the Scope Document.>

## 2. Trust Boundaries, Domain Types & State Model

### Boundary Parsing & Structured Errors
<Identify every untrusted input crossing into the system (HTTP/RPC payloads, config/YAML, CLI args, DB rows, external tool/LLM outputs). Name the single boundary parser/validator for each input, the refined domain type it produces, and the structured error shape returned on rejection.>

### Closed State & Result Types
<Show the proposed ADTs, discriminated unions, or typestate transitions that make invalid combinations unrepresentable. Note exhaustive switch/match points that will enforce compiler errors when variants change.>

```ts
// Illustrative proposed domain types / state union (adapt language to repo)
```

### Semantic Value Types & Proof-Gap Eliminations
<List any validated value wrappers (e.g., distinct IDs, cursors, tokens, canonical paths) warranted by transposition or invariant risk, plus existing `any` usages, unchecked casts, non-null assertions, or silent fallback defaults eliminated along the touched path.>

## 3. Legacy-Path Deletions, Compatibility & Dependencies
- **Deleted legacy paths & symbols:** <Exact functions, feature flags, dead branches, or files removed.>
- **Preserved compatibility contracts:** <`None — clean replacement` unless the Scope Document names a specific public API, CLI, schema, upgrade, security, or prod-state contract.>
- **Bounded opportunistic cleanup:** <High-confidence adjacent refactors or flaky-test fixes included coherently, or `None`.>
- **New dependencies:** <`None` by default. If proposing a package, record latest release date, recent commit activity, adoption, and footprint.>

## 4. Design Tradeoffs & Recorded Decisions
*Omit when the Scope leaves a single idiomatic implementation path.*

**Evaluation criteria:** <e.g., compile-time invariant strength, operational simplicity, migration blast radius, latency>

| Approach | Summary | Strengths | Costs / Risks |
|---|---|---|---|
| **Approach A (Selected)** | <Mechanism summary> | <Concrete strengths> | <Concrete cost introduced> |
| **Approach B** | <Mechanism summary> | <Concrete strengths> | <Concrete cost introduced> |

- **Confirmed Decisions / Autonomous Assumptions:** <Record user decisions or autonomous defaults with rationale and reversibility.>

## 5. Phased Execution Plan
*Each phase must leave the repository compiling and passing its targeted verification command.*

### Phase 1 (`p1`): <Deliverable Title — e.g., Domain Types & Boundary Parser>
- **Depends on:** None
- **Deliverable:** <What works and is provable when Phase 1 finishes.>
- **Files & symbols:**
  - `path/to/file` — <Create / Modify / Delete: exact types, functions, or handlers>
- **Invariants enforced:** <Compiler or runtime invariants established in this slice.>
- **Targeted verification:** `<smallest typecheck + test selector command covering Phase 1>`

### Phase 2 (`p2`): <Deliverable Title — e.g., Core Mechanism, Wiring & Old-Path Deletion>
- **Depends on:** `p1`
- **Deliverable:** <What works when Phase 2 finishes, including legacy-path removal.>
- **Files & symbols:**
  - `path/to/file` — <Modify / Delete: exact call sites and removed legacy helpers>
- **Invariants enforced:** <State, ordering, idempotency, or security guarantees enforced.>
- **Targeted verification:** `<smallest typecheck + test selector command covering Phase 2>`

### Phase 3 (`p3`): <Deliverable Title — e.g., Invariant Tests, Docs & Final Gate>
- **Depends on:** `p2`
- **Deliverable:** <Focused regression/invariant tests, user-visible docs, and release-note context.>
- **Files & symbols:**
  - `path/to/test` — <Focused invariant test cases>
  - `path/to/docs` — <Updated user/developer docs, if behavior changed>
- **Targeted verification:** `<combined runner selector + build/lint gate>`

## 6. Invariant Test Matrix & Live Verification

### Automated Invariant Tests
*Every test protects an invariant whose failure would be silent or costly in live operation.*

| Planned Test Case | Target Test File | Protected Invariant | Silent or Costly Failure Prevented |
|---|---|---|---|
| `<test name / scenario>` | `path/to/file.test.*` | <Exact invariant> | <What would silently break or corrupt state in prod without this check> |

### Obvious External Failures Left Out of Unit Scope
<Confirm that routine live-diagnosable infrastructure failures (network outages, timeouts, throttling, expired credentials, bad certificates, secret-store or host/platform misconfiguration) receive zero synthetic coverage padding, noting any specific silent-masking boundary case that *is* tested.>

### Documentation & Release-Note Context
<Exact docs files updated and the release-note summary to carry into the PR/commit, or `Internal-only change; no user-facing docs impact`.>

## 7. Rollout, Operational Safety & Residual Risks
- **Rollout / migration sequence:** <Config order, staged/canary environment validation, or live smoke check.>
- **Rollback posture:** <How to revert cleanly if live telemetry flags an issue.>
- **Residual risks & uncertainties:** <Remaining unknowns and how live signals will expose them.>

## 8. Review & Plan Revision Log
*Records review findings, human decisions, and any back-linked Scope Deviations.*
- *Initial draft.*
````

## 4. Adapting Across Output Formats (Markdown, Docs, Webpages & Canvases)

The structure and engineering bar of an Implementation Plan stay constant across mediums; adapt only the presentation mechanics to fit the requested surface:

| Requested Format | How to Render Key Plan Elements |
|---|---|
| **Markdown / Repo File** | Use clean heading hierarchy, fenced code blocks for proposed domain types, `path/to/file#Lstart-Lend` citations, and Mermaid or concise text diagrams for control/state flows. |
| **Word / Rich Document** | Use styled headings, summary callout boxes, formatted tables for tradeoffs and the invariant test matrix, and monospace blocks for type signatures and verification commands. |
| **Webpage / HTML** | Lead with a scannable executive summary card, collapsible phase cards (`p1`, `p2`, ...), rendered SVG/flow diagrams, and filterable or clean tables for files and invariant tests. |
| **Collaborative Canvas / Live Doc** | Stream sections incrementally, include one visual sequence/flow/schema diagram for the core mechanism, link code ranges directly where supported, and re-read the current state before patching so co-author edits survive. |

When handing off bounded phases to implementation subagents, pass the relevant phase slice alongside the Scope invariants and verify each completed phase with its targeted build/test command before advancing.
