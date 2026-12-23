import type { JsonObject, JsonSchemaObject } from "./types.js";

export interface CursorVisitLike {
  readonly submachinePath: string;
  readonly stateId: string;
  readonly outcome?: string;
  readonly completedAt?: string;
  readonly input?: unknown;
  readonly output?: unknown;
}

export interface CommittedCursorPair {
  readonly headSha: string;
  readonly discussionFingerprint: string | null;
}

function pickNonEmptyString(
  rec: Record<string, unknown>,
  keys: readonly string[],
): string | null {
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return null;
}

function extractPairFromObject(obj: unknown): CommittedCursorPair | null {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const rec = obj as Record<string, unknown>;
  const sha = pickNonEmptyString(rec, ["newHeadSha", "headSha"]);
  if (!sha || sha === "baseline") return null;
  const fp = pickNonEmptyString(rec, ["newDiscussionFingerprint", "discussionFingerprint"]);
  return { headSha: sha, discussionFingerprint: fp };
}

/**
 * Extracts the latest committed `(headSha, discussionFingerprint)` cursor pair from
 * completed root `wake_reviewer` (`outcome === "done"`) or completed root `poll_pr`
 * (`outcome === "unchanged"`) visits. Incomplete or un-woken `poll_pr` (`outcome === "updated"`)
 * visits are intentionally skipped so an edit mid-wake never suppresses a pending notification.
 */
export function extractCommittedCursorPair(
  visits: readonly CursorVisitLike[],
  requireDiscussionFingerprint: boolean,
): CommittedCursorPair | null {
  for (let i = visits.length - 1; i >= 0; i -= 1) {
    const visit = visits[i]!;
    if (visit.submachinePath !== "root" || !visit.completedAt) continue;

    let pair: CommittedCursorPair | null = null;
    if (visit.stateId === "wake_reviewer" && visit.outcome === "done") {
      pair = extractPairFromObject(visit.output) ?? extractPairFromObject(visit.input);
    } else if (visit.stateId === "poll_pr" && visit.outcome === "unchanged") {
      pair = extractPairFromObject(visit.output);
    } else {
      continue;
    }

    if (!pair) continue;
    if (requireDiscussionFingerprint && !pair.discussionFingerprint) {
      continue;
    }
    return pair;
  }

  return null;
}

/**
 * Collects all non-empty head SHAs observed on a trace's inputs and visits so
 * server-side handoff projection can distinguish an unmodified prefilled cursor
 * from a user-supplied manual SHA override.
 */
export function collectObservedHeadShas(
  inputs: JsonObject,
  visits: readonly CursorVisitLike[],
): Set<string> {
  const shas = new Set<string>();
  const initialSha = inputs["lastReviewedHeadSha"];
  if (typeof initialSha === "string" && initialSha.trim().length > 0) {
    shas.add(initialSha.trim());
  }
  for (const visit of visits) {
    if (visit.submachinePath !== "root") continue;
    for (const payload of [visit.input, visit.output]) {
      const pair = extractPairFromObject(payload);
      if (pair?.headSha) {
        shas.add(pair.headSha);
      }
    }
  }
  return shas;
}

export function getSchemaProperties(
  schema?: JsonSchemaObject | null,
): Record<string, unknown> | null {
  const props = schema?.properties;
  if (!props || typeof props !== "object" || Array.isArray(props)) return null;
  return props as Record<string, unknown>;
}
