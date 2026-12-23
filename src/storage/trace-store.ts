import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parsePullRequestUrl } from "../actions/github-pr.js";
import { hasForbiddenProtoKey, isJsonObject, isPlainObject } from "../definition/schema.js";
import type {
  CheckpointOption,
  CheckpointOptionStyle,
  JsonObject,
  JsonSchemaObject,
  JsonValue,
  PinnedDefinitionBundle,
  StateDefinition,
} from "../definition/types.js";
import type { ScheduleState } from "../scheduling/schedule.js";
import { atomicWriteFile, getDefaultCopilotHome } from "./catalog.js";
import { PortfolioStore } from "./portfolio-store.js";

export type DomainRunStatus =
  | "running"
  | "paused"
  | "succeeded"
  | "blocked"
  | "failed"
  | "cancelled"
  | "halted";

export interface WakeReceipt {
  readonly eventId: string;
  readonly messageId: string | null;
  readonly sentAt: string;
  readonly promptPreview: string;
  readonly deduplicated: boolean;
}

export interface VisitRecord {
  readonly visitKey: string;
  readonly seq: number;
  readonly attempt: number;
  readonly submachinePath: string;
  readonly stateId: string;
  readonly stateType: StateDefinition["type"];
  readonly visitOrdinal: number;
  readonly startedAt: string;
  readonly completedAt?: string;
  readonly durationMs?: number;
  readonly input: JsonValue;
  readonly outcome?: string;
  readonly output?: JsonValue;
  readonly nextStateId?: string;
  readonly replayed: boolean;
  readonly wakeReceipt?: WakeReceipt;
  readonly effectiveInstructions?: string;
  readonly metadata?: JsonObject;
  readonly error?: string;
}

export type PendingGateKind = "checkpoint" | "session_task";

interface PendingGateBase {
  readonly visitKey: string;
  readonly stateId: string;
  readonly submachinePath: string;
  readonly stageToken: string;
  readonly enteredAt: string;
  readonly currentInput?: JsonValue;
  readonly effectiveInstructions?: string;
  readonly wakeReceipt?: WakeReceipt;
  readonly allowedOutcomes: readonly [string, ...string[]];
  readonly outputSchema?: JsonSchemaObject;
}

export interface CheckpointPendingGateInfo extends PendingGateBase {
  readonly kind: "checkpoint";
  readonly prompt?: string;
  readonly humanOnly?: boolean;
  readonly options?: Readonly<Record<string, CheckpointOption>>;
}

export interface SessionTaskPendingGateInfo extends PendingGateBase {
  readonly kind: "session_task";
}

export type PendingGateInfo = CheckpointPendingGateInfo | SessionTaskPendingGateInfo;

export interface GateResolution {
  readonly outcome: string;
  readonly output: JsonValue;
  readonly normalized?: boolean;
  readonly note?: string;
  readonly metadata?: JsonObject;
  readonly completedAt: string;
  readonly completedBy: "agent" | "user";
}

export interface OutboxEntry {
  readonly eventId: string;
  readonly visitKey: string;
  readonly status: "pending" | "admitted";
  readonly prompt: string;
  readonly promptPreview: string;
  readonly messageId: string | null;
  readonly sentAt: string;
}

export interface ActiveWaitInfo {
  readonly stateId: string;
  readonly targetAt: string;
  readonly remainingSeconds: number;
  readonly mode: "interval" | "cron";
  readonly expression: string;
}

export interface ReviewLedgerPassRecord {
  readonly visitKey: string;
  readonly reviewPass: number;
  readonly remediationPass: number;
  readonly outcome: string;
}

export interface ReviewLedgerEntry {
  readonly epoch: number;
  readonly passes: readonly ReviewLedgerPassRecord[];
}

export interface RunTraceProjection {
  readonly schemaVersion: 1;
  readonly runId: string;
  readonly sessionId: string;
  readonly workflowName: string;
  readonly workflowVersion: string;
  readonly bundleDigest: string;
  readonly pinnedBundle: PinnedDefinitionBundle;
  readonly inputs: JsonObject;
  readonly createdAt: string;
  updatedAt: string;
  completedAt?: string;
  sdkStatus: string;
  domainStatus: DomainRunStatus;
  currentStateId: string | null;
  activeWait: ActiveWaitInfo | null;
  scheduleState: ScheduleState;
  finalOutput?: JsonValue;
  error?: string;
  superseded?: boolean;
  replacedAt?: string;
  supersededByRunId?: string;
  stageInstructionOverrides?: Record<string, string>;
  pendingGate?: PendingGateInfo | null;
  gateResolutions?: Record<string, GateResolution>;
  reviewLedger?: Record<string, ReviewLedgerEntry>;
  visits: VisitRecord[];
  outbox: OutboxEntry[];
}

export interface RunSummaryItem {
  readonly runId: string;
  readonly displayLabel?: string;
  readonly targetKey?: string;
  readonly sessionId: string;
  readonly workflowName: string;
  readonly workflowVersion: string;
  readonly bundleDigest: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt?: string;
  readonly sdkStatus: string;
  readonly domainStatus: DomainRunStatus;
  readonly currentStateId: string | null;
  readonly visitCount: number;
  readonly wakeCount: number;
  readonly scheduleState: ScheduleState;
  readonly activeWait: ActiveWaitInfo | null;
  readonly pendingGate?: PendingGateInfo | null;
  readonly superseded?: boolean;
}

const MAX_PR_LABEL_LEN = 64;

function formatPrUrlLabel(rawUrl: string): string | null {
  const parsed = parsePullRequestUrl(rawUrl);
  if (!parsed.ok) return null;
  const { host, owner, repo, prNumber } = parsed.target;
  const prefix = host === "github.com" ? `${owner}/${repo}` : `${host}:${owner}/${repo}`;
  const suffix = ` #${prNumber}`;
  if (prefix.length + suffix.length <= MAX_PR_LABEL_LEN) {
    return `${prefix}${suffix}`;
  }
  const maxPrefixLen = Math.max(1, MAX_PR_LABEL_LEN - suffix.length - 1);
  return `${prefix.slice(0, maxPrefixLen)}…${suffix}`;
}

function extractEnclosingRootStateId(submachinePath: string): string | null {
  if (!submachinePath || submachinePath === "root") return null;
  const parts = submachinePath.split("/");
  const firstNested = parts[1];
  if (!firstNested) return null;
  const colonIdx = firstNested.indexOf(":");
  const stateId = colonIdx >= 0 ? firstNested.slice(0, colonIdx) : firstNested;
  return stateId || null;
}

/**
 * Derive a lossless, untruncated grouping key for a run's target.
 * Grouping is strictly scoped to canonical PR targets so non-PR workflows
 * never merge distinct endpoints or unrelated runs.
 */
export function deriveRunTargetKey(
  workflowName: string,
  runId: string,
  inputs?: JsonObject | null,
): string {
  if (inputs && typeof inputs === "object" && !Array.isArray(inputs)) {
    const prUrl = inputs["prUrl"];
    if (typeof prUrl === "string") {
      const parsed = parsePullRequestUrl(prUrl);
      if (parsed.ok) {
        const { host, owner, repo, prNumber } = parsed.target;
        return `${workflowName}::pr::${host.toLowerCase()}/${owner.toLowerCase()}/${repo.toLowerCase()}#${prNumber}`;
      }
    }
  }
  return `${workflowName}::run::${runId}`;
}

/**
 * Derive a concise, human-readable identity for a run from its inputs so
 * two concurrent watches (e.g. different PRs) are immediately distinguishable.
 */
export function deriveRunDisplayLabel(runId: string, inputs?: JsonObject | null): string {
  if (inputs && typeof inputs === "object" && !Array.isArray(inputs)) {
    const portfolioName = inputs["portfolioName"];
    const targets = inputs["targets"];
    if (Array.isArray(targets)) {
      const countLabel = `${targets.length} PR${targets.length === 1 ? "" : "s"}`;
      if (typeof portfolioName === "string" && portfolioName.trim().length > 0) {
        const trimmed = portfolioName.trim();
        const combined = `${trimmed} (${countLabel})`;
        return combined.length > 48 ? `${combined.slice(0, 47)}…` : combined;
      }
      return `PR Portfolio (${countLabel})`;
    }
    const prUrl = inputs["prUrl"];
    if (typeof prUrl === "string") {
      const label = formatPrUrlLabel(prUrl);
      if (label) return label;
    }
    for (const [key, val] of Object.entries(inputs)) {
      if (typeof val !== "string") continue;
      const trimmed = val.trim();
      if (!trimmed) continue;
      // Skip opaque git SHAs when looking for a readable primary label
      if (/^[0-9a-f]{7,40}$/i.test(trimmed) && /sha|head|commit/i.test(key)) {
        continue;
      }
      const prLabel = formatPrUrlLabel(trimmed);
      if (prLabel) return prLabel;
      return trimmed.length > 48 ? `${trimmed.slice(0, 47)}…` : trimmed;
    }
  }
  return runId.slice(0, 8);
}

export function resolveSessionTraceDir(sessionId: string, workspacePath?: string): string {
  const safeSession = sessionId.replace(/[^A-Za-z0-9._-]/g, "_");
  if (workspacePath && workspacePath.trim().length > 0) {
    return join(workspacePath, "files", "loadmaster", "runs");
  }
  return join(getDefaultCopilotHome(), "extensions", "loadmaster", "artifacts", "sessions", safeSession, "runs");
}

const VALID_DOMAIN_STATUSES = new Set<string>([
  "running",
  "paused",
  "succeeded",
  "blocked",
  "failed",
  "cancelled",
  "halted",
]);

const VALID_SCHEDULE_KINDS = new Set<string>(["absent", "armed", "stopped"]);

function isRunTraceProjection(value: unknown): value is RunTraceProjection {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  if (r.schemaVersion !== 1) return false;
  if (typeof r.runId !== "string" || typeof r.sessionId !== "string") return false;
  if (typeof r.workflowName !== "string" || typeof r.workflowVersion !== "string") return false;
  if (typeof r.bundleDigest !== "string") return false;
  if (typeof r.createdAt !== "string" || typeof r.updatedAt !== "string") return false;
  if (typeof r.sdkStatus !== "string") return false;
  if (typeof r.domainStatus !== "string" || !VALID_DOMAIN_STATUSES.has(r.domainStatus)) return false;
  if (!r.pinnedBundle || typeof r.pinnedBundle !== "object" || Array.isArray(r.pinnedBundle)) {
    return false;
  }
  const pb = r.pinnedBundle as Record<string, unknown>;
  if (
    typeof pb.rootName !== "string" ||
    typeof pb.bundleDigest !== "string" ||
    !pb.root ||
    typeof pb.root !== "object" ||
    Array.isArray(pb.root)
  ) {
    return false;
  }
  if (!isJsonObject(r.inputs)) return false;
  if (!Array.isArray(r.visits) || !Array.isArray(r.outbox)) return false;
  if (r.superseded !== undefined && typeof r.superseded !== "boolean") return false;
  if (r.replacedAt !== undefined && typeof r.replacedAt !== "string") return false;
  if (r.supersededByRunId !== undefined && typeof r.supersededByRunId !== "string") return false;
  if (r.stageInstructionOverrides !== undefined) {
    if (!isPlainObject(r.stageInstructionOverrides) || hasForbiddenProtoKey(r.stageInstructionOverrides)) {
      return false;
    }
    for (const v of Object.values(r.stageInstructionOverrides)) {
      if (typeof v !== "string") return false;
    }
  }
  if (r.pendingGate !== undefined && r.pendingGate !== null) {
    if (!isPendingGateInfo(r.pendingGate)) return false;
  }
  if (r.gateResolutions !== undefined) {
    if (!isPlainObject(r.gateResolutions) || hasForbiddenProtoKey(r.gateResolutions)) {
      return false;
    }
    for (const v of Object.values(r.gateResolutions)) {
      if (!isGateResolution(v)) return false;
    }
  }
  if (!r.scheduleState || typeof r.scheduleState !== "object" || Array.isArray(r.scheduleState)) {
    return false;
  }
  const schedKind = (r.scheduleState as Record<string, unknown>).kind;
  if (typeof schedKind !== "string" || !VALID_SCHEDULE_KINDS.has(schedKind)) return false;
  return true;
}

const VALID_CHECKPOINT_STYLES = new Set<CheckpointOptionStyle>(["primary", "secondary", "danger"]);

function isCheckpointOption(value: unknown): value is CheckpointOption {
  if (!isPlainObject(value) || hasForbiddenProtoKey(value)) return false;
  if (typeof value.label !== "string" || value.label.trim().length === 0) return false;
  if (value.description !== undefined && typeof value.description !== "string") return false;
  if (
    value.style !== undefined &&
    (typeof value.style !== "string" || !VALID_CHECKPOINT_STYLES.has(value.style as CheckpointOptionStyle))
  ) {
    return false;
  }
  return true;
}

function isWakeReceipt(value: unknown): value is WakeReceipt {
  if (!isPlainObject(value) || hasForbiddenProtoKey(value)) return false;
  return (
    typeof value.eventId === "string" &&
    (value.messageId === null || typeof value.messageId === "string") &&
    typeof value.sentAt === "string" &&
    typeof value.promptPreview === "string" &&
    typeof value.deduplicated === "boolean"
  );
}

function isPendingGateInfo(value: unknown): value is PendingGateInfo {
  if (!isPlainObject(value) || hasForbiddenProtoKey(value)) return false;
  const g = value;
  if (g.kind !== "checkpoint" && g.kind !== "session_task") return false;
  if (
    typeof g.visitKey !== "string" ||
    typeof g.stateId !== "string" ||
    typeof g.submachinePath !== "string" ||
    typeof g.stageToken !== "string" ||
    typeof g.enteredAt !== "string"
  ) {
    return false;
  }
  if (g.effectiveInstructions !== undefined && typeof g.effectiveInstructions !== "string") return false;
  if (g.wakeReceipt !== undefined && !isWakeReceipt(g.wakeReceipt)) return false;
  if (
    !Array.isArray(g.allowedOutcomes) ||
    g.allowedOutcomes.length === 0 ||
    !g.allowedOutcomes.every((x) => typeof x === "string" && x.length > 0)
  ) {
    return false;
  }
  if (g.outputSchema !== undefined && !isJsonObject(g.outputSchema)) return false;
  if (g.kind === "checkpoint") {
    if (g.prompt !== undefined && typeof g.prompt !== "string") return false;
    if (g.humanOnly !== undefined && typeof g.humanOnly !== "boolean") return false;
    if (g.options !== undefined) {
      if (!isPlainObject(g.options) || hasForbiddenProtoKey(g.options)) return false;
      for (const opt of Object.values(g.options)) {
        if (!isCheckpointOption(opt)) return false;
      }
    }
  }
  return true;
}

function isGateResolution(value: unknown): value is GateResolution {
  if (!isPlainObject(value) || hasForbiddenProtoKey(value)) return false;
  const gr = value;
  if (typeof gr.outcome !== "string" || typeof gr.completedAt !== "string") return false;
  if (gr.completedBy !== "agent" && gr.completedBy !== "user") return false;
  if (gr.note !== undefined && typeof gr.note !== "string") return false;
  if (gr.normalized !== undefined && typeof gr.normalized !== "boolean") return false;
  if (gr.metadata !== undefined && (!isPlainObject(gr.metadata) || hasForbiddenProtoKey(gr.metadata))) {
    return false;
  }
  return Object.hasOwn(gr, "output");
}

export class TraceStore {
  private readonly dir: string;
  readonly portfolioStore: PortfolioStore;
  private readonly listeners = new Set<(runId: string, trace: RunTraceProjection) => void>();

  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(this.dir, { recursive: true });
    this.portfolioStore = new PortfolioStore(this.dir);
  }

  getDirectory(): string {
    return this.dir;
  }

  subscribe(listener: (runId: string, trace: RunTraceProjection) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(trace: RunTraceProjection): void {
    for (const listener of this.listeners) {
      try {
        listener(trace.runId, trace);
      } catch {
        // Isolate observer errors from execution durability.
      }
    }
  }

  private filePath(runId: string): string {
    const safe = runId.replace(/[^A-Za-z0-9._-]/g, "_");
    return join(this.dir, `${safe}.json`);
  }

  load(runId: string): RunTraceProjection | null {
    const p = this.filePath(runId);
    if (!existsSync(p)) return null;
    try {
      const raw = readFileSync(p, "utf8");
      const parsed: unknown = JSON.parse(raw);
      return isRunTraceProjection(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  save(trace: RunTraceProjection): void {
    trace.updatedAt = new Date().toISOString();
    atomicWriteFile(this.filePath(trace.runId), JSON.stringify(trace, null, 2));
    this.emit(trace);
  }

  initRun(params: {
    runId: string;
    sessionId: string;
    bundle: PinnedDefinitionBundle;
    inputs: JsonObject;
    stageInstructionOverrides?: Record<string, string>;
  }): RunTraceProjection {
    const existing = this.load(params.runId);
    if (existing) return existing;

    const now = new Date().toISOString();
    const cleanedOverrides =
      params.stageInstructionOverrides && Object.keys(params.stageInstructionOverrides).length > 0
        ? { ...params.stageInstructionOverrides }
        : undefined;
    const trace: RunTraceProjection = {
      schemaVersion: 1,
      runId: params.runId,
      sessionId: params.sessionId,
      workflowName: params.bundle.rootName,
      workflowVersion: params.bundle.rootVersion,
      bundleDigest: params.bundle.bundleDigest,
      pinnedBundle: params.bundle,
      inputs: params.inputs,
      createdAt: now,
      updatedAt: now,
      sdkStatus: "running",
      domainStatus: "running",
      currentStateId: params.bundle.root.initial,
      activeWait: null,
      scheduleState: { kind: "absent" },
      ...(cleanedOverrides ? { stageInstructionOverrides: cleanedOverrides } : {}),
      pendingGate: null,
      visits: [],
      outbox: [],
    };
    this.save(trace);
    return trace;
  }

  /**
   * Idempotently upsert a visit record keyed by `visitKey` so SDK replays
   * never produce duplicate historical visits.
   */
  upsertVisit(runId: string, visit: Omit<VisitRecord, "seq">): VisitRecord | null {
    const trace = this.load(runId);
    if (!trace) return null;

    const rootStateId =
      visit.submachinePath === "root"
        ? (visit.nextStateId ?? visit.stateId)
        : (extractEnclosingRootStateId(visit.submachinePath) ?? visit.stateId);

    const existingIdx = trace.visits.findIndex((v) => v.visitKey === visit.visitKey);
    if (existingIdx >= 0) {
      const prev = trace.visits[existingIdx]!;
      const merged: VisitRecord = {
        ...prev,
        ...visit,
        seq: prev.seq,
      };
      trace.visits[existingIdx] = merged;
      trace.currentStateId = rootStateId;
      this.save(trace);
      return merged;
    }

    const record: VisitRecord = {
      ...visit,
      seq: trace.visits.length + 1,
    };
    trace.visits.push(record);
    trace.currentStateId = rootStateId;
    this.save(trace);
    return record;
  }

  /**
   * Atomically mark a paused gate visit complete, clear matching `pendingGate`,
   * set status back to running, and persist in a single `save`.
   */
  completeGateVisit(runId: string, visit: Omit<VisitRecord, "seq">): VisitRecord | null {
    const trace = this.load(runId);
    if (!trace) return null;

    trace.domainStatus = "running";
    trace.sdkStatus = "running";
    if (trace.pendingGate?.visitKey === visit.visitKey) {
      trace.pendingGate = null;
    }

    const rootStateId =
      visit.submachinePath === "root"
        ? (visit.nextStateId ?? visit.stateId)
        : (extractEnclosingRootStateId(visit.submachinePath) ?? visit.stateId);

    const existingIdx = trace.visits.findIndex((v) => v.visitKey === visit.visitKey);
    if (existingIdx >= 0) {
      const prev = trace.visits[existingIdx]!;
      const merged: VisitRecord = {
        ...prev,
        ...visit,
        seq: prev.seq,
      };
      trace.visits[existingIdx] = merged;
      trace.currentStateId = rootStateId;
      this.save(trace);
      return merged;
    }

    const record: VisitRecord = {
      ...visit,
      seq: trace.visits.length + 1,
    };
    trace.visits.push(record);
    trace.currentStateId = rootStateId;
    this.save(trace);
    return record;
  }

  findOutbox(runId: string, eventId: string): OutboxEntry | null {
    const trace = this.load(runId);
    if (!trace) return null;
    return trace.outbox.find((e) => e.eventId === eventId) ?? null;
  }

  upsertOutbox(runId: string, entry: OutboxEntry): void {
    const trace = this.load(runId);
    if (!trace) return;
    const idx = trace.outbox.findIndex((e) => e.eventId === entry.eventId);
    if (idx >= 0) {
      trace.outbox[idx] = entry;
    } else {
      trace.outbox.push(entry);
    }
    this.save(trace);
  }

  markScheduleStopped(runId: string, reason: string): RunTraceProjection | null {
    const trace = this.load(runId);
    if (!trace) return null;
    trace.scheduleState = {
      kind: "stopped",
      stoppedAt: new Date().toISOString(),
      reason,
    };
    trace.activeWait = null;
    this.save(trace);
    return trace;
  }

  isScheduleStopped(runId: string): boolean {
    const trace = this.load(runId);
    return trace?.scheduleState.kind === "stopped";
  }

  /**
   * Compute engine-owned review & remediation pass counts for a `(phase, batchKey)`
   * scope from durable trace state. Replay of the same `visitKey` returns the exact
   * recorded counts so retries/replays never double-increment.
   */
  resolveReviewPassCounts(
    runId: string,
    ledgerKey: string,
    visitKey: string,
    resetEpoch = false,
  ): { readonly epoch: number; readonly reviewPass: number; readonly remediationPass: number } {
    const trace = this.load(runId);
    const existing = trace?.reviewLedger?.[ledgerKey];
    if (existing) {
      const prior = existing.passes.find((p) => p.visitKey === visitKey);
      if (prior) {
        return {
          epoch: existing.epoch,
          reviewPass: prior.reviewPass,
          remediationPass: prior.remediationPass,
        };
      }
      if (resetEpoch) {
        const lastOutcome = existing.passes[existing.passes.length - 1]?.outcome;
        if (lastOutcome === "exhausted") {
          return {
            epoch: existing.epoch + 1,
            reviewPass: 1,
            remediationPass: 0,
          };
        }
      }
      const reviewPass = existing.passes.length + 1;
      const remediationPass = existing.passes.filter((p) => p.outcome === "remediate").length;
      return {
        epoch: existing.epoch,
        reviewPass,
        remediationPass,
      };
    }
    return { epoch: 1, reviewPass: 1, remediationPass: 0 };
  }

  /**
   * Persist an evaluated review pass outcome into the engine-owned `reviewLedger`.
   * Idempotent by `visitKey`.
   */
  recordReviewPassOutcome(
    runId: string,
    ledgerKey: string,
    record: ReviewLedgerPassRecord & { readonly epoch: number; readonly resetEpoch?: boolean },
  ): void {
    const trace = this.load(runId);
    if (!trace) return;
    const ledger = trace.reviewLedger ? { ...trace.reviewLedger } : {};
    const existing = ledger[ledgerKey];
    if (existing && existing.passes.some((p) => p.visitKey === record.visitKey)) {
      return;
    }
    const basePasses =
      !existing || record.resetEpoch || existing.epoch !== record.epoch ? [] : existing.passes;
    ledger[ledgerKey] = {
      epoch: record.epoch,
      passes: [
        ...basePasses,
        {
          visitKey: record.visitKey,
          reviewPass: record.reviewPass,
          remediationPass: record.remediationPass,
          outcome: record.outcome,
        },
      ],
    };
    trace.reviewLedger = ledger;
    this.save(trace);
  }

  updateWaitCountdown(runId: string, wait: ActiveWaitInfo | null, scheduleState?: ScheduleState): void {
    const trace = this.load(runId);
    if (!trace) return;
    trace.activeWait = wait;
    if (scheduleState && trace.scheduleState.kind !== "stopped") {
      trace.scheduleState = scheduleState;
    }
    try {
      this.save(trace);
    } catch {
      // Ephemeral UI countdown ticks are best-effort and must never crash a live workflow.
    }
  }

  listSummaries(): RunSummaryItem[] {
    if (!existsSync(this.dir)) return [];
    const files = readdirSync(this.dir).filter(
      (f) => f.endsWith(".json") && !f.endsWith(".portfolio.json"),
    );
    const items: RunSummaryItem[] = [];
    for (const file of files) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(join(this.dir, file), "utf8"));
        if (!isRunTraceProjection(parsed)) continue;
        const trace = parsed;
        items.push({
          runId: trace.runId,
          displayLabel: deriveRunDisplayLabel(trace.runId, trace.inputs),
          targetKey: deriveRunTargetKey(trace.workflowName, trace.runId, trace.inputs),
          sessionId: trace.sessionId,
          workflowName: trace.workflowName,
          workflowVersion: trace.workflowVersion,
          bundleDigest: trace.bundleDigest,
          createdAt: trace.createdAt,
          updatedAt: trace.updatedAt,
          completedAt: trace.completedAt,
          sdkStatus: trace.sdkStatus,
          domainStatus: trace.domainStatus,
          currentStateId: trace.currentStateId,
          visitCount: trace.visits.length,
          wakeCount: trace.outbox.filter((e) => e.status === "admitted").length,
          scheduleState: trace.scheduleState,
          activeWait: trace.activeWait,
          ...(trace.pendingGate ? { pendingGate: trace.pendingGate } : {}),
          ...(trace.superseded ? { superseded: true } : {}),
        });
      } catch {
        // Ignore corrupt temporary/partial files
      }
    }
    items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return items;
  }
}
