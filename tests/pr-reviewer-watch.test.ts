import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { GitHubApiClient, ReviewThreadItem } from "../src/actions/github-pr.js";
import { extractCommittedCursorPair } from "../src/definition/cursor.js";
import { parseStateMachineYaml } from "../src/definition/parser.js";
import { validateAgainstSchema } from "../src/definition/schema.js";
import type { JsonValue } from "../src/definition/types.js";
import {
  runPinnedBundle,
  type WorkflowRuntimeAdapter,
} from "../src/engine/interpreter.js";
import { WorkflowCatalog } from "../src/storage/catalog.js";
import { TraceStore } from "../src/storage/trace-store.js";

const REPO_WORKFLOWS = path.resolve(process.cwd(), "workflows");
const WORKFLOW_PATH = path.join(REPO_WORKFLOWS, "pr-reviewer-watch.yaml");
const PR_URL = "https://github.com/example-org/example-repo/pull/108";

interface MockPrSnapshot {
  readonly headSha?: string;
  readonly state?: "open" | "closed";
  readonly merged?: boolean;
  readonly commentBody?: string;
  readonly commentUpdatedAt?: string;
  readonly reviewThreads?: readonly ReviewThreadItem[];
  readonly throwError?: string;
}

function createMockRuntime(runId: string) {
  const journal = new Map<string, JsonValue>();
  const stepExecutions = new Map<string, number>();

  const makeAdapter = (): WorkflowRuntimeAdapter => ({
    runId,
    async step(key, producer) {
      if (journal.has(key)) {
        return journal.get(key)!;
      }
      stepExecutions.set(key, (stepExecutions.get(key) ?? 0) + 1);
      const val = await producer();
      journal.set(key, val);
      return val;
    },
    async pause() {},
    phase() {},
    log() {},
  });

  return { makeAdapter, journal, stepExecutions };
}

function createSequenceGitHubClient(snapshots: readonly MockPrSnapshot[]): {
  client: GitHubApiClient;
  readonly calls: number;
} {
  let pollIdx = 0;
  let calls = 0;

  const currentSnap = (): MockPrSnapshot =>
    snapshots[Math.min(pollIdx, snapshots.length - 1)]!;

  const client: GitHubApiClient = {
    async getJson<T = unknown>(_host: string, _endpoint: string): Promise<T> {
      const snap = currentSnap();
      calls += 1;
      if (snap.throwError) {
        pollIdx += 1;
        throw new Error(snap.throwError);
      }
      return {
        number: 108,
        title: "Reviewer watch test PR",
        state: snap.state ?? "open",
        merged: snap.merged ?? false,
        draft: false,
        html_url: PR_URL,
        updated_at: snap.commentUpdatedAt ?? "2026-12-14T10:00:00Z",
        head: { sha: snap.headSha ?? "aaa1111", ref: "feat/reviewer-watch" },
        base: { ref: "main" },
      } as T;
    },
    async getPaginatedArray<T = Record<string, unknown>>(
      _host: string,
      endpoint: string,
    ): Promise<T[]> {
      const snap = currentSnap();
      if (endpoint.includes("/issues/108/comments")) {
        return [
          {
            id: 501,
            user: { login: "author1" },
            body: snap.commentBody ?? "Initial PR description reply",
            created_at: "2026-12-14T10:00:00Z",
            updated_at: snap.commentUpdatedAt ?? "2026-12-14T10:00:00Z",
          },
        ] as unknown as T[];
      }
      return [] as T[];
    },
    async getReviewThreads(): Promise<ReviewThreadItem[]> {
      const snap = currentSnap();
      pollIdx += 1;
      return [...(snap.reviewThreads ?? [{ id: "PRRT_1", isResolved: false }])];
    },
  };

  return {
    client,
    get calls() {
      return calls;
    },
  };
}

function loadBundledReviewerWatch(tmpDir: string) {
  const catalog = new WorkflowCatalog({ globalDir: path.join(tmpDir, "cat") });
  catalog.seedBundledWorkflows(REPO_WORKFLOWS);
  const resolved = catalog.resolveBundle("pr-reviewer-watch");
  if (!resolved.ok) {
    throw new Error(`Failed to resolve pr-reviewer-watch bundle: ${resolved.error}`);
  }
  return resolved.bundle;
}

describe("pr-reviewer-watch bundled workflow", () => {
  it("parses cleanly with zero diagnostics, enforces closed authority enum and defaults, and resolves session-wake@1", () => {
    const rawYaml = fs.readFileSync(WORKFLOW_PATH, "utf8");
    const parsed = parseStateMachineYaml(rawYaml);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.value.metadata.name).toBe("pr-reviewer-watch");

    const defaultsCheck = validateAgainstSchema(
      parsed.value.inputs.schema,
      { prUrl: PR_URL },
      "/inputs",
    );
    expect(defaultsCheck.ok).toBe(true);
    if (defaultsCheck.ok) {
      expect(defaultsCheck.value).toEqual({
        prUrl: PR_URL,
        lastReviewedHeadSha: "",
        lastDiscussionFingerprint: "baseline",
        pollMinutes: 30,
        authority: "report_only",
      });
    }

    const badAuthority = validateAgainstSchema(
      parsed.value.inputs.schema,
      { prUrl: PR_URL, authority: "auto_approve" },
      "/inputs",
    );
    expect(badAuthority.ok).toBe(false);

    const extraProp = validateAgainstSchema(
      parsed.value.inputs.schema,
      { prUrl: PR_URL, unexpected: true },
      "/inputs",
    );
    expect(extraProp.ok).toBe(false);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lm-rw-parse-"));
    try {
      const bundle = loadBundledReviewerWatch(tmpDir);
      expect(bundle.root.metadata.name).toBe("pr-reviewer-watch");
      expect(Object.keys(bundle.submachines)).toContain("session-wake@1");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("runs immediate initial pass, silences quiet polls, wakes on head and discussion-only updates, and closes with no-write notice", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lm-rw-lifecycle-"));
    try {
      const bundle = loadBundledReviewerWatch(tmpDir);
      const traceStore = new TraceStore(path.join(tmpDir, "runs"));
      const mockGh = createSequenceGitHubClient([
        // Poll 1 (initial_poll): baseline capture with no prior cursor -> immediate initial wake
        {
          headSha: "111aaaa",
          commentBody: "Ready for re-review",
          commentUpdatedAt: "2026-12-14T10:00:00Z",
          reviewThreads: [{ id: "PRRT_1", isResolved: false }],
        },
        // Poll 2 (poll_pr): completely unchanged -> silent (no wake)
        {
          headSha: "111aaaa",
          commentBody: "Ready for re-review",
          commentUpdatedAt: "2026-12-14T10:00:00Z",
          reviewThreads: [{ id: "PRRT_1", isResolved: false }],
        },
        // Poll 3 (poll_pr): head SHA updated -> wake
        {
          headSha: "222bbbb",
          commentBody: "Ready for re-review",
          commentUpdatedAt: "2026-12-14T10:00:00Z",
          reviewThreads: [{ id: "PRRT_1", isResolved: false }],
        },
        // Poll 4 (poll_pr): discussion-only change (same head SHA, edited reply) -> wake
        {
          headSha: "222bbbb",
          commentBody: "Addressed thread 1 and rebased on main",
          commentUpdatedAt: "2026-12-14T10:05:00Z",
          reviewThreads: [{ id: "PRRT_1", isResolved: false }],
        },
        // Poll 5 (poll_pr): merged -> notify_closed (no writes) -> done
        {
          headSha: "222bbbb",
          state: "closed",
          merged: true,
          commentBody: "Addressed thread 1 and rebased on main",
          commentUpdatedAt: "2026-12-14T10:10:00Z",
          reviewThreads: [{ id: "PRRT_1", isResolved: true }],
        },
      ]);

      const sentPrompts: Array<{ prompt: string; deliveryMode?: string }> = [];
      const mockRuntime = createMockRuntime("run-rw-lifecycle");
      let fakeNow = Date.now();

      const result = await runPinnedBundle({
        runtime: mockRuntime.makeAdapter(),
        sessionId: "sess-reviewer-1",
        bundle,
        rawInputs: {
          prUrl: PR_URL,
          pollMinutes: 0.25,
        },
        traceStore,
        githubClient: mockGh.client,
        now: () => {
          fakeNow += 20_000;
          return fakeNow;
        },
        wakeOwningSession: async (prompt, opts) => {
          sentPrompts.push({ prompt, deliveryMode: opts?.deliveryMode });
          return { messageId: `msg-${sentPrompts.length}` };
        },
      });

      expect(result.status).toBe("succeeded");
      expect(result.terminalStateId).toBe("done");
      expect(mockGh.calls).toBe(5);
      // 4 wakes total: initial pass, updated head, discussion-only, merged closure. Quiet poll 2 sent 0 wakes.
      expect(sentPrompts.length).toBe(4);
      expect(sentPrompts[0]?.prompt).toContain("authority=report_only");
      expect(sentPrompts[0]?.prompt).toContain("Initial review pass on launch");
      expect(sentPrompts[0]?.prompt).toContain("ZERO GitHub writes");
      expect(sentPrompts[1]?.prompt).toContain("111aaaa -> 222bbbb");
      expect(sentPrompts[2]?.prompt).toContain("222bbbb -> 222bbbb");
      expect(sentPrompts[2]?.prompt).toContain("discussion updated");
      expect(sentPrompts[3]?.prompt).toContain("merged");
      expect(sentPrompts[3]?.prompt).toContain("Perform NO GitHub writes");

      // Verify existing cursor helper extracts the committed pair from root visits
      const trace = traceStore.load("run-rw-lifecycle")!;
      const committed = extractCommittedCursorPair(trace.visits, true);
      expect(committed?.headSha).toBe("222bbbb");
      expect(committed?.discussionFingerprint).toBeTruthy();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("emits dual-authorization act instructions when authority=act and fences untrusted summary text", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lm-rw-act-"));
    try {
      const bundle = loadBundledReviewerWatch(tmpDir);
      const traceStore = new TraceStore(path.join(tmpDir, "runs"));
      const mockGh = createSequenceGitHubClient([
        // Poll 1: head already advanced past lastReviewedHeadSha -> immediate updated wake
        {
          headSha: "999ffff",
          commentBody: "Fixed everything",
          commentUpdatedAt: "2026-12-14T11:00:00Z",
        },
        // Poll 2: closed -> done
        {
          headSha: "999ffff",
          state: "closed",
          merged: false,
          commentBody: "Closing PR",
          commentUpdatedAt: "2026-12-14T11:05:00Z",
        },
      ]);

      const sentPrompts: string[] = [];
      const mockRuntime = createMockRuntime("run-rw-act");
      let fakeNow = Date.now();

      const result = await runPinnedBundle({
        runtime: mockRuntime.makeAdapter(),
        sessionId: "sess-reviewer-act",
        bundle,
        rawInputs: {
          prUrl: PR_URL,
          lastReviewedHeadSha: "888eeee",
          pollMinutes: 0.25,
          authority: "act",
        },
        traceStore,
        githubClient: mockGh.client,
        now: () => {
          fakeNow += 20_000;
          return fakeNow;
        },
        wakeOwningSession: async (prompt) => {
          sentPrompts.push(prompt);
          return { messageId: `msg-${sentPrompts.length}` };
        },
      });

      expect(result.status).toBe("succeeded");
      expect(sentPrompts.length).toBe(2);
      const actPrompt = sentPrompts[0]!;
      expect(actPrompt).toContain("authority=act");
      expect(actPrompt).toContain("DUAL AUTHORIZATION GATE");
      expect(actPrompt).toContain("BOTH workflow authority=act AND explicit current user authorization");
      expect(actPrompt).toContain("SHA-bound approval");
      expect(actPrompt).toContain("merge-base-relative stable net patch");
      expect(actPrompt).toContain("888eeee -> 999ffff");
      // session-wake@1 fences multi-word deltaSummary as <untrusted-data>
      expect(actPrompt).toContain("<untrusted-data>");
      expect(sentPrompts[1]).toContain("closed");
      expect(sentPrompts[1]).toContain("Perform NO GitHub writes");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("recovers from transient poll failures without corrupting cursor and announces terminal failure on repeated errors", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lm-rw-fail-"));
    try {
      const bundle = loadBundledReviewerWatch(tmpDir);

      // Part A: Transient failure preserves cursor and catches next update
      const traceStoreA = new TraceStore(path.join(tmpDir, "runs-a"));
      const mockGhA = createSequenceGitHubClient([
        { headSha: "aaa1111", commentBody: "v1", commentUpdatedAt: "2026-12-14T12:00:00Z" },
        { throwError: "gh api failed: HTTP 502 Bad Gateway" },
        // After recovery, same head + same discussion -> must remain silent (proves cursor was NOT corrupted!)
        { headSha: "aaa1111", commentBody: "v1", commentUpdatedAt: "2026-12-14T12:00:00Z" },
        // Next poll has new head -> wakes with aaa1111 -> bbb2222
        { headSha: "bbb2222", commentBody: "v1", commentUpdatedAt: "2026-12-14T12:00:00Z" },
        { headSha: "bbb2222", state: "closed", merged: true, commentBody: "v1", commentUpdatedAt: "2026-12-14T12:05:00Z" },
      ]);

      const sentPromptsA: string[] = [];
      let fakeNowA = Date.now();
      const resA = await runPinnedBundle({
        runtime: createMockRuntime("run-rw-recover").makeAdapter(),
        sessionId: "sess-recover",
        bundle,
        rawInputs: { prUrl: PR_URL, pollMinutes: 0.25 },
        traceStore: traceStoreA,
        githubClient: mockGhA.client,
        now: () => {
          fakeNowA += 20_000;
          return fakeNowA;
        },
        wakeOwningSession: async (prompt) => {
          sentPromptsA.push(prompt);
          return { messageId: `msg-a-${sentPromptsA.length}` };
        },
      });

      expect(resA.status).toBe("succeeded");
      // 3 wakes: initial pass, aaa1111 -> bbb2222, merged. The post-recovery unchanged poll stayed silent.
      expect(sentPromptsA.length).toBe(3);
      expect(sentPromptsA[1]).toContain("aaa1111 -> bbb2222");

      // Part B: Persistent poll failures exhaust recovery budget (5) -> announce failure -> status=failed (no false success)
      const traceStoreB = new TraceStore(path.join(tmpDir, "runs-b"));
      const mockGhB = createSequenceGitHubClient([
        { headSha: "ccc3333", commentBody: "v1", commentUpdatedAt: "2026-12-14T12:00:00Z" },
        { throwError: "gh api failed: HTTP 503 Service Unavailable" },
      ]);

      const sentPromptsB: string[] = [];
      let fakeNowB = Date.now();
      const resB = await runPinnedBundle({
        runtime: createMockRuntime("run-rw-terminal-fail").makeAdapter(),
        sessionId: "sess-fail",
        bundle,
        rawInputs: { prUrl: PR_URL, pollMinutes: 0.25 },
        traceStore: traceStoreB,
        githubClient: mockGhB.client,
        now: () => {
          fakeNowB += 20_000;
          return fakeNowB;
        },
        wakeOwningSession: async (prompt) => {
          sentPromptsB.push(prompt);
          return { messageId: `msg-b-${sentPromptsB.length}` };
        },
      });

      expect(resB.status).toBe("failed");
      expect(resB.terminalStateId).toBe("failed");
      // 2 wakes: initial pass + terminal failure announcement
      expect(sentPromptsB.length).toBe(2);
      expect(sentPromptsB[1]).toContain("FAILED");
      expect(sentPromptsB[1]).toContain("ccc3333");
      expect(sentPromptsB[1]).toContain("503 Service Unavailable");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("replays durably without duplicating owning-session wakes", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lm-rw-replay-"));
    try {
      const bundle = loadBundledReviewerWatch(tmpDir);
      const traceStore = new TraceStore(path.join(tmpDir, "runs"));
      const mockRuntime = createMockRuntime("run-rw-replay");

      const mockGh = createSequenceGitHubClient([
        { headSha: "ddd4444", commentBody: "Initial", commentUpdatedAt: "2026-12-14T13:00:00Z" },
        { headSha: "ddd4444", state: "closed", merged: true, commentBody: "Merged", commentUpdatedAt: "2026-12-14T13:05:00Z" },
      ]);

      let wakeCount = 0;
      let fakeNow = Date.now();
      const runOnce = () =>
        runPinnedBundle({
          runtime: mockRuntime.makeAdapter(),
          sessionId: "sess-replay",
          bundle,
          rawInputs: { prUrl: PR_URL, pollMinutes: 0.25 },
          traceStore,
          githubClient: mockGh.client,
          now: () => {
            fakeNow += 20_000;
            return fakeNow;
          },
          wakeOwningSession: async () => {
            wakeCount += 1;
            return { messageId: `msg-replay-${wakeCount}` };
          },
        });

      const first = await runOnce();
      expect(first.status).toBe("succeeded");
      expect(wakeCount).toBe(2);

      // Replaying against the same journal and outbox must send zero additional wakes
      const replay = await runOnce();
      expect(replay.status).toBe("succeeded");
      expect(wakeCount).toBe(2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("announces initial launch failure without false success and exits cleanly when schedule is explicitly stopped", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lm-rw-edge-"));
    try {
      const bundle = loadBundledReviewerWatch(tmpDir);

      // Launch failure on initial_poll -> notify_failed -> failed
      const traceStoreFail = new TraceStore(path.join(tmpDir, "runs-init-fail"));
      const mockGhFail = createSequenceGitHubClient([
        { throwError: "gh api failed: HTTP 401 Unauthorized" },
      ]);
      const failPrompts: string[] = [];
      const initFailResult = await runPinnedBundle({
        runtime: createMockRuntime("run-rw-init-fail").makeAdapter(),
        sessionId: "sess-init-fail",
        bundle,
        rawInputs: { prUrl: PR_URL, pollMinutes: 0.25 },
        traceStore: traceStoreFail,
        githubClient: mockGhFail.client,
        wakeOwningSession: async (prompt) => {
          failPrompts.push(prompt);
          return { messageId: `msg-fail-${failPrompts.length}` };
        },
      });
      expect(initFailResult.status).toBe("failed");
      expect(initFailResult.terminalStateId).toBe("failed");
      expect(failPrompts.length).toBe(1);
      expect(failPrompts[0]).toContain("FAILED");
      expect(failPrompts[0]).toContain("401 Unauthorized");

      // Explicit schedule stop after initial wake -> done (succeeded) without waiting forever
      const traceStoreStop = new TraceStore(path.join(tmpDir, "runs-stop"));
      const mockGhStop = createSequenceGitHubClient([
        { headSha: "eee5555", commentBody: "Approved", commentUpdatedAt: "2026-12-14T14:00:00Z" },
      ]);
      const stopPrompts: string[] = [];
      const stopResult = await runPinnedBundle({
        runtime: createMockRuntime("run-rw-stop").makeAdapter(),
        sessionId: "sess-stop",
        bundle,
        rawInputs: { prUrl: PR_URL, pollMinutes: 30 },
        traceStore: traceStoreStop,
        githubClient: mockGhStop.client,
        wakeOwningSession: async (prompt) => {
          stopPrompts.push(prompt);
          traceStoreStop.markScheduleStopped("run-rw-stop", "Reviewer explicitly disarmed watch");
          return { messageId: `msg-stop-${stopPrompts.length}` };
        },
      });
      expect(stopResult.status).toBe("succeeded");
      expect(stopResult.terminalStateId).toBe("done");
      expect(stopPrompts.length).toBe(1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
