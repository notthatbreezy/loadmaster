import { parsePullRequestUrl } from "../actions/github-pr.js";
import { isDisallowedModel } from "../definition/parser.js";
import type { AgentPoolReasoningEffort, AgentPoolRemediateOn, JsonObject } from "../definition/types.js";
import {
  getCoreSpecialistsForPhase,
  isPerspectiveOverlay,
  isReviewPhase,
  isSpecialistId,
  type PerspectiveOverlay,
  type ReviewPhase,
  type SpecialistId,
} from "./playbooks.js";

export const MAX_PANEL_SIZE = 10;
export const MAX_DEBATE_GLOBAL_ROUNDS = 3;
export const MAX_DEBATE_THREAD_FOLLOWUPS = 2;
export const MAX_REVIEW_PASSES = 5;
export const MAX_REMEDIATION_PASSES = 4;
export const MAX_REVIEWER_REPLACEMENTS_PER_SPECIALIST = 1;
export const DEFAULT_STANDALONE_POLL_MINUTES = 30;

const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const REVIEWER_STATUS_SET: ReadonlySet<string> = new Set([
  "active",
  "replaced",
  "failed",
  "retired",
]);

export const DEFAULT_REVIEW_MODELS: readonly string[] = [
  "gpt-5",
  "gemini-2.5-pro",
  "gpt-4.1",
] as const;

export const ENTRY_MODES = ["issue", "roughIdea", "existingImpl", "existingPr"] as const;
export type LifecycleEntryMode = (typeof ENTRY_MODES)[number];

export const SKIPPABLE_GATES = ["scope", "plan"] as const;
export type SkippableGate = (typeof SKIPPABLE_GATES)[number];

export const MONITORING_MODES = ["standalone", "portfolio"] as const;
export type MonitoringMode = (typeof MONITORING_MODES)[number];

const REASONING_EFFORT_SET: ReadonlySet<string> = new Set(["low", "medium", "high"]);
const REMEDIATE_ON_SET: ReadonlySet<string> = new Set(["must-fix", "should-fix"]);
const ENTRY_MODE_SET: ReadonlySet<string> = new Set(ENTRY_MODES);
const SKIPPABLE_GATE_SET: ReadonlySet<string> = new Set(SKIPPABLE_GATES);
const MONITORING_MODE_SET: ReadonlySet<string> = new Set(MONITORING_MODES);

// The session verifies the saved evidence. The engine only accepts local paths or identifiers.
export function parseEvidenceRef(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const ref = raw.trim();
  const base = ref.split("#", 1)[0]?.trim();
  if (!base || /[\x00-\x1f\x7f]/.test(ref)) return undefined;
  if (/^[\\/]{2}/.test(base) || /:\/\//.test(ref)) return undefined;
  if (/^[a-z][a-z0-9+.-]*:/i.test(base) && !/^[a-z]:[\\/]/i.test(base)) return undefined;
  if (base.split(/[\\/]/).some((part) => part === "..") || !/[^.\\/\s]/.test(base)) return undefined;
  return ref;
}

export interface PanelAssignment {
  readonly specialist: SpecialistId;
  readonly role: "core" | "risk_addon" | "requested_addon";
  readonly model: string;
  readonly reasoningEffort: AgentPoolReasoningEffort;
  readonly contextTier: "default";
}

export interface ComposedReviewPanel {
  readonly phase: ReviewPhase;
  readonly perspective: PerspectiveOverlay;
  readonly reasoningEffort: AgentPoolReasoningEffort;
  readonly contextTier: "default";
  readonly models: readonly string[];
  readonly assignments: readonly PanelAssignment[];
  readonly specialistIds: readonly SpecialistId[];
  readonly limits: {
    readonly maxPanelSize: number;
    readonly maxDebateGlobalRounds: number;
    readonly maxDebateThreadFollowups: number;
    readonly maxReviewPasses: number;
    readonly maxRemediationPasses: number;
  };
}

export type PanelComposeResult =
  | { readonly ok: true; readonly panel: ComposedReviewPanel }
  | { readonly ok: false; readonly error: string };

function validateNonAnthropicModels(
  rawModels: unknown,
): { ok: true; models: readonly string[] } | { ok: false; error: string } {
  if (!Array.isArray(rawModels) || rawModels.length === 0) {
    return {
      ok: false,
      error: "Review model pool must be a non-empty array of non-Anthropic model IDs.",
    };
  }
  const cleaned: string[] = [];
  for (let i = 0; i < rawModels.length; i += 1) {
    const item = rawModels[i];
    if (typeof item !== "string" || isDisallowedModel(item)) {
      return {
        ok: false,
        error: `Disallowed or invalid review model "${String(item)}" at index ${i}. Moderated reviews must use valid non-Anthropic model IDs.`,
      };
    }
    const trimmed = item.trim();
    if (!cleaned.includes(trimmed)) {
      cleaned.push(trimmed);
    }
  }
  return { ok: true, models: cleaned };
}

export function composeReviewPanel(raw: {
  readonly phase: unknown;
  readonly models?: unknown;
  readonly riskAddOns?: unknown;
  readonly requestedAddOns?: unknown;
  readonly reasoningEffort?: unknown;
  readonly contextTier?: unknown;
  readonly perspective?: unknown;
}): PanelComposeResult {
  if (!isReviewPhase(raw.phase)) {
    return {
      ok: false,
      error: `Invalid review phase "${String(raw.phase)}". Expected one of: plan, impl, pr_feedback.`,
    };
  }

  const modelsRes = validateNonAnthropicModels(raw.models ?? DEFAULT_REVIEW_MODELS);
  if (!modelsRes.ok) {
    return modelsRes;
  }

  const rawEffort = raw.reasoningEffort ?? "medium";
  if (typeof rawEffort !== "string" || !REASONING_EFFORT_SET.has(rawEffort)) {
    return {
      ok: false,
      error: `Invalid reasoningEffort "${String(rawEffort)}". Expected low, medium, or high.`,
    };
  }
  const reasoningEffort = rawEffort as AgentPoolReasoningEffort;

  const rawContext = raw.contextTier ?? "default";
  if (rawContext !== "default") {
    return {
      ok: false,
      error: `Moderated review panels must use standard contextTier "default", not "${String(rawContext)}".`,
    };
  }

  const rawPerspective = raw.perspective ?? "baseline";
  if (!isPerspectiveOverlay(rawPerspective)) {
    return {
      ok: false,
      error: `Invalid perspective "${String(rawPerspective)}". Expected baseline, premortem, red-team, or retrospective.`,
    };
  }

  const parseAddOnList = (
    input: unknown,
    fieldName: string,
  ): { ok: true; ids: readonly SpecialistId[] } | { ok: false; error: string } => {
    if (input === undefined || input === null) {
      return { ok: true, ids: [] };
    }
    if (!Array.isArray(input)) {
      return { ok: false, error: `${fieldName} must be an array of specialist IDs.` };
    }
    const out: SpecialistId[] = [];
    for (const item of input) {
      if (!isSpecialistId(item)) {
        return {
          ok: false,
          error: `Unknown specialist "${String(item)}" in ${fieldName}.`,
        };
      }
      if (!out.includes(item)) {
        out.push(item);
      }
    }
    return { ok: true, ids: out };
  };

  const riskRes = parseAddOnList(raw.riskAddOns, "riskAddOns");
  if (!riskRes.ok) return riskRes;
  const reqRes = parseAddOnList(raw.requestedAddOns, "requestedAddOns");
  if (!reqRes.ok) return reqRes;

  const core = getCoreSpecialistsForPhase(raw.phase);
  const seen = new Set<SpecialistId>();
  const ordered: Array<{ specialist: SpecialistId; role: PanelAssignment["role"] }> = [];

  for (const s of core) {
    if (!seen.has(s)) {
      seen.add(s);
      ordered.push({ specialist: s, role: "core" });
    }
  }
  for (const s of riskRes.ids) {
    if (!seen.has(s)) {
      seen.add(s);
      ordered.push({ specialist: s, role: "risk_addon" });
    }
  }
  for (const s of reqRes.ids) {
    if (!seen.has(s)) {
      seen.add(s);
      ordered.push({ specialist: s, role: "requested_addon" });
    }
  }

  if (ordered.length > MAX_PANEL_SIZE) {
    return {
      ok: false,
      error: `Review panel overflow for phase "${raw.phase}": ${ordered.length} specialists requested (${ordered.map((o) => o.specialist).join(", ")}), exceeding the maximum panel size of ${MAX_PANEL_SIZE}. Trim add-ons explicitly before starting review.`,
    };
  }

  const assignments: PanelAssignment[] = ordered.map((entry, idx) => ({
    specialist: entry.specialist,
    role: entry.role,
    model: modelsRes.models[idx % modelsRes.models.length]!,
    reasoningEffort,
    contextTier: "default",
  }));

  return {
    ok: true,
    panel: {
      phase: raw.phase,
      perspective: rawPerspective,
      reasoningEffort,
      contextTier: "default",
      models: modelsRes.models,
      assignments,
      specialistIds: assignments.map((a) => a.specialist),
      limits: {
        maxPanelSize: MAX_PANEL_SIZE,
        maxDebateGlobalRounds: MAX_DEBATE_GLOBAL_ROUNDS,
        maxDebateThreadFollowups: MAX_DEBATE_THREAD_FOLLOWUPS,
        maxReviewPasses: MAX_REVIEW_PASSES,
        maxRemediationPasses: MAX_REMEDIATION_PASSES,
      },
    },
  };
}

export type ModeratedReviewOutcome =
  | "clean"
  | "remediate"
  | "stale_revision"
  | "incomplete"
  | "exhausted"
  | "failure";

export interface ModeratedReviewEvaluation {
  readonly outcome: ModeratedReviewOutcome;
  readonly output: JsonObject;
}

function parseNonNegInt(value: unknown, fallback = 0): number | null {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) return null;
  return value;
}

function parsePositiveInt(value: unknown, fallback = 1): number | null {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) return null;
  return value;
}

function parseSpecialistArray(
  value: unknown,
  fieldName: string,
): { ok: true; ids: readonly SpecialistId[] } | { ok: false; error: string } {
  if (!Array.isArray(value)) {
    return { ok: false, error: `${fieldName} must be an array of specialist IDs.` };
  }
  const out: SpecialistId[] = [];
  for (const item of value) {
    if (!isSpecialistId(item)) {
      return { ok: false, error: `Unknown specialist "${String(item)}" in ${fieldName}.` };
    }
    if (!out.includes(item)) {
      out.push(item);
    }
  }
  return { ok: true, ids: out };
}

export interface EngineReviewPassCounts {
  readonly epoch: number;
  readonly reviewPass: number;
  readonly remediationPass: number;
}

export interface ReviewerRosterEntry {
  readonly specialist: SpecialistId;
  readonly reviewerId: string;
  readonly model: string;
  readonly status: "active" | "replaced" | "failed" | "retired";
  readonly replacedCount: number;
}

function parseReviewerRoster(
  raw: unknown,
  assignedSpecialists: readonly SpecialistId[],
  allowedModels: ReadonlySet<string>,
): { ok: true; roster: readonly ReviewerRosterEntry[] } | { ok: false; error: string } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return {
      ok: false,
      error:
        "reviewerRoster must be a non-empty array of persistent reviewer records ({ specialist, reviewerId, model, status, replacedCount }).",
    };
  }
  const bySpecialist = new Map<SpecialistId, ReviewerRosterEntry>();
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, error: `reviewerRoster[${i}] must be an object.` };
    }
    const obj = item as Record<string, unknown>;
    if (!isSpecialistId(obj.specialist)) {
      return { ok: false, error: `reviewerRoster[${i}].specialist "${String(obj.specialist)}" is invalid.` };
    }
    if (bySpecialist.has(obj.specialist)) {
      return {
        ok: false,
        error: `reviewerRoster contains duplicate specialist entry "${obj.specialist}".`,
      };
    }
    const reviewerId = typeof obj.reviewerId === "string" ? obj.reviewerId.trim() : "";
    if (!reviewerId) {
      return {
        ok: false,
        error: `reviewerRoster[${i}] ("${obj.specialist}") requires a non-empty stable reviewerId.`,
      };
    }
    const model = typeof obj.model === "string" ? obj.model.trim() : "";
    if (!model || isDisallowedModel(model) || !allowedModels.has(model)) {
      return {
        ok: false,
        error: `reviewerRoster[${i}] ("${obj.specialist}") uses model "${model}" which is not in the configured non-Anthropic model pool.`,
      };
    }
    const status = typeof obj.status === "string" ? obj.status : "";
    if (!REVIEWER_STATUS_SET.has(status)) {
      return {
        ok: false,
        error: `reviewerRoster[${i}] ("${obj.specialist}") has invalid status "${status}". Expected active, replaced, failed, or retired.`,
      };
    }
    const replacedCount = parseNonNegInt(obj.replacedCount, 0);
    if (replacedCount === null || replacedCount > MAX_REVIEWER_REPLACEMENTS_PER_SPECIALIST) {
      return {
        ok: false,
        error: `reviewerRoster[${i}] ("${obj.specialist}") replacedCount (${String(obj.replacedCount)}) exceeds maximum ${MAX_REVIEWER_REPLACEMENTS_PER_SPECIALIST} eligible replacement per specialist.`,
      };
    }
    bySpecialist.set(obj.specialist, {
      specialist: obj.specialist,
      reviewerId,
      model,
      status: status as ReviewerRosterEntry["status"],
      replacedCount,
    });
  }

  const missingRoster = assignedSpecialists.filter((s) => !bySpecialist.has(s));
  if (missingRoster.length > 0) {
    return {
      ok: false,
      error: `reviewerRoster is missing entries for assigned specialists: ${missingRoster.join(", ")}.`,
    };
  }
  return { ok: true, roster: Array.from(bySpecialist.values()) };
}

/**
 * Code-enforced verdict evaluator for owning-session moderated reviews.
 * Enforces mandatory core roster, required requested add-ons, <=10 cap, configured
 * non-Anthropic model pool, persistent reviewer roster & replacement limit, debate
 * round bounds, full 40-char SHA / plan version pinning (stale-signoff invalidation),
 * incomplete-panel never-clean invariant, and engine-owned 5-review / 4-remediation caps.
 */
export function evaluateModeratedReviewPass(
  input: JsonObject,
  enginePassCounts?: EngineReviewPassCounts,
): ModeratedReviewEvaluation {
  const fail = (error: string): ModeratedReviewEvaluation => ({
    outcome: "failure",
    output: { error },
  });

  if (!isReviewPhase(input.phase)) {
    return fail(`Invalid review phase "${String(input.phase)}". Expected plan, impl, or pr_feedback.`);
  }
  const phase = input.phase;

  const rawRemediateOn = input.remediateOn ?? "must-fix";
  if (typeof rawRemediateOn !== "string" || !REMEDIATE_ON_SET.has(rawRemediateOn)) {
    return fail(`Invalid remediateOn "${String(rawRemediateOn)}". Expected must-fix or should-fix.`);
  }
  const remediateOn = rawRemediateOn as AgentPoolRemediateOn;

  const assignedRes = parseSpecialistArray(input.assignedSpecialists, "assignedSpecialists");
  if (!assignedRes.ok) return fail(assignedRes.error);
  const completedRes = parseSpecialistArray(input.completedSpecialists, "completedSpecialists");
  if (!completedRes.ok) return fail(completedRes.error);

  if (assignedRes.ids.length === 0) {
    return fail(`assignedSpecialists cannot be empty for "${phase}" review.`);
  }
  if (assignedRes.ids.length > MAX_PANEL_SIZE) {
    return fail(
      `Review panel size ${assignedRes.ids.length} exceeds maximum allowed panel size of ${MAX_PANEL_SIZE}.`,
    );
  }

  const coreRequired = getCoreSpecialistsForPhase(phase);
  const missingCore = coreRequired.filter((s) => !assignedRes.ids.includes(s));
  if (missingCore.length > 0) {
    return fail(
      `Mandatory core specialists missing from "${phase}" review panel: ${missingCore.join(", ")}.`,
    );
  }

  // Enforce required requested add-ons bound from workflow inputs/intake (not self-reported).
  if (input.requiredAddOns !== undefined && input.requiredAddOns !== null) {
    const reqAddOnsRes = parseSpecialistArray(input.requiredAddOns, "requiredAddOns");
    if (!reqAddOnsRes.ok) return fail(reqAddOnsRes.error);
    const missingAddOns = reqAddOnsRes.ids.filter((s) => !assignedRes.ids.includes(s));
    if (missingAddOns.length > 0) {
      return fail(
        `Required add-on specialists missing from "${phase}" review panel: ${missingAddOns.join(", ")}.`,
      );
    }
  }

  const modelsRes = validateNonAnthropicModels(input.modelsUsed);
  if (!modelsRes.ok) return fail(modelsRes.error);

  // Enforce that modelsUsed is a subset of configuredModels when bound from workflow inputs.
  let allowedModelSet: ReadonlySet<string> = new Set(modelsRes.models);
  if (input.configuredModels !== undefined && input.configuredModels !== null) {
    const configuredRes = validateNonAnthropicModels(input.configuredModels);
    if (!configuredRes.ok) return fail(`Invalid configuredModels: ${configuredRes.error}`);
    allowedModelSet = new Set(configuredRes.models);
    const unauthorizedModels = modelsRes.models.filter((m) => !allowedModelSet.has(m));
    if (unauthorizedModels.length > 0) {
      return fail(
        `modelsUsed contains model(s) not in configured reviewModels: ${unauthorizedModels.join(", ")}.`,
      );
    }
  }

  const findingsReportRef = parseEvidenceRef(input.findingsReportRef);
  if (!findingsReportRef) {
    return fail("findingsReportRef is required and must identify durable local evidence.");
  }

  const rosterRes = parseReviewerRoster(input.reviewerRoster, assignedRes.ids, allowedModelSet);
  if (!rosterRes.ok) return fail(rosterRes.error);
  const failedRosterSpecialists = new Set(
    rosterRes.roster.filter((r) => r.status === "failed").map((r) => r.specialist),
  );
  const completedFailed = completedRes.ids.filter((s) => failedRosterSpecialists.has(s));
  if (completedFailed.length > 0) {
    return fail(
      `Specialists marked "failed" in reviewerRoster cannot be listed in completedSpecialists: ${completedFailed.join(", ")}.`,
    );
  }

  // Prefer engine-owned durable pass counts from TraceStore; fall back to input only in direct unit calls.
  const reviewPass =
    enginePassCounts !== undefined ? enginePassCounts.reviewPass : parsePositiveInt(input.reviewPass, 1);
  if (reviewPass === null) {
    return fail("reviewPass must be a positive integer (>= 1).");
  }
  const remediationPass =
    enginePassCounts !== undefined
      ? enginePassCounts.remediationPass
      : parseNonNegInt(input.remediationPass, 0);
  if (remediationPass === null) {
    return fail("remediationPass must be a non-negative integer (>= 0).");
  }
  const epoch = enginePassCounts?.epoch ?? 1;

  const debateRounds = parseNonNegInt(input.debateRounds, 0);
  if (debateRounds === null || debateRounds > MAX_DEBATE_GLOBAL_ROUNDS) {
    return fail(
      `debateRounds (${String(input.debateRounds)}) exceeds maximum allowed ${MAX_DEBATE_GLOBAL_ROUNDS} global debate rounds.`,
    );
  }
  const maxThreadFollowups = parseNonNegInt(input.maxThreadFollowups, 0);
  if (maxThreadFollowups === null || maxThreadFollowups > MAX_DEBATE_THREAD_FOLLOWUPS) {
    return fail(
      `maxThreadFollowups (${String(input.maxThreadFollowups)}) exceeds maximum allowed ${MAX_DEBATE_THREAD_FOLLOWUPS} follow-ups per contested thread.`,
    );
  }

  const mustFixCount = parseNonNegInt(input.mustFixCount, 0);
  const shouldFixCount = parseNonNegInt(input.shouldFixCount, 0);
  const unresolvedCount = parseNonNegInt(input.unresolvedCount, 0);
  const unverifiedCount = parseNonNegInt(input.unverifiedCount, 0);
  if (
    mustFixCount === null ||
    shouldFixCount === null ||
    unresolvedCount === null ||
    unverifiedCount === null
  ) {
    return fail(
      "Finding counts (mustFixCount, shouldFixCount, unresolvedCount, unverifiedCount) must be non-negative integers.",
    );
  }

  const completedSet = new Set(completedRes.ids);
  const missingCompleted = assignedRes.ids.filter((s) => !completedSet.has(s));
  const panelComplete = missingCompleted.length === 0;

  // Revision / artifact pinning check (stale-signoff invalidation)
  const expectedBaseSha = typeof input.expectedBaseSha === "string" ? input.expectedBaseSha.trim() : "";
  const reviewedBaseSha = typeof input.reviewedBaseSha === "string" ? input.reviewedBaseSha.trim() : "";
  const expectedHeadSha = typeof input.expectedHeadSha === "string" ? input.expectedHeadSha.trim() : "";
  const reviewedHeadSha = typeof input.reviewedHeadSha === "string" ? input.reviewedHeadSha.trim() : "";
  const expectedArtifactRef =
    typeof input.expectedArtifactRef === "string" ? input.expectedArtifactRef.trim() : "";
  const reviewedArtifactRef =
    typeof input.reviewedArtifactRef === "string" ? input.reviewedArtifactRef.trim() : "";
  const expectedArtifactVersion =
    typeof input.expectedArtifactVersion === "string" ? input.expectedArtifactVersion.trim() : "";
  const reviewedArtifactVersion =
    typeof input.reviewedArtifactVersion === "string" ? input.reviewedArtifactVersion.trim() : "";

  if (phase === "impl" || phase === "pr_feedback") {
    if (!FULL_SHA_RE.test(expectedBaseSha) || !FULL_SHA_RE.test(expectedHeadSha)) {
      return fail(
        `Phase "${phase}" requires full 40-character hex expectedBaseSha and expectedHeadSha.`,
      );
    }
    if (!FULL_SHA_RE.test(reviewedBaseSha) || !FULL_SHA_RE.test(reviewedHeadSha)) {
      return fail(
        `Phase "${phase}" requires full 40-character hex reviewedBaseSha and reviewedHeadSha.`,
      );
    }
  } else {
    // phase === "plan"
    if (!parseEvidenceRef(expectedArtifactRef) || !expectedArtifactVersion) {
      return fail('Phase "plan" requires local expectedArtifactRef and expectedArtifactVersion.');
    }
    if (!parseEvidenceRef(reviewedArtifactRef) || !reviewedArtifactVersion) {
      return fail('Phase "plan" requires local reviewedArtifactRef and reviewedArtifactVersion.');
    }
  }

  const staleReasons: string[] = [];
  if (expectedBaseSha && reviewedBaseSha.toLowerCase() !== expectedBaseSha.toLowerCase()) {
    staleReasons.push(
      `Reviewed baseSha "${reviewedBaseSha}" does not match current candidate baseSha "${expectedBaseSha}".`,
    );
  }
  if (expectedHeadSha && reviewedHeadSha.toLowerCase() !== expectedHeadSha.toLowerCase()) {
    staleReasons.push(
      `Reviewed headSha "${reviewedHeadSha}" does not match current candidate headSha "${expectedHeadSha}".`,
    );
  }
  if (expectedArtifactRef && reviewedArtifactRef !== expectedArtifactRef) {
    staleReasons.push(
      `Reviewed artifact "${reviewedArtifactRef}" does not match current candidate artifact "${expectedArtifactRef}".`,
    );
  }
  if (expectedArtifactVersion && reviewedArtifactVersion !== expectedArtifactVersion) {
    staleReasons.push(
      `Reviewed artifact version "${reviewedArtifactVersion}" does not match current candidate version "${expectedArtifactVersion}".`,
    );
  }
  const staleRevision = staleReasons.length > 0;

  const blockingFindings =
    remediateOn === "should-fix" ? mustFixCount + shouldFixCount : mustFixCount;
  const hasBlockingWork = blockingFindings > 0 || unresolvedCount > 0 || unverifiedCount > 0;

  const baseOutput: JsonObject = {
    phase,
    epoch,
    ...(typeof input.batchId === "string" && input.batchId.trim() ? { batchId: input.batchId.trim() } : {}),
    panelComplete,
    missingSpecialists: missingCompleted,
    staleRevision,
    staleReasons,
    mustFixCount,
    shouldFixCount,
    unresolvedCount,
    unverifiedCount,
    blockingFindings,
    reviewPass,
    remediationPass,
    maxReviewPasses: MAX_REVIEW_PASSES,
    maxRemediationPasses: MAX_REMEDIATION_PASSES,
    debateRounds,
    maxThreadFollowups,
    reviewerRoster: rosterRes.roster as unknown as JsonObject[],
    findingsReportRef,
    ...(expectedBaseSha ? { expectedBaseSha } : {}),
    ...(reviewedBaseSha ? { reviewedBaseSha } : {}),
    ...(expectedHeadSha ? { expectedHeadSha } : {}),
    ...(reviewedHeadSha ? { reviewedHeadSha } : {}),
    ...(expectedArtifactRef ? { expectedArtifactRef } : {}),
    ...(reviewedArtifactRef ? { reviewedArtifactRef } : {}),
    ...(expectedArtifactVersion ? { expectedArtifactVersion } : {}),
    ...(reviewedArtifactVersion ? { reviewedArtifactVersion } : {}),
    ...(typeof input.findingsSummary === "string" ? { findingsSummary: input.findingsSummary } : {}),
    ...(typeof input.dissentSummary === "string" ? { dissentSummary: input.dissentSummary } : {}),
  };

  // Clean ONLY when panel is complete, revision matches, and zero blocking/unresolved/unverified work remains.
  if (panelComplete && !staleRevision && !hasBlockingWork) {
    return {
      outcome: "clean",
      output: {
        ...baseOutput,
        verdict: "clean",
        escalationReason: null,
      },
    };
  }

  // Incomplete panel can NEVER be clean; escalate explicitly if caps exhausted or incomplete.
  if (!panelComplete) {
    const reason = `Incomplete "${phase}" review panel: missing completed verdicts from [${missingCompleted.join(", ")}]. Incomplete panels cannot sign off clean.`;
    return {
      outcome: reviewPass >= MAX_REVIEW_PASSES ? "exhausted" : "incomplete",
      output: {
        ...baseOutput,
        verdict: reviewPass >= MAX_REVIEW_PASSES ? "exhausted" : "incomplete",
        escalationReason: reason,
        nextReviewPass: reviewPass + 1,
      },
    };
  }

  // Stale revision invalidates signoff even if counts were 0.
  if (staleRevision) {
    if (reviewPass >= MAX_REVIEW_PASSES) {
      return {
        outcome: "exhausted",
        output: {
          ...baseOutput,
          verdict: "exhausted",
          escalationReason: `Review pass cap (${MAX_REVIEW_PASSES}) exhausted while signoff remained stale: ${staleReasons.join(" ")}`,
        },
      };
    }
    return {
      outcome: "stale_revision",
      output: {
        ...baseOutput,
        verdict: "stale_revision",
        escalationReason: staleReasons.join(" "),
        nextReviewPass: reviewPass + 1,
        nextRemediationPass: remediationPass,
      },
    };
  }

  // Blocking, unresolved, or unverified findings remain. Enforce 5-review / 4-remediation caps.
  if (reviewPass >= MAX_REVIEW_PASSES || remediationPass >= MAX_REMEDIATION_PASSES) {
    const capDetail =
      reviewPass >= MAX_REVIEW_PASSES
        ? `review pass cap (${reviewPass}/${MAX_REVIEW_PASSES})`
        : `remediation pass cap (${remediationPass}/${MAX_REMEDIATION_PASSES})`;
    return {
      outcome: "exhausted",
      output: {
        ...baseOutput,
        verdict: "exhausted",
        escalationReason: `Phase "${phase}" reached ${capDetail} with unresolved or unverified findings (mustFix=${mustFixCount}, shouldFix=${shouldFixCount}, unresolved=${unresolvedCount}, unverified=${unverifiedCount}). Explicit human escalation required.`,
      },
    };
  }

  return {
    outcome: "remediate",
    output: {
      ...baseOutput,
      verdict: "remediate",
      escalationReason: null,
      nextReviewPass: reviewPass + 1,
      nextRemediationPass: remediationPass + 1,
    },
  };
}

export interface LifecycleIntakeResult {
  readonly outcome: "issue" | "rough_idea" | "existing_impl" | "existing_pr" | "failure";
  readonly output: JsonObject;
}

/**
 * Code-enforced intake validator for dev-feature-lifecycle v3.0.0.
 * Validates entry mode requirements, internal-only skipGates (`scope` / `plan` only),
 * explicit anti-spec-anchoring provenance, non-Anthropic model pool, and monitoring config.
 */
export function validateLifecycleIntake(input: JsonObject): LifecycleIntakeResult {
  const fail = (error: string): LifecycleIntakeResult => ({
    outcome: "failure",
    output: { error },
  });

  // Accept familiar v1 launch inputs (`issueUrl`, `roughIdea`, `modelPool`, `prWatchPollMinutes`)
  // alongside v2 fields (`entryMode`, `issueRef`, `brief`, `reviewModels`) with explicit conflict checks.
  const rawIssueRef = typeof input.issueRef === "string" ? input.issueRef.trim() : "";
  const rawIssueUrl = typeof input.issueUrl === "string" ? input.issueUrl.trim() : "";
  if (rawIssueRef && rawIssueUrl && rawIssueRef !== rawIssueUrl) {
    return fail(
      `Conflicting inputs: both issueRef ("${rawIssueRef}") and issueUrl ("${rawIssueUrl}") were provided with different values. Supply only one.`,
    );
  }
  const issueRef = rawIssueRef || rawIssueUrl;

  const rawBrief = typeof input.brief === "string" ? input.brief.trim() : "";
  const rawRoughIdea = typeof input.roughIdea === "string" ? input.roughIdea.trim() : "";
  if (rawBrief && rawRoughIdea && rawBrief !== rawRoughIdea) {
    return fail(
      "Conflicting inputs: both brief and roughIdea were provided with different values. Supply only one.",
    );
  }
  const brief = rawBrief || rawRoughIdea;

  const repoPath = typeof input.repoPath === "string" ? input.repoPath.trim() : "";
  const branch = typeof input.branch === "string" ? input.branch.trim() : "";
  const baseBranch =
    typeof input.baseBranch === "string" && input.baseBranch.trim()
      ? input.baseBranch.trim()
      : "main";
  const rawPrUrl = typeof input.prUrl === "string" ? input.prUrl.trim() : "";

  let inferredEntry: unknown = input.entryMode;
  if (inferredEntry === undefined || inferredEntry === null || inferredEntry === "") {
    if (rawPrUrl && !issueRef && !brief) {
      inferredEntry = "existingPr";
    } else if (issueRef) {
      inferredEntry = "issue";
    } else if (brief) {
      inferredEntry = "roughIdea";
    } else if (repoPath && branch) {
      inferredEntry = "existingImpl";
    } else {
      inferredEntry = "issue";
    }
  }
  if (typeof inferredEntry !== "string" || !ENTRY_MODE_SET.has(inferredEntry)) {
    return fail(
      `Invalid entryMode "${String(inferredEntry)}". Expected one of: ${ENTRY_MODES.join(", ")}.`,
    );
  }
  const entryMode = inferredEntry as LifecycleEntryMode;

  let canonicalPrUrl = "";
  if (entryMode === "issue" && !issueRef && !brief) {
    return fail('entryMode "issue" requires a non-empty issueRef (or issueUrl) or brief.');
  }
  if (entryMode === "roughIdea" && !brief) {
    return fail('entryMode "roughIdea" requires a non-empty brief (or roughIdea).');
  }
  if (entryMode === "existingImpl" && (!repoPath || !branch)) {
    return fail('entryMode "existingImpl" requires both repoPath and branch.');
  }
  if (entryMode === "existingPr") {
    if (!rawPrUrl) {
      return fail('entryMode "existingPr" requires a valid prUrl.');
    }
    const parsedPr = parsePullRequestUrl(rawPrUrl);
    if (!parsedPr.ok) {
      return fail(`Invalid prUrl for entryMode "existingPr": ${parsedPr.error}`);
    }
    canonicalPrUrl = parsedPr.target.canonicalUrl;
  }

  // Enforce internal-only skipGates: ONLY "scope" and "plan" may ever be skipped.
  const rawSkipGates = input.skipGates ?? [];
  if (!Array.isArray(rawSkipGates)) {
    return fail('skipGates must be an array containing only "scope" and/or "plan".');
  }
  const skipped = new Set<SkippableGate>();
  for (const gate of rawSkipGates) {
    if (typeof gate !== "string" || !SKIPPABLE_GATE_SET.has(gate)) {
      return fail(
        `Gate "${String(gate)}" cannot be skipped. Only internal gates ("scope", "plan") may be skipped; implementation/publication and PR update gates always require human confirmation.`,
      );
    }
    skipped.add(gate as SkippableGate);
  }

  const rawReviewModels = input.reviewModels ?? input.modelPool ?? DEFAULT_REVIEW_MODELS;
  const modelsRes = validateNonAnthropicModels(rawReviewModels);
  if (!modelsRes.ok) return fail(modelsRes.error);

  const rawEffort = input.reviewReasoningEffort ?? "medium";
  if (typeof rawEffort !== "string" || !REASONING_EFFORT_SET.has(rawEffort)) {
    return fail(
      `Invalid reviewReasoningEffort "${String(rawEffort)}". Expected low, medium, or high.`,
    );
  }

  const rawPollMinutes = input.prWatchPollMinutes ?? DEFAULT_STANDALONE_POLL_MINUTES;
  if (typeof rawPollMinutes !== "number" || !Number.isFinite(rawPollMinutes) || rawPollMinutes < 0.25 || rawPollMinutes > 1440) {
    return fail(
      `Invalid prWatchPollMinutes "${String(rawPollMinutes)}". Expected a number between 0.25 and 1440.`,
    );
  }

  // Pre-validate panel sizes for both plan and impl add-ons so overflow fails immediately at intake.
  const planPanelCheck = composeReviewPanel({
    phase: "plan",
    models: modelsRes.models,
    requestedAddOns: input.planAddOnSpecialists ?? [],
    reasoningEffort: rawEffort,
  });
  if (!planPanelCheck.ok) {
    return fail(`Invalid planAddOnSpecialists: ${planPanelCheck.error}`);
  }
  const implPanelCheck = composeReviewPanel({
    phase: "impl",
    models: modelsRes.models,
    requestedAddOns: input.implAddOnSpecialists ?? [],
    reasoningEffort: rawEffort,
  });
  if (!implPanelCheck.ok) {
    return fail(`Invalid implAddOnSpecialists: ${implPanelCheck.error}`);
  }

  const rawMonitoring = input.monitoringMode ?? "standalone";
  if (typeof rawMonitoring !== "string" || !MONITORING_MODE_SET.has(rawMonitoring)) {
    return fail(
      `Invalid monitoringMode "${String(rawMonitoring)}". Expected standalone or portfolio.`,
    );
  }
  const monitoringMode = rawMonitoring as MonitoringMode;
  const portfolioCoordinatorSessionId =
    typeof input.portfolioCoordinatorSessionId === "string"
      ? input.portfolioCoordinatorSessionId.trim()
      : "";
  const portfolioRunId =
    typeof input.portfolioRunId === "string" ? input.portfolioRunId.trim() : "";

  if (monitoringMode === "portfolio" && !portfolioCoordinatorSessionId) {
    return fail(
      'monitoringMode "portfolio" requires an explicit portfolioCoordinatorSessionId for relay registration.',
    );
  }

  const instructions = input.reviewOutputInstructions;
  if (instructions != null && (typeof instructions !== "string" || instructions.length > 3_000)) {
    return fail("reviewOutputInstructions must be text of at most 3000 characters.");
  }
  const reviewOutputInstructions = instructions?.trim();

  const scopeApplicable = entryMode === "issue" || entryMode === "roughIdea";
  const planApplicable = entryMode === "issue" || entryMode === "roughIdea";
  const scopeSkipped = scopeApplicable && skipped.has("scope");
  const planSkipped = planApplicable && skipped.has("plan");

  const skippedWarnings: string[] = [];
  if (scopeSkipped) {
    skippedWarnings.push(
      "Scope human gate was skipped by launch input (not human-approved): treat scope assumptions as unvetted hypotheses and challenge them against source requirements.",
    );
  }
  if (planSkipped) {
    skippedWarnings.push(
      "Plan human gate was skipped by launch input (not human-approved): treat plan assumptions and trade-offs as unvetted hypotheses and challenge them against repository reality.",
    );
  }

  const outcomeByEntry: Record<LifecycleEntryMode, LifecycleIntakeResult["outcome"]> = {
    issue: "issue",
    roughIdea: "rough_idea",
    existingImpl: "existing_impl",
    existingPr: "existing_pr",
  };

  return {
    outcome: outcomeByEntry[entryMode],
    output: {
      entryMode,
      issueRef,
      brief,
      repoPath,
      branch,
      baseBranch,
      prUrl: canonicalPrUrl || rawPrUrl,
      monitoringMode,
      portfolioCoordinatorSessionId,
      portfolioRunId,
      prWatchPollMinutes: rawPollMinutes,
      ...(reviewOutputInstructions ? { reviewOutputInstructions } : {}),
      reviewModels: [...modelsRes.models],
      reviewReasoningEffort: rawEffort,
      planAddOnSpecialists: planPanelCheck.panel.assignments
        .filter((a) => a.role === "requested_addon")
        .map((a) => a.specialist),
      implAddOnSpecialists: implPanelCheck.panel.assignments
        .filter((a) => a.role === "requested_addon")
        .map((a) => a.specialist),
      gateProvenance: {
        scopeSkipped,
        scopeProvenance: !scopeApplicable
          ? "not_applicable"
          : scopeSkipped
            ? "skipped_unapproved_assumptions"
            : "pending_human_approval",
        planSkipped,
        planProvenance: !planApplicable
          ? "not_applicable"
          : planSkipped
            ? "skipped_unapproved_assumptions"
            : "pending_human_approval",
        implGateProvenance: "pending_human_approval",
        prUpdateGateProvenance: "pending_human_approval",
        implGateRequired: true,
        prUpdateGateRequired: true,
        antiSpecAnchoringNote:
          skippedWarnings.length > 0
            ? skippedWarnings.join(" ")
            : "All upstream human gates are pending human approval; never infer authorization before approval and verify assumptions against source code and requirements.",
      },
    },
  };
}
