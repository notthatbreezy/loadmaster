import { describe, expect, it } from "vitest";
import {
  bumpSemverPatch,
  extractLatestCursorInputs,
  findLastTraversedEdge,
  formatDurationShort,
  groupRunsIntoTargetStreams,
  groupVisitsIntoCycles,
  projectVisitToRootStateId,
  stitchTargetTracesIntoRuns,
} from "../src/canvas/run-cycles.js";
import { deriveRunTargetKey } from "../src/storage/trace-store.js";
import {
  buildInitialFormValues,
  getSchemaNumericErrors,
  hasMissingRequiredValues,
  validateNumericFieldValue,
} from "../src/canvas/components/SchemaForm.js";
import type { MergedRunSummary } from "../src/extension/server.js";
import {
  deriveRunDisplayLabel,
  type RunTraceProjection,
  type VisitRecord,
} from "../src/storage/trace-store.js";

let nextSeq = 1;

function makeVisit(overrides: Partial<VisitRecord> & { stateId: string; visitOrdinal: number }): VisitRecord {
  const { stateId, visitOrdinal, ...rest } = overrides;
  return {
    visitKey: `root/${stateId}:${visitOrdinal}`,
    seq: nextSeq++,
    attempt: 1,
    stateId,
    stateType: "action",
    submachinePath: "root",
    visitOrdinal,
    outcome: "unchanged",
    startedAt: "2026-12-07T18:00:00.000Z",
    completedAt: "2026-12-07T18:00:01.000Z",
    durationMs: 1000,
    input: {},
    output: {},
    replayed: false,
    ...rest,
  };
}

describe("History Run cycle grouping", () => {
  it("groups looping poll + wait cycles into one Run per initial-state entry, including inline submachine steps", () => {
    const visits: VisitRecord[] = [
      // Run #1: quiet poll + wait
      makeVisit({ stateId: "poll_pr", visitOrdinal: 1, stateType: "action", outcome: "unchanged", durationMs: 1200 }),
      makeVisit({ stateId: "wait_poll", visitOrdinal: 1, stateType: "wait", outcome: "elapsed", durationMs: 300000 }),
      // Run #2: updated poll -> inline submachine wake -> wait
      makeVisit({ stateId: "poll_pr", visitOrdinal: 2, stateType: "action", outcome: "updated", durationMs: 900 }),
      makeVisit({
        visitKey: "root/wake_reviewer:1/notify_owner:1",
        stateId: "notify_owner",
        stateType: "action",
        submachinePath: "root/wake_reviewer:1",
        visitOrdinal: 1,
        outcome: "woken",
        durationMs: 450,
        wakeReceipt: {
          eventId: "evt-1",
          messageId: "msg-1",
          promptPreview: "PR updated",
          sentAt: "2026-12-07T18:05:02.000Z",
          deduplicated: false,
        },
      }),
      makeVisit({ stateId: "wake_reviewer", visitOrdinal: 1, stateType: "submachine", outcome: "done", durationMs: 500 }),
      makeVisit({ stateId: "wait_poll", visitOrdinal: 2, stateType: "wait", outcome: "elapsed", durationMs: 300000 }),
      // Run #3: failure
      makeVisit({ stateId: "poll_pr", visitOrdinal: 3, stateType: "action", outcome: "failure", durationMs: 300 }),
      makeVisit({ stateId: "failed", visitOrdinal: 1, stateType: "terminal", outcome: "failed", durationMs: 1 }),
    ];

    const cycles = groupVisitsIntoCycles(visits, "poll_pr", "failed");
    expect(cycles).toHaveLength(3);

    expect(cycles[0]?.cycleNumber).toBe(1);
    expect(cycles[0]?.steps.map((s) => `${s.stepNumber}:${s.visit.stateId}`)).toEqual([
      "1:poll_pr",
      "2:wait_poll",
    ]);
    expect(cycles[0]?.outcomeLabel).toBe("unchanged");
    expect(cycles[0]?.isQuiet).toBe(true);
    expect(cycles[0]?.hasWake).toBe(false);

    expect(cycles[1]?.cycleNumber).toBe(2);
    expect(cycles[1]?.steps.map((s) => `${s.stepNumber}:${s.visit.stateId}@${s.visitIndex}`)).toEqual([
      "1:poll_pr@2",
      "2:notify_owner@3",
      "3:wake_reviewer@4",
      "4:wait_poll@5",
    ]);
    expect(cycles[1]?.outcomeLabel).toBe("woken");
    expect(cycles[1]?.badgeVariant).toBe("succeeded");
    expect(cycles[1]?.hasWake).toBe(true);
    expect(cycles[1]?.isQuiet).toBe(false);

    expect(cycles[2]?.cycleNumber).toBe(3);
    expect(cycles[2]?.outcomeLabel).toBe("failed");
    expect(cycles[2]?.badgeVariant).toBe("failed");
  });

  it("finds the single last-traversed root edge during live wait and replay", () => {
    const visits: VisitRecord[] = [
      makeVisit({
        stateId: "poll_pr",
        visitOrdinal: 1,
        outcome: "unchanged",
        nextStateId: "wait_poll",
      }),
      makeVisit({
        stateId: "wait_poll",
        visitOrdinal: 1,
        stateType: "wait",
        outcome: "",
        completedAt: undefined,
        nextStateId: undefined,
      }),
    ];

    // While currently waiting in wait_poll, the traversed edge is poll_pr -> wait_poll
    expect(findLastTraversedEdge(visits, null)).toEqual({
      source: "poll_pr",
      target: "wait_poll",
      outcome: "unchanged",
    });

    // Replaying visit 0 directly also highlights poll_pr -> wait_poll
    expect(findLastTraversedEdge(visits, 0)).toEqual({
      source: "poll_pr",
      target: "wait_poll",
      outcome: "unchanged",
    });
  });

  it("derives concise human-readable run labels with host disambiguation, cap, and array guard", () => {
    expect(
      deriveRunDisplayLabel("77e54b9d-1234-5678-9abc-def012345678", {
        prUrl: "https://github.com/example-org/example-repo/pull/1775",
        lastReviewedHeadSha: "abc1234",
      }),
    ).toBe("example-org/example-repo #1775");

    expect(
      deriveRunDisplayLabel("77e54b9d-1234-5678-9abc-def012345678", {
        prUrl: "https://github.com/octocat/hello-world/pull/42?w=1",
      }),
    ).toBe("octocat/hello-world #42");

    // Long allowed-host PR URLs truncate the repo prefix while preserving #prNumber
    const longGh123 = deriveRunDisplayLabel("77e54b9d-1234-5678-9abc-def012345678", {
      prUrl:
        "https://github.com/very-long-organization-name-exceeding-limit/very-long-repository-name-here/pull/123",
    });
    const longGh124 = deriveRunDisplayLabel("77e54b9d-1234-5678-9abc-def012345678", {
      prUrl:
        "https://github.com/very-long-organization-name-exceeding-limit/very-long-repository-name-here/pull/124",
    });
    expect(longGh123.length).toBeLessThanOrEqual(64);
    expect(longGh123.endsWith("… #123")).toBe(true);
    expect(longGh124.endsWith("… #124")).toBe(true);
    expect(longGh123).not.toBe(longGh124);

    const prevAllowedHosts = process.env.LOADMASTER_ALLOWED_GH_HOSTS;
    process.env.LOADMASTER_ALLOWED_GH_HOSTS = "ghe.example.test";
    try {
      const longGhe = deriveRunDisplayLabel("77e54b9d-1234-5678-9abc-def012345678", {
        prUrl:
          "https://ghe.example.test/very-long-example-organization-name/very-long-service-repository-name/pull/9876",
      });
      expect(longGhe.length).toBeLessThanOrEqual(64);
      expect(longGhe.startsWith("ghe.example.test:")).toBe(true);
      expect(longGhe.endsWith("… #9876")).toBe(true);
    } finally {
      if (prevAllowedHosts === undefined) {
        delete process.env.LOADMASTER_ALLOWED_GH_HOSTS;
      } else {
        process.env.LOADMASTER_ALLOWED_GH_HOSTS = prevAllowedHosts;
      }
    }

    expect(
      deriveRunDisplayLabel("77e54b9d-1234-5678-9abc-def012345678", {
        lastReviewedHeadSha: "deadbeef1234",
        target: "prod-region-a",
      }),
    ).toBe("prod-region-a");

    expect(deriveRunDisplayLabel("77e54b9d-1234-5678-9abc-def012345678", {})).toBe("77e54b9d");
    // Runtime array input falls back safely
    expect(
      deriveRunDisplayLabel("77e54b9d-1234-5678-9abc-def012345678", ["bad"] as unknown as never),
    ).toBe("77e54b9d");
  });

  it("projects child submachine visits onto their enclosing root state ID", () => {
    expect(
      projectVisitToRootStateId({ stateId: "poll_pr", submachinePath: "root" }),
    ).toBe("poll_pr");
    expect(
      projectVisitToRootStateId({ stateId: "done", submachinePath: "root/wake_reviewer:1" }),
    ).toBe("wake_reviewer");
    expect(
      projectVisitToRootStateId({
        stateId: "done",
        submachinePath: "root/wake_reviewer:2/inner_step:1",
      }),
    ).toBe("wake_reviewer");
  });

  it("validates SchemaForm numeric boundaries and blocks cleared required numbers", () => {
    const schema = {
      type: "object",
      required: ["pollIntervalMinutes"],
      properties: {
        pollIntervalMinutes: { type: "integer", minimum: 1, maximum: 60 },
        threshold: { type: "number", minimum: 0, maximum: 1 },
      },
    };

    expect(validateNumericFieldValue({ type: "integer", minimum: 1, maximum: 60 }, 5)).toBeNull();
    expect(validateNumericFieldValue({ type: "integer", minimum: 1, maximum: 60 }, 2.5)).toMatch(
      /whole number/i,
    );
    expect(validateNumericFieldValue({ type: "integer", minimum: 1, maximum: 60 }, 0)).toMatch(
      /at least 1/i,
    );
    expect(validateNumericFieldValue({ type: "integer", minimum: 1, maximum: 60 }, 120)).toMatch(
      /at most 60/i,
    );

    // Cleared required numeric field (deleted from values) must block submission
    expect(hasMissingRequiredValues(schema, {})).toBe(true);
    expect(hasMissingRequiredValues(schema, { pollIntervalMinutes: 5 })).toBe(false);

    // Initial/prefilled out-of-range value is caught immediately
    expect(
      getSchemaNumericErrors(schema, { pollIntervalMinutes: 0, threshold: 1.5 }),
    ).toEqual({
      pollIntervalMinutes: "Must be at least 1.",
      threshold: "Must be at most 1.",
    });

    // Stale prefilled enum falls back to enum[0], and extra keys are preserved unless additionalProperties === false
    const enumSchema = {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["fast", "thorough"] },
      },
    };
    expect(
      buildInitialFormValues(enumSchema, { mode: "legacy-removed", extraTag: "keep-me" }),
    ).toEqual({
      mode: "fast",
      extraTag: "keep-me",
    });
    expect(
      buildInitialFormValues(
        { ...enumSchema, additionalProperties: false },
        { mode: "thorough", extraTag: "drop-me" },
      ),
    ).toEqual({
      mode: "thorough",
    });
  });

  it("formats step durations cleanly across ms, seconds, and minutes", () => {
    expect(formatDurationShort(420)).toBe("420ms");
    expect(formatDurationShort(2100)).toBe("2.1s");
    expect(formatDurationShort(60000)).toBe("1m");
    expect(formatDurationShort(305000)).toBe("5m 5s");
  });

  it("groups multi-execution targets by lossless targetKey and stitches continuous Run #1..#N across versions", () => {
    const oldExec: MergedRunSummary = {
      runId: "9069d362",
      workflowName: "pr-review-watch",
      workflowVersion: "1.2.0",
      bundleDigest: "digest-1.2.0",
      displayLabel: "example-org/example-repo #1775",
      targetKey: "pr-review-watch::pr::github.com/example-org/example-repo#1775",
      sdkStatus: "cancelled",
      domainStatus: "cancelled",
      currentStateId: "poll_pr",
      createdAt: "2026-12-07T18:00:00.000Z",
      updatedAt: "2026-12-07T18:10:00.000Z",
      completedAt: "2026-12-07T18:10:00.000Z",
      visitCount: 4,
      wakeCount: 1,
      hasTrace: true,
      canResume: false,
      scheduleState: { kind: "stopped", stoppedAt: "2026-12-07T18:10:00.000Z", reason: "replaced" },
      activeWait: null,
    };
    const newExec: MergedRunSummary = {
      runId: "77e54b9d",
      workflowName: "pr-review-watch",
      workflowVersion: "1.3.0",
      bundleDigest: "digest-1.3.0",
      displayLabel: "example-org/example-repo #1775",
      targetKey: "pr-review-watch::pr::github.com/example-org/example-repo#1775",
      sdkStatus: "running",
      domainStatus: "running",
      currentStateId: "poll_pr",
      createdAt: "2026-12-07T18:15:00.000Z",
      updatedAt: "2026-12-07T18:45:00.000Z",
      completedAt: null,
      visitCount: 2,
      wakeCount: 0,
      hasTrace: true,
      canResume: false,
      scheduleState: { kind: "absent" },
      activeWait: null,
    };
    const otherTarget: MergedRunSummary = {
      ...oldExec,
      runId: "aaaa1111",
      displayLabel: "example-org/example-repo #1776",
      targetKey: "pr-review-watch::pr::github.com/example-org/example-repo#1776",
      updatedAt: "2026-12-07T18:20:00.000Z",
      visitCount: 1,
      wakeCount: 0,
    };

    const streams = groupRunsIntoTargetStreams([otherTarget, oldExec, newExec]);
    expect(streams).toHaveLength(2);
    // Most recently updated stream comes first
    expect(streams[0]?.displayLabel).toBe("example-org/example-repo #1775");
    expect(streams[0]?.primaryExecution.runId).toBe("77e54b9d");
    expect(streams[0]?.executions.map((e) => e.runId)).toEqual(["9069d362", "77e54b9d"]);
    expect(streams[0]?.totalVisitCount).toBe(6);
    expect(streams[0]?.totalWakeCount).toBe(1);

    const makeTrace = (
      runId: string,
      workflowVersion: string,
      domainStatus: RunTraceProjection["domainStatus"],
      visits: VisitRecord[],
    ): RunTraceProjection => ({
      schemaVersion: 1,
      runId,
      sessionId: "sess-1",
      workflowName: "pr-review-watch",
      workflowVersion,
      bundleDigest: `digest-${workflowVersion}`,
      pinnedBundle: {
        engineFormatVersion: 1,
        rootName: "pr-review-watch",
        rootVersion: workflowVersion,
        rootDigest: `root-${workflowVersion}`,
        bundleDigest: `digest-${workflowVersion}`,
        rootYaml: "",
        submachines: {},
        root: {
          apiVersion: "loadmaster/v1",
          kind: "StateMachine",
          metadata: { name: "pr-review-watch", version: workflowVersion, description: "watch" },
          inputs: {
            schema: {
              type: "object",
              properties: {
                prUrl: { type: "string" },
                lastReviewedHeadSha: { type: "string" },
                lastDiscussionFingerprint: { type: "string", default: "baseline", "x-hidden": true },
                pollMinutes: { type: "number" },
              },
            },
          },
          initial: "poll_pr",
          states: {
            poll_pr: { type: "terminal", status: "succeeded" },
          },
        },
      },
      inputs: {
        prUrl: "https://github.com/example-org/example-repo/pull/1775",
        lastReviewedHeadSha: "sha-initial",
        lastDiscussionFingerprint: "baseline",
        pollMinutes: 1,
      },
      createdAt: "2026-12-07T18:00:00.000Z",
      updatedAt: "2026-12-07T18:10:00.000Z",
      sdkStatus: domainStatus,
      domainStatus,
      currentStateId: "poll_pr",
      activeWait: null,
      scheduleState: { kind: "absent" },
      visits,
      outbox: [],
    });

    const traceOld = makeTrace("9069d362", "1.2.0", "cancelled", [
      makeVisit({
        stateId: "poll_pr",
        visitOrdinal: 1,
        outcome: "unchanged",
        output: { headSha: "sha-committed-1", discussionFingerprint: "fp-1" },
      }),
      makeVisit({ stateId: "wait_poll", visitOrdinal: 1, stateType: "wait", outcome: "elapsed" }),
      makeVisit({
        stateId: "poll_pr",
        visitOrdinal: 2,
        outcome: "updated",
        output: { headSha: "sha-unwoken-2", discussionFingerprint: "fp-2" },
      }),
    ]);
    const traceNew = makeTrace("77e54b9d", "1.3.0", "running", [
      makeVisit({
        stateId: "poll_pr",
        visitOrdinal: 1,
        outcome: "unchanged",
        output: { headSha: "sha-committed-3", discussionFingerprint: "fp-3" },
      }),
    ]);

    const stitched = stitchTargetTracesIntoRuns([traceOld, traceNew]);
    expect(stitched.map((r) => `${r.runNumber}:${r.executionRunId}:v${r.workflowVersion}`)).toEqual([
      "1:9069d362:v1.2.0",
      "2:9069d362:v1.2.0",
      "3:77e54b9d:v1.3.0",
    ]);
    // Stable groupKeys do not depend on runNumber
    expect(stitched.map((r) => r.groupKey)).toEqual([
      "9069d362::root/poll_pr:1",
      "9069d362::root/poll_pr:2",
      "77e54b9d::root/poll_pr:1",
    ]);
    expect(stitched[0]?.steps.map((s) => `${s.runId}@${s.visitIndex}`)).toEqual([
      "9069d362@0",
      "9069d362@1",
    ]);
    expect(stitched[2]?.steps.map((s) => `${s.runId}@${s.visitIndex}`)).toEqual(["77e54b9d@0"]);

    // A4: extractLatestCursorInputs ignores un-woken poll_pr(updated) and preserves committed pair
    expect(extractLatestCursorInputs(traceOld)).toEqual({
      prUrl: "https://github.com/example-org/example-repo/pull/1775",
      lastReviewedHeadSha: "sha-committed-1",
      lastDiscussionFingerprint: "fp-1",
      pollMinutes: 1,
    });

    // A4: Once wake_reviewer completes (outcome === "done"), both cursor components advance atomically
    const traceAfterWake = makeTrace("9069d362", "1.3.0", "running", [
      ...traceOld.visits,
      makeVisit({
        stateId: "wake_reviewer",
        visitOrdinal: 1,
        stateType: "submachine",
        outcome: "done",
        input: { newHeadSha: "sha-unwoken-2", newDiscussionFingerprint: "fp-2" },
        output: { headSha: "sha-unwoken-2", discussionFingerprint: "fp-2" },
      }),
    ]);
    expect(extractLatestCursorInputs(traceAfterWake)).toEqual({
      prUrl: "https://github.com/example-org/example-repo/pull/1775",
      lastReviewedHeadSha: "sha-unwoken-2",
      lastDiscussionFingerprint: "fp-2",
      pollMinutes: 1,
    });

    // A4: Upgrading a live v1.0.0 watcher (schema without lastDiscussionFingerprint) into v1.3.0
    // carries over BOTH lastReviewedHeadSha and lastDiscussionFingerprint when targetInputSchema is provided.
    const v100Trace: RunTraceProjection = {
      ...traceAfterWake,
      workflowVersion: "1.0.0",
      inputs: {
        prUrl: "https://github.com/example-org/example-repo/pull/1775",
        lastReviewedHeadSha: "sha-initial",
        pollMinutes: 1,
      },
      pinnedBundle: {
        ...traceAfterWake.pinnedBundle,
        rootVersion: "1.0.0",
        root: {
          ...traceAfterWake.pinnedBundle.root,
          inputs: {
            schema: {
              type: "object",
              properties: {
                prUrl: { type: "string" },
                lastReviewedHeadSha: { type: "string" },
                pollMinutes: { type: "number" },
              },
            },
          },
        },
      },
    };
    const v130Schema = traceAfterWake.pinnedBundle.root.inputs.schema;
    expect(extractLatestCursorInputs(v100Trace, v130Schema)).toEqual({
      prUrl: "https://github.com/example-org/example-repo/pull/1775",
      lastReviewedHeadSha: "sha-unwoken-2",
      lastDiscussionFingerprint: "fp-2",
      pollMinutes: 1,
    });

    expect(bumpSemverPatch("1.3.0")).toBe("1.3.1");
    expect(bumpSemverPatch("2.0.9-beta.1")).toBe("2.0.10-beta.1");
  });

  it("A3: derives lossless targetKeys strictly for canonical PRs and isolates non-PR HTTP URLs", () => {
    const longPrA = deriveRunTargetKey("pr-review-watch", "run-1", {
      prUrl: "https://github.com/very-long-organization-name/extremely-long-repository-name-for-service/pull/101",
    });
    const longPrB = deriveRunTargetKey("pr-review-watch", "run-2", {
      prUrl: "https://github.com/very-long-organization-name/extremely-long-repository-name-for-service/pull/102",
    });
    expect(longPrA).not.toBe(longPrB);
    expect(longPrA).toBe(
      "pr-review-watch::pr::github.com/very-long-organization-name/extremely-long-repository-name-for-service#101",
    );

    // Non-PR HTTP URLs (even differing only by trailing slash) stay isolated per runId
    const endpointA = deriveRunTargetKey("webhook-check", "run-url-a", {
      endpoint: "https://api.example.com/team",
    });
    const endpointB = deriveRunTargetKey("webhook-check", "run-url-b", {
      endpoint: "https://api.example.com/team/",
    });
    expect(endpointA).toBe("webhook-check::run::run-url-a");
    expect(endpointB).toBe("webhook-check::run::run-url-b");

    // Incidental PR links on non-prUrl fields (e.g. referenceUrl) must NOT merge distinct runs
    const refA = deriveRunTargetKey("triage-wf", "run-ref-a", {
      referenceUrl: "https://github.com/example-org/example-repo/pull/1775",
    });
    const refB = deriveRunTargetKey("triage-wf", "run-ref-b", {
      referenceUrl: "https://github.com/example-org/example-repo/pull/1775",
    });
    expect(refA).toBe("triage-wf::run::run-ref-a");
    expect(refB).toBe("triage-wf::run::run-ref-b");

    // Unrelated generic runs with identical short strings do not collide
    const genericA = deriveRunTargetKey("custom-wf", "run-a", { mode: "fast" });
    const genericB = deriveRunTargetKey("custom-wf", "run-b", { mode: "fast" });
    expect(genericA).toBe("custom-wf::run::run-a");
    expect(genericB).toBe("custom-wf::run::run-b");
  });
});
