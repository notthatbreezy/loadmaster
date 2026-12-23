import type { JsonSchemaObject } from "./types.js";

export interface BuiltinActionSpec {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonSchemaObject;
  readonly outcomes: readonly string[];
}

export const BUILTIN_ACTION_SPECS: readonly BuiltinActionSpec[] = [
  {
    name: "github.pull_request.poll",
    description:
      "Read-only poll of a GitHub or GHE PR's head SHA, paginated comments/reviews, and GraphQL review-thread resolution state via gh api.",
    inputSchema: {
      type: "object",
      required: ["prUrl", "cursorHeadSha", "cursorFingerprint"],
      properties: {
        prUrl: { type: "string", minLength: 1 },
        cursorHeadSha: { type: "string" },
        cursorFingerprint: { type: "string", minLength: 1 },
      },
    },
    outcomes: ["unchanged", "updated", "closed", "failure"],
  },
  {
    name: "github.pull_request.portfolio_poll",
    description:
      "Bounded read-only poll of a mutable multi-PR portfolio with per-target schedules/cursors, per-PR error isolation, optional deduplicated CI/conflict/readiness transitions, and trusted coordinator routing wake payloads.",
    inputSchema: {
      type: "object",
      required: ["targets"],
      properties: {
        portfolioName: { type: "string" },
        targets: { type: "array" },
        defaultPollMinutes: { type: "number", minimum: 0.25, maximum: 1440 },
        maxConcurrentPolls: { type: "integer", minimum: 1, maximum: 5 },
        stopWhenEmpty: { type: "boolean" },
        signals: {
          type: "object",
          properties: {
            ci: { type: "boolean" },
            conflicts: { type: "boolean" },
            readiness: { type: "boolean" },
          },
        },
      },
    },
    outcomes: ["unchanged", "events", "all_retired", "failure"],
  },
  {
    name: "session.wake",
    description:
      "Render a safe templated prompt from upstream outputs and wake the owning Copilot session via session.send (default immediate steering mode) with durable outbox deduplication.",
    inputSchema: {
      type: "object",
      required: ["promptTemplate"],
      properties: {
        promptTemplate: { type: "string", minLength: 1 },
        templateValues: { type: "object" },
        cursor: { type: "object" },
        deliveryMode: { type: "string", enum: ["immediate", "enqueue"] },
      },
    },
    outcomes: ["woken", "failure"],
  },
  {
    name: "schedule.stop",
    description: "Persistently disarm recurrence for the current workflow instance.",
    inputSchema: {
      type: "object",
      properties: {
        reason: { type: "string" },
      },
    },
    outcomes: ["stopped", "failure"],
  },
  {
    name: "data.pass",
    description: "Pure deterministic data projection / pass-through action.",
    inputSchema: {
      type: "object",
    },
    outcomes: ["ok", "failure"],
  },
  {
    name: "lifecycle.prepare_intake",
    description:
      "Validates dev-feature-lifecycle entryMode (issue/roughIdea/existingImpl/existingPr), enforces internal-only skipGates (scope/plan), records anti-spec-anchoring provenance, and validates review models and monitoring mode.",
    inputSchema: {
      type: "object",
      properties: {
        entryMode: { type: "string", enum: ["issue", "roughIdea", "existingImpl", "existingPr"] },
        issueRef: { type: "string" },
        brief: { type: "string" },
        repoPath: { type: "string" },
        branch: { type: "string" },
        baseBranch: { type: "string" },
        prUrl: { type: "string" },
        skipGates: { type: "array" },
        reviewModels: { type: "array" },
        reviewReasoningEffort: { type: "string", enum: ["low", "medium", "high"] },
        planAddOnSpecialists: { type: "array" },
        implAddOnSpecialists: { type: "array" },
        monitoringMode: { type: "string", enum: ["standalone", "portfolio"] },
        portfolioCoordinatorSessionId: { type: "string" },
        portfolioRunId: { type: "string" },
        reportDestination: { type: "string", enum: ["auto", "markdown", "marginal"] },
        reportFileName: { type: "string" },
        marginalDocumentId: { type: "string" },
        marginalDocumentTitle: { type: "string" },
        artifactDestinations: { type: "object" },
      },
    },
    outcomes: ["issue", "rough_idea", "existing_impl", "existing_pr", "failure"],
  },
  {
    name: "lifecycle.pin_document",
    description:
      "Validates an artifact reference against the resolved artifactPlacement plan (explicit Marginal vs Markdown, shared evolving document identity) and returns pinned document/section metadata.",
    inputSchema: {
      type: "object",
      required: ["slot", "artifactRef"],
      properties: {
        slot: { type: "string", enum: ["scope", "plan", "planReview", "implReview", "prReview"] },
        artifactRef: { type: "string" },
        artifactPlacement: { type: "object" },
        pinnedSharedDocRef: { type: "string" },
      },
    },
    outcomes: ["ok", "failure"],
  },
  {
    name: "lifecycle.verify_portfolio_event",
    description:
      "Verifies an incoming portfolio PR event matches the active canonical PR URL, confirmed ownerSessionId, and has not already been handled (eventId deduplication).",
    inputSchema: {
      type: "object",
      required: [
        "prUrl",
        "expectedPrUrl",
        "ownerSessionId",
        "expectedOwnerSessionId",
        "eventId",
      ],
      properties: {
        prUrl: { type: "string" },
        expectedPrUrl: { type: "string" },
        ownerSessionId: { type: "string" },
        expectedOwnerSessionId: { type: "string" },
        eventId: { type: "string" },
        lastHandledEventId: { type: "string" },
      },
    },
    outcomes: ["accepted", "ignore"],
  },
  {
    name: "review.evaluate_verdict",
    description:
      "Deterministic code-enforced verdict evaluator for owning-session moderated reviews: enforces core roster coverage, <=10 panel cap, non-Anthropic pool, debate bounds, revision pinning / stale-signoff invalidation, incomplete-panel never-clean, and 5-review / 4-remediation caps.",
    inputSchema: {
      type: "object",
      required: ["phase", "assignedSpecialists", "completedSpecialists", "modelsUsed"],
      properties: {
        phase: { type: "string", enum: ["plan", "impl", "pr_feedback"] },
        batchId: { type: "string" },
        remediateOn: { type: "string", enum: ["must-fix", "should-fix"] },
        assignedSpecialists: { type: "array" },
        completedSpecialists: { type: "array" },
        modelsUsed: { type: "array" },
        reviewPass: { type: "integer", minimum: 1 },
        remediationPass: { type: "integer", minimum: 0 },
        debateRounds: { type: "integer", minimum: 0 },
        maxThreadFollowups: { type: "integer", minimum: 0 },
        mustFixCount: { type: "integer", minimum: 0 },
        shouldFixCount: { type: "integer", minimum: 0 },
        unresolvedCount: { type: "integer", minimum: 0 },
        unverifiedCount: { type: "integer", minimum: 0 },
        expectedHeadSha: { type: "string" },
        reviewedHeadSha: { type: "string" },
        expectedArtifactRef: { type: "string" },
        reviewedArtifactRef: { type: "string" },
        findingsReportRef: { type: "string" },
        findingsSummary: { type: "string" },
        dissentSummary: { type: "string" },
      },
    },
    outcomes: ["clean", "remediate", "stale_revision", "incomplete", "exhausted", "failure"],
  },
] as const;

export const DEFAULT_KNOWN_ACTIONS: ReadonlySet<string> = new Set(
  BUILTIN_ACTION_SPECS.map((a) => a.name),
);

export const DEFAULT_ACTION_OUTCOMES: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  BUILTIN_ACTION_SPECS.map((a) => [a.name, new Set(a.outcomes)]),
);
