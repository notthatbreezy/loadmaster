import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  fetchPullRequestHead,
  pollPullRequest,
  type GitHubApiClient,
} from "../src/actions/github-pr.js";
import { parseStateMachineYaml } from "../src/definition/parser.js";
import { extractGateProposal } from "../src/canvas/gate-proposal.js";
import type { JsonValue } from "../src/definition/types.js";
import {
  runPinnedBundle,
  type WorkflowRuntimeAdapter,
} from "../src/engine/interpreter.js";
import { computeNextWaitTarget } from "../src/scheduling/schedule.js";
import { WorkflowCatalog } from "../src/storage/catalog.js";
import { TraceStore } from "../src/storage/trace-store.js";

const REPO_WORKFLOWS = path.resolve(process.cwd(), "workflows");

class PauseInterrupt extends Error {
  constructor(readonly pauseKey: string) {
    super(`PAUSED:${pauseKey}`);
  }
}

function createMockRuntime(runId: string) {
  const journal = new Map<string, JsonValue>();
  const resumedPauses = new Set<string>();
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
    async pause(key) {
      if (resumedPauses.has(key)) {
        return;
      }
      resumedPauses.add(key);
      throw new PauseInterrupt(key);
    },
    phase() {},
    log() {},
  });

  return { makeAdapter, journal, stepExecutions };
}

function createMockGitHubClient(snapshots: Array<{
  headSha: string;
  state: "open" | "closed";
  merged: boolean;
  commentBody: string;
  commentUpdatedAt: string;
}>): { client: GitHubApiClient; calls: number } {
  let pollIdx = 0;
  let calls = 0;
  const client: GitHubApiClient = {
    async getJson<T = unknown>(_host: string, _endpoint: string): Promise<T> {
      const snap = snapshots[Math.min(pollIdx, snapshots.length - 1)]!;
      calls += 1;
      return {
        number: 42,
        title: "Add Loadmaster engine",
        state: snap.state,
        merged: snap.merged,
        draft: false,
        html_url: "https://github.com/example-org/example-repo/pull/42",
        updated_at: snap.commentUpdatedAt,
        head: { sha: snap.headSha, ref: "feat/loadmaster" },
        base: { ref: "main" },
      } as T;
    },
    async getPaginatedArray<T = Record<string, unknown>>(
      _host: string,
      endpoint: string,
    ): Promise<T[]> {
      const snap = snapshots[Math.min(pollIdx, snapshots.length - 1)]!;
      if (endpoint.includes("/issues/42/comments")) {
        return [
          {
            id: 101,
            user: { login: "reviewer1" },
            body: snap.commentBody,
            created_at: "2026-04-01T10:00:00Z",
            updated_at: snap.commentUpdatedAt,
            html_url: "https://github.com/example-org/example-repo/pull/42#issuecomment-101",
          },
        ] as unknown as T[];
      }
      if (endpoint.includes("/pulls/42/reviews")) {
        pollIdx += 1;
      }
      return [] as T[];
    },
  };
  return {
    client,
    get calls() {
      return calls;
    },
  };
}

describe("Loadmaster durable interpreter, replay determinism, and PR watcher invariants", () => {
  it.each(["brief", "example"] as const)(
    "seeds getting-started and preserves %s context through revision and human approval",
    async (mode) => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lm-getting-started-"));
      try {
        const catalog = new WorkflowCatalog({ globalDir: path.join(tmpDir, "cat") });
        catalog.seedBundledWorkflows(REPO_WORKFLOWS);
        const resolved = catalog.resolveBundle("getting-started");
        if (!resolved.ok) throw new Error(resolved.error);

        const runId = `getting-started-${mode}`;
        const traceStore = new TraceStore(path.join(tmpDir, "runs"));
        const mockRuntime = createMockRuntime(runId);
        const prompts: string[] = [];
        const topic = mode === "example" ? "How a state machine works" : "Why leaves change color";
        const run = () => runPinnedBundle({
          runtime: {
            ...mockRuntime.makeAdapter(),
            async pause(key) { throw new PauseInterrupt(key); },
          },
          sessionId: "getting-started-owner",
          bundle: resolved.bundle,
          rawInputs: mode === "example" ? {} : { topic, mode },
          traceStore,
          githubClient: {
            async getJson() { throw new Error("This sample must not use GitHub"); },
            async getPaginatedArray() { throw new Error("This sample must not use GitHub"); },
          },
          wakeOwningSession: async (prompt) => {
            prompts.push(prompt);
            return { messageId: `explanation-${prompts.length}` };
          },
        });
        const complete = (
          stateId: string,
          outcome: string,
          output?: JsonValue,
          note?: string,
        ) => {
          const trace = traceStore.load(runId);
          const gate = trace?.pendingGate;
          if (!trace || !gate) throw new Error("Expected a pending gate");
          expect(gate.stateId).toBe(stateId);
          traceStore.save({
            ...trace,
            gateResolutions: {
              ...trace.gateResolutions,
              [gate.visitKey]: {
                outcome,
                output: output === undefined ? gate.currentInput ?? {} : output,
                ...(note === undefined ? {} : { note }),
                completedAt: new Date().toISOString(),
                completedBy: gate.kind === "checkpoint" ? "user" : "agent",
              },
            },
          });
          return gate;
        };

        await expect(run()).rejects.toThrow(PauseInterrupt);
        expect(prompts).toHaveLength(1);
        expect(prompts[0]).toContain("Show the complete explanation visibly in this chat BEFORE completing");
        expect(prompts[0]).toContain(mode === "brief"
          ? "two or three short sentences" : "one small, concrete example");
        const draft = "A first explanation.";
        complete("explain", "completed", { status: "ready", draft });

        await expect(run()).rejects.toThrow(PauseInterrupt);
        const gate = complete("review", "revise", undefined, "  Make it easier for a beginner.  ");
        expect(gate.kind).toBe("checkpoint");
        if (gate.kind !== "checkpoint") throw new Error("Expected a checkpoint");
        expect(gate.humanOnly).toBe(true);
        expect(gate.currentInput).toMatchObject({ topic, mode, draft, checkpointNote: "" });
        const proposal = extractGateProposal(gate.currentInput);
        expect(proposal.proposedActions).not.toHaveLength(0);
        expect(proposal.rawJson).toContain(draft);

        await expect(run()).rejects.toThrow(PauseInterrupt);
        const revisionGate = traceStore.load(runId)?.pendingGate;
        expect(revisionGate?.currentInput).toMatchObject({
          topic,
          mode,
          previousDraft: draft,
          checkpointNote: "Make it easier for a beginner.",
        });
        expect(prompts).toHaveLength(2);
        expect(prompts[1]).toContain(draft);
        expect(prompts[1]).toContain("Make it easier for a beginner.");
        const revisedDraft = "An improved explanation with simpler language.";
        complete("explain", "completed", { status: "ready", draft: revisedDraft });

        await expect(run()).rejects.toThrow(PauseInterrupt);
        expect(complete("review", "revise").currentInput).toMatchObject({
          topic, mode, draft: revisedDraft, checkpointNote: "",
        });
        await expect(run()).rejects.toThrow(PauseInterrupt);
        expect(traceStore.load(runId)?.pendingGate?.currentInput).toMatchObject({
          topic, mode, previousDraft: revisedDraft, checkpointNote: "",
        });
        expect(prompts).toHaveLength(3);
        expect(prompts[2]).not.toContain("Make it easier for a beginner.");
        const finalDraft = "A final explanation.";
        complete("explain", "completed", { status: "ready", draft: finalDraft });
        await expect(run()).rejects.toThrow(PauseInterrupt);
        const approved = {
          topic, mode, draft: finalDraft, checkpointNote: "",
        };
        expect(complete("review", "approve").currentInput).toMatchObject(approved);
        const result = await run();
        expect(result.status).toBe("succeeded");
        expect(result.output).toEqual(approved);
        const trace = traceStore.load(runId);
        expect(trace?.visits.filter((v) => v.stateId === "choose_format").map((v) => v.outcome))
          .toEqual([mode, mode, mode]);
        expect(trace?.visits.filter((v) => v.stateId === "review").map((v) => v.outcome))
          .toEqual(["revise", "revise", "approve"]);
        expect(prompts).toHaveLength(3);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  it.each<{ label: string; output: JsonValue; error: string }>([
    { label: "empty explanation", output: { status: "ready", draft: "" }, error: "outputSchema" },
    { label: "reported blocker", output: { status: "unable", error: "Unable to explain this topic." }, error: "Unable to explain this topic." },
  ])("fails getting-started explicitly on $label", async ({ output, error }) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lm-getting-started-failure-"));
    try {
      const catalog = new WorkflowCatalog({ globalDir: path.join(tmpDir, "cat") });
      catalog.seedBundledWorkflows(REPO_WORKFLOWS);
      const resolved = catalog.resolveBundle("getting-started");
      if (!resolved.ok) throw new Error(resolved.error);
      const runId = "getting-started-invalid-draft";
      const traceStore = new TraceStore(path.join(tmpDir, "runs"));
      const result = await runPinnedBundle({
        runtime: createMockRuntime(runId).makeAdapter(),
        sessionId: "getting-started-owner",
        bundle: resolved.bundle,
        rawInputs: {},
        traceStore,
        githubClient: {
          async getJson() { throw new Error("This sample must not use GitHub"); },
          async getPaginatedArray() { throw new Error("This sample must not use GitHub"); },
        },
        wakeOwningSession: async () => {
          const trace = traceStore.load(runId);
          const gate = trace?.pendingGate;
          if (!trace || !gate) throw new Error("Expected a pending session task");
          traceStore.save({
            ...trace,
            gateResolutions: {
              [gate.visitKey]: {
                outcome: "completed",
                output,
                completedAt: new Date().toISOString(),
                completedBy: "agent",
              },
            },
          });
          return { messageId: "invalid-draft" };
        },
      });
      expect(result.status).toBe("failed");
      expect(result.terminalStateId).toBe("failed");
      expect(result.output).toMatchObject({ error: expect.stringContaining(error) });
      expect(traceStore.load(runId)?.visits.some((v) => v.stateId === "review")).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("runs pr-review-watch with immediate steering wakes and polls continuously without checkpoint pause", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lm-run-"));
    try {
      const catalog = new WorkflowCatalog({ globalDir: path.join(tmpDir, "cat") });
      catalog.seedBundledWorkflows(REPO_WORKFLOWS);
      const resolved = catalog.resolveBundle("pr-review-watch");
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) return;

      const traceStore = new TraceStore(path.join(tmpDir, "runs"));
      const mockGh = createMockGitHubClient([
        // Poll 1: headSha changed -> triggers wake_reviewer (immediate steering) -> wait_poll
        {
          headSha: "aaa1111",
          state: "open",
          merged: false,
          commentBody: "Initial comment",
          commentUpdatedAt: "2026-04-01T10:00:00Z",
        },
        // Poll 2: merged -> notify_closed -> done
        {
          headSha: "aaa1111",
          state: "closed",
          merged: true,
          commentBody: "LGTM, merging",
          commentUpdatedAt: "2026-04-01T10:05:00Z",
        },
      ]);

      const sentPrompts: Array<{ prompt: string; deliveryMode?: string }> = [];
      const mockRuntime = createMockRuntime("run-watch-1");

      const watchInputs = {
        prUrl: "https://github.com/example-org/example-repo/pull/42",
        lastReviewedHeadSha: "0000000",
        pollMinutes: 0.25,
      };

      let fakeNow = Date.now();
      const finalResult = await runPinnedBundle({
        runtime: mockRuntime.makeAdapter(),
        sessionId: "sess-1",
        bundle: resolved.bundle,
        rawInputs: watchInputs,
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

      expect(finalResult.status).toBe("succeeded");
      expect(finalResult.terminalStateId).toBe("done");
      expect(mockGh.calls).toBe(2);
      expect(sentPrompts.length).toBe(2);
      expect(sentPrompts[0]?.prompt).toContain("pull/42");
      expect(sentPrompts[0]?.deliveryMode).toBe("immediate");
      expect(sentPrompts[1]?.deliveryMode).toBe("immediate");

      const finalTrace = traceStore.load("run-watch-1")!;
      expect(finalTrace.domainStatus).toBe("succeeded");
      expect(finalTrace.outbox.length).toBe(2);
      expect(finalTrace.visits.some((v) => v.submachinePath === "root/wake_reviewer:1")).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("replays a checkpoint workflow across pause/resume without duplicating owning-session wakes", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lm-checkpoint-"));
    try {
      const checkpointYaml = `
apiVersion: loadmaster/v1
kind: StateMachine
metadata:
  name: checkpoint-replay-test
  version: "1.0.0"
  description: Verify checkpoint pause/resume replay determinism
inputs:
  schema:
    type: object
    properties: {}
initial: notify_first
states:
  notify_first:
    type: action
    action: session.wake
    with:
      promptTemplate: "First wake before gate"
      deliveryMode: immediate
    transitions:
      woken: human_gate
      failure: failed
  human_gate:
    type: checkpoint
    prompt: "Wait for operator resume"
    transitions:
      resumed: done
  done:
    type: terminal
    status: succeeded
  failed:
    type: terminal
    status: failed
`;
      const parsed = parseStateMachineYaml(checkpointYaml);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;

      const bundle = {
        engineFormatVersion: 1 as const,
        rootName: "checkpoint-replay-test",
        rootVersion: "1.0.0",
        rootDigest: "digest-checkpoint-1",
        bundleDigest: "digest-checkpoint-1",
        rootYaml: checkpointYaml,
        root: parsed.value,
        submachines: {},
      };
      const traceStore = new TraceStore(path.join(tmpDir, "runs"));
      const mockRuntime = createMockRuntime("run-replay-1");
      const mockGh = createMockGitHubClient([]);
      const sentPrompts: string[] = [];

      await expect(
        runPinnedBundle({
          runtime: mockRuntime.makeAdapter(),
          sessionId: "sess-1",
          bundle,
          rawInputs: {},
          traceStore,
          githubClient: mockGh.client,
          wakeOwningSession: async (prompt) => {
            sentPrompts.push(prompt);
            return { messageId: `msg-${sentPrompts.length}` };
          },
        }),
      ).rejects.toThrow(PauseInterrupt);

      expect(sentPrompts.length).toBe(1);
      expect(traceStore.load("run-replay-1")?.domainStatus).toBe("paused");

      const resumed = await runPinnedBundle({
        runtime: mockRuntime.makeAdapter(),
        sessionId: "sess-1",
        bundle,
        rawInputs: {},
        traceStore,
        githubClient: mockGh.client,
        wakeOwningSession: async (prompt) => {
          sentPrompts.push(prompt);
          return { messageId: `msg-${sentPrompts.length}` };
        },
        attempt: 2,
      });

      expect(resumed.status).toBe("succeeded");
      expect(resumed.terminalStateId).toBe("done");
      expect(sentPrompts.length).toBe(1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports wait states with minutes and fetches PR head commits via fetchPullRequestHead", async () => {
    const res = computeNextWaitTarget({ minutes: 5 }, 1_000_000);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.target.delayMs).toBe(300_000);
      expect(res.target.expression).toBe("5m");
    }
    const invalid = computeNextWaitTarget({ seconds: 10, minutes: 1 }, 1_000_000);
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.error).toMatch(/more than one of "seconds", "minutes", or "cron"/i);
    }

    const mockGh = createMockGitHubClient([
      {
        headSha: "deadbeef12345678",
        state: "open",
        merged: false,
        commentBody: "",
        commentUpdatedAt: "2026-04-01T10:00:00Z",
      },
    ]);
    const head = await fetchPullRequestHead(
      "https://github.com/example-org/example-repo/pull/42",
      mockGh.client,
    );
    expect(head.headSha).toBe("deadbeef12345678");
    expect(head.prNumber).toBe(42);
    expect(head.host).toBe("github.com");
  });

  it("detects edited PR comments even when comment count and headSha are unchanged", async () => {
    const mockGh = createMockGitHubClient([
      {
        headSha: "abcdef1234",
        state: "open",
        merged: false,
        commentBody: "Please fix typo on line 10",
        commentUpdatedAt: "2026-04-01T10:00:00Z",
      },
      {
        headSha: "abcdef1234",
        state: "open",
        merged: false,
        commentBody: "Please fix typo on line 10 AND add a test",
        commentUpdatedAt: "2026-04-01T10:02:00Z",
      },
    ]);

    const first = await pollPullRequest(
      {
        prUrl: "https://github.com/example-org/example-repo/pull/42",
        cursorHeadSha: "",
        cursorFingerprint: "",
      },
      mockGh.client,
    );
    expect(first.outcome).toBe("unchanged");

    const second = await pollPullRequest(
      {
        prUrl: "https://github.com/example-org/example-repo/pull/42",
        cursorHeadSha: String(first.output.headSha),
        cursorFingerprint: String(first.output.discussionFingerprint),
      },
      mockGh.client,
    );
    expect(second.outcome).toBe("updated");
    expect(second.output.discussionFingerprint).not.toBe(first.output.discussionFingerprint);
    expect(second.output.headSha).toBe(first.output.headSha);
  });

  it("exits wait states cleanly when schedule is stopped by owner", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lm-stop-"));
    try {
      const catalog = new WorkflowCatalog({ globalDir: path.join(tmpDir, "cat") });
      catalog.seedBundledWorkflows(REPO_WORKFLOWS);
      const resolved = catalog.resolveBundle("pr-review-watch");
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) return;

      const traceStore = new TraceStore(path.join(tmpDir, "runs"));
      const mockGh = createMockGitHubClient([
        {
          headSha: "1234567",
          state: "open",
          merged: false,
          commentBody: "hi",
          commentUpdatedAt: "2026-04-01T10:00:00Z",
        },
      ]);
      const mockRuntime = createMockRuntime("run-stop-1");

      // Stop schedule right after wake_reviewer completes so wait_poll exits immediately
      const result = await runPinnedBundle({
        runtime: mockRuntime.makeAdapter(),
        sessionId: "sess-stop",
        bundle: resolved.bundle,
        rawInputs: {
          prUrl: "https://github.com/example-org/example-repo/pull/42",
          lastReviewedHeadSha: "0000000",
          pollMinutes: 5,
        },
        traceStore,
        githubClient: mockGh.client,
        wakeOwningSession: async () => {
          traceStore.markScheduleStopped("run-stop-1", "Owner disarmed watch.");
          return { messageId: "msg-stop-1" };
        },
      });

      expect(result.status).toBe("succeeded");
      expect(result.terminalStateId).toBe("done");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("validates 5-field cron expressions and IANA timezones", () => {
    const fixedNow = Date.parse("2026-04-15T14:00:00Z");
    const ok = computeNextWaitTarget(
      { cron: "*/15 9-17 * * 1-5", timezone: "America/Los_Angeles" },
      fixedNow,
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.target.targetAtMs).toBeGreaterThan(fixedNow);
      expect(ok.target.mode).toBe("cron");
    }

    const badTz = computeNextWaitTarget({ cron: "*/15 * * * *", timezone: "Mars/Olympus" }, fixedNow);
    expect(badTz.ok).toBe(false);

    const badCron = computeNextWaitTarget({ cron: "not a cron", timezone: "UTC" }, fixedNow);
    expect(badCron.ok).toBe(false);
  });

  it("retries transient TLS/transport reads inside pr-review-watch without dropping or duplicating a discussion-only delta and replays safely", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lm-tls-retry-"));
    try {
      const catalog = new WorkflowCatalog({ globalDir: path.join(tmpDir, "cat") });
      catalog.seedBundledWorkflows(REPO_WORKFLOWS);
      const resolved = catalog.resolveBundle("pr-review-watch");
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) return;

      const traceStore = new TraceStore(path.join(tmpDir, "runs"));
      const mockRuntime = createMockRuntime("run-tls-retry-1");

      // Logical poll timeline:
      // Poll 1: baseline (head aaa1111, comment v1) -> unchanged
      // Poll 2: PR metadata read fails twice with TLS handshake timeout, succeeds unchanged -> silent
      // Poll 3: paginated issue comments & reviewThreads hit TLS handshake timeout while a
      //         discussion-only delta arrives (same head aaa1111, new comment v2) -> wakes ONCE
      // Poll 4: PR metadata hits TLS handshake timeout again (proves per-poll budget reset),
      //         then succeeds merged -> closes cleanly
      let prPollIndex = 0;
      let poll2MetadataFailures = 0;
      let poll3CommentsFailures = 0;
      let poll3ThreadsFailures = 0;
      let poll4MetadataFailures = 0;
      let totalClientCalls = 0;

      const ghClient: GitHubApiClient = {
        async getJson<T = unknown>(): Promise<T> {
          totalClientCalls += 1;
          if (prPollIndex === 1 && poll2MetadataFailures < 2) {
            poll2MetadataFailures += 1;
            throw new Error(
              'gh api failed: Get "https://api.github.com/repos/example-org/example-repo/pulls/1799": net/http: TLS handshake timeout',
            );
          }
          if (prPollIndex === 3 && poll4MetadataFailures < 2) {
            poll4MetadataFailures += 1;
            throw new Error(
              'gh api failed: Get "https://api.github.com/repos/example-org/example-repo/pulls/1799": net/http: TLS handshake timeout',
            );
          }
          const currentPoll = prPollIndex;
          prPollIndex += 1;
          const isMerged = currentPoll >= 3;
          return {
            state: isMerged ? "closed" : "open",
            merged: isMerged,
            title: "PR #1799 TLS retry test",
            head: { sha: "aaa1111" },
            base: { ref: "main" },
          } as T;
        },
        async getPaginatedArray<T = Record<string, unknown>>(_host: string, endpoint: string): Promise<T[]> {
          totalClientCalls += 1;
          // prPollIndex has already incremented after getJson succeeded: 1=Poll1, 2=Poll2, 3=Poll3, 4=Poll4
          if (prPollIndex === 3 && endpoint.includes("/issues/") && poll3CommentsFailures < 2) {
            poll3CommentsFailures += 1;
            throw new Error(
              'gh api failed: Get "https://api.github.com/repos/example-org/example-repo/issues/1799/comments?per_page=100": net/http: TLS handshake timeout',
            );
          }
          if (endpoint.includes("/issues/")) {
            const items = [
              { id: 1, updated_at: "2026-04-01T10:00:00Z", body: "Initial comment" },
              ...(prPollIndex >= 3
                ? [{ id: 2, updated_at: "2026-04-01T10:15:00Z", body: "Discussion-only feedback across TLS blip" }]
                : []),
            ];
            return items as T[];
          }
          return [];
        },
        async getReviewThreads() {
          totalClientCalls += 1;
          if (prPollIndex === 3 && poll3ThreadsFailures < 1) {
            poll3ThreadsFailures += 1;
            throw new Error(
              'gh api failed: Post "https://api.github.com/graphql": net/http: TLS handshake timeout',
            );
          }
          return [{ id: "PRRT_1", isResolved: prPollIndex >= 3 }];
        },
      };

      const wakes: string[] = [];
      let fakeNow = Date.now();
      const runOpts = {
        sessionId: "sess-tls-retry",
        bundle: resolved.bundle,
        rawInputs: {
          prUrl: "https://github.com/example-org/example-repo/pull/1799",
          pollMinutes: 5,
        },
        traceStore,
        githubClient: ghClient,
        now: () => {
          fakeNow += 301_000;
          return fakeNow;
        },
        wakeOwningSession: async (prompt: string) => {
          wakes.push(prompt);
          return { messageId: `msg-tls-${wakes.length}` };
        },
      };

      const first = await runPinnedBundle({
        ...runOpts,
        runtime: mockRuntime.makeAdapter(),
      });

      expect(first.status).toBe("succeeded");
      expect(first.terminalStateId).toBe("done");
      expect(poll2MetadataFailures).toBe(2);
      expect(poll3CommentsFailures).toBe(2);
      expect(poll3ThreadsFailures).toBe(1);
      expect(poll4MetadataFailures).toBe(2);
      // Exactly 2 wakes: 1 for the discussion-only delta on Poll 3, and 1 for merged on Poll 4.
      // Poll 1 (baseline) and Poll 2 (unchanged after TLS recovery) stayed silent.
      expect(wakes.length).toBe(2);
      expect(wakes[0]).toContain("discussion updated");
      expect(wakes[0]).toContain("aaa1111");
      expect(wakes[1]).toContain("merged");

      // Replay from the persisted journal: zero extra GitHub calls and zero duplicate wakes.
      const callsBeforeReplay = totalClientCalls;
      const replayed = await runPinnedBundle({
        ...runOpts,
        runtime: mockRuntime.makeAdapter(),
      });
      expect(replayed.status).toBe("succeeded");
      expect(totalClientCalls).toBe(callsBeforeReplay);
      expect(wakes.length).toBe(2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces server rate-limit lower bounds, GraphQL/URL classification boundaries, watch exhaustion, and abort cancellation", async () => {
    const fixedNow = Date.parse("2026-12-16T14:38:00.000Z");

    // 1. Server-indicated HTTP-date Retry-After within budget waits at least the indicated delay
    const httpDateDelays: number[] = [];
    let httpDateAttempts = 0;
    const httpDateRes = await pollPullRequest(
      {
        prUrl: "https://github.com/example-org/example-repo/pull/42",
        cursorHeadSha: "abc1234",
        cursorFingerprint: "baseline",
      },
      {
        async getJson<T = unknown>(): Promise<T> {
          httpDateAttempts += 1;
          if (httpDateAttempts === 1) {
            throw new Error(
              "gh api failed: API rate limit exceeded (HTTP 429)\nRetry-After: Wed, 16 Dec 2026 14:38:45 GMT",
            );
          }
          return { state: "open", merged: false, title: "OK", head: { sha: "abc1234" } } as T;
        },
        async getPaginatedArray() {
          return [];
        },
      },
      undefined,
      {
        now: () => fixedNow,
        random: () => 0,
        sleep: async (ms) => {
          httpDateDelays.push(ms);
        },
      },
    );
    expect(httpDateRes.outcome).toBe("unchanged");
    expect(httpDateAttempts).toBe(2);
    expect(httpDateDelays).toEqual([45_000]);

    // 2. Server-indicated 120s Retry-After exceeding in-poll cap fails immediately instead of retrying early
    let earlyAttempts = 0;
    const earlyDelays: number[] = [];
    await expect(
      pollPullRequest(
        {
          prUrl: "https://github.com/example-org/example-repo/pull/42",
          cursorHeadSha: "abc1234",
          cursorFingerprint: "fp1",
        },
        {
          async getJson() {
            earlyAttempts += 1;
            throw new Error("gh api failed: API rate limit exceeded (HTTP 403)\nRetry-After: 120");
          },
          async getPaginatedArray() {
            return [];
          },
        },
        undefined,
        {
          now: () => fixedNow,
          random: () => 0,
          sleep: async (ms) => {
            earlyDelays.push(ms);
          },
        },
      ),
    ).rejects.toThrow(/120s.*2026-12-16T14:40:00\.000Z.*exceeding the 65s in-poll wait budget/);
    expect(earlyAttempts).toBe(1);
    expect(earlyDelays).toEqual([]);

    // 3. Unhinted secondary rate limit waits >=60s once and fails if still rate-limited (never 5/10/20s)
    let secondaryAttempts = 0;
    const secondaryDelays: number[] = [];
    await expect(
      pollPullRequest(
        {
          prUrl: "https://github.com/example-org/example-repo/pull/42",
          cursorHeadSha: "abc1234",
          cursorFingerprint: "fp1",
        },
        {
          async getJson() {
            secondaryAttempts += 1;
            throw new Error("gh api failed: You have exceeded a secondary rate limit (HTTP 403)");
          },
          async getPaginatedArray() {
            return [];
          },
        },
        undefined,
        {
          now: () => fixedNow,
          random: () => 0,
          sleep: async (ms) => {
            secondaryDelays.push(ms);
          },
        },
      ),
    ).rejects.toThrow(/secondary rate limit persisted after 60s wait/);
    expect(secondaryAttempts).toBe(2);
    expect(secondaryDelays).toEqual([60_000]);

    // 4. "certificate" in a repo URL does not mask a real TLS handshake timeout; real x509 error fails fast;
    //    GraphQL reviewThreads rate-limit error retries while malformed GraphQL payload fails fast
    let certUrlAttempts = 0;
    let gqlThreadAttempts = 0;
    const certUrlRes = await pollPullRequest(
      {
        prUrl: "https://github.com/acme/certificate-manager/pull/9",
        cursorHeadSha: "abc1234",
        cursorFingerprint: "baseline",
      },
      {
        async getJson<T = unknown>(): Promise<T> {
          certUrlAttempts += 1;
          if (certUrlAttempts === 1) {
            throw new Error(
              'gh api failed: Get "https://api.github.com/repos/acme/certificate-manager/pulls/9": net/http: TLS handshake timeout',
            );
          }
          return { state: "open", merged: false, title: "Cert repo", head: { sha: "abc1234" } } as T;
        },
        async getPaginatedArray() {
          return [];
        },
        async getReviewThreads() {
          gqlThreadAttempts += 1;
          if (gqlThreadAttempts === 1) {
            throw new Error(
              "GraphQL reviewThreads query returned errors: API rate limit exceeded (RATE_LIMITED); Retry-After: 5",
            );
          }
          return [];
        },
      },
      undefined,
      { random: () => 0, sleep: async () => {} },
    );
    expect(certUrlRes.outcome).toBe("unchanged");
    expect(certUrlAttempts).toBe(2);
    expect(gqlThreadAttempts).toBe(2);

    for (const nonRetryable of [
      new Error('gh api failed: tls: failed to verify certificate: x509: certificate signed by unknown authority'),
      new Error("GraphQL reviewThreads response missing data.repository.pullRequest.reviewThreads.nodes for a/b#1."),
    ]) {
      let attempts = 0;
      await expect(
        pollPullRequest(
          {
            prUrl: "https://github.com/example-org/example-repo/pull/42",
            cursorHeadSha: "abc1234",
            cursorFingerprint: "fp1",
          },
          {
            async getJson() {
              attempts += 1;
              throw nonRetryable;
            },
            async getPaginatedArray() {
              return [];
            },
          },
          undefined,
          { sleep: async () => {} },
        ),
      ).rejects.toThrow();
      expect(attempts).toBe(1);
    }

    // 5. Watch-level honesty: 4 consecutive failed attempts end pr-review-watch cleanly as failed
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lm-exhaust-watch-"));
    try {
      const catalog = new WorkflowCatalog({ globalDir: path.join(tmpDir, "cat") });
      catalog.seedBundledWorkflows(REPO_WORKFLOWS);
      const resolved = catalog.resolveBundle("pr-review-watch");
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) return;

      let exhaustAttempts = 0;
      let fakeNow = Date.now();
      const failedRun = await runPinnedBundle({
        runtime: createMockRuntime("run-exhaust-watch").makeAdapter(),
        sessionId: "sess-exhaust",
        bundle: resolved.bundle,
        rawInputs: { prUrl: "https://github.com/example-org/example-repo/pull/1799", pollMinutes: 5 },
        traceStore: new TraceStore(path.join(tmpDir, "runs")),
        githubClient: {
          async getJson() {
            exhaustAttempts += 1;
            throw new Error('gh api failed: Get "https://api.github.com/...": net/http: TLS handshake timeout');
          },
          async getPaginatedArray() {
            return [];
          },
        },
        now: () => {
          fakeNow += 20_000;
          return fakeNow;
        },
        wakeOwningSession: async () => ({ messageId: "msg-unused" }),
      });
      expect(failedRun.status).toBe("failed");
      expect(failedRun.terminalStateId).toBe("failed");
      expect(exhaustAttempts).toBe(4);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 6. Cancellation aborts backoff immediately without running another attempt
    const ac = new AbortController();
    let abortAttempts = 0;
    await expect(
      pollPullRequest(
        {
          prUrl: "https://github.com/example-org/example-repo/pull/42",
          cursorHeadSha: "abc1234",
          cursorFingerprint: "fp1",
        },
        {
          async getJson() {
            abortAttempts += 1;
            throw new Error("gh api failed: HTTP 503 Service Unavailable");
          },
          async getPaginatedArray() {
            return [];
          },
        },
        ac.signal,
        {
          sleep: async (_ms, sig) => {
            ac.abort();
            if (sig?.aborted) {
              const e = new Error("Wait cancelled by signal.");
              e.name = "AbortError";
              throw e;
            }
          },
        },
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(abortAttempts).toBe(1);
  });
});
