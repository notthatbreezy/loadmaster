import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertNoInFlightRunMutation, executeReplaceRunHandoff } from "../src/extension/replace-handoff.js";
import {
  HttpError,
  mergeRunSummaries,
  startLoadmasterServer,
  type LoadmasterHostBridge,
} from "../src/extension/server.js";
import { WorkflowCatalog } from "../src/storage/catalog.js";
import { TraceStore, type RunTraceProjection } from "../src/storage/trace-store.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeSeedTrace(
  runId: string,
  workflowName: string,
  domainStatus: RunTraceProjection["domainStatus"],
  overrides?: {
    inputs?: RunTraceProjection["inputs"];
    visits?: RunTraceProjection["visits"];
  },
): RunTraceProjection {
  return {
    schemaVersion: 1,
    runId,
    sessionId: "sess-test",
    workflowName,
    workflowVersion: "1.3.0",
    bundleDigest: "digest-abc",
    pinnedBundle: {
      engineFormatVersion: 1,
      rootName: workflowName,
      rootVersion: "1.3.0",
      rootDigest: "root-abc",
      bundleDigest: "digest-abc",
      rootYaml: "",
      submachines: {},
      root: {
        apiVersion: "loadmaster/v1",
        kind: "StateMachine",
        metadata: { name: workflowName, version: "1.3.0", description: "test" },
        inputs: { schema: { type: "object", properties: {} } },
        initial: "done",
        states: { done: { type: "terminal", status: "succeeded" } },
      },
    },
    inputs: overrides?.inputs ?? {},
    createdAt: "2026-12-07T18:00:00.000Z",
    updatedAt: "2026-12-07T18:00:00.000Z",
    sdkStatus: domainStatus,
    domainStatus,
    currentStateId: "done",
    activeWait: null,
    scheduleState: {
      kind: "armed",
      mode: "interval",
      expression: "30m",
      nextTickAt: "2026-12-07T18:30:00.000Z",
    },
    visits: overrides?.visits ?? [],
    outbox: [],
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("A1 + OA-2 + OA-4 replaceRunId handoff", () => {
  it("rejects missing, wrong-workflow, terminal, and concurrent replacements without mutating state", async () => {
    const traceStore = new TraceStore(makeTempDir("lm-replace-"));
    const lock = new Set<string>();
    const cancelled: string[] = [];

    traceStore.save(makeSeedTrace("run-other-wf", "other-wf", "running"));
    traceStore.save(makeSeedTrace("run-succeeded", "pr-review-watch", "succeeded"));
    traceStore.save(makeSeedTrace("run-active", "pr-review-watch", "running"));

    // Missing run
    await expect(
      executeReplaceRunHandoff({
        replaceRunId: "missing-run",
        workflowName: "pr-review-watch",
        inputs: {},
        traceStore,
        sdk: { cancel: async () => ({}) },
        inFlightReplacements: lock,
        onCancelled: (id) => cancelled.push(id),
        startNewRun: async () => "new-run",
      }),
    ).rejects.toMatchObject({ status: 404 });

    // Wrong workflow
    await expect(
      executeReplaceRunHandoff({
        replaceRunId: "run-other-wf",
        workflowName: "pr-review-watch",
        inputs: {},
        traceStore,
        sdk: { cancel: async () => ({}) },
        inFlightReplacements: lock,
        onCancelled: (id) => cancelled.push(id),
        startNewRun: async () => "new-run",
      }),
    ).rejects.toMatchObject({ status: 400 });

    // Terminal run
    await expect(
      executeReplaceRunHandoff({
        replaceRunId: "run-succeeded",
        workflowName: "pr-review-watch",
        inputs: {},
        traceStore,
        sdk: { cancel: async () => ({}) },
        inFlightReplacements: lock,
        onCancelled: (id) => cancelled.push(id),
        startNewRun: async () => "new-run",
      }),
    ).rejects.toMatchObject({ status: 409 });

    // Concurrent lock shared across Replace and Resume rejects both with 409
    lock.add("run-active");
    expect(() => assertNoInFlightRunMutation(lock, "run-active")).toThrow(/active replacement or control operation/i);
    await expect(
      executeReplaceRunHandoff({
        replaceRunId: "run-active",
        workflowName: "pr-review-watch",
        inputs: {},
        traceStore,
        sdk: { cancel: async () => ({}) },
        inFlightReplacements: lock,
        onCancelled: (id) => cancelled.push(id),
        startNewRun: async () => "new-run",
      }),
    ).rejects.toMatchObject({ status: 409 });
    lock.delete("run-active");

    expect(cancelled).toEqual([]);
    expect(traceStore.load("run-other-wf")?.domainStatus).toBe("running");
  });

  it("requires SDK cancel to exist, succeed, and return a non-rejected status before mutating trace", async () => {
    const traceStore = new TraceStore(makeTempDir("lm-replace-cancel-"));
    traceStore.save(makeSeedTrace("run-1", "pr-review-watch", "running"));

    let started = false;
    await expect(
      executeReplaceRunHandoff({
        replaceRunId: "run-1",
        workflowName: "pr-review-watch",
        inputs: {},
        traceStore,
        sdk: { getRunDetail: async () => ({ status: "running" }) }, // cancel missing
        inFlightReplacements: new Set(),
        onCancelled: () => {},
        startNewRun: async () => {
          started = true;
          return "new";
        },
      }),
    ).rejects.toMatchObject({ status: 409 });

    await expect(
      executeReplaceRunHandoff({
        replaceRunId: "run-1",
        workflowName: "pr-review-watch",
        inputs: {},
        traceStore,
        sdk: {
          getRunDetail: async () => ({ status: "running" }),
          cancel: async () => {
            throw new Error("cancel boom");
          },
        },
        inFlightReplacements: new Set(),
        onCancelled: () => {},
        startNewRun: async () => {
          started = true;
          return "new";
        },
      }),
    ).rejects.toMatchObject({ status: 502 });

    // Non-cancelled status envelope from sdk.cancel must reject before mutating
    await expect(
      executeReplaceRunHandoff({
        replaceRunId: "run-1",
        workflowName: "pr-review-watch",
        inputs: {},
        traceStore,
        sdk: {
          getRunDetail: async () => ({ status: "running" }),
          cancel: async () => ({ status: "completed" }),
        },
        inFlightReplacements: new Set(),
        onCancelled: () => {},
        startNewRun: async () => {
          started = true;
          return "new";
        },
      }),
    ).rejects.toMatchObject({ status: 409 });

    expect(started).toBe(false);
    expect(traceStore.load("run-1")?.domainStatus).toBe("running");
    expect(traceStore.load("run-1")?.superseded).toBeUndefined();
    expect(traceStore.load("run-1")?.scheduleState.kind).toBe("armed");
  });

  it("A1: rejects replacement with 409 during >250ms pending resume admission and forces sdk.cancel when locally active", async () => {
    const traceStore = new TraceStore(makeTempDir("lm-replace-resume-window-"));
    traceStore.save(makeSeedTrace("run-resuming", "pr-review-watch", "halted"));

    // 1. Pending resume admission window (>250ms before host admits attempt) must reject with 409 without mutating trace
    await expect(
      executeReplaceRunHandoff({
        replaceRunId: "run-resuming",
        workflowName: "pr-review-watch",
        inputs: {},
        traceStore,
        sdk: { getRunDetail: async () => ({ status: "halted" }), cancel: async () => ({ status: "cancelled" }) },
        inFlightReplacements: new Set(),
        isResumePending: (id) => id === "run-resuming",
        onCancelled: () => {},
        startNewRun: async () => ({ runId: "should-not-start" }),
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(traceStore.load("run-resuming")?.domainStatus).toBe("halted");
    expect(traceStore.load("run-resuming")?.superseded).toBeUndefined();

    // 2. When locally active (activeResumes/enteredAttemptRuns) while SDK still reports "halted",
    //    effectiveStatus must be treated as "running" so sdk.cancel is invoked and verified.
    let cancelCalls = 0;
    const res = await executeReplaceRunHandoff({
      replaceRunId: "run-resuming",
      workflowName: "pr-review-watch",
      inputs: {},
      traceStore,
      sdk: {
        getRunDetail: async () => ({ status: "halted" }),
        cancel: async () => {
          cancelCalls += 1;
          return { status: "cancelled" };
        },
      },
      inFlightReplacements: new Set(),
      isResumePending: () => false,
      isLocallyActive: (id) => id === "run-resuming",
      onCancelled: () => {},
      startNewRun: async () => ({ runId: "run-replacement" }),
    });
    expect(cancelCalls).toBe(1);
    expect(res).toEqual({ runId: "run-replacement" });
    expect(traceStore.load("run-resuming")?.superseded).toBe(true);
    expect(traceStore.load("run-resuming")?.supersededByRunId).toBe("run-replacement");
  });

  it("marks halted runs permanently superseded/cancelled even when SDK still reports halted+canResume, and tags replacedStopped on start failure", async () => {
    const traceStore = new TraceStore(makeTempDir("lm-replace-halted-"));
    traceStore.save(makeSeedTrace("run-halted", "pr-review-watch", "halted"));
    const cancelled: string[] = [];

    let caught: unknown = null;
    try {
      await executeReplaceRunHandoff({
        replaceRunId: "run-halted",
        workflowName: "pr-review-watch",
        inputs: {},
        traceStore,
        sdk: { getRunDetail: async () => null },
        inFlightReplacements: new Set(),
        onCancelled: (id) => cancelled.push(id),
        startNewRun: async () => {
          throw new Error("start exploded");
        },
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(HttpError);
    const httpErr = caught as HttpError;
    expect(httpErr.status).toBe(502);
    expect(httpErr.extra).toEqual({ replacedStopped: true });
    expect(cancelled).toEqual(["run-halted"]);

    const loaded = traceStore.load("run-halted");
    expect(loaded?.domainStatus).toBe("cancelled");
    expect(loaded?.superseded).toBe(true);
    expect(typeof loaded?.replacedAt).toBe("string");
    expect(loaded?.scheduleState.kind).toBe("stopped");

    // mergeRunSummaries must keep superseded/cancelled runs permanently cancelled with canResume: false
    const merged = mergeRunSummaries(
      [
        {
          runId: "run-halted",
          workflowName: "loadmaster-run",
          status: "halted",
          createdAt: "2026-12-07T18:00:00.000Z",
          updatedAt: "2026-12-07T18:05:00.000Z",
          canResume: true,
        } as never,
      ],
      traceStore.listSummaries(),
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]?.domainStatus).toBe("cancelled");
    expect(merged[0]?.canResume).toBe(false);
    expect(merged[0]?.superseded).toBe(true);
  });

  it("A4: projects fresher post-stop committed cursor on same PR and resets fingerprint when PR target changes", async () => {
    const traceStore = new TraceStore(makeTempDir("lm-replace-cursor-"));
    const targetSchema = {
      type: "object" as const,
      properties: {
        prUrl: { type: "string" as const },
        lastReviewedHeadSha: { type: "string" as const },
        lastDiscussionFingerprint: { type: "string" as const, default: "baseline" },
        pollMinutes: { type: "number" as const },
      },
    };

    const activeTrace = makeSeedTrace("run-live", "pr-review-watch", "running", {
      inputs: {
        prUrl: "https://github.com/example-org/example-repo/pull/1775",
        lastReviewedHeadSha: "sha-old-1",
        lastDiscussionFingerprint: "fp-old-1",
        pollMinutes: 1,
      },
      visits: [
        {
          seq: 1,
          attempt: 1,
          visitKey: "root/poll_pr:1",
          submachinePath: "root",
          stateId: "poll_pr",
          stateType: "action",
          visitOrdinal: 1,
          startedAt: "2026-12-07T18:01:00.000Z",
          completedAt: "2026-12-07T18:01:01.000Z",
          input: {},
          outcome: "unchanged",
          output: { headSha: "sha-old-1", discussionFingerprint: "fp-old-1" },
          replayed: false,
        },
      ],
    });
    traceStore.save(activeTrace);

    let launchedInputs: Record<string, unknown> | null = null;
    const res = await executeReplaceRunHandoff({
      replaceRunId: "run-live",
      workflowName: "pr-review-watch",
      // User opened edit modal when sha-old-1 was latest; before cancel completes, a wake finishes with sha-fresh-2
      inputs: {
        prUrl: "https://github.com/example-org/example-repo/pull/1775",
        lastReviewedHeadSha: "sha-old-1",
        lastDiscussionFingerprint: "fp-old-1",
        pollMinutes: 30,
      },
      targetInputSchema: targetSchema,
      traceStore,
      sdk: {
        getRunDetail: async () => ({ status: "running" }),
        cancel: async () => {
          // Simulate a wake completing right before cancel takes effect
          const latest = traceStore.load("run-live")!;
          latest.visits.push({
            seq: 2,
            attempt: 1,
            visitKey: "root/wake_reviewer:1",
            submachinePath: "root",
            stateId: "wake_reviewer",
            stateType: "submachine",
            visitOrdinal: 1,
            startedAt: "2026-12-07T18:02:00.000Z",
            completedAt: "2026-12-07T18:02:05.000Z",
            input: {},
            outcome: "done",
            output: { headSha: "sha-fresh-2", discussionFingerprint: "fp-fresh-2" },
            replayed: false,
          });
          traceStore.save(latest);
          return { status: "cancelled" };
        },
      },
      inFlightReplacements: new Set(),
      onCancelled: () => {},
      startNewRun: async (effectiveInputs) => {
        launchedInputs = effectiveInputs;
        return { runId: "run-next-2", status: "running" };
      },
    });

    expect(res).toEqual({ runId: "run-next-2", status: "running" });
    expect(launchedInputs).toEqual({
      prUrl: "https://github.com/example-org/example-repo/pull/1775",
      lastReviewedHeadSha: "sha-fresh-2",
      lastDiscussionFingerprint: "fp-fresh-2",
      pollMinutes: 30,
    });
    expect(traceStore.load("run-live")?.supersededByRunId).toBe("run-next-2");

    // Switching to a different PR resets stale lastDiscussionFingerprint to "baseline"
    const otherPrTrace = makeSeedTrace("run-switch", "pr-review-watch", "halted", {
      inputs: {
        prUrl: "https://github.com/example-org/example-repo/pull/1775",
        lastReviewedHeadSha: "sha-fresh-2",
        lastDiscussionFingerprint: "fp-fresh-2",
        pollMinutes: 30,
      },
    });
    traceStore.save(otherPrTrace);

    let switchedInputs: Record<string, unknown> | null = null;
    await executeReplaceRunHandoff({
      replaceRunId: "run-switch",
      workflowName: "pr-review-watch",
      inputs: {
        prUrl: "https://github.com/example-org/example-repo/pull/9999",
        lastReviewedHeadSha: "",
        lastDiscussionFingerprint: "fp-fresh-2",
        pollMinutes: 30,
      },
      targetInputSchema: targetSchema,
      traceStore,
      sdk: { getRunDetail: async () => null },
      inFlightReplacements: new Set(),
      onCancelled: () => {},
      startNewRun: async (effectiveInputs) => {
        switchedInputs = effectiveInputs;
        return { runId: "run-9999", status: "running" };
      },
    });
    expect(switchedInputs).toEqual({
      prUrl: "https://github.com/example-org/example-repo/pull/9999",
      lastReviewedHeadSha: "",
      lastDiscussionFingerprint: "baseline",
      pollMinutes: 30,
    });
  });

  it("A4: seedBundledWorkflows upgrades exact known-bundled digests (LF or CRLF), archives prior revisions, and preserves user-customized v1.0.0", async () => {
    const { createHash } = await import("node:crypto");
    const root = makeTempDir("lm-seed-upgrade-");
    const globalDir = path.join(root, "user");
    const bundledDir = path.join(root, "bundled");
    fs.mkdirSync(globalDir, { recursive: true });
    fs.mkdirSync(bundledDir, { recursive: true });

    const currentBundledYaml = fs.readFileSync(
      path.resolve("workflows/pr-review-watch.yaml"),
      "utf8",
    );
    fs.writeFileSync(path.join(bundledDir, "pr-review-watch.yaml"), currentBundledYaml, "utf8");

    const sha256Lf = (text: string) =>
      createHash("sha256").update(text.replace(/\r\n/g, "\n"), "utf8").digest("hex");

    // 1. Unmodified historical v1.0.0 written with CRLF must upgrade to current bundled v1.3.0
    //    and archive the prior v1.0.0 revision in revisions/pr-review-watch/.
    const historicalV100 = `apiVersion: loadmaster/v1
kind: StateMachine
metadata:
  name: pr-review-watch
  version: "1.0.0"
  description: Stock historical watcher v1.0.0
inputs:
  schema:
    type: object
    required: [prUrl]
    properties:
      prUrl:
        type: string
      lastReviewedHeadSha:
        type: string
        default: ""
initial: done
states:
  done:
    type: terminal
    status: succeeded
`;
    const preRemediationV130 = `apiVersion: loadmaster/v1
kind: StateMachine
metadata:
  name: pr-review-watch
  version: "1.3.0"
  description: Stock pre-remediation watcher v1.3.0
inputs:
  schema:
    type: object
    required: [prUrl]
    properties:
      prUrl:
        type: string
      lastReviewedHeadSha:
        type: string
        default: ""
initial: done
states:
  done:
    type: terminal
    status: succeeded
`;
    const legacyDigests = new Set([sha256Lf(historicalV100), sha256Lf(preRemediationV130)]);

    const historicalV100Crlf = historicalV100.replace(/\r?\n/g, "\r\n");
    fs.writeFileSync(path.join(globalDir, "pr-review-watch.yaml"), historicalV100Crlf, "utf8");

    const catalog = new WorkflowCatalog({ globalDir, legacyBundledDigests: legacyDigests });
    catalog.seedBundledWorkflows(bundledDir);

    const upgradedFromV100 = catalog.get("pr-review-watch");
    expect(upgradedFromV100?.version).toBe("1.3.0");
    expect(upgradedFromV100?.definition.inputs.schema.properties).toHaveProperty(
      "lastDiscussionFingerprint",
    );
    const archivedFiles = fs.readdirSync(path.join(globalDir, "revisions", "pr-review-watch"));
    expect(archivedFiles.length).toBeGreaterThanOrEqual(2);

    // 2. Pre-remediation v1.3.0 (lacking lastDiscussionFingerprint) also upgrades cleanly
    fs.rmSync(path.join(globalDir, ".bundled-digests.json"), { force: true });
    fs.writeFileSync(path.join(globalDir, "pr-review-watch.yaml"), preRemediationV130, "utf8");
    catalog.seedBundledWorkflows(bundledDir);
    expect(catalog.get("pr-review-watch")?.definition.inputs.schema.properties).toHaveProperty(
      "lastDiscussionFingerprint",
    );

    // 3. User-customized v1.0.0 (digest NOT in KNOWN_LEGACY_BUNDLED_DIGESTS) is NEVER overwritten
    const customV100 = `apiVersion: loadmaster/v1
kind: StateMachine
metadata:
  name: pr-review-watch
  version: "1.0.0"
  description: User customized watcher
inputs:
  schema:
    type: object
    required: [prUrl]
    properties:
      prUrl:
        type: string
      lastReviewedHeadSha:
        type: string
initial: done
states:
  done:
    type: terminal
    status: succeeded
`;
    fs.rmSync(path.join(globalDir, ".bundled-digests.json"), { force: true });
    fs.writeFileSync(path.join(globalDir, "pr-review-watch.yaml"), customV100, "utf8");
    catalog.seedBundledWorkflows(bundledDir);
    expect(catalog.get("pr-review-watch")?.version).toBe("1.0.0");
    expect(catalog.get("pr-review-watch")?.description).toBe("User customized watcher");
  }, 15_000);
});

describe("Security-1 strict HTTP validation on replaceRunId and metadata PATCH", () => {
  it("returns 400 on invalid replaceRunId and non-string metadata fields", async () => {
    const root = makeTempDir("lm-http-strict-");
    const catalog = new WorkflowCatalog({
      globalDir: path.join(root, "user"),
    });
    const traceStore = new TraceStore(path.join(root, "traces"));
    const bridge: LoadmasterHostBridge = {
      sessionId: "sess-1",
      catalog,
      traceStore,
      getUiState: () => ({
        activeTab: "run",
        selectedRunId: null,
        selectedWorkflowName: null,
        activeDraft: null,
      }),
      setUiState: () => {},
      startWorkflowRun: async () => ({ runId: "r1", status: "running", bundleDigest: "d1" }),
      resumeWorkflowRun: async () => ({ runId: "r1", status: "running" }),
      pauseWorkflowRun: async (runId) => ({ runId, paused: true }),
      cancelWorkflowRun: async (runId) => ({ runId, cancelled: true }),
      stopRunSchedule: (runId) => ({ runId, stopped: true }),
      listSdkRuns: async () => [],
      getSdkRunDetail: async () => null,
      proposeDraft: () => {
        throw new Error("unused");
      },
      approveDraft: async () => {
        throw new Error("unused");
      },
      discardDraft: (draftId) => ({ draftId, discarded: true }),
    };

    const server = await startLoadmasterServer(bridge, path.join(root, "canvas"));
    try {
      const headers = {
        "Content-Type": "application/json",
        "X-Loadmaster-Token": server.authToken,
      };

      const badReplace = await fetch(`${server.url}/api/runs/start`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          workflowName: "pr-review-watch",
          expectedDigest: "abc",
          replaceRunId: 12345,
        }),
      });
      expect(badReplace.status).toBe(400);

      const blankReplace = await fetch(`${server.url}/api/runs/start`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          workflowName: "pr-review-watch",
          expectedDigest: "abc",
          replaceRunId: "   ",
        }),
      });
      expect(blankReplace.status).toBe(400);

      const badCatalogMeta = await fetch(`${server.url}/api/catalog/pr-review-watch/metadata`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ title: 42 }),
      });
      expect(badCatalogMeta.status).toBe(400);

      const badDraftMeta = await fetch(`${server.url}/api/drafts/draft-1/metadata`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ version: 123 }),
      });
      expect(badDraftMeta.status).toBe(400);
    } finally {
      await server.close();
    }
  });
});
