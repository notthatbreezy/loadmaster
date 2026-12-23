import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parsePullRequestUrl } from "../actions/github-pr.js";
import { hasForbiddenProtoKey, isPlainObject } from "../definition/schema.js";
import { atomicWriteFile } from "./catalog.js";

export type PortfolioTargetStatus = "active" | "retired" | "removed";
export type PortfolioRetiredReason = "merged" | "closed";

export type CiState = "passing" | "failing" | "pending" | "none" | "unknown";
export type ConflictState = "clean" | "conflicting" | "unknown";
export type ReadinessState = "ready" | "not_ready" | "unknown";

export type PortfolioSignalEventType =
  | "head_updated"
  | "discussion_updated"
  | "merged"
  | "closed"
  | "ci_changed"
  | "conflict_changed"
  | "readiness_changed";

export interface PortfolioSignalsConfig {
  readonly ci: boolean;
  readonly conflicts: boolean;
  readonly readiness: boolean;
}

export interface PortfolioTargetCursor {
  readonly headSha: string;
  readonly discussionFingerprint: string;
  readonly ciState?: CiState;
  readonly ciFingerprint?: string;
  readonly conflictState?: ConflictState;
  readonly readinessState?: ReadinessState;
}

export interface PortfolioTargetSeedCursor {
  readonly headSha?: string;
  readonly discussionFingerprint?: string;
}

export interface PortfolioTargetInput {
  readonly prUrl: string;
  readonly ownerSessionId: string;
  readonly routingKey?: string;
  readonly pollMinutes?: number;
  readonly seedCursor?: PortfolioTargetSeedCursor;
}

export interface ValidatedPortfolioTargetInput {
  readonly canonicalUrl: string;
  readonly host: string;
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly ownerSessionId: string;
  readonly routingKey?: string;
  readonly pollMinutes: number;
  readonly seedCursor: PortfolioTargetCursor;
}

export interface PortfolioTargetRecord {
  readonly canonicalUrl: string;
  readonly host: string;
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  status: PortfolioTargetStatus;
  ownerSessionId: string;
  routingKey?: string;
  pollMinutes: number;
  nextDueAt: string;
  lastPollAt?: string;
  lastSuccessAt?: string;
  lastError?: string | null;
  consecutiveErrors: number;
  cursor: PortfolioTargetCursor;
  retiredReason?: PortfolioRetiredReason;
  retiredAt?: string;
  removedAt?: string;
  readonly createdAt: string;
  updatedAt: string;
  eventCount: number;
  lastEventId?: string;
  lastEventAt?: string;
}

export interface PortfolioState {
  readonly schemaVersion: 1;
  readonly runId: string;
  revision: number;
  portfolioName?: string;
  defaultPollMinutes: number;
  signals: PortfolioSignalsConfig;
  stopWhenEmpty: boolean;
  readonly createdAt: string;
  updatedAt: string;
  targets: Record<string, PortfolioTargetRecord>;
}

export interface PortfolioPollCommitItem {
  readonly canonicalUrl: string;
  readonly polledAtIso: string;
  readonly ok: boolean;
  readonly error?: string;
  readonly newCursor?: PortfolioTargetCursor;
  readonly retiredReason?: PortfolioRetiredReason;
  readonly eventId?: string;
}

export interface PortfolioInitParams {
  readonly portfolioName?: string;
  readonly targets: readonly unknown[];
  readonly defaultPollMinutes: number;
  readonly signals: PortfolioSignalsConfig;
  readonly stopWhenEmpty: boolean;
  readonly allowedHosts?: readonly string[];
}

export const MIN_POLL_MINUTES = 0.25;
export const MAX_POLL_MINUTES = 1440;
const MAX_IDENTIFIER_LEN = 128;
const SAFE_ROUTING_ID_RE = /^[\x21-\x7E ]{1,128}$/;
const HEAD_SHA_RE = /^[0-9a-f]{7,64}$/i;
const VALID_CI_STATES = new Set<string>(["passing", "failing", "pending", "none", "unknown"]);
const VALID_CONFLICT_STATES = new Set<string>(["clean", "conflicting", "unknown"]);
const VALID_READINESS_STATES = new Set<string>(["ready", "not_ready", "unknown"]);
const VALID_TARGET_STATUSES = new Set<string>(["active", "retired", "removed"]);

export function validatePollMinutes(
  raw: unknown,
  fieldPath: string,
): { ok: true; value: number } | { ok: false; error: string } {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return { ok: false, error: `${fieldPath} must be a finite number.` };
  }
  if (raw < MIN_POLL_MINUTES || raw > MAX_POLL_MINUTES) {
    return {
      ok: false,
      error: `${fieldPath} must be between ${MIN_POLL_MINUTES} and ${MAX_POLL_MINUTES} minutes, got ${raw}.`,
    };
  }
  return { ok: true, value: raw };
}

export function validateOwnerSessionId(
  raw: unknown,
  fieldPath = "ownerSessionId",
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== "string") {
    return { ok: false, error: `${fieldPath} must be a non-empty string.` };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_IDENTIFIER_LEN || !SAFE_ROUTING_ID_RE.test(trimmed)) {
    return {
      ok: false,
      error: `${fieldPath} must be 1..${MAX_IDENTIFIER_LEN} printable ASCII characters without newlines or control characters.`,
    };
  }
  return { ok: true, value: trimmed };
}

export function validateOptionalRoutingKey(
  raw: unknown,
  fieldPath = "routingKey",
): { ok: true; value: string | undefined } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, value: undefined };
  }
  if (typeof raw !== "string") {
    return { ok: false, error: `${fieldPath} must be a string when provided.` };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: true, value: undefined };
  }
  if (trimmed.length > MAX_IDENTIFIER_LEN || !SAFE_ROUTING_ID_RE.test(trimmed)) {
    return {
      ok: false,
      error: `${fieldPath} must be 1..${MAX_IDENTIFIER_LEN} printable ASCII characters without newlines or control characters.`,
    };
  }
  return { ok: true, value: trimmed };
}

export function validateSeedCursor(
  raw: unknown,
  fieldPath = "seedCursor",
): { ok: true; value: PortfolioTargetCursor } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, value: { headSha: "", discussionFingerprint: "baseline" } };
  }
  if (!isPlainObject(raw) || hasForbiddenProtoKey(raw)) {
    return { ok: false, error: `${fieldPath} must be a plain JSON object.` };
  }
  let headSha = "";
  if (raw.headSha !== undefined && raw.headSha !== null) {
    if (typeof raw.headSha !== "string") {
      return { ok: false, error: `${fieldPath}.headSha must be a string.` };
    }
    const trimmed = raw.headSha.trim();
    if (trimmed !== "" && trimmed !== "baseline" && !HEAD_SHA_RE.test(trimmed)) {
      return {
        ok: false,
        error: `${fieldPath}.headSha must be empty, "baseline", or a 7..64 hex commit SHA.`,
      };
    }
    headSha = trimmed === "baseline" ? "" : trimmed;
  }

  let discussionFingerprint = "baseline";
  if (raw.discussionFingerprint !== undefined && raw.discussionFingerprint !== null) {
    if (typeof raw.discussionFingerprint !== "string") {
      return { ok: false, error: `${fieldPath}.discussionFingerprint must be a string.` };
    }
    const trimmed = raw.discussionFingerprint.trim();
    if (trimmed.length > 64 || (trimmed.length > 0 && !/^[A-Za-z0-9._-]+$/.test(trimmed))) {
      return {
        ok: false,
        error: `${fieldPath}.discussionFingerprint must be alphanumeric/._- (max 64 chars).`,
      };
    }
    discussionFingerprint = trimmed.length > 0 ? trimmed : "baseline";
  }

  return { ok: true, value: { headSha, discussionFingerprint } };
}

export function parsePortfolioTargetInput(
  raw: unknown,
  defaultPollMinutes: number,
  indexPath: string,
  allowedHosts?: readonly string[],
): { ok: true; value: ValidatedPortfolioTargetInput } | { ok: false; error: string } {
  if (!isPlainObject(raw) || hasForbiddenProtoKey(raw)) {
    return { ok: false, error: `${indexPath} must be a plain JSON object.` };
  }
  if (typeof raw.prUrl !== "string" || raw.prUrl.trim().length === 0) {
    return { ok: false, error: `${indexPath}.prUrl must be a non-empty HTTPS PR URL.` };
  }
  const parsedUrl = parsePullRequestUrl(raw.prUrl, allowedHosts);
  if (!parsedUrl.ok) {
    return { ok: false, error: `${indexPath}.prUrl: ${parsedUrl.error}` };
  }

  const ownerRes = validateOwnerSessionId(raw.ownerSessionId, `${indexPath}.ownerSessionId`);
  if (!ownerRes.ok) return ownerRes;

  const routingRes = validateOptionalRoutingKey(raw.routingKey, `${indexPath}.routingKey`);
  if (!routingRes.ok) return routingRes;

  let pollMinutes = defaultPollMinutes;
  if (raw.pollMinutes !== undefined && raw.pollMinutes !== null) {
    const pmRes = validatePollMinutes(raw.pollMinutes, `${indexPath}.pollMinutes`);
    if (!pmRes.ok) return pmRes;
    pollMinutes = pmRes.value;
  }

  const cursorRes = validateSeedCursor(raw.cursor, `${indexPath}.cursor`);
  if (!cursorRes.ok) return cursorRes;

  return {
    ok: true,
    value: {
      canonicalUrl: parsedUrl.target.canonicalUrl,
      host: parsedUrl.target.host,
      owner: parsedUrl.target.owner,
      repo: parsedUrl.target.repo,
      prNumber: parsedUrl.target.prNumber,
      ownerSessionId: ownerRes.value,
      ...(routingRes.value !== undefined ? { routingKey: routingRes.value } : {}),
      pollMinutes,
      seedCursor: cursorRes.value,
    },
  };
}

export function parsePortfolioTargetList(
  rawTargets: readonly unknown[],
  defaultPollMinutes: number,
  allowedHosts?: readonly string[],
): { ok: true; targets: ValidatedPortfolioTargetInput[] } | { ok: false; error: string } {
  if (!Array.isArray(rawTargets) || rawTargets.length === 0) {
    return { ok: false, error: "targets must be a non-empty array of PR target definitions." };
  }
  const seenCanonical = new Set<string>();
  const out: ValidatedPortfolioTargetInput[] = [];
  for (let i = 0; i < rawTargets.length; i += 1) {
    const parsed = parsePortfolioTargetInput(
      rawTargets[i],
      defaultPollMinutes,
      `targets[${i}]`,
      allowedHosts,
    );
    if (!parsed.ok) return parsed;
    const key = parsed.value.canonicalUrl.toLowerCase();
    if (seenCanonical.has(key)) {
      return {
        ok: false,
        error: `Duplicate PR target "${parsed.value.canonicalUrl}" in targets[${i}]. Canonical URLs must be unique.`,
      };
    }
    seenCanonical.add(key);
    out.push(parsed.value);
  }
  return { ok: true, targets: out };
}

function isPortfolioCursor(value: unknown): value is PortfolioTargetCursor {
  if (!isPlainObject(value) || hasForbiddenProtoKey(value)) return false;
  if (typeof value.headSha !== "string") return false;
  if (typeof value.discussionFingerprint !== "string") return false;
  if (value.ciState !== undefined && (typeof value.ciState !== "string" || !VALID_CI_STATES.has(value.ciState))) {
    return false;
  }
  if (value.ciFingerprint !== undefined && typeof value.ciFingerprint !== "string") return false;
  if (
    value.conflictState !== undefined &&
    (typeof value.conflictState !== "string" || !VALID_CONFLICT_STATES.has(value.conflictState))
  ) {
    return false;
  }
  if (
    value.readinessState !== undefined &&
    (typeof value.readinessState !== "string" || !VALID_READINESS_STATES.has(value.readinessState))
  ) {
    return false;
  }
  return true;
}

function isPortfolioTargetRecord(value: unknown): value is PortfolioTargetRecord {
  if (!isPlainObject(value) || hasForbiddenProtoKey(value)) return false;
  if (typeof value.canonicalUrl !== "string" || value.canonicalUrl.length === 0) return false;
  if (typeof value.host !== "string" || typeof value.owner !== "string" || typeof value.repo !== "string") {
    return false;
  }
  if (typeof value.prNumber !== "number" || !Number.isInteger(value.prNumber) || value.prNumber < 1) {
    return false;
  }
  if (typeof value.status !== "string" || !VALID_TARGET_STATUSES.has(value.status)) return false;
  if (typeof value.ownerSessionId !== "string" || value.ownerSessionId.length === 0) return false;
  if (value.routingKey !== undefined && typeof value.routingKey !== "string") return false;
  if (typeof value.pollMinutes !== "number" || !Number.isFinite(value.pollMinutes)) return false;
  if (typeof value.nextDueAt !== "string") return false;
  if (typeof value.consecutiveErrors !== "number" || !Number.isInteger(value.consecutiveErrors)) return false;
  if (!isPortfolioCursor(value.cursor)) return false;
  if (typeof value.createdAt !== "string" || typeof value.updatedAt !== "string") return false;
  if (typeof value.eventCount !== "number" || !Number.isInteger(value.eventCount)) return false;
  return true;
}

function isPortfolioState(value: unknown): value is PortfolioState {
  if (!isPlainObject(value) || hasForbiddenProtoKey(value)) return false;
  if (value.schemaVersion !== 1) return false;
  if (typeof value.runId !== "string" || value.runId.length === 0) return false;
  if (typeof value.revision !== "number" || !Number.isInteger(value.revision) || value.revision < 0) return false;
  if (typeof value.defaultPollMinutes !== "number" || !Number.isFinite(value.defaultPollMinutes)) return false;
  if (!isPlainObject(value.signals)) return false;
  if (
    typeof value.signals.ci !== "boolean" ||
    typeof value.signals.conflicts !== "boolean" ||
    typeof value.signals.readiness !== "boolean"
  ) {
    return false;
  }
  if (typeof value.stopWhenEmpty !== "boolean") return false;
  if (typeof value.createdAt !== "string" || typeof value.updatedAt !== "string") return false;
  if (!isPlainObject(value.targets) || hasForbiddenProtoKey(value.targets)) return false;
  for (const key of Object.keys(value.targets)) {
    if (!isPortfolioTargetRecord(value.targets[key])) return false;
  }
  return true;
}

export class PortfolioStore {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  private filePath(runId: string): string {
    const safeId = runId.replace(/[^A-Za-z0-9._-]/g, "_");
    return join(this.dir, `${safeId}.portfolio.json`);
  }

  load(runId: string): PortfolioState | null {
    const file = this.filePath(runId);
    if (!existsSync(file)) return null;
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (!isPortfolioState(parsed)) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  save(state: PortfolioState): void {
    mkdirSync(this.dir, { recursive: true });
    atomicWriteFile(this.filePath(state.runId), JSON.stringify(state, null, 2));
  }

  /**
   * Idempotently initialize portfolio state for a run on its first poll visit.
   * On replay or subsequent visits, returns the existing persisted state without
   * overwriting live membership or cursor updates.
   */
  ensureInitialized(
    runId: string,
    params: PortfolioInitParams,
    nowMs: number = Date.now(),
  ): { ok: true; state: PortfolioState; initialized: boolean } | { ok: false; error: string } {
    const existing = this.load(runId);
    if (existing) {
      return { ok: true, state: existing, initialized: false };
    }
    const pmRes = validatePollMinutes(params.defaultPollMinutes, "defaultPollMinutes");
    if (!pmRes.ok) return pmRes;

    const listRes = parsePortfolioTargetList(params.targets, pmRes.value, params.allowedHosts);
    if (!listRes.ok) return listRes;

    const nowIso = new Date(nowMs).toISOString();
    const targets: Record<string, PortfolioTargetRecord> = {};
    for (const item of listRes.targets) {
      targets[item.canonicalUrl] = {
        canonicalUrl: item.canonicalUrl,
        host: item.host,
        owner: item.owner,
        repo: item.repo,
        prNumber: item.prNumber,
        status: "active",
        ownerSessionId: item.ownerSessionId,
        ...(item.routingKey !== undefined ? { routingKey: item.routingKey } : {}),
        pollMinutes: item.pollMinutes,
        nextDueAt: nowIso,
        consecutiveErrors: 0,
        cursor: item.seedCursor,
        createdAt: nowIso,
        updatedAt: nowIso,
        eventCount: 0,
      };
    }

    const state: PortfolioState = {
      schemaVersion: 1,
      runId,
      revision: 1,
      ...(params.portfolioName ? { portfolioName: params.portfolioName } : {}),
      defaultPollMinutes: pmRes.value,
      signals: {
        ci: Boolean(params.signals.ci),
        conflicts: Boolean(params.signals.conflicts),
        readiness: Boolean(params.signals.readiness),
      },
      stopWhenEmpty: Boolean(params.stopWhenEmpty),
      createdAt: nowIso,
      updatedAt: nowIso,
      targets,
    };
    this.save(state);
    return { ok: true, state, initialized: true };
  }

  /**
   * Stale-write-safe poll commit: re-reads the latest persisted portfolio state
   * from disk right before saving, applies poll outcomes ONLY to targets that are
   * still active, and preserves concurrent owner/routingKey/pollMinutes edits.
   */
  commitPollResults(
    runId: string,
    items: readonly PortfolioPollCommitItem[],
    nowMs: number = Date.now(),
  ): PortfolioState {
    const latest = this.load(runId);
    if (!latest) {
      throw new Error(`Portfolio state for run "${runId}" was not found.`);
    }
    const nowIso = new Date(nowMs).toISOString();
    let changed = false;

    for (const item of items) {
      if (!Object.hasOwn(latest.targets, item.canonicalUrl)) {
        continue;
      }
      const target = latest.targets[item.canonicalUrl]!;
      // Do not resurrect a target that was removed or retired concurrently while the poll was in flight.
      if (target.status !== "active") {
        continue;
      }

      changed = true;
      target.lastPollAt = item.polledAtIso;
      target.updatedAt = nowIso;
      const nextDueMs = nowMs + Math.round(target.pollMinutes * 60_000);
      target.nextDueAt = new Date(nextDueMs).toISOString();

      if (!item.ok) {
        target.consecutiveErrors += 1;
        target.lastError = item.error ?? "Unknown poll error";
        continue;
      }

      target.lastSuccessAt = item.polledAtIso;
      target.lastError = null;
      target.consecutiveErrors = 0;

      if (item.newCursor) {
        target.cursor = item.newCursor;
      }
      if (item.eventId) {
        target.eventCount += 1;
        target.lastEventId = item.eventId;
        target.lastEventAt = item.polledAtIso;
      }
      if (item.retiredReason) {
        target.status = "retired";
        target.retiredReason = item.retiredReason;
        target.retiredAt = item.polledAtIso;
      }
    }

    if (changed) {
      latest.revision += 1;
      latest.updatedAt = nowIso;
      this.save(latest);
    }
    return latest;
  }

  addTargets(
    runId: string,
    rawTargets: readonly unknown[],
    nowMs: number = Date.now(),
    allowedHosts?: readonly string[],
  ): { ok: true; state: PortfolioState; added: PortfolioTargetRecord[] } | { ok: false; error: string } {
    const state = this.load(runId);
    if (!state) {
      return { ok: false, error: `No portfolio state found for run "${runId}".` };
    }
    const parsedList = parsePortfolioTargetList(rawTargets, state.defaultPollMinutes, allowedHosts);
    if (!parsedList.ok) return parsedList;

    const nowIso = new Date(nowMs).toISOString();
    const added: PortfolioTargetRecord[] = [];

    for (const item of parsedList.targets) {
      const existing = findTargetByCanonicalUrl(state, item.canonicalUrl);
      if (existing && existing.status === "active") {
        return {
          ok: false,
          error: `PR "${item.canonicalUrl}" is already active in portfolio run "${runId}". Use "reassign" or "set_interval" to update it.`,
        };
      }
    }

    for (const item of parsedList.targets) {
      const existing = findTargetByCanonicalUrl(state, item.canonicalUrl);
      if (existing) {
        // Re-activating a previously removed/retired target preserves prior eventCount and cursor unless a seedCursor was explicitly supplied.
        const hasExplicitSeed =
          item.seedCursor.headSha !== "" || item.seedCursor.discussionFingerprint !== "baseline";
        existing.status = "active";
        existing.ownerSessionId = item.ownerSessionId;
        existing.routingKey = item.routingKey;
        existing.pollMinutes = item.pollMinutes;
        existing.nextDueAt = nowIso;
        existing.retiredReason = undefined;
        existing.retiredAt = undefined;
        existing.removedAt = undefined;
        existing.lastError = null;
        existing.consecutiveErrors = 0;
        if (hasExplicitSeed) {
          existing.cursor = item.seedCursor;
        }
        existing.updatedAt = nowIso;
        added.push(existing);
      } else {
        const record: PortfolioTargetRecord = {
          canonicalUrl: item.canonicalUrl,
          host: item.host,
          owner: item.owner,
          repo: item.repo,
          prNumber: item.prNumber,
          status: "active",
          ownerSessionId: item.ownerSessionId,
          ...(item.routingKey !== undefined ? { routingKey: item.routingKey } : {}),
          pollMinutes: item.pollMinutes,
          nextDueAt: nowIso,
          consecutiveErrors: 0,
          cursor: item.seedCursor,
          createdAt: nowIso,
          updatedAt: nowIso,
          eventCount: 0,
        };
        state.targets[item.canonicalUrl] = record;
        added.push(record);
      }
    }

    state.revision += 1;
    state.updatedAt = nowIso;
    this.save(state);
    return { ok: true, state, added };
  }

  removeTarget(
    runId: string,
    rawPrUrl: string,
    nowMs: number = Date.now(),
    allowedHosts?: readonly string[],
  ): { ok: true; state: PortfolioState; target: PortfolioTargetRecord } | { ok: false; error: string } {
    const state = this.load(runId);
    if (!state) {
      return { ok: false, error: `No portfolio state found for run "${runId}".` };
    }
    const parsedUrl = parsePullRequestUrl(rawPrUrl, allowedHosts);
    if (!parsedUrl.ok) return parsedUrl;

    const target = findTargetByCanonicalUrl(state, parsedUrl.target.canonicalUrl);
    if (!target) {
      return {
        ok: false,
        error: `PR "${parsedUrl.target.canonicalUrl}" is not in portfolio run "${runId}".`,
      };
    }
    const nowIso = new Date(nowMs).toISOString();
    target.status = "removed";
    target.removedAt = nowIso;
    target.updatedAt = nowIso;
    state.revision += 1;
    state.updatedAt = nowIso;
    this.save(state);
    return { ok: true, state, target };
  }

  reassignTarget(
    runId: string,
    rawPrUrl: string,
    rawOwnerSessionId: unknown,
    rawRoutingKey: unknown,
    nowMs: number = Date.now(),
    allowedHosts?: readonly string[],
  ): { ok: true; state: PortfolioState; target: PortfolioTargetRecord } | { ok: false; error: string } {
    const state = this.load(runId);
    if (!state) {
      return { ok: false, error: `No portfolio state found for run "${runId}".` };
    }
    const parsedUrl = parsePullRequestUrl(rawPrUrl, allowedHosts);
    if (!parsedUrl.ok) return parsedUrl;

    const ownerRes = validateOwnerSessionId(rawOwnerSessionId, "ownerSessionId");
    if (!ownerRes.ok) return ownerRes;

    const routingRes = validateOptionalRoutingKey(rawRoutingKey, "routingKey");
    if (!routingRes.ok) return routingRes;

    const target = findTargetByCanonicalUrl(state, parsedUrl.target.canonicalUrl);
    if (!target) {
      return {
        ok: false,
        error: `PR "${parsedUrl.target.canonicalUrl}" is not in portfolio run "${runId}".`,
      };
    }
    const nowIso = new Date(nowMs).toISOString();
    target.ownerSessionId = ownerRes.value;
    if (rawRoutingKey !== undefined) {
      target.routingKey = routingRes.value;
    }
    target.updatedAt = nowIso;
    state.revision += 1;
    state.updatedAt = nowIso;
    this.save(state);
    return { ok: true, state, target };
  }

  setInterval(
    runId: string,
    rawPrUrl: string | undefined,
    rawPollMinutes: unknown,
    nowMs: number = Date.now(),
    allowedHosts?: readonly string[],
  ): { ok: true; state: PortfolioState; target?: PortfolioTargetRecord } | { ok: false; error: string } {
    const state = this.load(runId);
    if (!state) {
      return { ok: false, error: `No portfolio state found for run "${runId}".` };
    }
    const pmRes = validatePollMinutes(rawPollMinutes, "pollMinutes");
    if (!pmRes.ok) return pmRes;

    const nowIso = new Date(nowMs).toISOString();
    if (rawPrUrl === undefined || rawPrUrl.trim().length === 0) {
      state.defaultPollMinutes = pmRes.value;
      state.revision += 1;
      state.updatedAt = nowIso;
      this.save(state);
      return { ok: true, state };
    }

    const parsedUrl = parsePullRequestUrl(rawPrUrl, allowedHosts);
    if (!parsedUrl.ok) return parsedUrl;

    const target = findTargetByCanonicalUrl(state, parsedUrl.target.canonicalUrl);
    if (!target) {
      return {
        ok: false,
        error: `PR "${parsedUrl.target.canonicalUrl}" is not in portfolio run "${runId}".`,
      };
    }

    target.pollMinutes = pmRes.value;
    // Recalculate nextDueAt from lastPollAt if available so shortening an interval takes effect promptly
    // without waiting for the old longer deadline.
    if (target.status === "active") {
      const baseMs = target.lastPollAt ? Date.parse(target.lastPollAt) : nowMs;
      const candidateDueMs = Number.isFinite(baseMs)
        ? baseMs + Math.round(pmRes.value * 60_000)
        : nowMs;
      target.nextDueAt = new Date(Math.max(nowMs, candidateDueMs)).toISOString();
    }
    target.updatedAt = nowIso;
    state.revision += 1;
    state.updatedAt = nowIso;
    this.save(state);
    return { ok: true, state, target };
  }

  getEarliestActiveDueMs(runId: string): number | null {
    const state = this.load(runId);
    if (!state) return null;
    let earliest: number | null = null;
    for (const target of Object.values(state.targets)) {
      if (target.status !== "active") continue;
      const dueMs = Date.parse(target.nextDueAt);
      if (!Number.isFinite(dueMs)) return 0;
      if (earliest === null || dueMs < earliest) {
        earliest = dueMs;
      }
    }
    return earliest;
  }
}

export function findTargetByCanonicalUrl(
  state: PortfolioState,
  canonicalUrl: string,
): PortfolioTargetRecord | undefined {
  if (Object.hasOwn(state.targets, canonicalUrl)) {
    return state.targets[canonicalUrl];
  }
  const lower = canonicalUrl.toLowerCase();
  for (const key of Object.keys(state.targets)) {
    if (key.toLowerCase() === lower) {
      return state.targets[key];
    }
  }
  return undefined;
}

export function summarizePortfolioState(state: PortfolioState) {
  const allTargets = Object.values(state.targets);
  const active = allTargets.filter((t) => t.status === "active");
  const retired = allTargets.filter((t) => t.status === "retired");
  const removed = allTargets.filter((t) => t.status === "removed");
  const failing = active.filter((t) => t.consecutiveErrors > 0);
  return {
    runId: state.runId,
    revision: state.revision,
    portfolioName: state.portfolioName ?? null,
    defaultPollMinutes: state.defaultPollMinutes,
    signals: state.signals,
    stopWhenEmpty: state.stopWhenEmpty,
    counts: {
      total: allTargets.length,
      active: active.length,
      retired: retired.length,
      removed: removed.length,
      failing: failing.length,
    },
    updatedAt: state.updatedAt,
    targets: allTargets,
  };
}
