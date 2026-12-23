import type { JsonObject, JsonSchemaObject } from "../definition/types.js";
import { extractCommittedCursorPair, getSchemaProperties } from "../definition/cursor.js";
import type { MergedRunSummary } from "../extension/server.js";
import type { RunTraceProjection, VisitRecord } from "../storage/trace-store.js";

export interface RunCycleStep {
  visitIndex: number;
  stepNumber: number;
  visit: VisitRecord;
}

export type RunBadgeVariant = "succeeded" | "failed" | "running" | "";

export interface RunCycle {
  cycleNumber: number;
  /** @deprecated Use cycleNumber; retained for backward compatibility. */
  runNumber: number;
  steps: RunCycleStep[];
  startedAt: string;
  completedAt: string | null;
  totalDurationMs: number;
  outcomeLabel: string;
  badgeVariant: RunBadgeVariant;
  hasWake: boolean;
  isQuiet: boolean;
}

export function isQuietCycleVisit(v: VisitRecord): boolean {
  return (
    (v.stateType === "action" && v.outcome === "unchanged") ||
    (v.stateType === "wait" && v.outcome === "elapsed")
  );
}

export function formatDurationShort(durationMs: number | undefined): string {
  if (durationMs === undefined || !Number.isFinite(durationMs)) return "—";
  const safeMs = Math.max(0, Math.round(durationMs));
  if (safeMs < 1000) return `${safeMs}ms`;
  const totalSeconds = safeMs / 1000;
  if (totalSeconds < 60) {
    return `${totalSeconds.toFixed(1).replace(/\.0$/, "")}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const remSeconds = Math.round(totalSeconds % 60);
  return remSeconds > 0 ? `${minutes}m ${remSeconds}s` : `${minutes}m`;
}

function summarizeCycle(
  steps: readonly RunCycleStep[],
  isLatestCycle: boolean,
  runDomainStatus?: string,
): { outcomeLabel: string; badgeVariant: RunBadgeVariant; hasWake: boolean; isQuiet: boolean } {
  const hasWake = steps.some((s) => Boolean(s.visit.wakeReceipt) || s.visit.outcome === "woken");
  const hasFailure = steps.some(
    (s) =>
      s.visit.outcome === "failure" ||
      s.visit.outcome === "failed" ||
      (s.visit.stateType === "terminal" && s.visit.outcome === "failed"),
  );
  const isQuiet = !hasWake && !hasFailure && steps.every((s) => isQuietCycleVisit(s.visit));

  if (hasFailure) {
    return { outcomeLabel: "failed", badgeVariant: "failed", hasWake, isQuiet: false };
  }
  if (hasWake) {
    return { outcomeLabel: "woken", badgeVariant: "succeeded", hasWake: true, isQuiet: false };
  }
  if (steps.some((s) => s.visit.outcome === "updated")) {
    return { outcomeLabel: "updated", badgeVariant: "succeeded", hasWake, isQuiet: false };
  }
  if (steps.some((s) => s.visit.outcome === "closed")) {
    return { outcomeLabel: "closed", badgeVariant: "succeeded", hasWake, isQuiet: false };
  }

  const terminalStep = [...steps].reverse().find((s) => s.visit.stateType === "terminal");
  if (terminalStep) {
    const out = terminalStep.visit.outcome ?? "done";
    return {
      outcomeLabel: out,
      badgeVariant: out === "failed" ? "failed" : "succeeded",
      hasWake,
      isQuiet: false,
    };
  }

  const lastStep = steps[steps.length - 1]!;
  if (isLatestCycle && runDomainStatus === "running" && !lastStep.visit.completedAt) {
    return { outcomeLabel: "running", badgeVariant: "running", hasWake, isQuiet: false };
  }

  if (isQuiet) {
    return { outcomeLabel: "unchanged", badgeVariant: "", hasWake: false, isQuiet: true };
  }

  const meaningfulStep =
    [...steps].reverse().find((s) => s.visit.stateType !== "wait") ?? lastStep;
  return {
    outcomeLabel: meaningfulStep.visit.outcome || "done",
    badgeVariant: "",
    hasWake,
    isQuiet: false,
  };
}

/**
 * Segments a flat list of state visits into logical Cycles (iterations).
 * A new Cycle starts each time a root-level visit enters `initialStateId`.
 */
export function groupVisitsIntoCycles(
  visits: readonly VisitRecord[],
  initialStateId: string,
  runDomainStatus?: string,
): RunCycle[] {
  if (visits.length === 0) return [];

  const rawGroups: RunCycleStep[][] = [];
  let current: RunCycleStep[] = [];

  for (let i = 0; i < visits.length; i += 1) {
    const visit = visits[i]!;
    const startsNewCycle =
      visit.submachinePath === "root" &&
      visit.stateId === initialStateId &&
      current.length > 0;

    if (startsNewCycle) {
      rawGroups.push(current);
      current = [];
    }

    current.push({
      visitIndex: i,
      stepNumber: current.length + 1,
      visit,
    });
  }

  if (current.length > 0) {
    rawGroups.push(current);
  }

  return rawGroups.map((steps, idx) => {
    const first = steps[0]!.visit;
    const last = steps[steps.length - 1]!.visit;
    const totalDurationMs = steps.reduce(
      (sum, s) => sum + Math.max(0, s.visit.durationMs ?? 0),
      0,
    );
    const summary = summarizeCycle(steps, idx === rawGroups.length - 1, runDomainStatus);

    return {
      cycleNumber: idx + 1,
      runNumber: idx + 1,
      steps,
      startedAt: first.startedAt,
      completedAt: last.completedAt ?? null,
      totalDurationMs,
      ...summary,
    };
  });
}

export const groupVisitsIntoRuns = groupVisitsIntoCycles;

/**
 * Projects a visit record to its enclosing root-level state ID on the root graph.
 * Root visits return `visit.stateId`; nested submachine visits (`root/<parentState>:<ordinal>/...`)
 * project onto `<parentState>` so a child state named `done` never highlights root `done`.
 */
export function projectVisitToRootStateId(
  visit: Pick<VisitRecord, "stateId" | "submachinePath">,
): string {
  if (!visit.submachinePath || visit.submachinePath === "root") {
    return visit.stateId;
  }
  const rest = visit.submachinePath.startsWith("root/")
    ? visit.submachinePath.slice("root/".length)
    : visit.submachinePath;
  const firstSegment = rest.split("/")[0] ?? "";
  const colonIdx = firstSegment.indexOf(":");
  const parentState = colonIdx >= 0 ? firstSegment.slice(0, colonIdx) : firstSegment;
  return parentState.length > 0 ? parentState : visit.stateId;
}

/**
 * Finds the single last-traversed root-level transition edge up to `upToIndex`
 * (or the end of the trace when null) so the graph highlights only the actual
 * path taken instead of every possible outgoing transition.
 */
export function findLastTraversedEdge(
  visits: readonly VisitRecord[],
  upToIndex: number | null = null,
): { source: string; target: string; outcome?: string } | null {
  if (visits.length === 0) return null;
  const maxIdx =
    upToIndex === null ? visits.length - 1 : Math.max(0, Math.min(upToIndex, visits.length - 1));

  // Find the latest root-level visit at or before maxIdx
  let currentIdx = -1;
  for (let i = maxIdx; i >= 0; i -= 1) {
    if (visits[i]?.submachinePath === "root") {
      currentIdx = i;
      break;
    }
  }
  if (currentIdx < 0) return null;

  const current = visits[currentIdx]!;
  if (current.nextStateId) {
    return {
      source: current.stateId,
      target: current.nextStateId,
      outcome: current.outcome,
    };
  }

  // If the current root visit hasn't transitioned yet (e.g. currently waiting or running),
  // highlight the incoming edge from the immediately preceding root visit.
  for (let i = currentIdx - 1; i >= 0; i -= 1) {
    const prev = visits[i]!;
    if (prev.submachinePath !== "root") continue;
    return {
      source: prev.stateId,
      target: prev.nextStateId ?? current.stateId,
      outcome: prev.outcome,
    };
  }

  return null;
}

const ACTIVE_DOMAIN_STATUSES = new Set(["running", "resuming", "paused", "halted"]);

export interface TargetStream {
  readonly targetKey: string;
  readonly workflowName: string;
  readonly displayLabel: string;
  /** Executions in this target stream, ordered chronologically oldest -> newest. */
  readonly executions: readonly [MergedRunSummary, ...MergedRunSummary[]];
  /** Primary execution for status & controls (prefers active newest, else newest overall). */
  readonly primaryExecution: MergedRunSummary;
  readonly latestUpdatedAt: string;
  readonly totalVisitCount: number;
  readonly totalWakeCount: number;
}

export function getTargetStreamKey(run: Pick<MergedRunSummary, "targetKey" | "workflowName" | "runId">): string {
  return run.targetKey || `${run.workflowName}::run::${run.runId}`;
}

/**
 * Groups individual SDK executions into target streams keyed by lossless `run.targetKey`,
 * ordered by most-recent activity descending. Within each target stream, executions are sorted
 * oldest -> newest, and `primaryExecution` prefers the newest active (`running`/`paused`/`halted`)
 * execution over older cancelled/terminal executions.
 */
export function groupRunsIntoTargetStreams(runs: readonly MergedRunSummary[]): TargetStream[] {
  if (runs.length === 0) return [];
  const buckets = new Map<string, MergedRunSummary[]>();

  for (const run of runs) {
    const key = getTargetStreamKey(run);
    const list = buckets.get(key);
    if (list) list.push(run);
    else buckets.set(key, [run]);
  }

  const streams: TargetStream[] = [];
  for (const [targetKey, list] of buckets) {
    const sorted = [...list].sort((a, b) => {
      const byCreated = a.createdAt.localeCompare(b.createdAt);
      if (byCreated !== 0) return byCreated;
      const byUpdated = a.updatedAt.localeCompare(b.updatedAt);
      if (byUpdated !== 0) return byUpdated;
      return a.runId.localeCompare(b.runId);
    });
    const first = sorted[0];
    if (!first) continue;
    const executions: readonly [MergedRunSummary, ...MergedRunSummary[]] = [
      first,
      ...sorted.slice(1),
    ];

    let primaryExecution = executions[executions.length - 1]!;
    for (let i = executions.length - 1; i >= 0; i -= 1) {
      if (ACTIVE_DOMAIN_STATUSES.has(executions[i]!.domainStatus)) {
        primaryExecution = executions[i]!;
        break;
      }
    }

    let latestUpdatedAt = executions[0].updatedAt;
    let totalVisitCount = 0;
    let totalWakeCount = 0;
    for (const exec of executions) {
      if (exec.updatedAt > latestUpdatedAt) latestUpdatedAt = exec.updatedAt;
      totalVisitCount += exec.visitCount;
      totalWakeCount += exec.wakeCount;
    }

    streams.push({
      targetKey,
      workflowName: primaryExecution.workflowName,
      displayLabel: primaryExecution.displayLabel,
      executions,
      primaryExecution,
      latestUpdatedAt,
      totalVisitCount,
      totalWakeCount,
    });
  }

  streams.sort((a, b) => b.latestUpdatedAt.localeCompare(a.latestUpdatedAt));
  return streams;
}

export interface StitchedTargetStep {
  readonly runId: string;
  readonly workflowVersion: string;
  readonly visitIndex: number;
  readonly stepNumber: number;
  readonly visit: VisitRecord;
}

export interface StitchedTargetRun {
  /** Stable identifier independent of runNumber shifts as older traces load. */
  readonly groupKey: string;
  readonly runNumber: number;
  readonly executionRunId: string;
  readonly workflowVersion: string;
  readonly steps: readonly StitchedTargetStep[];
  readonly startedAt: string;
  readonly completedAt: string | null;
  readonly totalDurationMs: number;
  readonly outcomeLabel: string;
  readonly badgeVariant: RunBadgeVariant;
  readonly hasWake: boolean;
  readonly isQuiet: boolean;
}

/**
 * Stitches one or more chronological traces belonging to the same target stream
 * into a single continuous `Run #1 … Run #N` timeline. Each run & step retains its
 * owning `executionRunId`, `workflowVersion`, and `visitIndex` so historical replay
 * renders the exact pinned graph and step payloads for that execution.
 */
export function stitchTargetTracesIntoRuns(
  tracesOldestFirst: readonly RunTraceProjection[],
): StitchedTargetRun[] {
  const stitched: StitchedTargetRun[] = [];
  let nextRunNumber = 1;

  for (const trace of tracesOldestFirst) {
    const passes = groupVisitsIntoCycles(
      trace.visits,
      trace.pinnedBundle.root.initial,
      trace.domainStatus,
    );
    for (const pass of passes) {
      const runNumber = nextRunNumber++;
      const firstVisitKey = pass.steps[0]?.visit.visitKey ?? String(pass.cycleNumber);
      stitched.push({
        groupKey: `${trace.runId}::${firstVisitKey}`,
        runNumber,
        executionRunId: trace.runId,
        workflowVersion: trace.workflowVersion,
        steps: pass.steps.map((s) => ({
          runId: trace.runId,
          workflowVersion: trace.workflowVersion,
          visitIndex: s.visitIndex,
          stepNumber: s.stepNumber,
          visit: s.visit,
        })),
        startedAt: pass.startedAt,
        completedAt: pass.completedAt,
        totalDurationMs: pass.totalDurationMs,
        outcomeLabel: pass.outcomeLabel,
        badgeVariant: pass.badgeVariant,
        hasWake: pass.hasWake,
        isQuiet: pass.isQuiet,
      });
    }
  }

  return stitched;
}

/**
 * Extracts prefill inputs for editing an active run in place.
 * Preserves `trace.inputs` and, when the target workflow schema declares `lastReviewedHeadSha`
 * (and optional `lastDiscussionFingerprint`), advances them as an atomic committed pair ONLY from:
 * - a completed `wake_reviewer` visit (`outcome === "done"`), or
 * - a completed `poll_pr` visit whose `outcome === "unchanged"`.
 * Accepts `targetInputSchema` so upgrading a live v1.0.0 watcher into v1.3.0 carries over
 * both cursor fields into the replacement form.
 */
export function extractLatestCursorInputs(
  trace: RunTraceProjection,
  targetInputSchema?: JsonSchemaObject,
): JsonObject {
  const next: JsonObject = { ...trace.inputs };
  const schemaProps = getSchemaProperties(
    targetInputSchema ?? trace.pinnedBundle.root.inputs.schema,
  );
  if (!schemaProps || !("lastReviewedHeadSha" in schemaProps)) {
    return next;
  }
  const hasDiscussionFpInput = "lastDiscussionFingerprint" in schemaProps;
  const pair = extractCommittedCursorPair(trace.visits, hasDiscussionFpInput);
  if (!pair) return next;

  next.lastReviewedHeadSha = pair.headSha;
  if (hasDiscussionFpInput && pair.discussionFingerprint) {
    next.lastDiscussionFingerprint = pair.discussionFingerprint;
  }
  return next;
}

export { bumpPatchVersion, bumpPatchVersion as bumpSemverPatch } from "../definition/version.js";
