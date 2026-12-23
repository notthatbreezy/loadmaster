import type { JsonObject, JsonSchemaObject } from "../definition/types.js";
import {
  collectObservedHeadShas,
  extractCommittedCursorPair,
  getSchemaProperties,
} from "../definition/cursor.js";
import { deriveRunTargetKey, type RunTraceProjection, type TraceStore } from "../storage/trace-store.js";
import { HttpError } from "./server.js";

export interface ReplaceRunSdkAdapter {
  getRunDetail?: (runId: string) => Promise<{ status: string } | null>;
  cancel?: (runId: string) => Promise<unknown>;
}

export interface ReplaceRunHandoffParams<TResult> {
  readonly replaceRunId: string;
  readonly workflowName: string;
  readonly inputs: JsonObject;
  readonly targetInputSchema?: JsonSchemaObject;
  readonly traceStore: TraceStore;
  readonly sdk: ReplaceRunSdkAdapter;
  readonly inFlightReplacements: Set<string>;
  readonly isResumePending?: (runId: string) => boolean;
  readonly isLocallyActive?: (runId: string) => boolean;
  readonly onCancelled: (runId: string) => void;
  readonly startNewRun: (effectiveInputs: JsonObject) => Promise<TResult>;
}

const TERMINAL_STATUSES = new Set([
  "completed",
  "succeeded",
  "failed",
  "error",
  "cancelled",
  "blocked",
]);

const REPLACEABLE_STATUSES = new Set(["running", "paused", "halted"]);

/**
 * Projects the freshest committed cursor from a just-stopped predecessor trace onto
 * the replacement run's inputs when both target the exact same canonical PR and the
 * user did not manually supply a custom `lastReviewedHeadSha`. If the PR target changed,
 * resets any stale `lastDiscussionFingerprint` to `"baseline"`.
 */
function projectFreshCursorForReplacement(
  workflowName: string,
  prevTrace: RunTraceProjection,
  submittedInputs: JsonObject,
  targetInputSchema?: JsonSchemaObject,
): JsonObject {
  const effective: JsonObject = { ...submittedInputs };
  const schemaProps = getSchemaProperties(targetInputSchema);
  if (!schemaProps) return effective;

  const hasShaInput = "lastReviewedHeadSha" in schemaProps;
  const hasFpInput = "lastDiscussionFingerprint" in schemaProps;
  if (!hasShaInput && !hasFpInput) return effective;

  const prevTargetKey = deriveRunTargetKey(workflowName, prevTrace.runId, prevTrace.inputs);
  const nextTargetKey = deriveRunTargetKey(workflowName, "__pending__", effective);
  const sameCanonicalPr =
    prevTargetKey === nextTargetKey && prevTargetKey.includes("::pr::");

  if (!sameCanonicalPr) {
    if (hasFpInput) {
      effective.lastDiscussionFingerprint = "baseline";
    }
    return effective;
  }

  if (!hasShaInput) return effective;

  const submittedShaRaw = effective["lastReviewedHeadSha"];
  const submittedSha = typeof submittedShaRaw === "string" ? submittedShaRaw.trim() : "";
  const observedShas = collectObservedHeadShas(prevTrace.inputs, prevTrace.visits);
  const userOverrodeSha =
    submittedSha.length > 0 &&
    submittedSha !== "baseline" &&
    !observedShas.has(submittedSha);

  if (userOverrodeSha) {
    return effective;
  }

  const latestPair = extractCommittedCursorPair(prevTrace.visits, hasFpInput);
  if (latestPair) {
    effective.lastReviewedHeadSha = latestPair.headSha;
    if (hasFpInput && latestPair.discussionFingerprint) {
      effective.lastDiscussionFingerprint = latestPair.discussionFingerprint;
    }
  }
  return effective;
}

/**
 * Safely stop an existing active or halted run belonging to the same workflow
 * before starting its replacement. Guarantees:
 * - No concurrent double-replace on the same runId.
 * - Ownership (exists + workflowName matches) and status verified before mutation.
 * - Running/paused runs require SDK cancel to exist and return a non-rejected status before mutating trace.
 * - Stopped runs are permanently marked `superseded: true` + `domainStatus: "cancelled"` before starting.
 * - Fresh committed PR cursor is projected from the just-stopped trace before launching the replacement.
 * - If starting the new run fails after stopping the old one, throws an HttpError
 *   tagged with `{ replacedStopped: true }` so the UI can retry cleanly as a normal start.
 */
export function assertNoInFlightRunMutation(
  inFlightRunMutations: ReadonlySet<string>,
  runId: string,
): void {
  if (inFlightRunMutations.has(runId)) {
    throw new HttpError(
      409,
      `Run "${runId.slice(0, 8)}" has an active replacement or control operation in progress.`,
    );
  }
}

export async function executeReplaceRunHandoff<TResult>(
  params: ReplaceRunHandoffParams<TResult>,
): Promise<TResult> {
  const {
    replaceRunId,
    workflowName,
    inputs,
    targetInputSchema,
    traceStore,
    sdk,
    inFlightReplacements,
    isResumePending,
    isLocallyActive,
    onCancelled,
    startNewRun,
  } = params;

  assertNoInFlightRunMutation(inFlightReplacements, replaceRunId);
  if (isResumePending?.(replaceRunId)) {
    throw new HttpError(
      409,
      `Run "${replaceRunId.slice(0, 8)}" is currently resuming; wait a moment and try again.`,
    );
  }

  inFlightReplacements.add(replaceRunId);
  try {
    const prevTrace = traceStore.load(replaceRunId);
    if (!prevTrace) {
      throw new HttpError(404, `Run "${replaceRunId}" was not found in this session.`);
    }
    if (prevTrace.workflowName !== workflowName) {
      throw new HttpError(
        400,
        `Run "${replaceRunId.slice(0, 8)}" belongs to workflow "${prevTrace.workflowName}", not "${workflowName}".`,
      );
    }
    if (prevTrace.superseded === true) {
      throw new HttpError(
        409,
        `Run "${replaceRunId.slice(0, 8)}" was already superseded and cannot be replaced again.`,
      );
    }

    const sdkDetail = sdk.getRunDetail
      ? await sdk.getRunDetail(replaceRunId).catch(() => null)
      : null;
    const liveSdkStatus = sdkDetail?.status;

    if (liveSdkStatus && TERMINAL_STATUSES.has(liveSdkStatus)) {
      throw new HttpError(
        409,
        `Run "${replaceRunId.slice(0, 8)}" is already "${liveSdkStatus}" and cannot be replaced.`,
      );
    }

    const effectiveStatus =
      liveSdkStatus === "running" || liveSdkStatus === "paused"
        ? liveSdkStatus
        : isLocallyActive?.(replaceRunId)
          ? "running"
          : prevTrace.domainStatus;

    if (!REPLACEABLE_STATUSES.has(effectiveStatus)) {
      throw new HttpError(
        409,
        `Run "${replaceRunId.slice(0, 8)}" is "${effectiveStatus}" and cannot be replaced.`,
      );
    }

    if (effectiveStatus === "running" || effectiveStatus === "paused") {
      if (typeof sdk.cancel !== "function") {
        throw new HttpError(
          409,
          `Cannot safely replace active run "${replaceRunId.slice(0, 8)}" because workflow cancellation is unavailable in this host.`,
        );
      }
      let cancelResult: unknown;
      try {
        cancelResult = await sdk.cancel(replaceRunId);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new HttpError(
          502,
          `Failed to stop previous run "${replaceRunId.slice(0, 8)}": ${msg}`,
        );
      }
      if (
        cancelResult &&
        typeof cancelResult === "object" &&
        "status" in cancelResult &&
        typeof (cancelResult as { status?: unknown }).status === "string"
      ) {
        const cancelStatus = (cancelResult as { status: string }).status;
        if (cancelStatus.length > 0 && cancelStatus !== "cancelled" && cancelStatus !== "halted") {
          throw new HttpError(
            409,
            `Previous run "${replaceRunId.slice(0, 8)}" could not be cancelled (status: "${cancelStatus}").`,
          );
        }
      }
    }

    // Disarm schedule if still armed, then reload the stopped trace and permanently mark superseded/cancelled.
    if (prevTrace.scheduleState.kind === "armed") {
      traceStore.markScheduleStopped(replaceRunId, "Replaced by updated run configuration.");
    }
    const stoppedTrace = traceStore.load(replaceRunId) ?? prevTrace;
    stoppedTrace.domainStatus = "cancelled";
    stoppedTrace.sdkStatus = "cancelled";
    stoppedTrace.activeWait = null;
    stoppedTrace.pendingGate = null;
    stoppedTrace.superseded = true;
    stoppedTrace.replacedAt = new Date().toISOString();
    traceStore.save(stoppedTrace);
    onCancelled(replaceRunId);

    const effectiveInputs = projectFreshCursorForReplacement(
      workflowName,
      stoppedTrace,
      inputs,
      targetInputSchema,
    );

    try {
      const result = await startNewRun(effectiveInputs);
      if (
        result &&
        typeof result === "object" &&
        "runId" in result &&
        typeof (result as { runId?: unknown }).runId === "string"
      ) {
        const latestStopped = traceStore.load(replaceRunId) ?? stoppedTrace;
        latestStopped.supersededByRunId = (result as { runId: string }).runId;
        traceStore.save(latestStopped);
      }
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new HttpError(
        502,
        `Stopped previous run ${replaceRunId.slice(0, 8)}, and starting the updated run failed: ${msg}. Submit again to start with these inputs.`,
        { replacedStopped: true },
      );
    }
  } finally {
    inFlightReplacements.delete(replaceRunId);
  }
}
