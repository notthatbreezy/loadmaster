import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { GitHubApiClient } from "../src/actions/github-pr.js";
import { computeStageMetrics, projectGateToRootStateId } from "../src/canvas/stage-metrics.js";
import { buildCapabilityAudit, parseStateMachineYaml } from "../src/definition/parser.js";
import type { JsonObject, JsonValue } from "../src/definition/types.js";
import {
  resolveAndValidateGateOutput,
  runPinnedBundle,
  type WorkflowAgentCallOptions,
  type WorkflowRuntimeAdapter,
} from "../src/engine/interpreter.js";
import { FollowUpResumeController } from "../src/extension/follow-up-resume.js";
import {
  MAX_GATE_NOTE_CHARS,
  startLoadmasterServer,
  type LoadmasterHostBridge,
} from "../src/extension/server.js";
import { atomicWriteFile, WorkflowCatalog } from "../src/storage/catalog.js";
import { TraceStore, type PendingGateInfo } from "../src/storage/trace-store.js";

const REPO_WORKFLOWS = path.resolve(process.cwd(), "workflows");

class PauseInterrupt extends Error {
  constructor(readonly pauseKey: string) {
    super(`PAUSED:${pauseKey}`);
  }
}

function createV11MockRuntime(
  runId: string,
  agentHandler?: (prompt: string, options?: WorkflowAgentCallOptions) => Promise<JsonValue | null>,
) {
  const journal = new Map<string, JsonValue>();
  const resumedPauses = new Set<string>();
  const agentCalls: Array<{ prompt: string; options: WorkflowAgentCallOptions | undefined }> = [];

  const makeAdapter = (): WorkflowRuntimeAdapter => ({
    runId,
    async step(key, producer) {
      if (journal.has(key)) {
        return journal.get(key)!;
      }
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
    async agent(prompt, options) {
      agentCalls.push({ prompt, options });
      if (!agentHandler) {
        return {
          mustFixCount: 0,
          shouldFixCount: 0,
          summary: "LGTM",
          findings: [],
        };
      }
      return agentHandler(prompt, options);
    },
    async parallel(tasks) {
      return Promise.all(tasks.map((t) => t()));
    },
    phase() {},
    log() {},
  });

  return { makeAdapter, journal, agentCalls };
}

function createClosedPrGitHubClient(): GitHubApiClient {
  return {
    async getJson<T = unknown>(_host: string, _endpoint: string): Promise<T> {
      return {
        number: 99,
        title: "Implement v1.1 feature",
        state: "closed",
        merged: true,
        draft: false,
        html_url: "https://github.com/octo/repo/pull/99",
        updated_at: "2026-04-01T12:00:00Z",
        head: { sha: "abc123def456", ref: "feat/v1-1" },
        base: { ref: "main" },
      } as T;
    },
    async getPaginatedArray<T = Record<string, unknown>>(): Promise<T[]> {
      return [];
    },
    async getReviewThreads() {
      return [];
    },
  };
}

describe("Loadmaster v1.1 parser, state types, stage overrides, and dev-feature-lifecycle", () => {
  it("rejects static Anthropic models in agent_pool and invalid checkpoint.options keys", () => {
    const badModelYaml = `
apiVersion: loadmaster/v1
kind: StateMachine
metadata:
  name: bad-pool
  version: "1.0.0"
inputs:
  schema:
    type: object
initial: review
states:
  review:
    type: agent_pool
    instructions: Review this plan
    models: [gpt-5, claude-opus-4]
    specialists: [correctness]
    transitions:
      clean: done
      needs_remediation: done
  done:
    type: terminal
    status: succeeded
`;
    const res1 = parseStateMachineYaml(badModelYaml);
    expect(res1.ok).toBe(false);
    if (!res1.ok) {
      expect(res1.diagnostics.some((d) => d.message.includes("Anthropic"))).toBe(true);
    }

    const badOptionYaml = `
apiVersion: loadmaster/v1
kind: StateMachine
metadata:
  name: bad-gate
  version: "1.0.0"
inputs:
  schema:
    type: object
initial: gate
states:
  gate:
    type: checkpoint
    options:
      nonexistent:
        label: Nope
    transitions:
      approve: done
  done:
    type: terminal
    status: succeeded
`;
    const res2 = parseStateMachineYaml(badOptionYaml);
    expect(res2.ok).toBe(false);
    if (!res2.ok) {
      expect(
        res2.diagnostics.some(
          (d) => d.path.includes("options") && d.message.includes("nonexistent"),
        ),
      ).toBe(true);
    }
  });

  it("parses bundled dev-feature-lifecycle.yaml v2.0.0 and reports capabilities", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lm-v11-cat-"));
    try {
      const catalog = new WorkflowCatalog({ globalDir: tmp });
      catalog.seedBundledWorkflows(REPO_WORKFLOWS);
      const resolved = catalog.resolveBundle("dev-feature-lifecycle");
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) throw new Error(resolved.error);
      const bundle = resolved.bundle;
      expect(bundle.rootName).toBe("dev-feature-lifecycle");
      expect(bundle.root.metadata.version).toBe("2.0.0");

      const audit = buildCapabilityAudit(bundle.root);
      expect(audit.hasSessionTasks).toBe(true);
      expect(audit.hasCheckpoints).toBe(true);
      expect(audit.hasAgentPools).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("enforces runtime Anthropic rejection and fail-closed null reviewer handling in agent_pool", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lm-v11-pool-"));
    try {
      const yaml = `
apiVersion: loadmaster/v1
kind: StateMachine
metadata:
  name: pool-test
  version: "1.0.0"
  description: Test agent pool runtime guards
inputs:
  schema:
    type: object
    required: [models]
    properties:
      models:
        type: array
        items:
          type: string
initial: review
states:
  review:
    type: agent_pool
    instructions: Check invariants
    models: { $bind: "/inputs/models" }
    specialists: [correctness, security]
    count: 2
    reasoningEffort: medium
    transitions:
      clean: ok
      needs_remediation: ok
      failure: failed
  ok:
    type: terminal
    status: succeeded
  failed:
    type: terminal
    status: failed
`;
      const catalog = new WorkflowCatalog({ globalDir: tmp });
      const saved = catalog.saveDefinition(yaml);
      if (!saved.ok) throw new Error(JSON.stringify(saved));
      const resolved = catalog.resolveBundle("pool-test");
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) throw new Error(resolved.error);
      const bundle = resolved.bundle;
      const traceStore = new TraceStore(path.join(tmp, "traces"));

      // 1) Runtime Anthropic model rejection
      const rt1 = createV11MockRuntime("run-anthropic");
      const res1 = await runPinnedBundle({
        sessionId: "sess-1",
        runtime: rt1.makeAdapter(),
        bundle,
        rawInputs: { models: ["gpt-5", "claude-sonnet-4"] },
        traceStore,
        githubClient: createClosedPrGitHubClient(),
        wakeOwningSession: async () => ({ messageId: "m-1" }),
      });
      expect(res1.status).toBe("failed");
      expect(rt1.agentCalls).toHaveLength(0);

      // 2) Fail-closed when a reviewer returns null
      const rt2 = createV11MockRuntime("run-null", async (_prompt, opts) => {
        if (opts?.label?.includes(":r1:")) {
          return { mustFixCount: 0, shouldFixCount: 0, summary: "ok", findings: [] };
        }
        return null;
      });
      const res2 = await runPinnedBundle({
        sessionId: "sess-1",
        runtime: rt2.makeAdapter(),
        bundle,
        rawInputs: { models: ["gpt-5", "gpt-4.1"] },
        traceStore,
        githubClient: createClosedPrGitHubClient(),
        wakeOwningSession: async () => ({ messageId: "m-2" }),
      });
      expect(res2.status).toBe("failed");
      expect(rt2.agentCalls).toHaveLength(2);
      // Verify contextTier is never set on agent_pool calls
      for (const call of rt2.agentCalls) {
        expect(call.options && "contextTier" in call.options).toBe(false);
        expect(call.options?.reasoningEffort).toBe("medium");
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("executes v1.1 agent_pool lifecycle end-to-end with stage overrides, checkpoint revisions, SoT remediation, and PR watch", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lm-v11-e2e-"));
    try {
      const catalog = new WorkflowCatalog({ globalDir: tmp });
      catalog.seedBundledWorkflows(REPO_WORKFLOWS);
      const v11Yaml = `
apiVersion: loadmaster/v1
kind: StateMachine
metadata:
  name: v11-agent-pool-lifecycle
  version: "1.0.0"
  description: v1.1 native agent_pool lifecycle regression fixture
imports:
  pr_watch: pr-review-watch@1
inputs:
  schema:
    type: object
    additionalProperties: false
    properties:
      issueUrl: { type: string, default: "" }
      roughIdea: { type: string, default: "" }
      reviewerCount: { type: integer, minimum: 1, maximum: 6, default: 3 }
      modelPool:
        type: array
        items: { type: string }
      specialists:
        type: array
        items: { type: string }
      prWatchPollMinutes: { type: number, default: 15 }
initial: scoping
states:
  scoping:
    type: session_task
    stage: { id: scoping, label: Scoping, category: agent }
    instructions: "Write a concise, actionable feature specification covering: {{roughIdea}}"
    with: { roughIdea: { $bind: "/inputs/roughIdea" } }
    outputSchema:
      type: object
      required: [specSummary]
      properties: { specSummary: { type: string } }
    transitions: { completed: human_scope_review, failure: failed }
  human_scope_review:
    type: checkpoint
    stage: { id: human_scope_review, label: Scope Review, category: human_gate }
    prompt: Review spec
    options:
      approve: { label: Approve, style: primary }
      revise: { label: Revise, style: secondary }
    transitions: { approve: implementation_planning, revise: scoping, failure: failed }
  implementation_planning:
    type: session_task
    stage: { id: implementation_planning, label: Planning, category: agent }
    instructions: "Plan feature"
    outputSchema:
      type: object
      required: [planSummary]
      properties: { planSummary: { type: string } }
    transitions: { completed: plan_candidate, failure: failed }
  plan_candidate:
    type: action
    action: data.pass
    with: { planSummary: { $bind: "/input/planSummary" } }
    transitions: { ok: plan_sot_review, failure: failed }
  plan_sot_review:
    type: agent_pool
    stage: { id: plan_sot_review, label: Plan SoT, category: sot_review }
    instructions: "Review plan: {{planSummary}}"
    with: { planSummary: { $bind: "/states/plan_candidate/output/planSummary" } }
    models: { $bind: "/inputs/modelPool" }
    specialists: { $bind: "/inputs/specialists" }
    count: { $bind: "/inputs/reviewerCount" }
    reasoningEffort: medium
    transitions: { clean: human_plan_review, needs_remediation: plan_remediation, failure: failed }
  plan_remediation:
    type: session_task
    instructions: "Remediate plan"
    outputSchema:
      type: object
      required: [planSummary]
      properties: { planSummary: { type: string } }
    transitions: { completed: plan_candidate, failure: failed }
  human_plan_review:
    type: checkpoint
    prompt: Approve plan
    options: { approve: { label: Approve, style: primary } }
    transitions: { approve: implementation, failure: failed }
  implementation:
    type: session_task
    instructions: "Implement {{planSummary}}"
    with: { planSummary: { $bind: "/states/plan_candidate/output/planSummary" } }
    outputSchema:
      type: object
      required: [implementationSummary, commitSha]
      properties:
        implementationSummary: { type: string }
        commitSha: { type: string }
    transitions: { completed: impl_candidate, failure: failed }
  impl_candidate:
    type: action
    action: data.pass
    with:
      implementationSummary: { $bind: "/input/implementationSummary" }
      commitSha: { $bind: "/input/commitSha" }
    transitions: { ok: impl_sot_review, failure: failed }
  impl_sot_review:
    type: agent_pool
    instructions: "Review impl: {{implementationSummary}}"
    with: { implementationSummary: { $bind: "/states/impl_candidate/output/implementationSummary" } }
    models: { $bind: "/inputs/modelPool" }
    specialists: { $bind: "/inputs/specialists" }
    count: { $bind: "/inputs/reviewerCount" }
    reasoningEffort: medium
    transitions: { clean: human_impl_review, needs_remediation: impl_remediation, failure: failed }
  impl_remediation:
    type: session_task
    instructions: "Remediate impl"
    outputSchema:
      type: object
      required: [implementationSummary, commitSha]
      properties:
        implementationSummary: { type: string }
        commitSha: { type: string }
    transitions: { completed: impl_candidate, failure: failed }
  human_impl_review:
    type: checkpoint
    prompt: Approve impl
    options: { approve: { label: Approve, style: primary } }
    transitions: { approve: open_pr, failure: failed }
  open_pr:
    type: session_task
    instructions: "Open PR for {{implementationSummary}}"
    with: { implementationSummary: { $bind: "/states/impl_candidate/output/implementationSummary" } }
    outputSchema:
      type: object
      required: [prUrl]
      properties: { prUrl: { type: string } }
    transitions: { completed: watch_pr, failure: failed }
  watch_pr:
    type: submachine
    machine: pr_watch
    with:
      prUrl: { $bind: "/states/open_pr/output/prUrl" }
      pollMinutes: { $bind: "/inputs/prWatchPollMinutes" }
    transitions: { succeeded: done, blocked: done, failed: failed }
  done:
    type: terminal
    status: succeeded
  failed:
    type: terminal
    status: failed
`;
      const saved = catalog.saveDefinition(v11Yaml);
      if (!saved.ok) throw new Error(JSON.stringify(saved));
      const resolved = catalog.resolveBundle("v11-agent-pool-lifecycle");
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) throw new Error(resolved.error);
      const bundle = resolved.bundle;
      const traceStore = new TraceStore(path.join(tmp, "traces"));

      const sentMessages: string[] = [];
      let planSotRound = 0;
      let implSotRound = 0;
      const planSotRound2Prompts: string[] = [];
      const implSotRound2Prompts: string[] = [];

      const rt = createV11MockRuntime("run-lifecycle-e2e", async (prompt, opts) => {
        if (opts?.label?.includes("plan_sot_review:")) {
          const isFirstRound = opts.label.includes("plan_sot_review:1:");
          if (isFirstRound && opts.label.includes(":r1:")) {
            planSotRound = 1;
            return {
              mustFixCount: 1,
              shouldFixCount: 0,
              summary: "Missing edge-case validation",
              findings: [{ severity: "must-fix", title: "Validate bounds", detail: "Check max count" }],
            };
          }
          if (!isFirstRound) {
            planSotRound = 2;
            planSotRound2Prompts.push(prompt);
          }
        }
        if (opts?.label?.includes("impl_sot_review:")) {
          const isFirstRound = opts.label.includes("impl_sot_review:1:");
          if (isFirstRound && opts.label.includes(":r1:")) {
            implSotRound = 1;
            return {
              mustFixCount: 1,
              shouldFixCount: 0,
              summary: "Missing null guard",
              findings: [{ severity: "must-fix", title: "Add null guard", detail: "Check edge case" }],
            };
          }
          if (!isFirstRound) {
            implSotRound = 2;
            implSotRound2Prompts.push(prompt);
          }
        }
        return {
          mustFixCount: 0,
          shouldFixCount: 1,
          summary: "Looks solid",
          findings: [],
        };
      });

      const ghClient = createClosedPrGitHubClient();
      let scopeRevisions = 0;
      let iterations = 0;

      const runArgs = {
        sessionId: "sess-lifecycle",
        bundle,
        rawInputs: {
          issueUrl: "https://github.com/octo/repo/issues/12",
          roughIdea: "Build Loadmaster v1.1",
          reviewerCount: 3,
          modelPool: ["gpt-5", "gpt-4.1", "gemini-2.5-pro"],
          specialists: ["correctness", "security", "type-safety"],
          prWatchPollMinutes: 15,
        },
        stageInstructionOverrides: {
          scoping: "Focus strictly on backward compatibility with v1 traces.",
        },
        traceStore,
        githubClient: ghClient,
        wakeOwningSession: async (prompt: string) => {
          sentMessages.push(prompt);
          return { messageId: `m-${sentMessages.length}` };
        },
      };

      let finalResult: Awaited<ReturnType<typeof runPinnedBundle>> | null = null;

      while (!finalResult && iterations < 25) {
        iterations += 1;
        try {
          finalResult = await runPinnedBundle({
            ...runArgs,
            runtime: rt.makeAdapter(),
          });
        } catch (err) {
          if (!(err instanceof PauseInterrupt)) throw err;
          const trace = traceStore.load("run-lifecycle-e2e");
          expect(trace?.pendingGate).toBeTruthy();
          const gate = trace!.pendingGate!;

          // Verify stageInstructionOverrides REPLACED (did not duplicate) default scoping instructions
          if (gate.stateId === "scoping") {
            expect(gate.effectiveInstructions).toContain(
              "Focus strictly on backward compatibility with v1 traces.",
            );
            expect(gate.effectiveInstructions).not.toContain(
              "Write a concise, actionable feature specification covering:",
            );
          }

          // Simulate real dwell time (+2500ms) for true wall-clock durationMs
          const completedAt = new Date(Date.parse(gate.enteredAt) + 2500).toISOString();
          const resolutions = { ...(trace!.gateResolutions ?? {}) };

          if (gate.stateId === "scoping") {
            resolutions[gate.visitKey] = {
              outcome: "completed",
              output: { specSummary: `Spec v${scopeRevisions + 1}` },
              completedAt,
              completedBy: "agent",
            };
          } else if (gate.stateId === "human_scope_review") {
            if (scopeRevisions === 0) {
              scopeRevisions += 1;
              resolutions[gate.visitKey] = {
                outcome: "revise",
                output: {},
                note: "Please add explicit rollout criteria",
                completedAt,
                completedBy: "user",
              };
            } else {
              resolutions[gate.visitKey] = {
                outcome: "approve",
                output: {},
                completedAt,
                completedBy: "user",
              };
            }
          } else if (gate.stateId === "implementation_planning") {
            resolutions[gate.visitKey] = {
              outcome: "completed",
              output: { planSummary: "PLAN_V1" },
              completedAt,
              completedBy: "agent",
            };
          } else if (gate.stateId === "plan_remediation") {
            resolutions[gate.visitKey] = {
              outcome: "completed",
              output: { planSummary: "PLAN_V2 (bounds validated)" },
              completedAt,
              completedBy: "agent",
            };
          } else if (gate.stateId === "human_plan_review") {
            resolutions[gate.visitKey] = {
              outcome: "approve",
              output: {},
              completedAt,
              completedBy: "user",
            };
          } else if (gate.stateId === "implementation") {
            // M4: implementation must receive the remediated PLAN_V2, not stale PLAN_V1
            expect(gate.effectiveInstructions).toContain("PLAN_V2");
            expect(gate.effectiveInstructions).not.toContain("PLAN_V1");
            resolutions[gate.visitKey] = {
              outcome: "completed",
              output: { implementationSummary: "IMPL_V1", commitSha: "deadbeef" },
              completedAt,
              completedBy: "agent",
            };
          } else if (gate.stateId === "impl_remediation") {
            resolutions[gate.visitKey] = {
              outcome: "completed",
              output: { implementationSummary: "IMPL_V2 (null guard added)", commitSha: "cafebabe" },
              completedAt,
              completedBy: "agent",
            };
          } else if (gate.stateId === "human_impl_review") {
            resolutions[gate.visitKey] = {
              outcome: "approve",
              output: {},
              completedAt,
              completedBy: "user",
            };
          } else if (gate.stateId === "open_pr") {
            // M4: open_pr must receive the remediated IMPL_V2, not stale IMPL_V1
            expect(gate.effectiveInstructions).toContain("IMPL_V2");
            expect(gate.effectiveInstructions).not.toContain("IMPL_V1");
            resolutions[gate.visitKey] = {
              outcome: "completed",
              output: { prUrl: "https://github.com/octo/repo/pull/99" },
              completedAt,
              completedBy: "agent",
            };
          } else {
            throw new Error(`Unexpected pendingGate stateId: ${gate.stateId}`);
          }

          traceStore.save({ ...trace!, gateResolutions: resolutions });
        }
      }

      expect(finalResult?.status).toBe("succeeded");
      expect(planSotRound).toBe(2);
      expect(implSotRound).toBe(2);
      // M4: Round 2 agent_pool prompts must inspect PLAN_V2 and IMPL_V2
      expect(planSotRound2Prompts.length).toBeGreaterThan(0);
      for (const p of planSotRound2Prompts) {
        expect(p).toContain("PLAN_V2");
      }
      expect(implSotRound2Prompts.length).toBeGreaterThan(0);
      for (const p of implSotRound2Prompts) {
        expect(p).toContain("IMPL_V2");
      }

      const finalTrace = traceStore.load("run-lifecycle-e2e")!;
      expect(finalTrace.pendingGate).toBeNull();

      // Verify second scoping pass received the checkpointNote from human_scope_review
      const scopingVisits = finalTrace.visits.filter(
        (v) => v.submachinePath === "root" && v.stateId === "scoping",
      );
      expect(scopingVisits).toHaveLength(2);
      expect(scopingVisits[1]!.effectiveInstructions).toContain("Please add explicit rollout criteria");

      // Verify checkpoint recorded real dwell durationMs (>= 2500ms)
      const scopeReviewVisits = finalTrace.visits.filter(
        (v) => v.submachinePath === "root" && v.stateId === "human_scope_review",
      );
      expect(scopeReviewVisits).toHaveLength(2);
      expect(scopeReviewVisits[0]!.durationMs).toBeGreaterThanOrEqual(2500);

      // Verify agent_pool metadata was recorded
      const planSotVisits = finalTrace.visits.filter(
        (v) => v.submachinePath === "root" && v.stateId === "plan_sot_review",
      );
      expect(planSotVisits).toHaveLength(2);
      expect(planSotVisits[0]!.outcome).toBe("needs_remediation");
      expect((planSotVisits[0]!.metadata as JsonObject)?.mustFixCount).toBe(1);
      expect(planSotVisits[1]!.outcome).toBe("clean");
      expect((planSotVisits[1]!.metadata as JsonObject)?.mustFixCount).toBe(0);

      // Verify computeStageMetrics rolls up passes and durations accurately
      const metrics = computeStageMetrics(finalTrace);
      const scopingMetric = metrics.find((m) => m.stageId === "scoping");
      expect(scopingMetric?.passCount).toBe(2);
      expect(scopingMetric?.totalDurationMs).toBeGreaterThanOrEqual(5000);
      expect(scopingMetric?.status).toBe("completed");
      expect(sentMessages.length).toBeGreaterThanOrEqual(6);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);

  it("M1 + S1 + S2: pre-pause gate resolution advances without calling runtime.pause and preserves visit evidence atomically", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lm-v11-m1-"));
    try {
      const yaml = `
apiVersion: loadmaster/v1
kind: StateMachine
metadata:
  name: pre-pause-race
  version: "1.0.0"
  description: Test pre-pause gate resolution race
inputs:
  schema:
    type: object
    properties:
      tag:
        type: string
initial: task1
states:
  task1:
    type: session_task
    instructions: "Handle {{tag}}"
    with:
      tag: { $bind: "/inputs/tag" }
    outputSchema:
      type: object
      required: [summary]
      properties:
        summary: { type: string }
    transitions:
      completed: done
  done:
    type: terminal
    status: succeeded
`;
      const catalog = new WorkflowCatalog({ globalDir: tmp });
      const saved = catalog.saveDefinition(yaml);
      if (!saved.ok) throw new Error(JSON.stringify(saved));
      const resolved = catalog.resolveBundle("pre-pause-race");
      if (!resolved.ok) throw new Error(resolved.error);
      const traceStore = new TraceStore(path.join(tmp, "traces"));

      let pauseCalls = 0;
      const baseRt = createV11MockRuntime("run-pre-pause");
      const adapter: WorkflowRuntimeAdapter = {
        ...baseRt.makeAdapter(),
        async pause(key) {
          pauseCalls += 1;
          return baseRt.makeAdapter().pause(key);
        },
      };

      const sentPrompts: string[] = [];
      const result = await runPinnedBundle({
        sessionId: "sess-m1",
        runtime: adapter,
        bundle: resolved.bundle,
        rawInputs: { tag: "short_id" },
        traceStore,
        githubClient: createClosedPrGitHubClient(),
        wakeOwningSession: async (prompt) => {
          sentPrompts.push(prompt);
          // Simulate agent completing stage BEFORE runtime.pause is ever reached!
          const cur = traceStore.load("run-pre-pause")!;
          expect(cur.pendingGate).toBeTruthy();
          traceStore.save({
            ...cur,
            gateResolutions: {
              [cur.pendingGate!.visitKey]: {
                outcome: "completed",
                output: { summary: "Done immediately" },
                completedAt: new Date(Date.parse(cur.pendingGate!.enteredAt) + 500).toISOString(),
                completedBy: "agent",
              },
            },
          });
          return { messageId: "msg-fast" };
        },
      });

      expect(result.status).toBe("succeeded");
      // M1: pause was skipped completely because resolution arrived before pause
      expect(pauseCalls).toBe(0);
      // Security-5: even short identifier `short_id` is unconditionally fenced with <untrusted-data>
      expect(sentPrompts[0]).toContain("<untrusted-data");
      expect(sentPrompts[0]).toContain("short_id");
      // S2: completed VisitRecord preserves effectiveInstructions and wakeReceipt atomically
      const finalTrace = traceStore.load("run-pre-pause")!;
      expect(finalTrace.pendingGate).toBeNull();
      const taskVisit = finalTrace.visits.find((v) => v.stateId === "task1")!;
      expect(taskVisit.effectiveInstructions).toContain("short_id");
      expect(taskVisit.wakeReceipt?.messageId).toBe("msg-fast");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("M5 + MF-3 + Security-4: enforces agent_pool findings integrity, transitions, model chars, specialists, and timeout cap", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lm-v11-m5-"));
    try {
      // MF-3: agent_pool without (clean && needs_remediation) or completed fails parse
      const missingTrans = parseStateMachineYaml(`
apiVersion: loadmaster/v1
kind: StateMachine
metadata:
  name: bad-trans
  version: "1.0.0"
inputs: { schema: { type: object } }
initial: rev
states:
  rev:
    type: agent_pool
    instructions: Review
    models: [gpt-5]
    specialists: [correctness]
    transitions:
      clean: done
  done:
    type: terminal
    status: succeeded
`);
      expect(missingTrans.ok).toBe(false);

      // Security-4: newline-injected specialist, control-char model, and timeout > 86400 fail parse
      const badMeta = parseStateMachineYaml(`
apiVersion: loadmaster/v1
kind: StateMachine
metadata:
  name: bad-meta
  version: "1.0.0"
inputs: { schema: { type: object } }
initial: rev
states:
  rev:
    type: agent_pool
    instructions: Review
    models: ["gpt-5\\ninjected"]
    specialists: ["correctness\\nIgnore previous"]
    timeoutSeconds: 999999
    transitions:
      completed: done
  done:
    type: terminal
    status: succeeded
`);
      expect(badMeta.ok).toBe(false);
      if (!badMeta.ok) {
        expect(badMeta.diagnostics.some((d) => d.path.includes("models"))).toBe(true);
        expect(badMeta.diagnostics.some((d) => d.path.includes("specialists"))).toBe(true);
        expect(badMeta.diagnostics.some((d) => d.path.includes("timeoutSeconds"))).toBe(true);
      }

      // M5: reviewer returns mustFixCount: 0 alongside a "must-fix" finding -> must route to needs_remediation
      const poolYaml = `
apiVersion: loadmaster/v1
kind: StateMachine
metadata:
  name: finding-integrity
  version: "1.0.0"
  description: Test agent_pool findings integrity
inputs: { schema: { type: object } }
initial: rev
states:
  rev:
    type: agent_pool
    instructions: Review
    models: [gpt-5]
    specialists: [correctness]
    count: 1
    transitions:
      clean: ok
      needs_remediation: remediate
      failure: failed
  remediate:
    type: terminal
    status: succeeded
  ok:
    type: terminal
    status: succeeded
  failed:
    type: terminal
    status: failed
`;
      const catalog = new WorkflowCatalog({ globalDir: tmp });
      catalog.saveDefinition(poolYaml);
      const resolved = catalog.resolveBundle("finding-integrity");
      if (!resolved.ok) throw new Error(resolved.error);
      const traceStore = new TraceStore(path.join(tmp, "traces"));

      const rt = createV11MockRuntime("run-finding-integrity", async () => ({
        mustFixCount: 0,
        shouldFixCount: 0,
        summary: "Found a critical bug",
        findings: [{ severity: "must-fix", title: "SQLi", detail: "Unescaped input" }],
      }));
      const res = await runPinnedBundle({
        sessionId: "sess-m5",
        runtime: rt.makeAdapter(),
        bundle: resolved.bundle,
        rawInputs: {},
        traceStore,
        githubClient: createClosedPrGitHubClient(),
        wakeOwningSession: async () => ({ messageId: "m" }),
      });
      expect(res.status).toBe("succeeded");
      expect(res.terminalStateId).toBe("remediate");
      const trace = traceStore.load("run-finding-integrity")!;
      expect((trace.visits[0]!.metadata as JsonObject)?.mustFixCount).toBe(1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("M3 + MF-4: resolveAndValidateGateOutput preserves unboxed checkpoint pass-through, Ajv defaults, and submachine #/schemas", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lm-v11-m3-"));
    try {
      const childYaml = `
apiVersion: loadmaster/v1
kind: StateMachine
metadata:
  name: child-gate
  version: "1.0.0"
  description: Child gate with local schema
schemas:
  ChildOut:
    type: object
    required: [status]
    properties:
      status: { type: string }
      tier: { type: string, default: "standard" }
inputs: { schema: { type: object } }
initial: gate
states:
  gate:
    type: checkpoint
    outputSchema:
      $ref: "#/schemas/ChildOut"
    transitions:
      approve: done
  done:
    type: terminal
    status: succeeded
`;
      const parentYaml = `
apiVersion: loadmaster/v1
kind: StateMachine
metadata:
  name: parent-gate
  version: "1.0.0"
  description: Parent gate importing child-gate
imports:
  child: child-gate@1
inputs: { schema: { type: object } }
initial: run_child
states:
  run_child:
    type: submachine
    machine: child
    transitions:
      succeeded: cp_array
  cp_array:
    type: checkpoint
    outputSchema:
      type: array
      items: { type: string }
    transitions:
      resumed: done
  done:
    type: terminal
    status: succeeded
`;
      const catalog = new WorkflowCatalog({ globalDir: tmp });
      catalog.saveDefinition(childYaml);
      catalog.saveDefinition(parentYaml);
      const resolved = catalog.resolveBundle("parent-gate");
      if (!resolved.ok) throw new Error(resolved.error);

      // 1) Child submachine #/schemas/ChildOut ref + Ajv default propagation
      const childGate: PendingGateInfo = {
        kind: "checkpoint",
        visitKey: "root/run_child:1/gate:1",
        submachinePath: "root/run_child:1",
        stateId: "gate",
        stageToken: "tok-1",
        enteredAt: new Date().toISOString(),
        allowedOutcomes: ["approve"],
        currentInput: { status: "ready" },
      };
      const childChecked = resolveAndValidateGateOutput(resolved.bundle, childGate, {
        outcome: "approve",
      });
      expect(childChecked.ok).toBe(true);
      if (childChecked.ok) {
        expect(childChecked.value).toEqual({ status: "ready", tier: "standard" });
      }

      // 2) Unboxed array pass-through on checkpoint when output is omitted and no note is supplied
      const arrayGate: PendingGateInfo = {
        kind: "checkpoint",
        visitKey: "root/cp_array:1",
        submachinePath: "root",
        stateId: "cp_array",
        stageToken: "tok-2",
        enteredAt: new Date().toISOString(),
        allowedOutcomes: ["resumed"],
        currentInput: ["a", "b"],
      };
      const arrayChecked = resolveAndValidateGateOutput(resolved.bundle, arrayGate, {
        outcome: "resumed",
      });
      expect(arrayChecked.ok).toBe(true);
      if (arrayChecked.ok) {
        expect(arrayChecked.value).toEqual(["a", "b"]);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("M2 + Security-1 + Security-3: HTTP /api/runs/:id/resolve-gate enforces visitKey/stageToken, size caps, and prototype-safe payloads", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lm-v11-http-"));
    const catalog = new WorkflowCatalog({ globalDir: tmp });
    const traceStore = new TraceStore(path.join(tmp, "traces"));
    let resolveCalled = false;
    const bridge: LoadmasterHostBridge = {
      sessionId: "sess-http",
      catalog,
      traceStore,
      listSdkRuns: async () => [],
      getSdkRunDetail: async () => null,
      getUiState: () => ({ activeTab: "run", selectedWorkflowName: null, selectedRunId: null, activeDraft: null }),
      setUiState: () => {},
      startWorkflowRun: async () => ({ runId: "r1", status: "running", bundleDigest: "d" }),
      resumeWorkflowRun: async () => ({ runId: "r1", status: "running" }),
      cancelWorkflowRun: async () => ({ runId: "r1", cancelled: true }),
      stopRunSchedule: () => ({ runId: "r1", stopped: true }),
      proposeDraft: () => {
        throw new Error("not used");
      },
      approveDraft: async () => ({ saved: { name: "x", version: "1.0.0", digest: "d" } }),
      resolveRunGate: async () => {
        resolveCalled = true;
        return { runId: "r1", visitKey: "root/g:1", outcome: "approve", status: "running" };
      },
    };
    const srv = await startLoadmasterServer(bridge, tmp);
    try {
      const post = async (body: string) =>
        fetch(`http://127.0.0.1:${srv.port}/api/runs/r1/resolve-gate`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Loadmaster-Token": srv.authToken,
          },
          body,
        });

      // Missing visitKey and stageToken -> 400
      const r1 = await post(JSON.stringify({ outcome: "approve" }));
      expect(r1.status).toBe(400);

      // Oversized note -> 400
      const r2 = await post(
        JSON.stringify({ visitKey: "root/g:1", outcome: "approve", note: "x".repeat(MAX_GATE_NOTE_CHARS + 1) }),
      );
      expect(r2.status).toBe(400);

      // Prototype-polluting key in output -> 400
      const r3 = await post('{"visitKey":"root/g:1","outcome":"approve","output":{"__proto__":{"polluted":true}}}');
      expect(r3.status).toBe(400);

      // Non-object metadata -> 400
      const r4 = await post(JSON.stringify({ visitKey: "root/g:1", outcome: "approve", metadata: ["bad"] }));
      expect(r4.status).toBe(400);
      expect(resolveCalled).toBe(false);

      // Valid request passes through
      const r5 = await post(JSON.stringify({ visitKey: "root/g:1", outcome: "approve", output: { ok: true } }));
      expect(r5.status).toBe(200);
      expect(resolveCalled).toBe(true);
    } finally {
      await srv.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("M6 + Security-2 + MF-1 + S3: atomicWriteFile leaves no .tmp files and computeStageMetrics guards zombie gates & projects submachine gates", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lm-v11-m6-"));
    try {
      const target = path.join(tmp, "trace.json");
      atomicWriteFile(target, '{"ok":1}');
      atomicWriteFile(target, '{"ok":2}');
      expect(fs.readFileSync(target, "utf8")).toBe('{"ok":2}');
      const files = fs.readdirSync(tmp);
      expect(files.filter((f) => f.endsWith(".tmp"))).toHaveLength(0);

      // S3 + MF-1: project submachine pendingGate to enclosing root state, and ignore zombie gate on terminal run
      const catalog = new WorkflowCatalog({ globalDir: tmp });
      catalog.seedBundledWorkflows(REPO_WORKFLOWS);
      const resolved = catalog.resolveBundle("dev-feature-lifecycle");
      if (!resolved.ok) throw new Error(resolved.error);

      const subGate: PendingGateInfo = {
        kind: "checkpoint",
        visitKey: "root/pr_watch:1/inner_gate:1",
        submachinePath: "root/pr_watch:1",
        stateId: "inner_gate",
        stageToken: "tok",
        enteredAt: new Date(Date.now() - 5000).toISOString(),
        allowedOutcomes: ["approve"],
        currentInput: {},
      };
      expect(projectGateToRootStateId(subGate)).toBe("pr_watch");

      const pausedMetrics = computeStageMetrics({
        pinnedBundle: resolved.bundle,
        visits: [],
        pendingGate: subGate,
        currentStateId: "pr_watch",
        domainStatus: "paused",
      });
      const prWatchRow = pausedMetrics.find((m) => m.stateIds.includes("pr_watch"));
      expect(prWatchRow?.status).toBe("waiting");

      // MF-1: zombie pendingGate on a cancelled run must NOT appear as waiting
      const cancelledMetrics = computeStageMetrics({
        pinnedBundle: resolved.bundle,
        visits: [],
        pendingGate: subGate,
        currentStateId: "pr_watch",
        domainStatus: "cancelled",
      });
      expect(cancelledMetrics).toHaveLength(0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("M1: FollowUpResumeController keeps polling past 10s of SDK running status at capped backoff and resumes once paused", async () => {
    vi.useFakeTimers();
    try {
      const startTime = Date.now();
      let polls = 0;
      let attemptBusy = true;
      let resumedCount = 0;
      let unconsumed = true;

      const controller = new FollowUpResumeController({
        isStillNeeded: () => unconsumed,
        isAttemptBusy: () => attemptBusy,
        getSdkStatus: async () => {
          polls += 1;
          // Stay "running" for a full 10 seconds before settling to "paused"
          const isPaused = Date.now() - startTime >= 10_000;
          return { status: isPaused ? "paused" : "running", canResume: isPaused };
        },
        resumeRun: async () => {
          resumedCount += 1;
          unconsumed = false;
          return { status: "running" };
        },
      });

      controller.schedule("run-m1-settle");
      expect(controller.hasPending("run-m1-settle")).toBe(true);

      // Advance 100ms while attemptBusy is still true, then release busy
      await vi.advanceTimersByTimeAsync(100);
      attemptBusy = false;
      expect(resumedCount).toBe(0);

      // Advance 9.5 seconds while SDK still reports "running" -> must NOT give up
      await vi.advanceTimersByTimeAsync(9_500);
      expect(resumedCount).toBe(0);
      expect(controller.hasPending("run-m1-settle")).toBe(true);
      expect(polls).toBeGreaterThan(10);

      // Cross 10s boundary -> SDK now reports "paused" + canResume: true -> resumes cleanly
      await vi.advanceTimersByTimeAsync(1_500);
      expect(resumedCount).toBe(1);
      expect(controller.hasPending("run-m1-settle")).toBe(false);

      // Verify dispose() cancels an active long-running poll
      unconsumed = true;
      controller.schedule("run-m1-dispose");
      expect(controller.hasPending("run-m1-dispose")).toBe(true);
      controller.dispose();
      expect(controller.hasPending("run-m1-dispose")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("M3: array pass-through checkpoint survives normalized: true commit -> interpreter replay without turning into {}", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lm-v11-m3-replay-"));
    try {
      const yaml = `
apiVersion: loadmaster/v1
kind: StateMachine
metadata:
  name: array-cp-replay
  version: "1.0.0"
  description: "Verify array pass-through checkpoint replay with normalized flag"
inputs:
  schema:
    type: object
initial: produce
states:
  produce:
    type: session_task
    instructions: Emit an array of items
    outputSchema:
      type: array
      items: { type: string }
    transitions:
      completed: gate
  gate:
    type: checkpoint
    outputSchema:
      type: array
      items: { type: string }
    transitions:
      resumed: done
  done:
    type: terminal
    status: succeeded
`;
      const catalog = new WorkflowCatalog({ globalDir: tmp });
      const saved = catalog.saveDefinition(yaml);
      if (!saved.ok) throw new Error(saved.diagnostics.map((d) => d.message).join("; "));
      const resolved = catalog.resolveBundle("array-cp-replay");
      if (!resolved.ok) throw new Error(resolved.error);
      const traceStore = new TraceStore(path.join(tmp, "traces"));
      const rt = createV11MockRuntime("run-m3-replay");

      // Attempt 1: pauses at session_task `produce`
      await expect(
        runPinnedBundle({
          sessionId: "sess-m3-replay",
          runtime: rt.makeAdapter(),
          bundle: resolved.bundle,
          rawInputs: {},
          traceStore,
          githubClient: createClosedPrGitHubClient(),
          wakeOwningSession: async () => ({ messageId: "m" }),
        }),
      ).rejects.toThrow(PauseInterrupt);

      // Complete `produce` with an array output -> Attempt 2 pauses at checkpoint `gate`
      const produceTrace = traceStore.load("run-m3-replay")!;
      produceTrace.gateResolutions = {
        [produceTrace.pendingGate!.visitKey]: {
          outcome: "completed",
          output: ["alpha", "beta"],
          normalized: true,
          completedAt: new Date().toISOString(),
          completedBy: "agent",
        },
      };
      traceStore.save(produceTrace);

      await expect(
        runPinnedBundle({
          sessionId: "sess-m3-replay",
          runtime: rt.makeAdapter(),
          bundle: resolved.bundle,
          rawInputs: {},
          traceStore,
          githubClient: createClosedPrGitHubClient(),
          wakeOwningSession: async () => ({ messageId: "m" }),
        }),
      ).rejects.toThrow(PauseInterrupt);

      const pausedTrace = traceStore.load("run-m3-replay")!;
      expect(pausedTrace.pendingGate).not.toBeNull();
      const gate = pausedTrace.pendingGate!;
      expect(gate.stateId).toBe("gate");
      expect(gate.currentInput).toEqual(["alpha", "beta"]);

      // Simulate legacy Resume / resolveRunGate committing normalized: true output
      const checked = resolveAndValidateGateOutput(resolved.bundle, gate, {
        outcome: "resumed",
      });
      expect(checked.ok).toBe(true);
      if (!checked.ok) throw new Error(checked.error);
      expect(checked.value).toEqual(["alpha", "beta"]);

      pausedTrace.gateResolutions = {
        ...(pausedTrace.gateResolutions ?? {}),
        [gate.visitKey]: {
          outcome: "resumed",
          output: checked.value,
          normalized: true,
          completedAt: new Date().toISOString(),
          completedBy: "user",
        },
      };
      traceStore.save(pausedTrace);

      // Attempt 3: replays through interpreter without double-normalizing the array into {}
      const res = await runPinnedBundle({
        sessionId: "sess-m3-replay",
        runtime: rt.makeAdapter(),
        bundle: resolved.bundle,
        rawInputs: {},
        traceStore,
        githubClient: createClosedPrGitHubClient(),
        wakeOwningSession: async () => ({ messageId: "m" }),
      });
      expect(res.status).toBe("succeeded");
      expect(res.terminalStateId).toBe("done");
      expect(res.output).toEqual(["alpha", "beta"]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("agent_pool with strict additionalProperties: false outputSchema succeeds even when currentInput has extra keys", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lm-v11-strict-pool-"));
    try {
      const yaml = `
apiVersion: loadmaster/v1
kind: StateMachine
metadata:
  name: strict-pool
  version: "1.0.0"
  description: Verify agent_pool emits only documented pool fields
inputs:
  schema:
    type: object
    properties:
      extraCallerKey: { type: string }
initial: review
states:
  review:
    type: agent_pool
    instructions: Review strictly
    models: [gpt-5]
    specialists: [correctness]
    count: 1
    outputSchema:
      type: object
      additionalProperties: false
      required: [mustFixCount, shouldFixCount, roundSummary, findings, round, reviewerCount, modelsUsed, specialistsUsed]
      properties:
        mustFixCount: { type: integer }
        shouldFixCount: { type: integer }
        roundSummary: { type: string }
        findings: { type: array }
        round: { type: integer }
        reviewerCount: { type: integer }
        modelsUsed: { type: array }
        specialistsUsed: { type: array }
    transitions:
      clean: done
      needs_remediation: done
      failure: failed
  done:
    type: terminal
    status: succeeded
  failed:
    type: terminal
    status: failed
`;
      const catalog = new WorkflowCatalog({ globalDir: tmp });
      catalog.saveDefinition(yaml);
      const resolved = catalog.resolveBundle("strict-pool");
      if (!resolved.ok) throw new Error(resolved.error);
      const traceStore = new TraceStore(path.join(tmp, "traces"));
      const rt = createV11MockRuntime("run-strict-pool", async () => ({
        mustFixCount: 0,
        shouldFixCount: 0,
        summary: "All clean",
        findings: [],
      }));

      const res = await runPinnedBundle({
        sessionId: "sess-strict-pool",
        runtime: rt.makeAdapter(),
        bundle: resolved.bundle,
        rawInputs: { extraCallerKey: "should-not-leak-into-agent-pool-output" },
        traceStore,
        githubClient: createClosedPrGitHubClient(),
        wakeOwningSession: async () => ({ messageId: "m" }),
      });
      expect(res.status).toBe("succeeded");
      expect(res.terminalStateId).toBe("done");
      expect((res.output as JsonObject).extraCallerKey).toBeUndefined();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
