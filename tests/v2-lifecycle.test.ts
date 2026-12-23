import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import type { GitHubApiClient } from "../src/actions/github-pr.js";
import {
  buildInitialFormValues,
  getSchemaNumericErrors,
  hasMissingRequiredValues,
} from "../src/canvas/components/SchemaForm.js";
import { extractGateProposal } from "../src/canvas/gate-proposal.js";
import { parseStateMachineYaml } from "../src/definition/parser.js";
import { validateAgainstSchema } from "../src/definition/schema.js";
import type { JsonObject, JsonValue } from "../src/definition/types.js";
import { runPinnedBundle, type WorkflowRuntimeAdapter } from "../src/engine/interpreter.js";
import {
  assertGateCompletionAuthorized,
  canAutoResumePendingGate,
  resolveAssetDirs,
} from "../src/extension/bridge-helpers.js";
import {
  composeReviewPanel,
  evaluateModeratedReviewPass,
  resolveArtifactPlacementPlan,
  validateArtifactPlacementRef,
  validateLifecycleIntake,
} from "../src/review/moderated-review.js";
import {
  ALL_SPECIALIST_IDS,
  IMPL_CORE_SPECIALISTS,
  PLAN_CORE_SPECIALISTS,
  ReviewPlaybookStore,
} from "../src/review/playbooks.js";
import { WorkflowCatalog } from "../src/storage/catalog.js";
import { TraceStore, type PendingGateInfo } from "../src/storage/trace-store.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const REPO_WORKFLOWS = path.join(REPO_ROOT, "workflows");
const REPO_PLAYBOOKS_ROOT = path.join(REPO_ROOT, "playbooks");

// Synchronous replay simulations must let the worker's pending IPC responses drain.
afterEach(() => setImmediate());

const BASE_SHA = "0000000000000000000000000000000000000001";
const HEAD_SHA_1 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const HEAD_SHA_2 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const HEAD_SHA_3 = "cccccccccccccccccccccccccccccccccccccccc";
const HEAD_SHA_4 = "dddddddddddddddddddddddddddddddddddddddd";
const STALE_SHA = "1111111111111111111111111111111111111111";

function makeRoster(
  specialists: readonly string[],
  models: readonly string[],
  opts?: { replacedSpecialist?: string; failedSpecialist?: string; replacedCount?: number },
): JsonObject[] {
  return specialists.map((specialist, idx) => ({
    specialist,
    reviewerId: `rev-${specialist}-1`,
    model: models[idx % models.length]!,
    status:
      opts?.failedSpecialist === specialist
        ? "failed"
        : opts?.replacedSpecialist === specialist
          ? "replaced"
          : "active",
    replacedCount:
      opts?.replacedSpecialist === specialist ? (opts.replacedCount ?? 1) : 0,
  }));
}

class PauseInterrupt extends Error {
  constructor(readonly messageText: string) {
    super(`PAUSED:${messageText}`);
  }
}

function createReplayRuntime(runId: string): { makeAdapter: () => WorkflowRuntimeAdapter } {
  const steps = new Map<string, JsonValue>();
  const resumedPauses = new Set<string>();
  return {
    makeAdapter(): WorkflowRuntimeAdapter {
      return {
        runId,
        async step<T extends JsonValue>(key: string, fn: () => Promise<T> | T): Promise<T> {
          if (steps.has(key)) return steps.get(key) as T;
          const result = await fn();
          steps.set(key, result);
          return result;
        },
        async pause(key: string): Promise<void> {
          if (resumedPauses.has(key)) return;
          resumedPauses.add(key);
          throw new PauseInterrupt(key);
        },
        async agent() {
          throw new Error("v2.0.0 moderated review should not invoke ctx.agent directly");
        },
        async parallel(tasks) {
          return Promise.all(tasks.map((t) => t()));
        },
        phase(): void {},
        log(): void {},
      };
    },
  };
}

interface MockPrStep {
  readonly headSha: string;
  readonly state?: "open" | "closed";
  readonly merged?: boolean;
  readonly comments?: Array<{ id: number; body: string; updated_at: string }>;
}

function createSequenceGitHubClient(steps: MockPrStep[]): GitHubApiClient {
  let pollIdx = -1;
  return {
    async getJson<T = unknown>(): Promise<T> {
      pollIdx = Math.min(pollIdx + 1, Math.max(0, steps.length - 1));
      const step = steps[pollIdx] ?? { headSha: "aaaa1111", state: "closed", merged: true };
      return {
        number: 42,
        title: "Dev Lifecycle v2 feature",
        state: step.state ?? "open",
        merged: step.merged ?? false,
        draft: false,
        html_url: "https://github.com/example-org/example-repo/pull/42",
        updated_at: "2026-04-20T00:00:00Z",
        head: { sha: step.headSha, ref: "feat/issue-77" },
        base: { ref: "main" },
      } as T;
    },
    async getPaginatedArray<T = Record<string, unknown>>(
      _host: string,
      endpoint: string,
    ): Promise<T[]> {
      const step = steps[Math.max(0, pollIdx)];
      if (endpoint.includes("/issues/") && endpoint.includes("/comments")) {
        return (step?.comments ?? []) as unknown as T[];
      }
      return [];
    },
    async getReviewThreads() {
      return [];
    },
  };
}

const PLAN_CORE = [...PLAN_CORE_SPECIALISTS];
const IMPL_CORE = [...IMPL_CORE_SPECIALISTS];
const DEFAULT_MODELS = ["gpt-5", "gemini-2.5-pro", "gpt-4.1"];

function ensureBuiltDist(): void {
  const distExt = path.join(REPO_ROOT, "dist", "extension.mjs");
  const distCanvasIndex = path.join(REPO_ROOT, "dist", "canvas", "index.html");
  if (!fs.existsSync(distCanvasIndex)) {
    execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, "node_modules", "vite", "bin", "vite.js"), "build"],
      {
        cwd: REPO_ROOT,
        stdio: "pipe",
      },
    );
  }
  if (!fs.existsSync(distExt)) {
    execFileSync(process.execPath, [path.join(REPO_ROOT, "scripts", "build-extension.mjs")], {
      cwd: REPO_ROOT,
      stdio: "pipe",
    });
  }
}

describe("Dev Feature Lifecycle v2.0.0: playbooks, invariants, humanOnly gates, and workflows", () => {
  it("packages all 13 GHCP-adapted specialist playbooks + shared protocol + TDD guide without machine-local leaks", () => {
    const store = new ReviewPlaybookStore(REPO_PLAYBOOKS_ROOT);
    const list = store.listSpecialists();
    expect(list).toHaveLength(13);
    expect(list.map((s) => s.id).sort()).toEqual([...ALL_SPECIALIST_IDS].sort());

    const forbidden = [/[A-Z]:\\Users\\/i, /\/Users\/[A-Za-z0-9._-]+\//, /\/home\/[A-Za-z0-9._-]+\//, /Downloads/i];
    for (const id of ALL_SPECIALIST_IDS) {
      const pkg = store.getPlaybook(id);
      expect(pkg.ok).toBe(true);
      if (!pkg.ok) continue;
      expect(pkg.value.sharedProtocolMarkdown).toContain("Toulmin");
      expect(pkg.value.playbookMarkdown.length).toBeGreaterThan(200);
      if (id === "type-safety") {
        expect(pkg.value.typeDrivenDevelopmentMarkdown).toBeTruthy();
      }
      const combined = [
        pkg.value.sharedProtocolMarkdown,
        pkg.value.playbookMarkdown,
        pkg.value.typeDrivenDevelopmentMarkdown ?? "",
      ].join("\n");
      for (const re of forbidden) {
        expect(combined).not.toMatch(re);
      }
    }
  });

  it("enforces panel composition: 5-core plan, 6-core impl/pr_feedback, <=10 cap, non-Anthropic pool, medium default", () => {
    const planPanel = composeReviewPanel({
      phase: "plan",
      requestedAddOns: ["edge-cases", "performance"],
      models: DEFAULT_MODELS,
    });
    expect(planPanel.ok).toBe(true);
    if (planPanel.ok) {
      expect(planPanel.panel.specialistIds.slice(0, 5)).toEqual(PLAN_CORE);
      expect(planPanel.panel.specialistIds).toHaveLength(7);
      expect(planPanel.panel.reasoningEffort).toBe("medium");
      expect(planPanel.panel.contextTier).toBe("default");
    }

    const implPanel = composeReviewPanel({
      phase: "impl",
      models: DEFAULT_MODELS,
    });
    expect(implPanel.ok).toBe(true);
    if (implPanel.ok) {
      expect(implPanel.panel.specialistIds).toEqual(IMPL_CORE);
      expect(implPanel.panel.specialistIds).toHaveLength(6);
    }

    // Overflow beyond 10 fails explicitly (6 impl core + 5 add-ons = 11 > 10)
    const overflow = composeReviewPanel({
      phase: "impl",
      requestedAddOns: [
        "architecture",
        "edge-cases",
        "assumptions",
        "performance",
        "release-manager",
      ],
      models: DEFAULT_MODELS,
    });
    expect(overflow.ok).toBe(false);
    if (!overflow.ok) expect(overflow.error).toContain("maximum panel size of 10");

    // Anthropic model rejected
    const anthropic = composeReviewPanel({
      phase: "plan",
      models: ["gpt-5", "claude-sonnet-4"],
    });
    expect(anthropic.ok).toBe(false);
    if (!anthropic.ok) expect(anthropic.error).toContain("Anthropic");
  });

  it("enforces intake validation: 4 entry modes, v1 aliases, pending_human_approval provenance, and conflict checks", () => {
    // Rejects skipping impl or pr_update gates
    const badSkip = validateLifecycleIntake({
      entryMode: "roughIdea",
      brief: "Add feature",
      skipGates: ["scope", "impl"],
      reviewModels: DEFAULT_MODELS,
    });
    expect(badSkip.outcome).toBe("failure");
    expect(String(badSkip.output.error)).toContain("Only internal gates");

    // Unskipped gates are marked pending_human_approval, never pre-approved at intake
    const unskipped = validateLifecycleIntake({
      issueUrl: "https://github.com/example-org/example-repo/issues/55",
      modelPool: DEFAULT_MODELS,
    });
    expect(unskipped.outcome).toBe("issue");
    expect(unskipped.output.issueRef).toBe("https://github.com/example-org/example-repo/issues/55");
    expect(unskipped.output.prWatchPollMinutes).toBe(30);
    const unskippedProv = unskipped.output.gateProvenance as JsonObject;
    expect(unskippedProv.scopeProvenance).toBe("pending_human_approval");
    expect(unskippedProv.planProvenance).toBe("pending_human_approval");

    // v1 roughIdea + prWatchPollMinutes work without explicit entryMode
    const v1Rough = validateLifecycleIntake({
      roughIdea: "Add retry jitter to poll scheduler",
      prWatchPollMinutes: 15,
      modelPool: DEFAULT_MODELS,
    });
    expect(v1Rough.outcome).toBe("rough_idea");
    expect(v1Rough.output.brief).toBe("Add retry jitter to poll scheduler");
    expect(v1Rough.output.prWatchPollMinutes).toBe(15);

    // Conflicting v1/v2 alias values fail closed
    const conflict = validateLifecycleIntake({
      issueRef: "https://github.com/example-org/example-repo/issues/55",
      issueUrl: "https://github.com/example-org/example-repo/issues/99",
    });
    expect(conflict.outcome).toBe("failure");
    expect(String(conflict.output.error)).toContain("Conflicting");

    // Records anti-spec-anchoring provenance when scope/plan skipped on issue/roughIdea entry
    const skipped = validateLifecycleIntake({
      entryMode: "issue",
      issueRef: "https://github.com/example-org/example-repo/issues/55",
      skipGates: ["scope", "plan"],
      reviewModels: DEFAULT_MODELS,
    });
    expect(skipped.outcome).toBe("issue");
    const prov = skipped.output.gateProvenance as JsonObject;
    expect(prov.scopeSkipped).toBe(true);
    expect(prov.planSkipped).toBe(true);
    expect(prov.scopeProvenance).toBe("skipped_unapproved_assumptions");
    expect(prov.planProvenance).toBe("skipped_unapproved_assumptions");
    expect(String(prov.antiSpecAnchoringNote)).toContain("unvetted hypotheses");

    // Portfolio mode requires portfolioCoordinatorSessionId
    const missingCoord = validateLifecycleIntake({
      entryMode: "existingPr",
      prUrl: "https://github.com/example-org/example-repo/pull/42",
      monitoringMode: "portfolio",
      reviewModels: DEFAULT_MODELS,
    });
    expect(missingCoord.outcome).toBe("failure");
    expect(String(missingCoord.output.error)).toContain("portfolioCoordinatorSessionId");
  });

  it("enforces hardened verdict invariants: configuredModels, requiredAddOns, roster/report, full 40-char base+head SHA, and engine pass counts", () => {
    // Incomplete panel (missing angry-reviewer) -> incomplete, never clean
    const incomplete = evaluateModeratedReviewPass({
      phase: "impl",
      assignedSpecialists: IMPL_CORE,
      completedSpecialists: IMPL_CORE.filter((s) => s !== "angry-reviewer"),
      modelsUsed: DEFAULT_MODELS,
      configuredModels: DEFAULT_MODELS,
      findingsReportRef: "marginal://impl-r1",
      reviewerRoster: makeRoster(IMPL_CORE, DEFAULT_MODELS),
      expectedBaseSha: BASE_SHA,
      reviewedBaseSha: BASE_SHA,
      expectedHeadSha: HEAD_SHA_1,
      reviewedHeadSha: HEAD_SHA_1,
      mustFixCount: 0,
      shouldFixCount: 0,
      unresolvedCount: 0,
      unverifiedCount: 0,
      reviewPass: 1,
      remediationPass: 0,
    });
    expect(incomplete.outcome).toBe("incomplete");

    // Missing requested add-on specialist fails closed
    const missingAddOn = evaluateModeratedReviewPass({
      phase: "plan",
      assignedSpecialists: PLAN_CORE,
      completedSpecialists: PLAN_CORE,
      requiredAddOns: ["performance"],
      modelsUsed: DEFAULT_MODELS,
      configuredModels: DEFAULT_MODELS,
      findingsReportRef: "marginal://plan-r1",
      reviewerRoster: makeRoster(PLAN_CORE, DEFAULT_MODELS),
      expectedArtifactRef: "marginal://plan-v1",
      reviewedArtifactRef: "marginal://plan-v1",
      expectedArtifactVersion: "1",
      reviewedArtifactVersion: "1",
      mustFixCount: 0,
      shouldFixCount: 0,
      unresolvedCount: 0,
      unverifiedCount: 0,
      reviewPass: 1,
      remediationPass: 0,
    });
    expect(missingAddOn.outcome).toBe("failure");
    expect(String(missingAddOn.output.error)).toContain("performance");

    // Unconfigured model rejected
    const badModel = evaluateModeratedReviewPass({
      phase: "plan",
      assignedSpecialists: PLAN_CORE,
      completedSpecialists: PLAN_CORE,
      modelsUsed: ["gpt-5", "o3"],
      configuredModels: ["gpt-5", "gpt-4.1"],
      findingsReportRef: "marginal://plan-r1",
      reviewerRoster: makeRoster(PLAN_CORE, ["gpt-5", "gpt-4.1"]),
      expectedArtifactRef: "marginal://plan-v1",
      reviewedArtifactRef: "marginal://plan-v1",
      expectedArtifactVersion: "1",
      reviewedArtifactVersion: "1",
      mustFixCount: 0,
      shouldFixCount: 0,
      unresolvedCount: 0,
      unverifiedCount: 0,
      reviewPass: 1,
      remediationPass: 0,
    });
    expect(badModel.outcome).toBe("failure");
    expect(String(badModel.output.error)).toContain("configured reviewModels");

    // Short SHA rejected (must be full 40-char hex)
    const shortSha = evaluateModeratedReviewPass({
      phase: "impl",
      assignedSpecialists: IMPL_CORE,
      completedSpecialists: IMPL_CORE,
      modelsUsed: DEFAULT_MODELS,
      configuredModels: DEFAULT_MODELS,
      findingsReportRef: "marginal://impl-r1",
      reviewerRoster: makeRoster(IMPL_CORE, DEFAULT_MODELS),
      expectedBaseSha: "00001111",
      reviewedBaseSha: "00001111",
      expectedHeadSha: "aaaa1111",
      reviewedHeadSha: "aaaa1111",
      mustFixCount: 0,
      shouldFixCount: 0,
      unresolvedCount: 0,
      unverifiedCount: 0,
      reviewPass: 1,
      remediationPass: 0,
    });
    expect(shortSha.outcome).toBe("failure");
    expect(String(shortSha.output.error)).toContain("40-character");

    // Stale headSha invalidates clean sign-off
    const stale = evaluateModeratedReviewPass({
      phase: "impl",
      assignedSpecialists: IMPL_CORE,
      completedSpecialists: IMPL_CORE,
      modelsUsed: DEFAULT_MODELS,
      configuredModels: DEFAULT_MODELS,
      findingsReportRef: "marginal://impl-r1",
      reviewerRoster: makeRoster(IMPL_CORE, DEFAULT_MODELS),
      expectedBaseSha: BASE_SHA,
      reviewedBaseSha: BASE_SHA,
      expectedHeadSha: HEAD_SHA_2,
      reviewedHeadSha: HEAD_SHA_1,
      mustFixCount: 0,
      shouldFixCount: 0,
      unresolvedCount: 0,
      unverifiedCount: 0,
      reviewPass: 1,
      remediationPass: 0,
    });
    expect(stale.outcome).toBe("stale_revision");

    // Stale plan artifact version invalidates clean sign-off
    const stalePlanVersion = evaluateModeratedReviewPass({
      phase: "plan",
      assignedSpecialists: PLAN_CORE,
      completedSpecialists: PLAN_CORE,
      modelsUsed: DEFAULT_MODELS,
      configuredModels: DEFAULT_MODELS,
      findingsReportRef: "marginal://plan-r2",
      reviewerRoster: makeRoster(PLAN_CORE, DEFAULT_MODELS),
      expectedArtifactRef: "marginal://plan",
      reviewedArtifactRef: "marginal://plan",
      expectedArtifactVersion: "2",
      reviewedArtifactVersion: "1",
      mustFixCount: 0,
      shouldFixCount: 0,
      unresolvedCount: 0,
      unverifiedCount: 0,
      reviewPass: 2,
      remediationPass: 1,
    });
    expect(stalePlanVersion.outcome).toBe("stale_revision");

    // Replacement count > 1 rejected
    const tooManyReplacements = evaluateModeratedReviewPass({
      phase: "plan",
      assignedSpecialists: PLAN_CORE,
      completedSpecialists: PLAN_CORE,
      modelsUsed: DEFAULT_MODELS,
      configuredModels: DEFAULT_MODELS,
      findingsReportRef: "marginal://plan-r1",
      reviewerRoster: makeRoster(PLAN_CORE, DEFAULT_MODELS, {
        replacedSpecialist: "security",
        replacedCount: 2,
      }),
      expectedArtifactRef: "marginal://plan-v1",
      reviewedArtifactRef: "marginal://plan-v1",
      expectedArtifactVersion: "1",
      reviewedArtifactVersion: "1",
      mustFixCount: 0,
      shouldFixCount: 0,
      unresolvedCount: 0,
      unverifiedCount: 0,
      reviewPass: 1,
      remediationPass: 0,
    });
    expect(tooManyReplacements.outcome).toBe("failure");
    expect(String(tooManyReplacements.output.error)).toContain("exceeds maximum 1");

    // Engine-owned pass counts override lying self-reported reviewPass: 1 -> exhausted on pass 5
    const exhaustedByEngine = evaluateModeratedReviewPass(
      {
        phase: "plan",
        assignedSpecialists: PLAN_CORE,
        completedSpecialists: PLAN_CORE,
        modelsUsed: DEFAULT_MODELS,
        configuredModels: DEFAULT_MODELS,
        findingsReportRef: "marginal://plan-r5",
        reviewerRoster: makeRoster(PLAN_CORE, DEFAULT_MODELS),
        expectedArtifactRef: "marginal://plan-v5",
        reviewedArtifactRef: "marginal://plan-v5",
        expectedArtifactVersion: "5",
        reviewedArtifactVersion: "5",
        mustFixCount: 1,
        shouldFixCount: 0,
        unresolvedCount: 1,
        unverifiedCount: 0,
        reviewPass: 1, // self-reported lie
        remediationPass: 0, // self-reported lie
      },
      { reviewPass: 5, remediationPass: 4, epoch: 1 },
    );
    expect(exhaustedByEngine.outcome).toBe("exhausted");
    expect(exhaustedByEngine.output.reviewPass).toBe(5);
    expect(exhaustedByEngine.output.remediationPass).toBe(4);
  });

  it("enforces bridge humanOnly auto-resume guard, authorization check, and informed gate proposal extraction", () => {
    const humanOnlySingleResumed = {
      kind: "checkpoint",
      stateId: "human_pr_update_review",
      visitKey: "human_pr_update_review:1",
      submachinePath: "",
      enteredAt: new Date().toISOString(),
      stageToken: "tok-1",
      prompt: "Confirm PR update",
      allowedOutcomes: ["resumed"],
      humanOnly: true,
    } satisfies PendingGateInfo;
    // Raw Resume MUST NOT auto-complete a humanOnly checkpoint even if sole outcome is "resumed"
    expect(canAutoResumePendingGate(humanOnlySingleResumed)).toBe(false);

    const ordinarySingleResumed = {
      ...humanOnlySingleResumed,
      humanOnly: false,
    } satisfies PendingGateInfo;
    expect(canAutoResumePendingGate(ordinarySingleResumed)).toBe(true);

    // Bridge authorization rejects agent and undefined, allows user
    expect(() => assertGateCompletionAuthorized(humanOnlySingleResumed, "agent")).toThrow(/403|human/);
    expect(() => assertGateCompletionAuthorized(humanOnlySingleResumed, undefined)).toThrow(/403|human/);
    expect(() => assertGateCompletionAuthorized(humanOnlySingleResumed, "user")).not.toThrow();

    // Gate proposal extractor surfaces pinned SHAs, actions, anchored replies, and skipped-gate warnings
    const proposal = extractGateProposal({
      prUrl: "https://github.com/example-org/example-repo/pull/42",
      repoPath: "/workspace/example-repo",
      branch: "feat/issue-77",
      baseBranch: "main",
      baseSha: BASE_SHA,
      headSha: HEAD_SHA_2,
      testEvidence: "vitest 21/21 passed",
      findingsReportRef: "marginal://review-batch-1",
      findingsSummary: "All findings resolved",
      proposedActions: ["git push", "reply to thread PRRT_901"],
      proposedReplies: [
        { threadId: "PRRT_901", commentId: 901, body: "Added edge-case guard in bbbb." },
      ],
      gateProvenance: {
        scopeSkipped: true,
        planSkipped: false,
        antiSpecAnchoringNote: "Scope was skipped; assumptions unvetted.",
      },
    });
    const fieldVal = (label: string) => proposal.fields.find((f) => f.label === label)?.value;
    expect(fieldVal("Base SHA")).toBe(BASE_SHA);
    expect(fieldVal("Head SHA")).toBe(HEAD_SHA_2);
    expect(proposal.proposedActions).toEqual(["git push", "reply to thread PRRT_901"]);
    expect(proposal.proposedReplies).toEqual([
      { threadId: "PRRT_901", commentId: "901", body: "Added edge-case guard in bbbb." },
    ]);
    expect(proposal.warnings.some((w) => w.includes("Scope"))).toBe(true);
  });

  it("enforces humanOnly checkpoint barrier against agent completion and legacy auto-resume", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lm-v2-humanonly-"));
    try {
      const yaml = `
apiVersion: loadmaster/v1
kind: StateMachine
metadata:
  name: human-only-barrier
  version: "1.0.0"
  description: Verify humanOnly checkpoint rejects agent completion
inputs:
  schema:
    type: object
initial: gate
states:
  gate:
    type: checkpoint
    humanOnly: true
    prompt: Confirm publication
    options:
      approve: { label: Approve, style: primary }
    transitions:
      approve: done
      failure: failed
  done:
    type: terminal
    status: succeeded
  failed:
    type: terminal
    status: failed
`;
      const catalog = new WorkflowCatalog({ globalDir: tmp });
      const saved = catalog.saveDefinition(yaml);
      if (!saved.ok) throw new Error(JSON.stringify(saved));
      const resolved = catalog.resolveBundle("human-only-barrier");
      if (!resolved.ok) throw new Error(resolved.error);

      const traceStore = new TraceStore(path.join(tmp, "traces"));
      const rt = createReplayRuntime("run-humanonly");

      // First pass pauses and exposes humanOnly: true on pendingGate
      await expect(
        runPinnedBundle({
          sessionId: "sess-1",
          runtime: rt.makeAdapter(),
          bundle: resolved.bundle,
          rawInputs: {},
          traceStore,
          githubClient: createSequenceGitHubClient([]),
          wakeOwningSession: async () => ({ messageId: "m-1" }),
        }),
      ).rejects.toThrow(PauseInterrupt);

      const trace = traceStore.load("run-humanonly")!;
      expect(trace.pendingGate?.kind).toBe("checkpoint");
      if (trace.pendingGate?.kind === "checkpoint") {
        expect(trace.pendingGate.humanOnly).toBe(true);
      }

      // Attempt to resolve as completedBy: "agent" must FAIL closed
      traceStore.save({
        ...trace,
        gateResolutions: {
          [trace.pendingGate!.visitKey]: {
            outcome: "approve",
            output: {},
            completedAt: new Date().toISOString(),
            completedBy: "agent",
          },
        },
      });
      const agentRes = await runPinnedBundle({
        sessionId: "sess-1",
        runtime: rt.makeAdapter(),
        bundle: resolved.bundle,
        rawInputs: {},
        traceStore,
        githubClient: createSequenceGitHubClient([]),
        wakeOwningSession: async () => ({ messageId: "m-1" }),
      });
      expect(agentRes.status).toBe("failed");

      // Now verify a fresh run succeeds when completedBy: "user"
      const rt2 = createReplayRuntime("run-humanonly-user");
      await expect(
        runPinnedBundle({
          sessionId: "sess-1",
          runtime: rt2.makeAdapter(),
          bundle: resolved.bundle,
          rawInputs: {},
          traceStore,
          githubClient: createSequenceGitHubClient([]),
          wakeOwningSession: async () => ({ messageId: "m-2" }),
        }),
      ).rejects.toThrow(PauseInterrupt);
      const trace2 = traceStore.load("run-humanonly-user")!;
      traceStore.save({
        ...trace2,
        gateResolutions: {
          [trace2.pendingGate!.visitKey]: {
            outcome: "approve",
            output: {},
            completedAt: new Date().toISOString(),
            completedBy: "user",
          },
        },
      });
      const userRes = await runPinnedBundle({
        sessionId: "sess-1",
        runtime: rt2.makeAdapter(),
        bundle: resolved.bundle,
        rawInputs: {},
        traceStore,
        githubClient: createSequenceGitHubClient([]),
        wakeOwningSession: async () => ({ messageId: "m-2" }),
      });
      expect(userRes.status).toBe("succeeded");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("simulates full v2.0.0 lifecycle: captured wake prompts, custom override context, quiet baseline -> 2 PR feedback batches + drift_detected -> merged", async () => {
    const parsedCheck = parseStateMachineYaml(
      fs.readFileSync(path.join(REPO_WORKFLOWS, "dev-feature-lifecycle.yaml"), "utf8"),
    );
    expect(parsedCheck.ok ? "ok" : JSON.stringify(parsedCheck.diagnostics, null, 2)).toBe("ok");
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lm-v2-e2e-"));
    try {
      const catalog = new WorkflowCatalog({ globalDir: tmp });
      catalog.seedBundledWorkflows(REPO_WORKFLOWS);
      const resolved = catalog.resolveBundle("dev-feature-lifecycle");
      if (!resolved.ok) throw new Error(resolved.error);

      const traceStore = new TraceStore(path.join(tmp, "traces"));
      const rt = createReplayRuntime("run-v2-issue");

      // Standalone PR poll sequence:
      // 1) quiet baseline poll (unchanged) -> persists real cursor across wait_for_pr_poll
      // 2) updated (bot noise comment) -> triage_pr_feedback(noise) -> return_to_watch
      // 3) updated (batch 1 reviewer comment) -> needs_fix -> remediation -> review -> approve -> publish(drift_detected) -> triage(batch 2) -> remediation -> review -> approve -> publish(published)
      // 4) closed (merged) -> completed
      const ghClient = createSequenceGitHubClient([
        { headSha: HEAD_SHA_1, comments: [] },
        {
          headSha: HEAD_SHA_1,
          comments: [{ id: 1, body: "bot label applied", updated_at: "2026-04-20T00:01:00Z" }],
        },
        {
          headSha: HEAD_SHA_1,
          comments: [
            { id: 1, body: "bot label applied", updated_at: "2026-04-20T00:01:00Z" },
            { id: 2, body: "Please add edge-case guard", updated_at: "2026-04-20T00:02:00Z" },
          ],
        },
        {
          headSha: HEAD_SHA_3,
          state: "closed",
          merged: true,
        },
      ]);

      const capturedWakePrompts = new Map<string, string[]>();
      let planReviewCalls = 0;
      let implReviewCalls = 0;
      let triageCalls = 0;
      let publishCalls = 0;
      let finalResult: Awaited<ReturnType<typeof runPinnedBundle>> | null = null;
      let iterations = 0;

      let fakeNow = Date.now();
      while (!finalResult && iterations < 55) {
        iterations += 1;
        try {
          finalResult = await runPinnedBundle({
            sessionId: "sess-owner",
            runtime: rt.makeAdapter(),
            bundle: resolved.bundle,
            rawInputs: {
              entryMode: "issue",
              issueRef: "https://github.com/example-org/example-repo/issues/77",
              brief: "Deliver deterministic PR lifecycle with strict schema bounds",
              planAddOnSpecialists: ["performance"],
              reviewModels: DEFAULT_MODELS,
              monitoringMode: "standalone",
              prWatchPollMinutes: 5,
            },
            stageInstructionOverrides: {
              scoping: "Custom operator scoping instruction: prioritize service SLO constraints.",
            },
            traceStore,
            githubClient: ghClient,
            playbooks: new ReviewPlaybookStore(REPO_PLAYBOOKS_ROOT),
            now: () => (fakeNow += 3_600_000),
            wakeOwningSession: async (prompt) => {
              const current = traceStore.load("run-v2-issue")?.pendingGate?.stateId ?? "unknown";
              const list = capturedWakePrompts.get(current) ?? [];
              list.push(prompt);
              capturedWakePrompts.set(current, list);
              return { messageId: `m-${iterations}` };
            },
          });
        } catch (err) {
          if (!(err instanceof PauseInterrupt)) throw err;
          const trace = traceStore.load("run-v2-issue")!;
          const gate = trace.pendingGate!;
          const completedAt = new Date().toISOString();
          const resolutions = { ...(trace.gateResolutions ?? {}) };

          const resolve = (outcome: string, output: JsonObject, by: "agent" | "user") => {
            resolutions[gate.visitKey] = { outcome, output, completedAt, completedBy: by };
          };

          const planSpecialists = [...PLAN_CORE, "performance"];

          switch (gate.stateId) {
            case "scoping":
              resolve(
                "scoped",
                {
                  scopeArtifactRef: "marginal://feature-77-doc#scope",
                  scopeArtifactVersion: "1",
                  scopeSummary: "Scoped feature 77",
                  sourceRequirements: ["Req A: deterministic lifecycle"],
                  openAssumptions: ["Assume B: single-region first"],
                },
                "agent",
              );
              break;
            case "human_scope_review":
              resolve("approve", { checkpointNote: "Keep Req A strict during planning." }, "user");
              break;
            case "implementation_planning":
              resolve(
                "planned",
                {
                  planArtifactRef: "marginal://feature-77-doc#plan",
                  planArtifactVersion: "1",
                  planSummary: "Plan v1",
                  repoPath: "/workspace/example-repo",
                  baseBranch: "main",
                },
                "agent",
              );
              break;
            case "plan_moderated_review":
              planReviewCalls += 1;
              if (planReviewCalls === 1) {
                resolve(
                  "reviewed",
                  {
                    assignedSpecialists: planSpecialists,
                    completedSpecialists: planSpecialists,
                    modelsUsed: DEFAULT_MODELS,
                    findingsReportRef: "marginal://feature-77-doc#plan-review",
                    reviewerRoster: makeRoster(planSpecialists, DEFAULT_MODELS),
                    debateRounds: 1,
                    maxThreadFollowups: 1,
                    reviewedArtifactRef: "marginal://feature-77-doc#plan",
                    reviewedArtifactVersion: "1",
                    mustFixCount: 1,
                    shouldFixCount: 0,
                    unresolvedCount: 1,
                    unverifiedCount: 0,
                    findingsSummary: "Tighten boundary type in plan v1",
                  },
                  "agent",
                );
              } else {
                resolve(
                  "reviewed",
                  {
                    assignedSpecialists: planSpecialists,
                    completedSpecialists: planSpecialists,
                    modelsUsed: DEFAULT_MODELS,
                    findingsReportRef: "marginal://feature-77-doc#plan-review",
                    reviewerRoster: makeRoster(planSpecialists, DEFAULT_MODELS),
                    debateRounds: 1,
                    maxThreadFollowups: 1,
                    reviewedArtifactRef: "marginal://feature-77-doc#plan",
                    reviewedArtifactVersion: "2",
                    mustFixCount: 0,
                    shouldFixCount: 0,
                    unresolvedCount: 0,
                    unverifiedCount: 0,
                    findingsSummary: "All plan findings verified fixed",
                  },
                  "agent",
                );
              }
              break;
            case "plan_remediation":
              resolve(
                "remediated",
                {
                  planArtifactRef: "marginal://feature-77-doc#plan",
                  planArtifactVersion: "2",
                  planSummary: "Plan v2 with tightened types",
                  repoPath: "/workspace/example-repo",
                  baseBranch: "main",
                },
                "agent",
              );
              break;
            case "human_plan_review":
              resolve("approve", { checkpointNote: "Approved plan v2." }, "user");
              break;
            case "implementation":
              resolve(
                "implemented",
                {
                  repoPath: "/workspace/example-repo",
                  branch: "feat/issue-77",
                  baseBranch: "main",
                  baseSha: BASE_SHA,
                  headSha: HEAD_SHA_1,
                  testEvidence: "vitest 20/20 passed",
                  implementationSummary: "Implemented feature 77",
                  proposedActions: ["git push origin feat/issue-77", "open draft PR"],
                },
                "agent",
              );
              break;
            case "impl_moderated_review":
              implReviewCalls += 1;
              if (implReviewCalls === 1) {
                resolve(
                  "reviewed",
                  {
                    assignedSpecialists: IMPL_CORE,
                    completedSpecialists: IMPL_CORE,
                    modelsUsed: DEFAULT_MODELS,
                    findingsReportRef: "marginal://feature-77-doc#impl-review",
                    reviewerRoster: makeRoster(IMPL_CORE, DEFAULT_MODELS),
                    debateRounds: 1,
                    maxThreadFollowups: 1,
                    reviewedBaseSha: BASE_SHA,
                    reviewedHeadSha: STALE_SHA,
                    mustFixCount: 0,
                    shouldFixCount: 0,
                    unresolvedCount: 0,
                    unverifiedCount: 0,
                    findingsSummary: "Reviewed stale SHA",
                  },
                  "agent",
                );
              } else {
                resolve(
                  "reviewed",
                  {
                    assignedSpecialists: IMPL_CORE,
                    completedSpecialists: IMPL_CORE,
                    modelsUsed: DEFAULT_MODELS,
                    findingsReportRef: "marginal://feature-77-doc#impl-review",
                    reviewerRoster: makeRoster(IMPL_CORE, DEFAULT_MODELS),
                    debateRounds: 1,
                    maxThreadFollowups: 1,
                    reviewedBaseSha: BASE_SHA,
                    reviewedHeadSha: HEAD_SHA_1,
                    mustFixCount: 0,
                    shouldFixCount: 0,
                    unresolvedCount: 0,
                    unverifiedCount: 0,
                    findingsSummary: "Clean on HEAD_SHA_1",
                  },
                  "agent",
                );
              }
              break;
            case "human_impl_review": {
              const proposal = extractGateProposal(gate.currentInput);
              const val = (label: string) => proposal.fields.find((f) => f.label === label)?.value;
              expect(val("Head SHA")).toBe(HEAD_SHA_1);
              expect(val("Base SHA")).toBe(BASE_SHA);
              expect(val("Shared Document")).toBe("marginal://feature-77-doc");
              expect(val("Review Report")).toBe("marginal://feature-77-doc#impl-review");
              resolve("approve_publish", {}, "user");
              break;
            }
            case "open_or_adopt_pr":
              resolve(
                "published",
                {
                  prUrl: "https://github.com/example-org/example-repo/pull/42",
                  baseSha: BASE_SHA,
                  headSha: HEAD_SHA_1,
                  discussionFingerprint: "baseline",
                  repoPath: "/workspace/example-repo",
                  branch: "feat/issue-77",
                  baseBranch: "main",
                },
                "agent",
              );
              break;
            case "triage_pr_feedback":
              triageCalls += 1;
              if (triageCalls === 1) {
                resolve(
                  "noise",
                  {
                    feedbackSummary: "Bot label noise; no action needed",
                    headSha: HEAD_SHA_1,
                    discussionFingerprint: "fp-noise-1",
                  },
                  "agent",
                );
              } else if (triageCalls === 2) {
                resolve(
                  "needs_fix",
                  {
                    feedbackSummary: "Reviewer requested edge-case guard",
                    headSha: HEAD_SHA_1,
                    discussionFingerprint: "fp-fix-1",
                  },
                  "agent",
                );
              } else {
                resolve(
                  "needs_fix",
                  {
                    feedbackSummary: "Rebased after remote drift; second feedback batch",
                    headSha: HEAD_SHA_2,
                    discussionFingerprint: "fp-fix-2",
                  },
                  "agent",
                );
              }
              break;
            case "pr_feedback_remediation": {
              const isSecondBatch = triageCalls >= 3;
              resolve(
                "fixed",
                {
                  baseSha: BASE_SHA,
                  headSha: isSecondBatch ? HEAD_SHA_3 : HEAD_SHA_2,
                  fixSummary: isSecondBatch ? "Rebased and verified fix" : "Added edge-case guard",
                  testEvidence: isSecondBatch ? "vitest 22/22 passed" : "vitest 21/21 passed",
                  proposedReplies: [
                    {
                      threadId: isSecondBatch ? "PRRT_902" : "PRRT_901",
                      commentId: isSecondBatch ? "902" : "901",
                      body: isSecondBatch ? "Rebased and verified." : "Added edge-case guard.",
                    },
                  ],
                  proposedActions: ["git push", isSecondBatch ? "reply PRRT_902" : "reply PRRT_901"],
                },
                "agent",
              );
              break;
            }
            case "pr_feedback_moderated_review": {
              const isSecondBatch = triageCalls >= 3;
              resolve(
                "reviewed",
                {
                  assignedSpecialists: IMPL_CORE,
                  completedSpecialists: IMPL_CORE,
                  modelsUsed: DEFAULT_MODELS,
                  findingsReportRef: "marginal://feature-77-doc#pr-review",
                  reviewerRoster: makeRoster(IMPL_CORE, DEFAULT_MODELS),
                  debateRounds: 1,
                  maxThreadFollowups: 1,
                  reviewedBaseSha: BASE_SHA,
                  reviewedHeadSha: isSecondBatch ? HEAD_SHA_3 : HEAD_SHA_2,
                  mustFixCount: 0,
                  shouldFixCount: 0,
                  unresolvedCount: 0,
                  unverifiedCount: 0,
                  findingsSummary: "Fix verified clean",
                },
                "agent",
              );
              break;
            }
            case "human_pr_update_approval":
              resolve("approve_update", {}, "user");
              break;
            case "publish_pr_update":
              publishCalls += 1;
              if (publishCalls === 1) {
                resolve(
                  "drift_detected",
                  {
                    prUrl: "https://github.com/example-org/example-repo/pull/42",
                    baseSha: BASE_SHA,
                    headSha: HEAD_SHA_2,
                    discussionFingerprint: "fp-fix-2",
                    repoPath: "/workspace/example-repo",
                    branch: "feat/issue-77",
                    baseBranch: "main",
                    deltaSummary: "Remote PR head moved before push",
                  },
                  "agent",
                );
              } else {
                resolve(
                  "published",
                  {
                    prUrl: "https://github.com/example-org/example-repo/pull/42",
                    baseSha: BASE_SHA,
                    headSha: HEAD_SHA_3,
                    discussionFingerprint: "fp-published-2",
                    repoPath: "/workspace/example-repo",
                    branch: "feat/issue-77",
                    baseBranch: "main",
                  },
                  "agent",
                );
              }
              break;
            default:
              throw new Error(`Unexpected pendingGate stateId: ${gate.stateId}`);
          }

          traceStore.save({ ...trace, gateResolutions: resolutions });
        }
      }

      expect(finalResult?.status).toBe("succeeded");
      expect(planReviewCalls).toBe(2);
      expect(implReviewCalls).toBe(2);
      expect(triageCalls).toBe(3);
      expect(publishCalls).toBe(2);

      // Assert actual captured wake prompts delivered real contextual data
      const scopingPrompt = capturedWakePrompts.get("scoping")?.[0] ?? "";
      expect(scopingPrompt).toContain("Custom operator scoping instruction");
      expect(scopingPrompt).toContain("## Stage Context (Untrusted Data)");
      expect(scopingPrompt).toContain("<untrusted-data>");
      expect(scopingPrompt).toContain("https://github.com/example-org/example-repo/issues/77");
      expect(scopingPrompt).toContain("Deliver deterministic PR lifecycle with strict schema bounds");

      const planningPrompt = capturedWakePrompts.get("implementation_planning")?.[0] ?? "";
      expect(planningPrompt).toContain("marginal://feature-77-doc#scope");
      expect(planningPrompt).toContain("Keep Req A strict during planning.");
      expect(planningPrompt).toContain("Req A: deterministic lifecycle");

      const planReviewPrompts = capturedWakePrompts.get("plan_moderated_review") ?? [];
      expect(planReviewPrompts[0]).toContain("marginal://feature-77-doc#plan");
      expect(planReviewPrompts[0]).toContain("performance");
      expect(planReviewPrompts[1]).toContain("marginal://feature-77-doc#plan");
      expect(planReviewPrompts[1]).toContain("Tighten boundary type in plan v1");

      // Verify quiet baseline persisted real fingerprint and two PR feedback batches have isolated ledgers
      const finalTrace = traceStore.load("run-v2-issue")!;
      const prFeedbackKeys = Object.keys(finalTrace.reviewLedger ?? {}).filter((k) =>
        k.startsWith("pr_feedback:"),
      );
      expect(prFeedbackKeys).toHaveLength(2);
      for (const k of prFeedbackKeys) {
        expect(finalTrace.reviewLedger?.[k]?.passes).toHaveLength(1);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  it("simulates existingPr + portfolio pinning/dedup + reply_only revise without code remediation -> approved -> closed", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lm-v2-portfolio-"));
    try {
      const catalog = new WorkflowCatalog({ globalDir: tmp });
      catalog.seedBundledWorkflows(REPO_WORKFLOWS);
      const resolved = catalog.resolveBundle("dev-feature-lifecycle");
      if (!resolved.ok) throw new Error(resolved.error);

      const traceStore = new TraceStore(path.join(tmp, "traces"));
      const rt = createReplayRuntime("run-v2-portfolio");
      let portfolioEvents = 0;
      let triageCalls = 0;
      let humanUpdateCalls = 0;
      const visited: string[] = [];
      let finalResult: Awaited<ReturnType<typeof runPinnedBundle>> | null = null;
      let iterations = 0;

      while (!finalResult && iterations < 30) {
        iterations += 1;
        try {
          finalResult = await runPinnedBundle({
            sessionId: "sess-owner",
            runtime: rt.makeAdapter(),
            bundle: resolved.bundle,
            rawInputs: {
              entryMode: "existingPr",
              prUrl: "https://github.com/example-org/example-repo/pull/88",
              monitoringMode: "portfolio",
              portfolioCoordinatorSessionId: "coord-session-1",
              portfolioRunId: "portfolio-run-9",
              reviewModels: DEFAULT_MODELS,
            },
            traceStore,
            githubClient: createSequenceGitHubClient([]),
            playbooks: new ReviewPlaybookStore(REPO_PLAYBOOKS_ROOT),
            wakeOwningSession: async () => ({ messageId: `m-${iterations}` }),
          });
        } catch (err) {
          if (!(err instanceof PauseInterrupt)) throw err;
          const trace = traceStore.load("run-v2-portfolio")!;
          const gate = trace.pendingGate!;
          visited.push(gate.stateId);
          const completedAt = new Date().toISOString();
          const resolutions = { ...(trace.gateResolutions ?? {}) };
          const resolve = (outcome: string, output: JsonObject, by: "agent" | "user") => {
            resolutions[gate.visitKey] = { outcome, output, completedAt, completedBy: by };
          };

          switch (gate.stateId) {
            case "adopt_existing_pr":
              resolve(
                "adopted",
                {
                  prUrl: "https://github.com/example-org/example-repo/pull/88",
                  baseSha: BASE_SHA,
                  headSha: HEAD_SHA_1,
                  discussionFingerprint: "fp-init",
                  repoPath: "/workspace/example-repo",
                  branch: "feat/pr-88",
                  baseBranch: "main",
                },
                "agent",
              );
              break;
            case "register_portfolio_watch":
              resolve(
                "registered",
                {
                  prUrl: "https://github.com/example-org/example-repo/pull/88",
                  baseSha: BASE_SHA,
                  headSha: HEAD_SHA_1,
                  discussionFingerprint: "fp-init",
                  repoPath: "/workspace/example-repo",
                  branch: "feat/pr-88",
                  baseBranch: "main",
                  confirmedCoordinatorSessionId: "coord-session-1",
                  confirmedPortfolioRunId: "portfolio-run-9",
                  confirmedOwnerSessionId: "sess-owner",
                },
                "agent",
              );
              break;
            case "portfolio_watch_wait":
              portfolioEvents += 1;
              if (portfolioEvents === 1) {
                resolve(
                  "event",
                  {
                    prUrl: "https://github.com/example-org/example-repo/pull/999",
                    ownerSessionId: "sess-owner",
                    eventId: "evt-wrong-pr",
                    baseSha: BASE_SHA,
                    headSha: HEAD_SHA_1,
                    discussionFingerprint: "fp-x",
                    repoPath: "/workspace/example-repo",
                    branch: "feat/pr-88",
                    baseBranch: "main",
                    deltaSummary: "Unrelated PR event",
                  },
                  "agent",
                );
              } else if (portfolioEvents === 2) {
                resolve(
                  "event",
                  {
                    prUrl: "https://github.com/example-org/example-repo/pull/88",
                    ownerSessionId: "sess-owner",
                    eventId: "evt-88-1",
                    baseSha: BASE_SHA,
                    headSha: HEAD_SHA_1,
                    discussionFingerprint: "fp-q1",
                    repoPath: "/workspace/example-repo",
                    branch: "feat/pr-88",
                    baseBranch: "main",
                    deltaSummary: "Question on design tradeoff",
                  },
                  "agent",
                );
              } else if (portfolioEvents === 3) {
                resolve(
                  "event",
                  {
                    prUrl: "https://github.com/example-org/example-repo/pull/88",
                    ownerSessionId: "sess-owner",
                    eventId: "evt-88-1",
                    baseSha: BASE_SHA,
                    headSha: HEAD_SHA_1,
                    discussionFingerprint: "fp-q1",
                    repoPath: "/workspace/example-repo",
                    branch: "feat/pr-88",
                    baseBranch: "main",
                    deltaSummary: "Duplicate redelivery",
                  },
                  "agent",
                );
              } else {
                resolve(
                  "closed",
                  {
                    prUrl: "https://github.com/example-org/example-repo/pull/88",
                    eventId: "evt-88-closed",
                    ownerSessionId: "sess-owner",
                    baseSha: BASE_SHA,
                    headSha: HEAD_SHA_1,
                    discussionFingerprint: "fp-q2",
                  },
                  "agent",
                );
              }
              break;
            case "triage_pr_feedback":
              triageCalls += 1;
              resolve(
                "reply_only",
                {
                  feedbackSummary:
                    triageCalls === 1 ? "Initial reply draft" : "Revised concise reply draft",
                  headSha: HEAD_SHA_1,
                  discussionFingerprint: "fp-q1",
                  proposedReplies: [
                    {
                      threadId: "PRRT_55",
                      commentId: "55",
                      body:
                        triageCalls === 1
                          ? "Long initial explanation."
                          : "Concise explanation of cursor pinning.",
                    },
                  ],
                  proposedActions: ["reply to thread PRRT_55"],
                },
                "agent",
              );
              break;
            case "human_pr_update_approval":
              humanUpdateCalls += 1;
              if (humanUpdateCalls === 1) {
                resolve("revise", { checkpointNote: "Make reply shorter." }, "user");
              } else {
                resolve("approve_update", {}, "user");
              }
              break;
            case "publish_pr_update":
              resolve(
                "published",
                {
                  prUrl: "https://github.com/example-org/example-repo/pull/88",
                  baseSha: BASE_SHA,
                  headSha: HEAD_SHA_1,
                  discussionFingerprint: "fp-q2",
                  repoPath: "/workspace/example-repo",
                  branch: "feat/pr-88",
                  baseBranch: "main",
                },
                "agent",
              );
              break;
            default:
              throw new Error(`Unexpected pendingGate stateId: ${gate.stateId}`);
          }
          traceStore.save({ ...trace, gateResolutions: resolutions });
        }
      }

      expect(finalResult?.status).toBe("succeeded");
      expect(portfolioEvents).toBe(4);
      const verifyVisits = traceStore
        .load("run-v2-portfolio")
        ?.visits.filter((v) => v.stateId === "verify_portfolio_event")
        .map((v) => ({ outcome: v.outcome, output: v.output }));
      expect(verifyVisits?.map((v) => v.outcome)).toEqual(["ignore", "accepted", "ignore"]);
      expect(triageCalls).toBe(2);
      expect(visited).not.toContain("pr_feedback_remediation");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);

  it("keeps portfolio fallback_standalone sticky after triage -> change -> quiet -> closed", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lm-v2-fallback-"));
    try {
      const catalog = new WorkflowCatalog({ globalDir: tmp });
      catalog.seedBundledWorkflows(REPO_WORKFLOWS);
      const resolved = catalog.resolveBundle("dev-feature-lifecycle");
      if (!resolved.ok) throw new Error(resolved.error);

      const traceStore = new TraceStore(path.join(tmp, "traces"));
      const rt = createReplayRuntime("run-v2-fallback");
      const ghClient = createSequenceGitHubClient([
        {
          headSha: HEAD_SHA_1,
          comments: [{ id: 10, body: "ci bot note", updated_at: "2026-04-20T00:05:00Z" }],
        },
        {
          headSha: HEAD_SHA_1,
          comments: [{ id: 10, body: "ci bot note", updated_at: "2026-04-20T00:05:00Z" }],
        },
        { headSha: HEAD_SHA_1, state: "closed", merged: true },
      ]);

      const visited: string[] = [];
      let finalResult: Awaited<ReturnType<typeof runPinnedBundle>> | null = null;
      let iterations = 0;
      let fakeNow = Date.now();

      while (!finalResult && iterations < 25) {
        iterations += 1;
        try {
          finalResult = await runPinnedBundle({
            sessionId: "sess-owner",
            runtime: rt.makeAdapter(),
            bundle: resolved.bundle,
            rawInputs: {
              entryMode: "existingPr",
              prUrl: "https://github.com/example-org/example-repo/pull/91",
              monitoringMode: "portfolio",
              portfolioCoordinatorSessionId: "coord-offline",
              reviewModels: DEFAULT_MODELS,
            },
            traceStore,
            githubClient: ghClient,
            playbooks: new ReviewPlaybookStore(REPO_PLAYBOOKS_ROOT),
            now: () => (fakeNow += 3_600_000),
            wakeOwningSession: async () => ({ messageId: `m-${iterations}` }),
          });
        } catch (err) {
          if (!(err instanceof PauseInterrupt)) throw err;
          const trace = traceStore.load("run-v2-fallback")!;
          const gate = trace.pendingGate!;
          visited.push(gate.stateId);
          const completedAt = new Date().toISOString();
          const resolutions = { ...(trace.gateResolutions ?? {}) };
          const resolve = (outcome: string, output: JsonObject, by: "agent" | "user") => {
            resolutions[gate.visitKey] = { outcome, output, completedAt, completedBy: by };
          };

          if (gate.stateId === "adopt_existing_pr") {
            resolve(
              "adopted",
              {
                prUrl: "https://github.com/example-org/example-repo/pull/91",
                baseSha: BASE_SHA,
                headSha: HEAD_SHA_1,
                discussionFingerprint: "baseline",
                repoPath: "/workspace/example-repo",
                branch: "feat/pr-91",
                baseBranch: "main",
              },
              "agent",
            );
          } else if (gate.stateId === "register_portfolio_watch") {
            resolve(
              "fallback_standalone",
              {
                prUrl: "https://github.com/example-org/example-repo/pull/91",
                baseSha: BASE_SHA,
                headSha: HEAD_SHA_1,
                discussionFingerprint: "baseline",
                repoPath: "/workspace/example-repo",
                branch: "feat/pr-91",
                baseBranch: "main",
              },
              "agent",
            );
          } else if (gate.stateId === "triage_pr_feedback") {
            resolve(
              "noise",
              {
                batchId: "batch-fb-noise",
                prUrl: "https://github.com/example-org/example-repo/pull/91",
                baseSha: BASE_SHA,
                headSha: HEAD_SHA_1,
                discussionFingerprint: String(
                  (gate.currentInput as JsonObject)?.discussionFingerprint ?? "baseline",
                ),
                repoPath: "/workspace/example-repo",
                branch: "feat/pr-91",
                baseBranch: "main",
                triageSummary: "Bot comment ignored",
              },
              "agent",
            );
          } else {
            throw new Error(`Unexpected pendingGate stateId: ${gate.stateId}`);
          }
          traceStore.save({ ...trace, gateResolutions: resolutions });
        }
      }

      expect(finalResult?.status).toBe("succeeded");
      // Must never bounce back to portfolio_watch_wait after fallback_standalone
      expect(visited).not.toContain("portfolio_watch_wait");
      expect(visited.filter((s) => s === "register_portfolio_watch")).toHaveLength(1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);

  it("enforces engine-owned 5-review cap and allows explicit reset_budget_and_remediate escalation recovery", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lm-v2-escalate-"));
    try {
      const catalog = new WorkflowCatalog({ globalDir: tmp });
      catalog.seedBundledWorkflows(REPO_WORKFLOWS);
      const resolved = catalog.resolveBundle("dev-feature-lifecycle");
      if (!resolved.ok) throw new Error(resolved.error);

      const traceStore = new TraceStore(path.join(tmp, "traces"));
      const rt = createReplayRuntime("run-v2-escalate");
      const visitedStates: string[] = [];
      let implReviews = 0;
      let escalations = 0;
      let finalResult: Awaited<ReturnType<typeof runPinnedBundle>> | null = null;
      let iterations = 0;

      while (!finalResult && iterations < 30) {
        iterations += 1;
        try {
          finalResult = await runPinnedBundle({
            sessionId: "sess-owner",
            runtime: rt.makeAdapter(),
            bundle: resolved.bundle,
            rawInputs: {
              entryMode: "existingImpl",
              repoPath: "/workspace/example-repo",
              branch: "feat/existing",
              skipGates: ["scope", "plan"],
              reviewModels: DEFAULT_MODELS,
            },
            traceStore,
            githubClient: createSequenceGitHubClient([]),
            playbooks: new ReviewPlaybookStore(REPO_PLAYBOOKS_ROOT),
            wakeOwningSession: async () => ({ messageId: `m-${iterations}` }),
          });
        } catch (err) {
          if (!(err instanceof PauseInterrupt)) throw err;
          const trace = traceStore.load("run-v2-escalate")!;
          const gate = trace.pendingGate!;
          visitedStates.push(gate.stateId);
          const completedAt = new Date().toISOString();
          const resolutions = { ...(trace.gateResolutions ?? {}) };
          const resolve = (outcome: string, output: JsonObject, by: "agent" | "user") => {
            resolutions[gate.visitKey] = { outcome, output, completedAt, completedBy: by };
          };

          if (gate.stateId === "capture_existing_impl") {
            resolve(
              "captured",
              {
                repoPath: "/workspace/example-repo",
                branch: "feat/existing",
                baseBranch: "main",
                baseSha: BASE_SHA,
                headSha: HEAD_SHA_1,
                testEvidence: "vitest ok",
                implementationSummary: "Captured existing branch",
                proposedActions: ["git push origin feat/existing", "open PR"],
              },
              "agent",
            );
          } else if (gate.stateId === "impl_moderated_review") {
            implReviews += 1;
            const currentHead = implReviews <= 5 ? HEAD_SHA_1 : HEAD_SHA_4;
            resolve(
              "reviewed",
              {
                assignedSpecialists: IMPL_CORE,
                completedSpecialists: IMPL_CORE,
                modelsUsed: DEFAULT_MODELS,
                findingsReportRef: "marginal://existing-impl-doc#impl-review",
                reviewerRoster: makeRoster(IMPL_CORE, DEFAULT_MODELS),
                debateRounds: 1,
                maxThreadFollowups: 1,
                reviewedBaseSha: BASE_SHA,
                reviewedHeadSha: currentHead,
                mustFixCount: implReviews <= 5 ? 1 : 0,
                shouldFixCount: 0,
                unresolvedCount: implReviews <= 5 ? 1 : 0,
                unverifiedCount: 0,
                findingsSummary: implReviews <= 5 ? `Pass ${implReviews} finding` : "Clean after epoch reset",
              },
              "agent",
            );
          } else if (
            gate.stateId === "impl_remediation" ||
            gate.stateId === "impl_escalation_remediate"
          ) {
            resolve(
              "remediated",
              {
                repoPath: "/workspace/example-repo",
                branch: "feat/existing",
                baseBranch: "main",
                baseSha: BASE_SHA,
                headSha: implReviews >= 5 ? HEAD_SHA_4 : HEAD_SHA_1,
                testEvidence: "vitest ok",
                implementationSummary: `Remediation after pass ${implReviews}`,
                proposedActions: ["git push origin feat/existing", "open PR"],
              },
              "agent",
            );
          } else if (gate.stateId === "impl_review_escalation") {
            escalations += 1;
            resolve(
              "reset_budget_and_remediate",
              { checkpointNote: "Try alternative design and reset pass budget." },
              "user",
            );
          } else if (gate.stateId === "human_impl_review") {
            resolve("abort", {}, "user");
          } else {
            throw new Error(`Unexpected pendingGate stateId: ${gate.stateId}`);
          }
          traceStore.save({ ...trace, gateResolutions: resolutions });
        }
      }

      // 5 review passes hit exhausted -> escalated once -> reset_budget_and_remediate -> 6th pass clean -> human_impl_review
      expect(implReviews).toBe(6);
      expect(escalations).toBe(1);
      expect(visitedStates).toContain("impl_review_escalation");
      expect(visitedStates).toContain("human_impl_review");
      expect(finalResult?.status).toBe("succeeded");
      expect(finalResult?.terminalStateId).toBe("cancelled");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  it("installs bundled seeds into workflow-seeds/ without overwriting live catalog or user playbooks, then archives stock v1 on runtime seed", () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "lm-v2-installer-"));
    try {
      const extDir = path.join(tmpHome, "extensions", "loadmaster");
      const liveWorkflowsDir = path.join(extDir, "workflows");
      const userPlaybooksDir = path.join(extDir, "playbooks", "custom");
      fs.mkdirSync(liveWorkflowsDir, { recursive: true });
      fs.mkdirSync(userPlaybooksDir, { recursive: true });

      // Pre-populate live catalog with synthetic stock v1.0.0 dev-feature-lifecycle + customized pr-review-watch + user playbook
      const stockV100 = `apiVersion: loadmaster/v1
kind: StateMachine
metadata:
  name: dev-feature-lifecycle
  version: "1.0.0"
  description: Stock legacy lifecycle v1.0.0
inputs:
  schema:
    type: object
initial: done
states:
  done:
    type: terminal
    status: succeeded
`;
      const stockV100Digest = createHash("sha256")
        .update(stockV100.replace(/\r\n/g, "\n"), "utf8")
        .digest("hex");
      const customPrWatch = `apiVersion: loadmaster/v1
kind: StateMachine
metadata:
  name: pr-review-watch
  version: "1.0.0"
  description: User-customized PR watch
inputs:
  schema:
    type: object
initial: done
states:
  done:
    type: terminal
    status: succeeded
`;
      fs.writeFileSync(path.join(liveWorkflowsDir, "dev-feature-lifecycle.yaml"), stockV100, "utf8");
      fs.writeFileSync(path.join(liveWorkflowsDir, "pr-review-watch.yaml"), customPrWatch, "utf8");
      fs.writeFileSync(path.join(userPlaybooksDir, "my-playbook.md"), "# My custom playbook\n", "utf8");

      // Ensure both dist/canvas and dist/extension.mjs exist via the real build pipeline
      ensureBuiltDist();

      // Run the real installer against isolated COPILOT_HOME
      execFileSync(
        process.execPath,
        [path.join(REPO_ROOT, "scripts", "install-user-extension.mjs")],
        {
          cwd: REPO_ROOT,
          env: { ...process.env, COPILOT_HOME: tmpHome },
          stdio: "pipe",
        },
      );

      // 1) Installer must NOT have overwritten live workflows/dev-feature-lifecycle.yaml or pr-review-watch.yaml
      expect(fs.readFileSync(path.join(liveWorkflowsDir, "dev-feature-lifecycle.yaml"), "utf8")).toBe(
        stockV100,
      );
      expect(fs.readFileSync(path.join(liveWorkflowsDir, "pr-review-watch.yaml"), "utf8")).toBe(
        customPrWatch,
      );
      // 2) Installer must preserve user-owned playbooks while installing bundled playbooks
      expect(fs.readFileSync(path.join(userPlaybooksDir, "my-playbook.md"), "utf8")).toContain(
        "My custom playbook",
      );
      expect(
        fs.existsSync(path.join(extDir, "playbooks", "sot-review", "shared-protocol.md")),
      ).toBe(true);
      // 3) resolveAssetDirs(extDir) must point to workflow-seeds/ (NOT live workflows/)
      const assets = resolveAssetDirs(extDir);
      expect(assets.bundledWorkflowsDir).toBe(path.join(extDir, "workflow-seeds"));
      expect(fs.existsSync(path.join(assets.bundledWorkflowsDir, "dev-feature-lifecycle.yaml"))).toBe(
        true,
      );

      // 4) Runtime seeding from workflow-seeds/ archives stock v1.0.0, upgrades to v2.0.0, and keeps custom YAML intact
      const catalog = new WorkflowCatalog({
        globalDir: liveWorkflowsDir,
        legacyBundledDigests: new Set([stockV100Digest]),
      });
      catalog.seedBundledWorkflows(assets.bundledWorkflowsDir);
      expect(catalog.get("dev-feature-lifecycle")?.version).toBe("2.0.0");
      expect(catalog.get("pr-review-watch")?.description).toContain("User-customized PR watch");
      const revDir = path.join(liveWorkflowsDir, "revisions", "dev-feature-lifecycle");
      expect(fs.existsSync(revDir)).toBe(true);
      expect(fs.readdirSync(revDir).length).toBeGreaterThanOrEqual(1);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }, 60_000);

  it("enforces report placement contract: Auto/Markdown/Marginal, shared evolving doc identity, explicit destination without silent fallback, per-stage overrides, and gate card section surfacing", () => {
    // 1) Named Markdown doc across all stages
    const mdPlan = resolveArtifactPlacementPlan({
      reportDestination: "markdown",
      reportFileName: "feature-77-lifecycle.md",
    });
    expect(mdPlan.ok).toBe(true);
    if (!mdPlan.ok) return;
    expect(mdPlan.plan.slots.scope.destination).toBe("markdown");
    expect(mdPlan.plan.slots.planReview.sharedDocGroup).toBe("primary");
    expect(mdPlan.plan.slots.planReview.section).toBe("Plan Review");

    // Reject path traversal and conflicting Marginal/Markdown hints
    expect(
      resolveArtifactPlacementPlan({ reportDestination: "markdown", reportFileName: "../escape.md" }).ok,
    ).toBe(false);
    expect(
      resolveArtifactPlacementPlan({
        reportDestination: "markdown",
        marginalDocumentId: "doc-123",
      }).ok,
    ).toBe(false);
    expect(
      resolveArtifactPlacementPlan({
        reportDestination: "marginal",
        reportFileName: "conflict.md",
      }).ok,
    ).toBe(false);

    // 2) Explicit Marginal + per-stage Markdown override for implReview
    const splitPlan = resolveArtifactPlacementPlan({
      reportDestination: "marginal",
      marginalDocumentTitle: "Issue 77 Spec, Plan & Reviews",
      artifactDestinations: {
        implReview: { destination: "markdown", fileName: "issue-77-impl-review.md" },
      },
    });
    expect(splitPlan.ok).toBe(true);
    if (!splitPlan.ok) return;
    expect(splitPlan.plan.slots.scope.sharedDocGroup).toBe("primary");
    expect(splitPlan.plan.slots.plan.sharedDocGroup).toBe("primary");
    expect(splitPlan.plan.slots.implReview.destination).toBe("markdown");
    expect(splitPlan.plan.slots.implReview.sharedDocGroup).toBe("markdown:issue-77-impl-review.md");

    // Explicit Marginal rejects Markdown fallback and external HTTP URLs
    const badFallback = validateArtifactPlacementRef({
      slot: "scope",
      artifactRef: "files/issue-77.md",
      placementPlan: splitPlan.plan,
    });
    expect(badFallback.ok).toBe(false);
    const badExternal = validateArtifactPlacementRef({
      slot: "scope",
      artifactRef: "https://example.com/public-report.md",
      placementPlan: splitPlan.plan,
    });
    expect(badExternal.ok).toBe(false);

    // Pin primary Marginal doc at scope, then require same base URI for plan & planReview, while allowing independent Markdown for implReview
    const pinnedScope = validateArtifactPlacementRef({
      slot: "scope",
      artifactRef: "marginal://issue-77#scope",
      placementPlan: splitPlan.plan,
    });
    expect(pinnedScope.ok).toBe(true);
    if (!pinnedScope.ok) return;
    expect(pinnedScope.pinnedSharedDocRef).toBe("marginal://issue-77");

    const driftPlan = validateArtifactPlacementRef({
      slot: "plan",
      artifactRef: "marginal://different-doc#plan",
      placementPlan: splitPlan.plan,
      pinnedSharedDocRef: pinnedScope.pinnedSharedDocRef,
    });
    expect(driftPlan.ok).toBe(false);

    const sameDocPlan = validateArtifactPlacementRef({
      slot: "plan",
      artifactRef: "marginal://issue-77#implementation-plan",
      placementPlan: splitPlan.plan,
      pinnedSharedDocRef: pinnedScope.pinnedSharedDocRef,
    });
    expect(sameDocPlan.ok).toBe(true);

    const splitImpl = validateArtifactPlacementRef({
      slot: "implReview",
      artifactRef: "files/issue-77-impl-review.md#implementation-review",
      placementPlan: splitPlan.plan,
      pinnedSharedDocRef: pinnedScope.pinnedSharedDocRef,
    });
    expect(splitImpl.ok).toBe(true);
    if (splitImpl.ok) {
      expect(splitImpl.pinnedSharedDocRef).toBe("marginal://issue-77");
    }

    // Gate card surfaces report destination, shared document, and explicit section names
    const proposal = extractGateProposal({
      reportDestination: "marginal",
      pinnedSharedDocRef: "marginal://issue-77",
      scopeArtifactRef: "marginal://issue-77",
      scopeArtifactVersion: "1",
      scopeArtifactSection: "Scope & Requirements",
      planArtifactRef: "marginal://issue-77",
      planArtifactVersion: "2",
      planArtifactSection: "Implementation Plan",
      findingsReportRef: "marginal://issue-77",
      findingsReportSection: "Plan Review",
    });
    const byLabel = (label: string) => proposal.fields.find((f) => f.label === label)?.value;
    expect(byLabel("Report Destination")).toBe("marginal");
    expect(byLabel("Shared Document")).toBe("marginal://issue-77");
    expect(byLabel("Scope Artifact")).toBe("marginal://issue-77 § Scope & Requirements (v1)");
    expect(byLabel("Plan Artifact")).toBe("marginal://issue-77 § Implementation Plan (v2)");
    expect(byLabel("Review Report")).toBe("marginal://issue-77 § Plan Review");
  });

  it("assembles self-contained remote reviewer briefs in get_playbook with no relative file links and rejects non-specialist IDs", () => {
    const store = new ReviewPlaybookStore(REPO_PLAYBOOKS_ROOT);
    for (const id of ALL_SPECIALIST_IDS) {
      const loaded = store.getPlaybook(id, "red-team");
      expect(loaded.ok).toBe(true);
      if (!loaded.ok) continue;
      expect(loaded.value.assembledBrief).toContain("This brief is **self-contained**.");
      expect(loaded.value.assembledBrief).toContain("## Perspective Overlay: red-team");
      expect(loaded.value.assembledBrief).toContain("## Shared Evidence & Review Protocol");
      expect(loaded.value.assembledBrief).not.toMatch(/\(\.\.\/[^)]+\.md\)/);
      if (id === "type-safety") {
        expect(loaded.value.assembledBrief).toContain("## Type-Driven Development Reference Guide");
      }
    }
    expect((store.getPlaybook as (id: string) => { ok: boolean })("shared-protocol").ok).toBe(false);
    expect(
      (store.getPlaybook as (id: string) => { ok: boolean })("type-driven-development").ok,
    ).toBe(false);
    expect((store.getPlaybook as (id: string) => { ok: boolean })("scope-doc").ok).toBe(false);
    expect((store.getPlaybook as (id: string) => { ok: boolean })("impl-plan").ok).toBe(false);
  });

  it("delivers complete untruncated bundled scope-doc and impl-plan templates from a clean install without local skills across scoping, planning, and revision, and fails explicitly if missing", async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "lm-v2-clean-authoring-"));
    const tmpTraces = fs.mkdtempSync(path.join(os.tmpdir(), "lm-v2-authoring-traces-"));
    try {
      // Ensure both dist/canvas and dist/extension.mjs exist before invoking the installer.
      ensureBuiltDist();
      // Run the real installer into a clean isolated COPILOT_HOME with NO skills/ directory.
      execFileSync(
        process.execPath,
        [path.join(REPO_ROOT, "scripts", "install-user-extension.mjs")],
        {
          cwd: REPO_ROOT,
          env: { ...process.env, COPILOT_HOME: tmpHome },
          stdio: "pipe",
        },
      );
      expect(fs.existsSync(path.join(tmpHome, "skills"))).toBe(false);

      const installedPlaybooksRoot = path.join(tmpHome, "extensions", "loadmaster", "playbooks");
      const installedStore = new ReviewPlaybookStore(installedPlaybooksRoot);
      expect(installedStore.listAuthoringPlaybooks().map((p) => p.id)).toEqual([
        "scope-doc",
        "impl-plan",
      ]);

      const catalog = new WorkflowCatalog({
        globalDir: path.join(tmpHome, "extensions", "loadmaster", "workflows"),
      });
      catalog.seedBundledWorkflows(path.join(tmpHome, "extensions", "loadmaster", "workflow-seeds"));
      const resolved = catalog.resolveBundle("dev-feature-lifecycle");
      if (!resolved.ok) throw new Error(resolved.error);
      const bundle = resolved.bundle;
      const traceStore = new TraceStore(tmpTraces);
      const rt = createReplayRuntime("run-v2-authoring");
      const capturedPrompts = new Map<string, string[]>();

      let planRevPass = 0;
      let scopePass = 0;
      let iterations = 0;
      let done = false;

      while (!done && iterations < 35) {
        iterations += 1;
        try {
          await runPinnedBundle({
            runtime: rt.makeAdapter(),
            sessionId: "sess-v2-authoring",
            bundle,
            rawInputs: {
              entryMode: "roughIdea",
              brief: "Add durable authoring templates to Loadmaster lifecycle runs",
              repoPath: "/workspace/loadmaster",
              baseBranch: "main",
              reportDestination: "markdown",
              reportFileName: "authoring-feature.md",
              reviewModels: DEFAULT_MODELS,
            },
            stageInstructionOverrides: {
              scoping: "Custom scoping override: keep scope tight to Loadmaster playbooks.",
            },
            traceStore,
            githubClient: createSequenceGitHubClient([]),
            playbooks: installedStore,
            wakeOwningSession: async (prompt: string) => {
              const st = traceStore.load("run-v2-authoring")?.pendingGate?.stateId ?? "unknown";
              const arr = capturedPrompts.get(st) ?? [];
              arr.push(prompt);
              capturedPrompts.set(st, arr);
              return { messageId: `m-auth-${iterations}` };
            },
          });
          done = true;
        } catch (err) {
          if (!(err instanceof PauseInterrupt)) throw err;
          const trace = traceStore.load("run-v2-authoring")!;
          const gate = trace.pendingGate!;
          const completedAt = new Date().toISOString();
          const resolutions = { ...(trace.gateResolutions ?? {}) };
          const resolve = (outcome: string, output: JsonObject, by: "agent" | "user") => {
            resolutions[gate.visitKey] = { outcome, output, completedAt, completedBy: by };
          };

          if (gate.stateId === "scoping") {
            scopePass += 1;
            resolve(
              "scoped",
              {
                scopeArtifactRef: "files/authoring-feature.md#scope",
                scopeArtifactVersion: `v${scopePass}`,
                scopeSummary: `Scope pass ${scopePass}`,
                sourceRequirements: ["Bundle scope-doc and impl-plan"],
                openAssumptions: [],
                repoPath: "/workspace/loadmaster",
                baseBranch: "main",
              },
              "agent",
            );
          } else if (gate.stateId === "human_scope_review") {
            if (scopePass === 1) {
              resolve("revise", { checkpointNote: "Add explicit remote inline handoff note." }, "user");
            } else {
              resolve("approve", {}, "user");
            }
          } else if (gate.stateId === "implementation_planning") {
            resolve(
              "planned",
              {
                planArtifactRef: "files/authoring-feature.md#plan",
                planArtifactVersion: "v1",
                planSummary: "Initial plan",
                repoPath: "/workspace/loadmaster",
                baseBranch: "main",
              },
              "agent",
            );
          } else if (gate.stateId === "plan_moderated_review") {
            planRevPass += 1;
            resolve(
              "reviewed",
              {
                assignedSpecialists: PLAN_CORE,
                completedSpecialists: PLAN_CORE,
                modelsUsed: DEFAULT_MODELS,
                findingsReportRef: "files/authoring-feature.md#plan-review",
                reviewerRoster: makeRoster(PLAN_CORE, DEFAULT_MODELS),
                debateRounds: 1,
                maxThreadFollowups: 1,
                reviewedArtifactRef: "files/authoring-feature.md#plan",
                reviewedArtifactVersion: `v${planRevPass}`,
                mustFixCount: planRevPass === 1 ? 1 : 0,
                shouldFixCount: 0,
                unresolvedCount: planRevPass === 1 ? 1 : 0,
                unverifiedCount: 0,
                findingsSummary: planRevPass === 1 ? "Need revision log" : "Clean",
              },
              "agent",
            );
          } else if (gate.stateId === "plan_remediation") {
            resolve(
              "remediated",
              {
                planArtifactRef: "files/authoring-feature.md#plan",
                planArtifactVersion: "v2",
                planSummary: "Revised plan addressing findings",
                repoPath: "/workspace/loadmaster",
                baseBranch: "main",
              },
              "agent",
            );
          } else if (gate.stateId === "human_plan_review") {
            resolve("abort", {}, "user");
          } else {
            throw new Error(`Unexpected pendingGate stateId: ${gate.stateId}`);
          }
          traceStore.save({ ...trace, gateResolutions: resolutions });
        }
      }

      // 1. Both initial scoping and revised scoping receive the complete untruncated scope-doc template
      //    outside <untrusted-data> while retaining custom stageInstructionOverrides and reportDestination.
      const scopingPrompts = capturedPrompts.get("scoping") ?? [];
      expect(scopingPrompts.length).toBe(2);
      for (const p of scopingPrompts) {
        expect(p).toContain("Custom scoping override: keep scope tight to Loadmaster playbooks.");
        expect(p).toContain('"destination": "markdown"');
        expect(p).toContain("## Bundled Authoring Guide (Trusted Workflow Guidance): scope-doc");
        expect(p).toContain("## 10. Scope Deviation Log");
        expect(p).toContain("## 4. Adapting Across Output Formats");
        expect(p).not.toContain("...[truncated]");
        // Trusted guide appears AFTER the closing </untrusted-data> fence.
        expect(p.indexOf("## Bundled Authoring Guide (Trusted Workflow Guidance): scope-doc")).toBeGreaterThan(
          p.lastIndexOf("</untrusted-data>"),
        );
      }

      // 2. Both implementation_planning and plan_remediation (revision) receive the complete untruncated
      //    impl-plan template + inlined Type-Driven Development guide + no-separate-parallel-review rule.
      for (const stage of ["implementation_planning", "plan_remediation"] as const) {
        const prompts = capturedPrompts.get(stage) ?? [];
        expect(prompts.length).toBe(1);
        const p = prompts[0]!;
        expect(p).toContain("## Bundled Authoring Guide (Trusted Workflow Guidance): impl-plan");
        expect(p).toContain("## 6. Invariant Test Matrix & Live Verification");
        expect(p).toContain("## 8. Review & Plan Revision Log");
        expect(p).toContain("## Bundled Reference: Type-Driven Development Guide");
        expect(p).toContain("do **not** trigger a separate parallel review");
        expect(p.indexOf("## Bundled Authoring Guide (Trusted Workflow Guidance): impl-plan")).toBeGreaterThan(
          p.lastIndexOf("</untrusted-data>"),
        );
      }

      // 3. Missing bundled authoring guide fails explicitly rather than silently omitting it.
      fs.unlinkSync(path.join(installedPlaybooksRoot, "authoring", "scope-doc.md"));
      const brokenRt = createReplayRuntime("run-v2-missing-guide");
      await expect(
        runPinnedBundle({
          runtime: brokenRt.makeAdapter(),
          sessionId: "sess-v2-missing",
          bundle,
          rawInputs: {
            entryMode: "roughIdea",
            brief: "Test missing bundled guide",
            reviewModels: DEFAULT_MODELS,
          },
          traceStore,
          githubClient: createSequenceGitHubClient([]),
          playbooks: installedStore,
          wakeOwningSession: async () => ({ messageId: "never" }),
        }),
      ).rejects.toThrow(/Bundled authoring playbook "scope-doc" was not found/i);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
      fs.rmSync(tmpTraces, { recursive: true, force: true });
    }
  }, 60_000);

  it("resolves nested $ref outputSchemas in captured wake prompts, delivers impl-plan + placement to plan_escalation_remediate, and marks non-skipped scope/plan gates humanOnly", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lm-v2-recheck-1-"));
    try {
      const catalog = new WorkflowCatalog({ globalDir: REPO_WORKFLOWS });
      const resolvedBundle = catalog.resolveBundle("dev-feature-lifecycle");
      if (!resolvedBundle.ok) throw new Error(resolvedBundle.error);
      const bundle = resolvedBundle.bundle;
      const traceStore = new TraceStore(tmp);
      const rt = createReplayRuntime("run-v2-recheck-1");
      const capturedPrompts = new Map<string, string[]>();
      const gateHumanOnly = new Map<string, boolean | undefined>();
      const gateSchemas = new Map<string, unknown>();

      let planReviews = 0;
      let planRemediations = 0;
      let iterations = 0;
      let done = false;

      while (!done && iterations < 50) {
        iterations += 1;
        try {
          await runPinnedBundle({
            runtime: rt.makeAdapter(),
            sessionId: "sess-v2-recheck-1",
            bundle,
            rawInputs: {
              entryMode: "roughIdea",
              brief: "Verify resolved wake schemas, plan escalation rework, and humanOnly scope/plan gates",
              repoPath: "/workspace/loadmaster",
              baseBranch: "main",
              reportDestination: "markdown",
              reportFileName: "plan-reset.md",
              reviewModels: DEFAULT_MODELS,
            },
            traceStore,
            githubClient: createSequenceGitHubClient([]),
            playbooks: new ReviewPlaybookStore(REPO_PLAYBOOKS_ROOT),
            wakeOwningSession: async (prompt: string) => {
              const st = traceStore.load("run-v2-recheck-1")?.pendingGate?.stateId ?? "unknown";
              const arr = capturedPrompts.get(st) ?? [];
              arr.push(prompt);
              capturedPrompts.set(st, arr);
              return { messageId: `m-r1-${iterations}` };
            },
          });
          done = true;
        } catch (err) {
          if (!(err instanceof PauseInterrupt)) throw err;
          const trace = traceStore.load("run-v2-recheck-1")!;
          const gate = trace.pendingGate!;
          if (gate.kind === "checkpoint") {
            gateHumanOnly.set(gate.stateId, gate.humanOnly);
          } else {
            gateSchemas.set(gate.stateId, gate.outputSchema);
          }
          const completedAt = new Date().toISOString();
          const resolutions = { ...(trace.gateResolutions ?? {}) };
          const resolve = (outcome: string, output: JsonObject, by: "agent" | "user") => {
            resolutions[gate.visitKey] = { outcome, output, completedAt, completedBy: by };
          };

          if (gate.stateId === "scoping") {
            resolve(
              "scoped",
              {
                scopeArtifactRef: "files/plan-reset.md#scope",
                scopeArtifactVersion: "v1",
                scopeSummary: "Scoped feature",
                sourceRequirements: ["Req A"],
                openAssumptions: [],
                repoPath: "/workspace/loadmaster",
                baseBranch: "main",
              },
              "agent",
            );
          } else if (gate.stateId === "human_scope_review") {
            resolve("approve", {}, "user");
          } else if (gate.stateId === "implementation_planning") {
            resolve(
              "planned",
              {
                planArtifactRef: "files/plan-reset.md#plan",
                planArtifactVersion: "v1",
                planSummary: "Plan v1",
                repoPath: "/workspace/loadmaster",
                baseBranch: "main",
              },
              "agent",
            );
          } else if (gate.stateId === "plan_moderated_review") {
            planReviews += 1;
            const isClean = planReviews === 6;
            resolve(
              "reviewed",
              {
                assignedSpecialists: PLAN_CORE,
                completedSpecialists: PLAN_CORE,
                modelsUsed: DEFAULT_MODELS,
                findingsReportRef: "files/plan-reset.md#plan-review",
                reviewerRoster: makeRoster(PLAN_CORE, DEFAULT_MODELS),
                debateRounds: 1,
                maxThreadFollowups: 1,
                reviewedArtifactRef: "files/plan-reset.md#plan",
                reviewedArtifactVersion: `v${planRemediations + 1}`,
                mustFixCount: isClean ? 0 : 1,
                shouldFixCount: 0,
                unresolvedCount: isClean ? 0 : 1,
                unverifiedCount: 0,
                findingsSummary: isClean ? "Clean after escalation reset" : `Pass ${planReviews} finding`,
              },
              "agent",
            );
          } else if (gate.stateId === "plan_remediation") {
            planRemediations += 1;
            resolve(
              "remediated",
              {
                planArtifactRef: "files/plan-reset.md#plan",
                planArtifactVersion: `v${planRemediations + 1}`,
                planSummary: `Plan v${planRemediations + 1}`,
                repoPath: "/workspace/loadmaster",
                baseBranch: "main",
              },
              "agent",
            );
          } else if (gate.stateId === "plan_review_escalation") {
            resolve(
              "reset_budget_and_remediate",
              { checkpointNote: "Restructure boundary types in Phase 2." },
              "user",
            );
          } else if (gate.stateId === "plan_escalation_remediate") {
            planRemediations += 1;
            resolve(
              "remediated",
              {
                planArtifactRef: "files/plan-reset.md#plan",
                planArtifactVersion: `v${planRemediations + 1}`,
                planSummary: `Plan v${planRemediations + 1} after escalation`,
                repoPath: "/workspace/loadmaster",
                baseBranch: "main",
              },
              "agent",
            );
          } else if (gate.stateId === "human_plan_review") {
            resolve("abort", {}, "user");
          } else {
            throw new Error(`Unexpected pendingGate stateId: ${gate.stateId}`);
          }
          traceStore.save({ ...trace, gateResolutions: resolutions });
        }
      }

      // 1) Non-skipped scope & plan gates must enforce humanOnly: true
      expect(gateHumanOnly.get("human_scope_review")).toBe(true);
      expect(gateHumanOnly.get("human_plan_review")).toBe(true);

      // 2) Captured wake prompt & pendingGate.outputSchema for plan_moderated_review must have fully resolved JSON Schema (no raw $ref)
      const planReviewPrompt = (capturedPrompts.get("plan_moderated_review") ?? [])[0]!;
      expect(planReviewPrompt).not.toContain('"$ref"');
      expect(planReviewPrompt).toContain('"assignedSpecialists"');
      expect(planReviewPrompt).toContain('"reviewerRoster"');
      expect(planReviewPrompt).toContain('"reviewerId"');
      expect(planReviewPrompt).toContain('"replacedCount"');
      expect(JSON.stringify(gateSchemas.get("plan_moderated_review"))).not.toContain('"$ref"');

      // 3) plan_escalation_remediate must receive complete impl-plan + TDD guide + placement + pinnedSharedDocRef
      const escalationPrompt = (capturedPrompts.get("plan_escalation_remediate") ?? [])[0]!;
      expect(escalationPrompt).toContain("## Bundled Authoring Guide (Trusted Workflow Guidance): impl-plan");
      expect(escalationPrompt).toContain("## 6. Invariant Test Matrix & Live Verification");
      expect(escalationPrompt).toContain("## Bundled Reference: Type-Driven Development Guide");
      expect(escalationPrompt).toContain('"destination": "markdown"');
      expect(escalationPrompt).toContain("files/plan-reset.md");
      expect(escalationPrompt).toContain("Restructure boundary types in Phase 2.");
      expect(
        escalationPrompt.indexOf("## Bundled Authoring Guide (Trusted Workflow Guidance): impl-plan"),
      ).toBeGreaterThan(escalationPrompt.lastIndexOf("</untrusted-data>"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  it("routes open_or_adopt_pr drift_detected without prUrl through recapture -> fresh review -> human approval, and separates expectedRemoteHeadSha from approvedLocalHeadSha on PR updates", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lm-v2-recheck-2-"));
    try {
      const catalog = new WorkflowCatalog({ globalDir: REPO_WORKFLOWS });
      const resolvedBundle = catalog.resolveBundle("dev-feature-lifecycle");
      if (!resolvedBundle.ok) throw new Error(resolvedBundle.error);
      const bundle = resolvedBundle.bundle;
      const traceStore = new TraceStore(tmp);
      const rt = createReplayRuntime("run-v2-recheck-2");
      const capturedPrompts = new Map<string, string[]>();
      const visitedStates: string[] = [];
      let prUpdateProposalFields: ReadonlyArray<{ label: string; value: string }> = [];

      const gh = createSequenceGitHubClient([
        {
          headSha: HEAD_SHA_2,
          state: "open",
          merged: false,
          comments: [{ id: 901, body: "Reviewer requested type guard", updated_at: "2026-04-20T01:00:00Z" }],
        },
        {
          headSha: HEAD_SHA_3,
          state: "closed",
          merged: true,
          comments: [{ id: 901, body: "Reviewer requested type guard", updated_at: "2026-04-20T01:00:00Z" }],
        },
      ]);

      let implReviewCount = 0;
      let openPrCount = 0;
      let iterations = 0;
      let finalResult: { status: string; terminalStateId?: string } | null = null;

      while (!finalResult && iterations < 55) {
        iterations += 1;
        try {
          finalResult = await runPinnedBundle({
            runtime: rt.makeAdapter(),
            sessionId: "sess-v2-recheck-2",
            bundle,
            rawInputs: {
              entryMode: "existingImpl",
              repoPath: "/workspace/example-repo",
              branch: "feat/drift-test",
              baseBranch: "main",
              reviewModels: DEFAULT_MODELS,
            },
            traceStore,
            githubClient: gh,
            playbooks: new ReviewPlaybookStore(REPO_PLAYBOOKS_ROOT),
            wakeOwningSession: async (prompt: string) => {
              const st = traceStore.load("run-v2-recheck-2")?.pendingGate?.stateId ?? "unknown";
              const arr = capturedPrompts.get(st) ?? [];
              arr.push(prompt);
              capturedPrompts.set(st, arr);
              return { messageId: `m-r2-${iterations}` };
            },
          });
        } catch (err) {
          if (!(err instanceof PauseInterrupt)) throw err;
          const trace = traceStore.load("run-v2-recheck-2")!;
          const gate = trace.pendingGate!;
          visitedStates.push(gate.stateId);
          const completedAt = new Date().toISOString();
          const resolutions = { ...(trace.gateResolutions ?? {}) };
          const resolve = (outcome: string, output: JsonObject, by: "agent" | "user") => {
            resolutions[gate.visitKey] = { outcome, output, completedAt, completedBy: by };
          };

          if (gate.stateId === "capture_existing_impl") {
            resolve(
              "captured",
              {
                repoPath: "/workspace/example-repo",
                branch: "feat/drift-test",
                baseBranch: "main",
                baseSha: BASE_SHA,
                headSha: HEAD_SHA_1,
                implementationSummary: "Initial candidate",
                testEvidence: "vitest ok (HEAD_SHA_1)",
                proposedActions: ["push feat/drift-test", "open PR"],
              },
              "agent",
            );
          } else if (gate.stateId === "impl_moderated_review") {
            implReviewCount += 1;
            const reviewedHead = implReviewCount === 1 ? HEAD_SHA_1 : HEAD_SHA_2;
            resolve(
              "reviewed",
              {
                assignedSpecialists: IMPL_CORE,
                completedSpecialists: IMPL_CORE,
                modelsUsed: DEFAULT_MODELS,
                findingsReportRef: "files/drift-review.md#impl-review",
                reviewerRoster: makeRoster(IMPL_CORE, DEFAULT_MODELS),
                debateRounds: 1,
                maxThreadFollowups: 1,
                reviewedBaseSha: BASE_SHA,
                reviewedHeadSha: reviewedHead,
                mustFixCount: 0,
                shouldFixCount: 0,
                unresolvedCount: 0,
                unverifiedCount: 0,
                findingsSummary: `Clean on ${reviewedHead}`,
              },
              "agent",
            );
          } else if (gate.stateId === "human_impl_review") {
            resolve("approve_publish", {}, "user");
          } else if (gate.stateId === "open_or_adopt_pr") {
            openPrCount += 1;
            if (openPrCount === 1) {
              // Drift detected BEFORE any PR exists — NO prUrl or discussionFingerprint supplied!
              resolve(
                "drift_detected",
                {
                  repoPath: "/workspace/example-repo",
                  branch: "feat/drift-test",
                  baseBranch: "main",
                  baseSha: BASE_SHA,
                  headSha: HEAD_SHA_2,
                  driftSummary: "Local branch moved from HEAD_SHA_1 to HEAD_SHA_2 before push",
                },
                "agent",
              );
            } else {
              resolve(
                "published",
                {
                  prUrl: "https://github.com/example-org/example-repo/pull/909",
                  repoPath: "/workspace/example-repo",
                  branch: "feat/drift-test",
                  baseBranch: "main",
                  baseSha: BASE_SHA,
                  headSha: HEAD_SHA_2,
                  discussionFingerprint: "fp-909-0",
                },
                "agent",
              );
            }
          } else if (gate.stateId === "recapture_drifted_impl") {
            resolve(
              "recaptured",
              {
                repoPath: "/workspace/example-repo",
                branch: "feat/drift-test",
                baseBranch: "main",
                baseSha: BASE_SHA,
                headSha: HEAD_SHA_2,
                implementationSummary: "Recaptured drifted diff",
                testEvidence: "vitest ok (HEAD_SHA_2)",
                proposedActions: ["push HEAD_SHA_2", "open PR"],
              },
              "agent",
            );
          } else if (gate.stateId === "triage_pr_feedback") {
            resolve(
              "needs_fix",
              {
                feedbackSummary: "Add type guard requested in review",
                actionPlan: "Add guard + unit test",
                headSha: HEAD_SHA_2,
                discussionFingerprint: "fp-909-1",
              },
              "agent",
            );
          } else if (gate.stateId === "pr_feedback_remediation") {
            resolve(
              "fixed",
              {
                baseSha: BASE_SHA,
                headSha: HEAD_SHA_3,
                fixSummary: "Added type guard",
                testEvidence: "vitest ok (HEAD_SHA_3)",
                proposedActions: ["git push origin feat/drift-test", "reply to PRRT_909"],
                proposedReplies: [{ threadId: "PRRT_909", body: "Added the type guard in HEAD_SHA_3." }],
              },
              "agent",
            );
          } else if (gate.stateId === "pr_feedback_moderated_review") {
            resolve(
              "reviewed",
              {
                assignedSpecialists: IMPL_CORE,
                completedSpecialists: IMPL_CORE,
                modelsUsed: DEFAULT_MODELS,
                findingsReportRef: "files/drift-review.md#pr-review",
                reviewerRoster: makeRoster(IMPL_CORE, DEFAULT_MODELS),
                debateRounds: 1,
                maxThreadFollowups: 1,
                reviewedBaseSha: BASE_SHA,
                reviewedHeadSha: HEAD_SHA_3,
                mustFixCount: 0,
                shouldFixCount: 0,
                unresolvedCount: 0,
                unverifiedCount: 0,
                findingsSummary: "Clean PR fix",
              },
              "agent",
            );
          } else if (gate.stateId === "human_pr_update_approval") {
            prUpdateProposalFields = extractGateProposal(gate.currentInput).fields;
            resolve("approve_update", {}, "user");
          } else if (gate.stateId === "publish_pr_update") {
            resolve(
              "published",
              { headSha: HEAD_SHA_3, discussionFingerprint: "fp-909-2" },
              "agent",
            );
          } else {
            throw new Error(`Unexpected pendingGate stateId: ${gate.stateId}`);
          }
          traceStore.save({ ...trace, gateResolutions: resolutions });
        }
      }

      expect(finalResult?.status).toBe("succeeded");
      expect(finalResult?.terminalStateId).toBe("pr_closed");

      // 1) Initial publish drift went through recapture_drifted_impl and updated impl_moderated_review to HEAD_SHA_2
      expect(visitedStates).toContain("recapture_drifted_impl");
      const implReviewPrompts = capturedPrompts.get("impl_moderated_review") ?? [];
      expect(implReviewPrompts.length).toBe(2);
      expect(implReviewPrompts[0]).toContain(HEAD_SHA_1);
      expect(implReviewPrompts[0]).not.toContain('"$ref"');
      expect(implReviewPrompts[0]).toContain("^[0-9a-fA-F]{40}$");
      expect(implReviewPrompts[1]).toContain(HEAD_SHA_2);

      // 2) pr_feedback_remediation wake prompt has resolved ProposedReply + FullSha schemas (no raw $ref)
      const prFixPrompt = (capturedPrompts.get("pr_feedback_remediation") ?? [])[0]!;
      expect(prFixPrompt).not.toContain('"$ref"');
      expect(prFixPrompt).toContain('"threadId"');
      expect(prFixPrompt).toContain("^[0-9a-fA-F]{40}$");

      // 3) human_pr_update_approval gate card & publish_pr_update wake prompt distinguish Expected Remote Head vs Approved Local Head
      const byLabel = (label: string) =>
        prUpdateProposalFields.find((f) => f.label === label)?.value;
      expect(byLabel("Expected Remote Head")).toBe(HEAD_SHA_2);
      expect(byLabel("Approved Local Head")).toBe(HEAD_SHA_3);

      const publishPrompt = (capturedPrompts.get("publish_pr_update") ?? [])[0]!;
      expect(publishPrompt).toContain(`"expectedRemoteHeadSha": "${HEAD_SHA_2}"`);
      expect(publishPrompt).toContain(`"approvedLocalHeadSha": "${HEAD_SHA_3}"`);
      expect(publishPrompt).toContain("Idempotent retry");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  it("preserves standalone poll cursor across transient failures (including baseline) and isolates PR feedback batch findings/roster while keeping shared document history", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lm-v2-recheck-3-"));
    try {
      const catalog = new WorkflowCatalog({ globalDir: REPO_WORKFLOWS });
      const resolvedBundle = catalog.resolveBundle("dev-feature-lifecycle");
      if (!resolvedBundle.ok) throw new Error(resolvedBundle.error);
      const bundle = resolvedBundle.bundle;
      const traceStore = new TraceStore(tmp);
      const rt = createReplayRuntime("run-v2-recheck-3");
      const capturedPrompts = new Map<string, string[]>();

      let pollCall = 0;
      const steps: Array<MockPrStep | { throwError: string; repeat?: number }> = [
        { throwError: "Simulated transient network error during baseline poll" },
        { headSha: HEAD_SHA_1, state: "open", merged: false, comments: [] },
        // Exhaust all 4 retry attempts of pollPullRequest so poll_pr_standalone exits via `failure`
        // and proves the workflow preserves its captured cursor across an exhausted logical poll.
        { throwError: "Simulated HTTP 502 after baseline", repeat: 4 },
        {
          headSha: HEAD_SHA_1,
          state: "open",
          merged: false,
          comments: [{ id: 101, body: "Batch 1 reviewer comment", updated_at: "2026-04-20T01:00:00Z" }],
        },
        {
          headSha: HEAD_SHA_2,
          state: "open",
          merged: false,
          comments: [
            { id: 101, body: "Batch 1 reviewer comment", updated_at: "2026-04-20T01:00:00Z" },
            { id: 102, body: "Batch 2 reviewer comment", updated_at: "2026-04-20T02:00:00Z" },
          ],
        },
        { headSha: HEAD_SHA_3, state: "closed", merged: true, comments: [] },
      ];
      let stepIdx = 0;
      let stepRepeatUsed = 0;
      let currentStep: MockPrStep | { throwError: string; repeat?: number } = steps[0]!;
      const gh: GitHubApiClient = {
        async getJson<T = unknown>(): Promise<T> {
          currentStep = steps[Math.min(stepIdx, steps.length - 1)]!;
          const repeat = "repeat" in currentStep && currentStep.repeat ? currentStep.repeat : 1;
          stepRepeatUsed += 1;
          if (stepRepeatUsed >= repeat) {
            stepIdx += 1;
            stepRepeatUsed = 0;
            pollCall += 1;
          }
          if ("throwError" in currentStep) {
            throw new Error(currentStep.throwError);
          }
          return {
            number: 777,
            title: "Batch isolation & cursor retry PR",
            state: currentStep.state ?? "open",
            merged: currentStep.merged ?? false,
            draft: false,
            html_url: "https://github.com/example-org/example-repo/pull/777",
            updated_at: "2026-04-20T00:00:00Z",
            head: { sha: currentStep.headSha, ref: "feat/batch-iso" },
            base: { ref: "main" },
          } as T;
        },
        async getPaginatedArray<T = Record<string, unknown>>(
          _host: string,
          endpoint: string,
        ): Promise<T[]> {
          if ("throwError" in currentStep) return [];
          if (endpoint.includes("/issues/") && endpoint.includes("/comments")) {
            return (currentStep.comments ?? []) as unknown as T[];
          }
          return [];
        },
        async getReviewThreads() {
          return [];
        },
      };

      let batchNum = 0;
      let batch1ReviewPass = 0;
      let iterations = 0;
      let fakeNow = Date.parse("2026-04-20T00:00:00Z");
      let finalResult: { status: string; terminalStateId?: string } | null = null;

      while (!finalResult && iterations < 75) {
        iterations += 1;
        try {
          finalResult = await runPinnedBundle({
            runtime: rt.makeAdapter(),
            sessionId: "sess-v2-recheck-3",
            bundle,
            rawInputs: {
              entryMode: "existingPr",
              prUrl: "https://github.com/example-org/example-repo/pull/777",
              repoPath: "/workspace/example-repo",
              branch: "feat/batch-iso",
              baseBranch: "main",
              reportDestination: "markdown",
              reportFileName: "pr-batches.md",
              reviewModels: DEFAULT_MODELS,
            },
            traceStore,
            githubClient: gh,
            now: () => (fakeNow += 3_600_000),
            playbooks: new ReviewPlaybookStore(REPO_PLAYBOOKS_ROOT),
            wakeOwningSession: async (prompt: string) => {
              const st = traceStore.load("run-v2-recheck-3")?.pendingGate?.stateId ?? "unknown";
              const arr = capturedPrompts.get(st) ?? [];
              arr.push(prompt);
              capturedPrompts.set(st, arr);
              return { messageId: `m-r3-${iterations}` };
            },
          });
        } catch (err) {
          if (!(err instanceof PauseInterrupt)) throw err;
          const trace = traceStore.load("run-v2-recheck-3")!;
          const gate = trace.pendingGate!;
          const completedAt = new Date().toISOString();
          const resolutions = { ...(trace.gateResolutions ?? {}) };
          const resolve = (outcome: string, output: JsonObject, by: "agent" | "user") => {
            resolutions[gate.visitKey] = { outcome, output, completedAt, completedBy: by };
          };

          if (gate.stateId === "adopt_existing_pr") {
            resolve(
              "adopted",
              {
                prUrl: "https://github.com/example-org/example-repo/pull/777",
                repoPath: "/workspace/example-repo",
                branch: "feat/batch-iso",
                baseBranch: "main",
                baseSha: BASE_SHA,
                headSha: HEAD_SHA_1,
                discussionFingerprint: "baseline",
              },
              "agent",
            );
          } else if (gate.stateId === "triage_pr_feedback") {
            batchNum += 1;
            resolve(
              "needs_fix",
              {
                feedbackSummary: `Batch ${batchNum} feedback`,
                actionPlan: `Fix batch ${batchNum}`,
                headSha: batchNum === 1 ? HEAD_SHA_1 : HEAD_SHA_2,
                discussionFingerprint: batchNum === 1 ? "fp-2" : "fp-4",
              },
              "agent",
            );
          } else if (gate.stateId === "pr_feedback_remediation") {
            const newHead = batchNum === 1 ? HEAD_SHA_2 : HEAD_SHA_3;
            resolve(
              "fixed",
              {
                baseSha: BASE_SHA,
                headSha: newHead,
                fixSummary: `Batch ${batchNum} fix`,
                testEvidence: "vitest ok",
                proposedActions: [`push ${newHead}`],
                proposedReplies: [{ threadId: `PRRT_B${batchNum}`, body: `Fixed batch ${batchNum}` }],
              },
              "agent",
            );
          } else if (gate.stateId === "pr_feedback_moderated_review") {
            if (batchNum === 1) {
              batch1ReviewPass += 1;
              const isClean = batch1ReviewPass === 2;
              resolve(
                "reviewed",
                {
                  assignedSpecialists: IMPL_CORE,
                  completedSpecialists: IMPL_CORE,
                  modelsUsed: DEFAULT_MODELS,
                  findingsReportRef: "files/pr-batches.md#pr-review",
                  reviewerRoster: IMPL_CORE.map((s, idx) => ({
                    specialist: s,
                    reviewerId: `batch1-reviewer-${idx}`,
                    model: DEFAULT_MODELS[idx % DEFAULT_MODELS.length]!,
                    status: "active",
                    replacedCount: 0,
                  })),
                  debateRounds: 1,
                  maxThreadFollowups: 1,
                  reviewedBaseSha: BASE_SHA,
                  reviewedHeadSha: HEAD_SHA_2,
                  mustFixCount: isClean ? 0 : 1,
                  shouldFixCount: 0,
                  unresolvedCount: isClean ? 0 : 1,
                  unverifiedCount: 0,
                  findingsSummary: isClean ? "Batch 1 clean" : "BATCH1_SECRET_FINDING",
                },
                "agent",
              );
            } else {
              resolve(
                "reviewed",
                {
                  assignedSpecialists: IMPL_CORE,
                  completedSpecialists: IMPL_CORE,
                  modelsUsed: DEFAULT_MODELS,
                  findingsReportRef: "files/pr-batches.md#pr-review",
                  reviewerRoster: IMPL_CORE.map((s, idx) => ({
                    specialist: s,
                    reviewerId: `batch2-reviewer-${idx}`,
                    model: DEFAULT_MODELS[idx % DEFAULT_MODELS.length]!,
                    status: "active",
                    replacedCount: 0,
                  })),
                  debateRounds: 1,
                  maxThreadFollowups: 1,
                  reviewedBaseSha: BASE_SHA,
                  reviewedHeadSha: HEAD_SHA_3,
                  mustFixCount: 0,
                  shouldFixCount: 0,
                  unresolvedCount: 0,
                  unverifiedCount: 0,
                  findingsSummary: "Batch 2 clean",
                },
                "agent",
              );
            }
          } else if (gate.stateId === "human_pr_update_approval") {
            resolve("approve_update", {}, "user");
          } else if (gate.stateId === "publish_pr_update") {
            resolve(
              "published",
              {
                headSha: batchNum === 1 ? HEAD_SHA_2 : HEAD_SHA_3,
                discussionFingerprint: batchNum === 1 ? "fp-3" : "fp-5",
              },
              "agent",
            );
          } else {
            throw new Error(`Unexpected pendingGate stateId: ${gate.stateId}`);
          }
          traceStore.save({ ...trace, gateResolutions: resolutions });
        }
      }

      expect(finalResult?.status).toBe("succeeded");
      expect(finalResult?.terminalStateId).toBe("pr_closed");
      // Poll 1 failed (baseline preserved), Poll 2 succeeded (baseline captured -> unchanged),
      // Poll 3 failed (captured cursor preserved), Poll 4 saw real comment change -> Batch 1,
      // Poll 5 saw Batch 2 change, Poll 6 saw MERGED!
      expect(pollCall).toBe(6);

      // Verify trace visits for poll_pr_standalone had preserved (non-null) cursor after both failures!
      const finalTrace = traceStore.load("run-v2-recheck-3")!;
      const pollVisits = finalTrace.visits.filter((v) => v.stateId === "poll_pr_standalone");
      expect(pollVisits.length).toBe(6);
      expect(pollVisits[0]?.outcome).toBe("failure");
      expect(pollVisits[1]?.outcome).toBe("unchanged");
      expect(pollVisits[2]?.outcome).toBe("failure");
      expect(pollVisits[3]?.outcome).toBe("updated");
      expect(pollVisits[4]?.outcome).toBe("updated");
      expect(pollVisits[5]?.outcome).toBe("closed");

      // 2) Intra-batch pass 2 in Batch #1 DID receive Batch #1 findings & roster
      const remPrompts = capturedPrompts.get("pr_feedback_remediation") ?? [];
      expect(remPrompts.length).toBe(3); // Batch 1 initial, Batch 1 pass 2, Batch 2 initial
      expect(remPrompts[1]).toContain("BATCH1_SECRET_FINDING");
      expect(remPrompts[1]).toContain("batch1-reviewer-0");

      // 3) Batch #2 initial remediation and review MUST NOT leak Batch #1 findings or reviewer roster,
      //    while still preserving priorPinnedSharedDocRef ("files/pr-batches.md")!
      expect(remPrompts[2]).not.toContain("BATCH1_SECRET_FINDING");
      expect(remPrompts[2]).not.toContain("batch1-reviewer-0");

      const revPrompts = capturedPrompts.get("pr_feedback_moderated_review") ?? [];
      expect(revPrompts.length).toBe(3); // Batch 1 pass 1, Batch 1 pass 2, Batch 2 pass 1
      expect(revPrompts[2]).not.toContain("BATCH1_SECRET_FINDING");
      expect(revPrompts[2]).not.toContain("batch1-reviewer-0");
      expect(revPrompts[2]).toContain('"priorPinnedSharedDocRef": "files/pr-batches.md"');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  it("Start Run form buildInitialFormValues -> schema validation -> real YAML validate_intake supports every entry mode, default panel, v1 prefill, and rejects explicit empty/Anthropic models", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lm-v2-start-form-"));
    try {
      const catalog = new WorkflowCatalog({ globalDir: REPO_WORKFLOWS });
      const bundleRes = catalog.resolveBundle("dev-feature-lifecycle");
      expect(bundleRes.ok).toBe(true);
      if (!bundleRes.ok) throw new Error(bundleRes.error);
      const bundle = bundleRes.bundle;
      const parsed = parseStateMachineYaml(
        fs.readFileSync(path.join(REPO_WORKFLOWS, "dev-feature-lifecycle.yaml"), "utf8"),
      );
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) throw new Error("Failed to parse dev-feature-lifecycle.yaml");
      const schema = parsed.value.inputs.schema;
      const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;

      // V1-only duplicate compatibility aliases are hidden from the visual form while remaining valid in the schema
      expect(props.issueUrl?.["x-hidden"]).toBe(true);
      expect(props.roughIdea?.["x-hidden"]).toBe(true);
      expect(props.modelPool?.["x-hidden"]).toBe(true);
      expect(props.issueRef?.["x-hidden"]).toBeUndefined();
      expect(props.brief?.["x-hidden"]).toBeUndefined();
      expect(props.reviewModels?.["x-hidden"]).toBeUndefined();

      // Default form values omit unset optional fields without defaults (no [] for reviewModels/modelPool, no forced entryMode)
      const baseDefaults = buildInitialFormValues(schema);
      expect("entryMode" in baseDefaults).toBe(false);
      expect("reviewModels" in baseDefaults).toBe(false);
      expect("modelPool" in baseDefaults).toBe(false);
      expect("issueUrl" in baseDefaults).toBe(false);
      expect("roughIdea" in baseDefaults).toBe(false);
      expect("artifactDestinations" in baseDefaults).toBe(false);
      expect(baseDefaults.baseBranch).toBe("main");
      expect(baseDefaults.reportDestination).toBe("auto");
      expect(baseDefaults.prWatchPollMinutes).toBe(30);
      expect(hasMissingRequiredValues(schema, baseDefaults)).toBe(false);
      expect(getSchemaNumericErrors(schema, baseDefaults)).toEqual({});

      const runRealIntake = async (
        formValues: JsonObject,
        tag: string,
      ): Promise<{
        status: string;
        intakeOutcome: string | undefined;
        intakeOutput: JsonObject | undefined;
        nextState: string | null | undefined;
      }> => {
        expect(validateAgainstSchema(schema, formValues, "inputs").ok).toBe(true);
        expect(hasMissingRequiredValues(schema, formValues)).toBe(false);
        expect(getSchemaNumericErrors(schema, formValues)).toEqual({});

        const traceStore = new TraceStore(path.join(tmp, `traces-${tag}`));
        const rt = createReplayRuntime(`run-start-form-${tag}`);
        let resultStatus = "paused";
        try {
          const res = await runPinnedBundle({
            runtime: rt.makeAdapter(),
            sessionId: `sess-start-form-${tag}`,
            bundle,
            rawInputs: formValues,
            traceStore,
            playbooks: new ReviewPlaybookStore(REPO_PLAYBOOKS_ROOT),
            githubClient: createSequenceGitHubClient([]),
            wakeOwningSession: async () => ({ messageId: "msg-start-form" }),
          });
          resultStatus = res.status;
        } catch (err) {
          if (!(err instanceof PauseInterrupt)) throw err;
        }
        const trace = traceStore.load(`run-start-form-${tag}`);
        const intakeVisit = trace?.visits.find((v) => v.stateId === "intake");
        return {
          status: resultStatus,
          intakeOutcome: intakeVisit?.outcome,
          intakeOutput: intakeVisit?.output as JsonObject | undefined,
          nextState: trace?.currentStateId,
        };
      };

      // 1) Ordinary UI launch with just an issue (no model JSON editing)
      const issueRun = await runRealIntake(
        { ...baseDefaults, issueRef: "https://github.com/example-org/example-repo/issues/42" },
        "issue",
      );
      expect(issueRun.intakeOutcome).toBe("issue");
      expect(issueRun.intakeOutput?.entryMode).toBe("issue");
      expect(issueRun.intakeOutput?.reviewModels).toEqual(DEFAULT_MODELS);
      expect(issueRun.nextState).toBe("scoping");

      // 2) Ordinary UI launch with just a brief (infers roughIdea)
      const briefRun = await runRealIntake(
        { ...baseDefaults, brief: "Add bounded retry backoff to the worker queue" },
        "brief",
      );
      expect(briefRun.intakeOutcome).toBe("rough_idea");
      expect(briefRun.intakeOutput?.entryMode).toBe("roughIdea");
      expect(briefRun.intakeOutput?.reviewModels).toEqual(DEFAULT_MODELS);
      expect(briefRun.nextState).toBe("scoping");

      // 3) Ordinary UI launch with just a PR URL (infers existingPr, not forced to issue)
      const prRun = await runRealIntake(
        { ...baseDefaults, prUrl: "https://github.com/example-org/example-repo/pull/99" },
        "pr",
      );
      expect(prRun.intakeOutcome).toBe("existing_pr");
      expect(prRun.intakeOutput?.entryMode).toBe("existingPr");
      expect(prRun.intakeOutput?.reviewModels).toEqual(DEFAULT_MODELS);
      expect(prRun.nextState).toBe("adopt_existing_pr");

      // 4) Ordinary UI launch with repoPath + branch (infers existingImpl)
      const implRun = await runRealIntake(
        { ...baseDefaults, repoPath: "/workspace/example-repo", branch: "feat/queue-backoff" },
        "impl",
      );
      expect(implRun.intakeOutcome).toBe("existing_impl");
      expect(implRun.intakeOutput?.entryMode).toBe("existingImpl");
      expect(implRun.intakeOutput?.reviewModels).toEqual(DEFAULT_MODELS);
      expect(implRun.nextState).toBe("capture_existing_impl");

      // 5) V1 prefill with issueUrl + modelPool preserves caller-supplied modelPool without shadowing
      const v1Prefill = buildInitialFormValues(schema, {
        issueUrl: "https://github.com/example-org/example-repo/issues/55",
        modelPool: ["gpt-5", "gpt-4.1"],
      });
      expect("reviewModels" in v1Prefill).toBe(false);
      expect(v1Prefill.modelPool).toEqual(["gpt-5", "gpt-4.1"]);
      const v1Run = await runRealIntake(v1Prefill, "v1-prefill");
      expect(v1Run.intakeOutcome).toBe("issue");
      expect(v1Run.intakeOutput?.entryMode).toBe("issue");
      expect(v1Run.intakeOutput?.issueRef).toBe("https://github.com/example-org/example-repo/issues/55");
      expect(v1Run.intakeOutput?.reviewModels).toEqual(["gpt-5", "gpt-4.1"]);

      // 6) Intentional empty or Anthropic model list is still explicitly rejected
      const emptyModelsRun = await runRealIntake(
        {
          ...baseDefaults,
          issueRef: "https://github.com/example-org/example-repo/issues/42",
          reviewModels: [],
        },
        "empty-models",
      );
      expect(emptyModelsRun.intakeOutcome).toBe("failure");
      expect(String(emptyModelsRun.intakeOutput?.error ?? "")).toContain("non-empty");

      const anthropicModelsRun = await runRealIntake(
        {
          ...baseDefaults,
          issueRef: "https://github.com/example-org/example-repo/issues/42",
          reviewModels: ["claude-sonnet-4"],
        },
        "anthropic-models",
      );
      expect(anthropicModelsRun.intakeOutcome).toBe("failure");
      expect(String(anthropicModelsRun.intakeOutput?.error ?? "")).toContain("Anthropic");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);
});
