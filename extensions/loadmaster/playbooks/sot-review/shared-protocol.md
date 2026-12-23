# Society-of-Thought Shared Evidence & Moderation Protocol

## Shared Rules (All Specialists)

- **Read-only discipline:** Inspect the pinned artifacts, repository path, base/head commits, and actual git diff directly. Never modify files, create commits, push branches, or post external GitHub comments/reviews.
- **Anti-sycophancy:** Prioritize surfacing real defects over harmony. If you find no issues in your domain, state the specific files, symbols, or code paths you examined and why they passed (2-3 sentences). Never fabricate findings.
- **Anti-spec-anchoring:** When an upstream scope or plan gate was skipped, treat its unapproved assumptions as unvetted hypotheses and challenge them against source requirements and repository reality.
- **Revision pinning:** Anchor every finding to the exact pinned artifact version or git `headSha` supplied by the moderator. Findings from a superseded revision must be explicitly re-verified against the latest revision before sign-off.
- **Confidence scoring:**
  - `HIGH`: Direct evidence in the pinned artifact/diff and surrounding code; clear failure path.
  - `MEDIUM`: Plausible issue from inference or partial context; state what needs verification.
  - `LOW`: Experience-based concern worth flagging; state uncertainty explicitly.
- **Severity levels:**
  - `must-fix`: Concrete correctness, security, data-loss, or critical invariant defect.
  - `should-fix`: Demonstrated bug class, missing boundary handling, or high-leverage risk.
  - `consider`: Localized improvement, maintainability, or architectural opportunity without an immediate failure path.

## Required Toulmin Finding Format

```markdown
### Finding: <one-sentence claim>
- **Severity:** must-fix | should-fix | consider
- **Confidence:** HIGH | MEDIUM | LOW
- **Category:** <specialist-name>
- **Classification:** demonstrated | theoretical

**Grounds (Evidence):** `path:line` and short quoted snippet from the pinned revision.
**Warrant (Rule):** Why this evidence violates a contract, invariant, or convention.
**End-User Trigger** *(if user-facing)*: Numbered concrete steps and resulting failure.
**Rebuttal Conditions:** What would falsify or narrow this finding.
**Suggested Verification:** Static check, compiler obligation, or targeted test.
```

## Owning-Session Moderation Rules

1. **Panel composition:**
   - `plan` core (5 mandatory): `type-safety`, `correctness`, `security`, `architecture`, `ponytail`.
   - `impl` and `pr_feedback` core (6 mandatory): `type-safety`, `correctness`, `security`, `testing`, `ponytail`, `angry-reviewer`.
   - Risk-selected and user-requested add-ons may bring the panel up to at most **10** specialists. Overflow fails explicitly.
   - Use only configured **non-Anthropic** models, explicit reasoning effort (`medium` by default), and standard (`default`) context tier.
2. **Independent pass, then targeted cross-examination:**
   - Run all assigned specialists independently first; cluster and deduplicate overlapping findings.
   - Cross-examine **only** contested or conflicting findings (at most **3 global debate rounds** and **2 follow-ups per contested thread**, stopping early on convergence).
3. **Owner verification & synthesis:**
   - The owning session independently verifies contested claims against the repository/artifacts and produces numbered findings cards, a fixed/open/deferred log, explicit dissent notes, and test evidence.
4. **Reviewer lifecycle & caps:**
   - Reuse healthy persistent reviewer identities across passes within a phase so they re-verify their own prior findings against the new revision.
   - Replace a failed reviewer with a bounded eligible replacement; an **incomplete panel can never return `clean`**.
   - End reviewer sessions/agents gracefully without destructive deletion of workspace artifacts.
   - Separate debate from remediation: at most **5 review passes** (including initial and final verification) and **4 remediation passes** per distinct phase or PR-feedback batch. Exhaustion with unresolved or unverified work must explicitly escalate rather than auto-advance.

## Optional Perspective Overlays

Apply only when requested by the operator. Tag overlay-driven findings with `**Perspective:** <name>`:

- `baseline`: Standard present-tense review without frame shift.
- `premortem`: Assume this change caused a production incident 6 months after deploy; trace code-grounded failure modes that degrade under load, churn, or neglect.
- `red-team`: Think as a patient adversary chaining small weaknesses across entry points, trust boundaries, and privilege transitions.
- `retrospective`: Assume 6 months of production operation; identify on-call pain, observability gaps, and compounding operational friction grounded in the code.
