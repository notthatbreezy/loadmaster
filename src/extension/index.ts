import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type {
  JoinedSession,
  JoinSessionOptions,
  JsonValue as SdkJsonValue,
  WorkflowContext,
} from "@microsoft/copilot-sdk/extension";
import { loadHostSdk } from "./host-sdk.js";
import { initializeCatalog } from "../storage/migrate-legacy.js";
import { fetchPullRequestHead, GhCliApiClient } from "../actions/github-pr.js";
import { ActionPlugins } from "../actions/plugins.js";
import {
  buildCapabilityAudit,
  parseStateMachineYaml,
  updateWorkflowYamlMetadata,
} from "../definition/parser.js";
import {
  hasForbiddenProtoKey,
  isPlainObject,
  validateAgainstSchema,
} from "../definition/schema.js";
import {
  supportsStageInstructions,
  type JsonObject,
  type PinnedDefinitionBundle,
} from "../definition/types.js";
import { resolveAndValidateGateOutput, runPinnedBundle } from "../engine/interpreter.js";
import {
  composeReviewPanel,
  MAX_DEBATE_GLOBAL_ROUNDS,
  MAX_DEBATE_THREAD_FOLLOWUPS,
  MAX_PANEL_SIZE,
  MAX_REMEDIATION_PASSES,
  MAX_REVIEW_PASSES,
} from "../review/moderated-review.js";
import {
  AUTHORING_PLAYBOOK_IDS,
  IMPL_CORE_SPECIALISTS,
  isAuthoringPlaybookId,
  isPerspectiveOverlay,
  isSpecialistId,
  PERSPECTIVE_OVERLAYS,
  PLAN_CORE_SPECIALISTS,
  ReviewPlaybookStore,
} from "../review/playbooks.js";
import { WorkflowCatalog, type ProposedDraft } from "../storage/catalog.js";
import {
  parsePortfolioTargetList,
  summarizePortfolioState,
} from "../storage/portfolio-store.js";
import { resolveSessionTraceDir, TraceStore } from "../storage/trace-store.js";
import {
  assertGateCompletionAuthorized,
  canAutoResumePendingGate,
  resolveAssetDirs,
} from "./bridge-helpers.js";
import { LOADMASTER_AUTHORING_GUIDE } from "./guide-text.js";
import { FollowUpResumeController } from "./follow-up-resume.js";
import { assertNoInFlightRunMutation, executeReplaceRunHandoff } from "./replace-handoff.js";
import {
  HttpError,
  MAX_GATE_METADATA_BYTES,
  MAX_GATE_NOTE_CHARS,
  MAX_GATE_OUTPUT_BYTES,
  MAX_STAGE_INSTRUCTION_OVERRIDE_CHARS,
  reconcileRunSummaries,
  startLoadmasterServer,
  type CanvasTab,
  type LoadmasterHostBridge,
  type LoadmasterHttpServer,
} from "./server.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { createCanvas, defineWorkflow, joinSession } = await loadHostSdk();

interface ExtensionRuntime {
  readonly session: JoinedSession;
  readonly catalog: WorkflowCatalog;
  readonly traceStore: TraceStore;
  readonly playbooks: ReviewPlaybookStore;
  readonly plugins: ActionPlugins;
}

const activeDrafts = new Map<string, ProposedDraft>();
const activeResumeAdmissions = new Map<string, Promise<{ runId: string; status: string }>>();
const activeResumes = new Map<string, Promise<void>>();
const pendingResumeAdmissions = new Map<string, () => void>();
const enteredAttemptRuns = new Set<string>();
const inFlightRunMutations = new Set<string>();
let runtimeState: ExtensionRuntime | null = null;
let httpServer: LoadmasterHttpServer | null = null;
const githubClient = new GhCliApiClient();

function hasUnconsumedGateResolution(runId: string): boolean {
  if (!runtimeState) return false;
  const trace = runtimeState.traceStore.load(runId);
  return Boolean(
    trace &&
      !trace.superseded &&
      trace.domainStatus !== "cancelled" &&
      trace.domainStatus !== "succeeded" &&
      trace.domainStatus !== "failed" &&
      trace.domainStatus !== "blocked" &&
      trace.pendingGate &&
      trace.gateResolutions &&
      Object.hasOwn(trace.gateResolutions, trace.pendingGate.visitKey),
  );
}

const followUpResume = new FollowUpResumeController({
  isStillNeeded: (runId) => hasUnconsumedGateResolution(runId),
  isAttemptBusy: (runId) =>
    activeResumes.has(runId) ||
    activeResumeAdmissions.has(runId) ||
    inFlightRunMutations.has(runId),
  getSdkStatus: async (runId) => {
    if (!runtimeState) return null;
    const detail = await runtimeState.session.workflow.getRunDetail(runId);
    return { status: detail.status, canResume: detail.canResume };
  },
  resumeRun: (runId) => resumeWorkflowRunInternal(runId, { fromResolveGate: true }),
});

function requireRuntime(): ExtensionRuntime {
  if (!runtimeState) {
    throw new Error("Loadmaster extension runtime is not initialized yet.");
  }
  return runtimeState;
}

const uiState: {
  activeTab: CanvasTab;
  selectedRunId: string | null;
  selectedWorkflowName: string | null;
  activeDraft: ProposedDraft | null;
} = {
  activeTab: "run",
  selectedRunId: null,
  selectedWorkflowName: null,
  activeDraft: null,
};

function extractRunArgs(raw: Record<string, SdkJsonValue>): {
  bundle: PinnedDefinitionBundle;
  inputs: JsonObject;
  stageInstructionOverrides?: Record<string, string>;
} {
  const bundle = raw.bundle;
  const inputs = raw.inputs;
  if (!bundle || typeof bundle !== "object" || Array.isArray(bundle)) {
    throw new Error("Invalid loadmaster-run arguments: missing bundle object.");
  }
  const b = bundle as Record<string, unknown>;
  if (
    typeof b.rootName !== "string" ||
    b.rootName.length === 0 ||
    typeof b.bundleDigest !== "string" ||
    b.bundleDigest.length === 0 ||
    !b.root ||
    typeof b.root !== "object" ||
    Array.isArray(b.root) ||
    !b.submachines ||
    typeof b.submachines !== "object" ||
    Array.isArray(b.submachines)
  ) {
    throw new Error(
      "Invalid loadmaster-run arguments: bundle must include root, rootName, bundleDigest, and submachines.",
    );
  }
  if (!inputs || typeof inputs !== "object" || Array.isArray(inputs)) {
    throw new Error("Invalid loadmaster-run arguments: missing inputs object.");
  }
  let stageInstructionOverrides: Record<string, string> | undefined;
  if (
    raw.stageInstructionOverrides &&
    typeof raw.stageInstructionOverrides === "object" &&
    !Array.isArray(raw.stageInstructionOverrides)
  ) {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw.stageInstructionOverrides as Record<string, unknown>)) {
      if (typeof v === "string" && v.trim().length > 0) {
        out[k] = v;
      }
    }
    if (Object.keys(out).length > 0) {
      stageInstructionOverrides = out;
    }
  }
  return {
    bundle: bundle as unknown as PinnedDefinitionBundle,
    inputs: inputs as unknown as JsonObject,
    stageInstructionOverrides,
  };
}

function validateStageInstructionOverrides(
  bundle: PinnedDefinitionBundle,
  overrides?: Record<string, string>,
): Record<string, string> | undefined {
  if (!overrides) return undefined;
  if (!isPlainObject(overrides) || hasForbiddenProtoKey(overrides)) {
    throw new HttpError(400, "stageInstructionOverrides must be a plain object without reserved keys.");
  }
  const out: Record<string, string> = {};
  for (const [stateId, text] of Object.entries(overrides)) {
    if (!Object.hasOwn(bundle.root.states, stateId)) {
      throw new HttpError(
        400,
        `stageInstructionOverrides references unknown state "${stateId}" in workflow "${bundle.rootName}".`,
      );
    }
    const state = bundle.root.states[stateId]!;
    if (!supportsStageInstructions(state)) {
      throw new HttpError(
        400,
        `State "${stateId}" (${state.type}) does not support stage instruction overrides.`,
      );
    }
    if (typeof text !== "string") {
      throw new HttpError(400, `stageInstructionOverrides["${stateId}"] must be a string.`);
    }
    if (text.length > MAX_STAGE_INSTRUCTION_OVERRIDE_CHARS) {
      throw new HttpError(
        400,
        `stageInstructionOverrides["${stateId}"] exceeds maximum length of ${MAX_STAGE_INSTRUCTION_OVERRIDE_CHARS} characters.`,
      );
    }
    if (text.trim().length > 0) {
      out[stateId] = text;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function maybeScheduleFollowUpResume(runId: string, settledStatus?: string): void {
  if (!runtimeState) return;
  const hadPending = followUpResume.hasPending(runId);
  const hasResolvedPendingGate = hasUnconsumedGateResolution(runId);
  if ((settledStatus === "paused" || hadPending) && hasResolvedPendingGate) {
    followUpResume.schedule(runId);
  } else if (settledStatus && settledStatus !== "running" && !hasResolvedPendingGate) {
    followUpResume.clear(runId);
  }
}

const loadmasterRunWorkflow = defineWorkflow<Record<string, SdkJsonValue>, SdkJsonValue>({
  meta: {
    name: "loadmaster-run",
    description:
      "Executes a pinned Loadmaster YAML state machine bundle durably with visit-keyed SQLite journaling.",
    argsSchema: {
      type: "object",
      required: ["bundle", "inputs"],
      properties: {
        bundle: { type: "object", description: "Immutable PinnedDefinitionBundle snapshot." },
        inputs: { type: "object", description: "Validated workflow input arguments." },
        stageInstructionOverrides: {
          type: "object",
          description: "Optional per-stage instruction overrides for this run.",
        },
      },
    },
    phases: [
      { title: "Initializing state machine" },
      { title: "Running states" },
      { title: "Completed" },
    ],
  },
  async run(ctx: WorkflowContext<Record<string, SdkJsonValue>>) {
    const rt = requireRuntime();
    const preCheck = rt.traceStore.load(ctx.runId);
    if (preCheck && (preCheck.superseded === true || preCheck.domainStatus === "cancelled")) {
      const pendingSignal = pendingResumeAdmissions.get(ctx.runId);
      if (pendingSignal) {
        pendingResumeAdmissions.delete(ctx.runId);
        pendingSignal();
      }
      return { status: "cancelled", reason: "Run was cancelled or superseded." };
    }
    enteredAttemptRuns.add(ctx.runId);
    const signalAdmitted = pendingResumeAdmissions.get(ctx.runId);
    if (signalAdmitted) {
      pendingResumeAdmissions.delete(ctx.runId);
      signalAdmitted();
    } else if (activeResumes.has(ctx.runId)) {
      httpServer?.broadcast("run_resumed", { runId: ctx.runId, status: "running" });
    }
    const { bundle, inputs, stageInstructionOverrides } = extractRunArgs(ctx.args);
    try {
      const result = await runPinnedBundle({
        runtime: {
          runId: ctx.runId,
          signal: ctx.signal,
          step: (key, producer) => ctx.step(key, producer),
          pause: (key) => ctx.pause(key),
          phase: (title) => ctx.phase(title),
          log: (message) => ctx.log(message),
          agent: (prompt, options) =>
            ctx.agent(prompt, {
              ...(options?.label ? { label: options.label } : {}),
              ...(options?.model ? { model: options.model } : {}),
              ...(options?.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
              ...(options?.schema
                ? { schema: options.schema as Parameters<typeof ctx.agent>[1] extends { schema?: infer S } ? S : never }
                : {}),
              ...(options?.timeoutSeconds !== undefined
                ? { timeoutSeconds: options.timeoutSeconds }
                : {}),
            }),
          parallel: (thunks) => ctx.parallel(thunks),
        },
        sessionId: rt.session.sessionId,
        bundle,
        rawInputs: inputs,
        stageInstructionOverrides,
        traceStore: rt.traceStore,
        githubClient,
        playbooks: rt.playbooks,
        actions: rt.plugins.actions,
        wakeOwningSession: async (prompt: string, options) => {
          const deliveryMode = options?.deliveryMode ?? "immediate";
          const msgId = await rt.session.send({ prompt, mode: deliveryMode });
          return { messageId: typeof msgId === "string" && msgId.length > 0 ? msgId : null };
        },
      });
      return result as unknown as SdkJsonValue;
    } finally {
      if (followUpResume.hasPending(ctx.runId) || hasUnconsumedGateResolution(ctx.runId)) {
        followUpResume.schedule(ctx.runId);
      }
    }
  },
});

async function startPinnedBundleRun(
  bundle: PinnedDefinitionBundle,
  inputs: JsonObject,
  stageInstructionOverrides?: Record<string, string>,
): Promise<{ runId: string; status: string; bundleDigest: string }> {
  const rt = requireRuntime();
  rt.plugins.assertBundle(bundle);
  const validated = validateAgainstSchema(
    bundle.root.inputs.schema,
    inputs,
    "/inputs",
    bundle.root.schemas,
  );
  if (!validated.ok) {
    const msg = validated.diagnostics.map((d) => `${d.path}: ${d.message}`).join("; ");
    throw new Error(`Workflow "${bundle.rootName}" input validation failed: ${msg}`);
  }
  const validatedOverrides = validateStageInstructionOverrides(bundle, stageInstructionOverrides);
  const validatedInputs = (validated.value ?? {}) as JsonObject;
  const started = await rt.session.workflow.start(loadmasterRunWorkflow, {
    args: {
      bundle: bundle as unknown as SdkJsonValue,
      inputs: validatedInputs as unknown as SdkJsonValue,
      ...(validatedOverrides
        ? { stageInstructionOverrides: validatedOverrides as unknown as SdkJsonValue }
        : {}),
    },
  });
  uiState.selectedRunId = started.runId;
  uiState.selectedWorkflowName = bundle.rootName;
  uiState.activeTab = "run";
  httpServer?.broadcast("run_started", {
    runId: started.runId,
    workflowName: bundle.rootName,
    version: bundle.rootVersion,
    bundleDigest: bundle.bundleDigest,
  });
  return {
    runId: started.runId,
    status: started.status,
    bundleDigest: bundle.bundleDigest,
  };
}

function resumeWorkflowRunInternal(
  runId: string,
  opts: { fromResolveGate: boolean; alreadyLocked?: boolean },
): Promise<{ runId: string; status: string }> {
  if (!opts.alreadyLocked) {
    try {
      assertNoInFlightRunMutation(inFlightRunMutations, runId);
    } catch (err) {
      return Promise.reject(err);
    }
  }
  const existingAdmission = activeResumeAdmissions.get(runId);
  if (existingAdmission) {
    return existingAdmission;
  }
  if (activeResumes.has(runId)) {
    return Promise.resolve({
      runId,
      status: enteredAttemptRuns.has(runId) ? "running" : "resuming",
    });
  }

  if (!opts.alreadyLocked) {
    inFlightRunMutations.add(runId);
  }
  const admissionPromise = (async (): Promise<{ runId: string; status: string }> => {
    const rt = requireRuntime();
    const localTrace = rt.traceStore.load(runId);
    if (localTrace && (localTrace.superseded === true || localTrace.domainStatus === "cancelled")) {
      throw new Error(
        `Run "${runId}" was cancelled or superseded and cannot be resumed.`,
      );
    }

    if (
      !opts.fromResolveGate &&
      localTrace?.pendingGate &&
      !(
        localTrace.gateResolutions &&
        Object.hasOwn(localTrace.gateResolutions, localTrace.pendingGate.visitKey)
      )
    ) {
      const gate = localTrace.pendingGate;
      if (canAutoResumePendingGate(gate)) {
        const checked = resolveAndValidateGateOutput(localTrace.pinnedBundle, gate, {
          outcome: "resumed",
        });
        if (!checked.ok) {
          throw new HttpError(400, checked.error);
        }
        localTrace.gateResolutions = {
          ...(localTrace.gateResolutions ?? {}),
          [gate.visitKey]: {
            outcome: "resumed",
            output: checked.value,
            normalized: true,
            completedAt: new Date().toISOString(),
            completedBy: "user",
          },
        };
        rt.traceStore.save(localTrace);
      } else {
        throw new HttpError(
          409,
          `Run is waiting at "${gate.stateId}"; choose an outcome on the stage card or call loadmaster_complete_stage.`,
        );
      }
    }

    const detail = await rt.session.workflow.getRunDetail(runId);
    if (detail.status === "running") {
      return { runId, status: "running" };
    }
    if (!detail.canResume) {
      throw new Error(
        `Run "${runId}" is not resumable (status=${detail.status}, canResume=false).`,
      );
    }

    enteredAttemptRuns.delete(runId);
    let resolveAdmitted: (() => void) | null = null;
    const admissionSignal = new Promise<"admitted">((resolve) => {
      resolveAdmitted = () => resolve("admitted");
      pendingResumeAdmissions.set(runId, resolveAdmitted);
    });

    const rawResumePromise = rt.session.workflow.resume(runId);

    type RaceOutcome =
      | { kind: "settled"; status: string }
      | { kind: "rejected"; err: unknown }
      | { kind: "admitted" }
      | { kind: "pending" };

    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
    const raceResult: RaceOutcome = await Promise.race([
      rawResumePromise.then(
        (res): RaceOutcome => ({ kind: "settled", status: res.status }),
        (err): RaceOutcome => ({ kind: "rejected", err }),
      ),
      admissionSignal.then((): RaceOutcome => ({ kind: "admitted" })),
      new Promise<RaceOutcome>((resolve) => {
        fallbackTimer = setTimeout(() => resolve({ kind: "pending" }), 250);
      }),
    ]).finally(() => {
      if (fallbackTimer !== undefined) clearTimeout(fallbackTimer);
    });

    if (raceResult.kind === "rejected") {
      pendingResumeAdmissions.delete(runId);
      throw raceResult.err;
    }

    if (raceResult.kind === "settled") {
      pendingResumeAdmissions.delete(runId);
      uiState.selectedRunId = runId;
      uiState.activeTab = "run";
      httpServer?.broadcast("run_settled", { runId, status: raceResult.status });
      queueMicrotask(() => {
        maybeScheduleFollowUpResume(runId, raceResult.status);
      });
      return { runId, status: raceResult.status };
    }

    let settledStatus: string | undefined;
    const trackedPromise = rawResumePromise
      .then((res) => {
        settledStatus = res.status;
        httpServer?.broadcast("run_settled", { runId, status: res.status });
      })
      .catch(async (err) => {
        const message = err instanceof Error ? err.message : String(err);
        await rt.session
          .log(`Loadmaster resume failed for ${runId}: ${message}`, { level: "error" })
          .catch(() => {});
        // Only mark the trace failed if the resumed attempt actually entered execution.
        // Pre-execution rejections (e.g. delayed WorkflowResumeError) leave the paused/halted trace intact.
        if (enteredAttemptRuns.has(runId)) {
          const current = rt.traceStore.load(runId);
          if (current && current.domainStatus === "running") {
            current.domainStatus = "failed";
            current.sdkStatus = "error";
            current.error = message;
            current.activeWait = null;
            current.pendingGate = null;
            rt.traceStore.save(current);
          }
        }
        httpServer?.broadcast("run_resume_error", { runId, error: message });
      })
      .finally(() => {
        pendingResumeAdmissions.delete(runId);
        activeResumes.delete(runId);
        enteredAttemptRuns.delete(runId);
        maybeScheduleFollowUpResume(runId, settledStatus);
      });

    activeResumes.set(runId, trackedPromise);
    uiState.selectedRunId = runId;
    uiState.activeTab = "run";
    const admittedStatus = raceResult.kind === "admitted" ? "running" : "resuming";
    httpServer?.broadcast("run_resumed", { runId, status: admittedStatus });
    return { runId, status: admittedStatus };
  })().finally(() => {
    activeResumeAdmissions.delete(runId);
    if (!opts.alreadyLocked) {
      inFlightRunMutations.delete(runId);
    }
  });

  activeResumeAdmissions.set(runId, admissionPromise);
  return admissionPromise;
}

const bridge: LoadmasterHostBridge = {
  get sessionId() {
    return runtimeState?.session.sessionId ?? "unknown";
  },
  get workspacePath() {
    return runtimeState?.session.workspacePath;
  },
  get catalog() {
    return requireRuntime().catalog;
  },
  get traceStore() {
    return requireRuntime().traceStore;
  },
  getUiState() {
    return { ...uiState };
  },
  setUiState(patch) {
    Object.assign(uiState, patch);
    httpServer?.broadcast("ui_state", uiState);
  },
  async startWorkflowRun({
    workflowName,
    inputs,
    expectedDigest,
    replaceRunId,
    stageInstructionOverrides,
  }) {
    const rt = requireRuntime();
    const resolved = rt.catalog.resolveBundle(workflowName);
    if (!resolved.ok) {
      throw new Error(resolved.error);
    }
    if (expectedDigest !== undefined && resolved.bundle.bundleDigest !== expectedDigest) {
      throw new Error(
        `Workflow "${workflowName}" (or an imported submachine) changed since Start Run was opened; please reopen to review the latest version.`,
      );
    }
    // Validate inputs & stage overrides BEFORE cancelling replaceRunId so an invalid edit never kills the active run
    const validated = validateAgainstSchema(
      resolved.bundle.root.inputs.schema,
      inputs,
      "/inputs",
      resolved.bundle.root.schemas,
    );
    if (!validated.ok) {
      const msg = validated.diagnostics.map((d) => `${d.path}: ${d.message}`).join("; ");
      throw new Error(`Workflow "${resolved.bundle.rootName}" input validation failed: ${msg}`);
    }
    const validatedOverrides = validateStageInstructionOverrides(
      resolved.bundle,
      stageInstructionOverrides,
    );
    const validatedInputs = (validated.value ?? {}) as JsonObject;

    // Validate canonical PR URLs, duplicate targets, and owner routing before spawning a portfolio run.
    const usesPortfolioPoll = Object.values(resolved.bundle.root.states).some(
      (s) => s.type === "action" && s.action === "github.pull_request.portfolio_poll",
    );
    if (usesPortfolioPoll) {
      const defaultPm =
        typeof validatedInputs.defaultPollMinutes === "number"
          ? validatedInputs.defaultPollMinutes
          : 5;
      const rawTargets = Array.isArray(validatedInputs.targets) ? validatedInputs.targets : [];
      const targetCheck = parsePortfolioTargetList(rawTargets, defaultPm);
      if (!targetCheck.ok) {
        throw new Error(
          `Workflow "${resolved.bundle.rootName}" target validation failed: ${targetCheck.error}`,
        );
      }
    }

    if (replaceRunId) {
      return executeReplaceRunHandoff({
        replaceRunId,
        workflowName: resolved.bundle.rootName,
        inputs: validatedInputs,
        targetInputSchema: resolved.bundle.root.inputs.schema,
        traceStore: rt.traceStore,
        sdk: {
          getRunDetail: (id) => rt.session.workflow.getRunDetail(id),
          cancel:
            typeof rt.session.workflow.cancel === "function"
              ? (id) => rt.session.workflow.cancel!(id)
              : undefined,
        },
        inFlightReplacements: inFlightRunMutations,
        isResumePending: (id) => pendingResumeAdmissions.has(id) || activeResumeAdmissions.has(id),
        isLocallyActive: (id) => activeResumes.has(id) || enteredAttemptRuns.has(id),
        onCancelled: (id) => {
          httpServer?.broadcast("run_cancelled", { runId: id });
        },
        startNewRun: (effectiveInputs) =>
          startPinnedBundleRun(resolved.bundle, effectiveInputs, validatedOverrides),
      });
    }

    return startPinnedBundleRun(resolved.bundle, validatedInputs, validatedOverrides);
  },
  resumeWorkflowRun(runId) {
    return resumeWorkflowRunInternal(runId, { fromResolveGate: false });
  },
  async resolveRunGate({
    runId,
    visitKey,
    stageToken,
    stateId,
    outcome,
    note,
    output,
    metadata,
    completedBy,
  }) {
    assertNoInFlightRunMutation(inFlightRunMutations, runId);
    inFlightRunMutations.add(runId);
    try {
      const rt = requireRuntime();
      const trace = rt.traceStore.load(runId);
      if (!trace) {
        throw new HttpError(404, `Run "${runId}" was not found in this session.`);
      }
      if (trace.superseded === true || trace.domainStatus === "cancelled") {
        throw new HttpError(
          409,
          `Run "${runId.slice(0, 8)}" was cancelled or superseded and cannot resolve a gate.`,
        );
      }
      const gate = trace.pendingGate;
      if (!gate) {
        throw new HttpError(409, `Run "${runId.slice(0, 8)}" is not currently waiting at a gate.`);
      }
      assertGateCompletionAuthorized(gate, completedBy);

      const trimmedVisitKey = typeof visitKey === "string" ? visitKey.trim() : "";
      const trimmedStageToken = typeof stageToken === "string" ? stageToken.trim() : "";
      if (completedBy === "agent") {
        if (!trimmedStageToken || trimmedStageToken !== gate.stageToken) {
          throw new HttpError(
            409,
            `Missing or mismatched stageToken for "${gate.stateId}"; verify you are completing the active stage.`,
          );
        }
      } else if (!trimmedVisitKey && !trimmedStageToken) {
        throw new HttpError(400, "Gate resolution requires a non-empty visitKey or stageToken.");
      }
      if (trimmedVisitKey && trimmedVisitKey !== gate.visitKey) {
        throw new HttpError(
          409,
          `Stale gate visitKey "${trimmedVisitKey}"; run is currently waiting on "${gate.visitKey}".`,
        );
      }
      if (trimmedStageToken && trimmedStageToken !== gate.stageToken) {
        throw new HttpError(
          409,
          `Stage token mismatch for "${gate.stateId}"; verify you are completing the active stage.`,
        );
      }
      if (stateId && stateId !== gate.stateId) {
        throw new HttpError(
          409,
          `Run is waiting at state "${gate.stateId}", not "${stateId}".`,
        );
      }

      if (note !== undefined && typeof note !== "string") {
        throw new HttpError(400, "note must be a string when provided.");
      }
      if (typeof note === "string" && note.length > MAX_GATE_NOTE_CHARS) {
        throw new HttpError(400, `note exceeds maximum length of ${MAX_GATE_NOTE_CHARS} characters.`);
      }
      if (output !== undefined) {
        if (!isPlainObject(output) || hasForbiddenProtoKey(output)) {
          throw new HttpError(400, "output must be a plain JSON object without reserved keys.");
        }
        if (Buffer.byteLength(JSON.stringify(output), "utf8") > MAX_GATE_OUTPUT_BYTES) {
          throw new HttpError(400, `output exceeds maximum serialized size of ${MAX_GATE_OUTPUT_BYTES} bytes.`);
        }
      }
      if (metadata !== undefined) {
        if (!isPlainObject(metadata) || hasForbiddenProtoKey(metadata)) {
          throw new HttpError(400, "metadata must be a plain JSON object without reserved keys.");
        }
        if (Buffer.byteLength(JSON.stringify(metadata), "utf8") > MAX_GATE_METADATA_BYTES) {
          throw new HttpError(400, `metadata exceeds maximum serialized size of ${MAX_GATE_METADATA_BYTES} bytes.`);
        }
      }

      let resolvedOutcome = outcome?.trim() ?? "";
      if (!resolvedOutcome) {
        if (gate.allowedOutcomes.length === 1) {
          resolvedOutcome = gate.allowedOutcomes[0]!;
        } else {
          throw new HttpError(
            400,
            `Outcome is required for "${gate.stateId}". Choose one of: ${gate.allowedOutcomes.join(", ")}.`,
          );
        }
      }
      if (!gate.allowedOutcomes.includes(resolvedOutcome)) {
        throw new HttpError(
          400,
          `Invalid outcome "${resolvedOutcome}" for "${gate.stateId}". Allowed outcomes: ${gate.allowedOutcomes.join(", ")}.`,
        );
      }

      const trimmedNote = note && note.trim().length > 0 ? note.trim() : undefined;
      const checked = resolveAndValidateGateOutput(trace.pinnedBundle, gate, {
        outcome: resolvedOutcome,
        output,
        note: trimmedNote,
      });
      if (!checked.ok) {
        throw new HttpError(400, checked.error);
      }

      // Commit-once per visitKey: idempotent only on deep-equal payload; conflicting retry returns 409.
      const existing =
        trace.gateResolutions && Object.hasOwn(trace.gateResolutions, gate.visitKey)
          ? trace.gateResolutions[gate.visitKey]
          : undefined;
      if (existing) {
        const samePayload = isDeepStrictEqual(
          {
            outcome: existing.outcome,
            output: existing.output,
            note: existing.note,
            metadata: existing.metadata,
          },
          {
            outcome: resolvedOutcome,
            output: checked.value,
            note: trimmedNote,
            metadata,
          },
        );
        if (!samePayload) {
          throw new HttpError(
            409,
            `Gate "${gate.stateId}" (${gate.visitKey}) was already resolved with a different payload.`,
          );
        }
      } else {
        const completedAt = new Date().toISOString();
        trace.gateResolutions = {
          ...(trace.gateResolutions ?? {}),
          [gate.visitKey]: {
            outcome: resolvedOutcome,
            output: checked.value,
            normalized: true,
            ...(trimmedNote ? { note: trimmedNote } : {}),
            ...(metadata ? { metadata } : {}),
            completedAt,
            completedBy: completedBy ?? "user",
          },
        };
        rt.traceStore.save(trace);
        httpServer?.broadcast("trace_updated", { runId, stateId: gate.stateId });
      }

      // If the attempt is still running/settling into pause, record and schedule a bounded
      // follow-up resume so completions arriving during pause settlement never strand the run.
      const sdkDetail = await rt.session.workflow.getRunDetail(runId).catch(() => null);
      if (activeResumes.has(runId) || sdkDetail?.status === "running") {
        followUpResume.schedule(runId);
        return {
          runId,
          visitKey: gate.visitKey,
          outcome: resolvedOutcome,
          status: "running",
        };
      }

      const resumed = await resumeWorkflowRunInternal(runId, {
        fromResolveGate: true,
        alreadyLocked: true,
      });
      return {
        runId,
        visitKey: gate.visitKey,
        outcome: resolvedOutcome,
        status: resumed.status,
      };
    } finally {
      inFlightRunMutations.delete(runId);
    }
  },
  updateStageInstructions({ runId, stateId, instructions }) {
    const rt = requireRuntime();
    const trace = rt.traceStore.load(runId);
    if (!trace) {
      throw new HttpError(404, `Run "${runId}" was not found in this session.`);
    }
    if (
      trace.domainStatus !== "running" &&
      trace.domainStatus !== "paused" &&
      trace.domainStatus !== "halted"
    ) {
      throw new HttpError(
        409,
        `Cannot update stage instructions on terminal run "${runId.slice(0, 8)}" (status=${trace.domainStatus}).`,
      );
    }
    if (!Object.hasOwn(trace.pinnedBundle.root.states, stateId)) {
      throw new HttpError(
        400,
        `Unknown state "${stateId}" in workflow "${trace.workflowName}".`,
      );
    }
    const targetState = trace.pinnedBundle.root.states[stateId]!;
    if (!supportsStageInstructions(targetState)) {
      throw new HttpError(
        400,
        `State "${stateId}" (${targetState.type}) does not support stage instruction overrides.`,
      );
    }
    if (instructions !== null && instructions.length > MAX_STAGE_INSTRUCTION_OVERRIDE_CHARS) {
      throw new HttpError(
        400,
        `instructions exceeds maximum length of ${MAX_STAGE_INSTRUCTION_OVERRIDE_CHARS} characters.`,
      );
    }
    const nextOverrides: Record<string, string> = { ...(trace.stageInstructionOverrides ?? {}) };
    if (instructions === null || instructions.trim().length === 0) {
      delete nextOverrides[stateId];
    } else {
      nextOverrides[stateId] = instructions;
    }
    trace.stageInstructionOverrides =
      Object.keys(nextOverrides).length > 0 ? nextOverrides : undefined;
    rt.traceStore.save(trace);
    httpServer?.broadcast("trace_updated", { runId, stateId });
    return {
      runId,
      stateId,
      stageInstructionOverrides: nextOverrides,
    };
  },
  async pauseWorkflowRun(runId) {
    const rt = requireRuntime();
    if (typeof rt.session.workflow.pause !== "function") {
      throw new Error("Pause is not supported by this Copilot SDK host.");
    }
    await rt.session.workflow.pause(runId);
    const trace = rt.traceStore.load(runId);
    if (trace) {
      trace.domainStatus = "paused";
      trace.sdkStatus = "paused";
      trace.activeWait = null;
      rt.traceStore.save(trace);
    }
    httpServer?.broadcast("run_paused", { runId });
    return { runId, paused: true };
  },
  async cancelWorkflowRun(runId) {
    const rt = requireRuntime();
    followUpResume.clear(runId);
    rt.traceStore.markScheduleStopped(runId, "Stopped by operator.");
    if (typeof rt.session.workflow.cancel === "function") {
      await rt.session.workflow.cancel(runId);
      const trace = rt.traceStore.load(runId);
      if (trace) {
        trace.domainStatus = "cancelled";
        trace.sdkStatus = "cancelled";
        trace.activeWait = null;
        trace.pendingGate = null;
        rt.traceStore.save(trace);
      }
      httpServer?.broadcast("run_cancelled", { runId });
      return { runId, cancelled: true };
    }
    httpServer?.broadcast("schedule_stopped", { runId, reason: "Stopped by operator." });
    return { runId, cancelled: false };
  },
  async getPullRequestHead(prUrl) {
    return fetchPullRequestHead(prUrl, githubClient);
  },
  stopRunSchedule(runId, reason) {
    const rt = requireRuntime();
    const updated = rt.traceStore.markScheduleStopped(runId, reason);
    httpServer?.broadcast("schedule_stopped", { runId, reason });
    return { runId, stopped: Boolean(updated) };
  },
  async listSdkRuns() {
    if (!runtimeState) return [];
    return runtimeState.session.workflow.listRuns();
  },
  async getSdkRunDetail(runId) {
    if (!runtimeState) return null;
    return runtimeState.session.workflow.getRunDetail(runId);
  },
  proposeDraft({ yamlText, prefillInputs }) {
    const rt = requireRuntime();
    const built = rt.catalog.buildDraft(yamlText, prefillInputs);
    if (!built.ok) {
      const msg = built.diagnostics.map((d) => `${d.path}: ${d.message}`).join("; ");
      throw new Error(`Draft validation failed: ${msg}`);
    }
    const { draft } = built;
    activeDrafts.set(draft.draftId, draft);
    uiState.activeDraft = draft;
    uiState.activeTab = "review";
    httpServer?.broadcast("draft_proposed", { draft });
    return draft;
  },
  async approveDraft({ draftId, expectedDigest, launch, inputs, stageInstructionOverrides }) {
    const rt = requireRuntime();
    const draft =
      activeDrafts.get(draftId) ??
      (uiState.activeDraft?.draftId === draftId ? uiState.activeDraft : undefined);
    if (!draft) {
      throw new Error(`Draft "${draftId}" not found.`);
    }

    // Re-resolve transitive submachines against the live catalog before saving or starting
    const freshBundleRes = rt.catalog.resolveBundleFromYaml(draft.yaml);
    if (!freshBundleRes.ok) {
      throw new Error(
        `Draft "${draftId}" can no longer resolve its imported submachines: ${freshBundleRes.error}`,
      );
    }
    const freshBundle = freshBundleRes.bundle;
    if (draft.bundleDigest !== freshBundle.bundleDigest) {
      throw new Error(
        `Draft "${draftId}" imported submachines changed since draft review; please re-propose and re-review before approving.`,
      );
    }
    if (expectedDigest !== undefined && freshBundle.bundleDigest !== expectedDigest) {
      throw new Error(
        `Draft "${draftId}" was modified since review opened; please review the updated draft.`,
      );
    }

    const launchInputs =
      inputs ?? draft.prefilledInputs ?? {};
    const validatedOverrides = validateStageInstructionOverrides(
      draft.bundle,
      stageInstructionOverrides,
    );
    if (launch) {
      const validated = validateAgainstSchema(
        draft.bundle.root.inputs.schema,
        launchInputs,
        "/inputs",
        draft.bundle.root.schemas,
      );
      if (!validated.ok) {
        const msg = validated.diagnostics.map((d) => `${d.path}: ${d.message}`).join("; ");
        throw new Error(
          `Workflow "${draft.bundle.rootName}" input validation failed: ${msg}`,
        );
      }
    }

    const saveRes = rt.catalog.saveDefinition(draft.yaml);
    if (!saveRes.ok) {
      throw new Error(saveRes.message);
    }
    const { saved } = saveRes;
    activeDrafts.delete(draftId);
    uiState.activeDraft = null;
    uiState.selectedWorkflowName = saved.name;
    httpServer?.broadcast("catalog_updated", {
      name: saved.name,
      version: saved.version,
      digest: saved.digest,
    });

    if (launch) {
      const launched = await startPinnedBundleRun(draft.bundle, launchInputs, validatedOverrides);
      return {
        saved: {
          name: saved.name,
          version: saved.version,
          digest: saved.digest,
        },
        launched,
      };
    }

    return {
      saved: {
        name: saved.name,
        version: saved.version,
        digest: saved.digest,
      },
    };
  },
  updateCatalogMetadata({ name, title, description }) {
    const rt = requireRuntime();
    const res = rt.catalog.updateMetadata(name, { title, description });
    if (!res.ok) {
      throw new Error(res.message);
    }
    const { saved } = res;
    httpServer?.broadcast("catalog_updated", {
      name: saved.name,
      version: saved.version,
      digest: saved.digest,
    });
    return saved;
  },
  updateDraftMetadata({ draftId, title, description, version }) {
    const rt = requireRuntime();
    const existing =
      activeDrafts.get(draftId) ??
      (uiState.activeDraft?.draftId === draftId ? uiState.activeDraft : undefined);
    if (!existing) {
      throw new Error(`Draft "${draftId}" not found.`);
    }
    const updatedYaml = updateWorkflowYamlMetadata(existing.yaml, {
      title,
      description,
      version,
    });
    const built = rt.catalog.buildDraft(updatedYaml, existing.prefilledInputs);
    if (!built.ok) {
      const msg = built.diagnostics.map((d) => `${d.path}: ${d.message}`).join("; ");
      throw new Error(`Draft validation failed: ${msg}`);
    }
    const updatedDraft: ProposedDraft = {
      ...built.draft,
      draftId: existing.draftId,
    };
    activeDrafts.set(updatedDraft.draftId, updatedDraft);
    if (uiState.activeDraft?.draftId === updatedDraft.draftId) {
      uiState.activeDraft = updatedDraft;
    }
    httpServer?.broadcast("draft_proposed", { draft: updatedDraft });
    return updatedDraft;
  },
  discardDraft(draftId: string) {
    const existed =
      activeDrafts.delete(draftId) || uiState.activeDraft?.draftId === draftId;
    if (uiState.activeDraft?.draftId === draftId) {
      uiState.activeDraft = null;
    }
    if (existed) {
      httpServer?.broadcast("draft_discarded", { draftId });
    }
    return { draftId, discarded: existed };
  },
};

async function ensureServer(): Promise<LoadmasterHttpServer> {
  if (!httpServer) {
    const { canvasDistDir } = resolveAssetDirs(__dirname);
    httpServer = await startLoadmasterServer(bridge, canvasDistDir);
  }
  return httpServer;
}

const loadmasterCanvas = createCanvas({
  id: "loadmaster",
  displayName: "Loadmaster Workflows",
  description:
    "Visual state-machine review, schema-driven launch, live execution monitor, and session run history.",
  inputSchema: {
    type: "object",
    properties: {
      tab: { type: "string", enum: ["run", "review", "history"] },
      runId: { type: "string" },
      workflowName: { type: "string" },
    },
  },
  async open(ctx) {
    const srv = await ensureServer();
    const input = (ctx.input ?? {}) as Record<string, unknown>;
    if (input.tab === "run" || input.tab === "review" || input.tab === "history") {
      uiState.activeTab = input.tab;
    }
    if (typeof input.runId === "string") {
      uiState.selectedRunId = input.runId;
    }
    if (typeof input.workflowName === "string") {
      uiState.selectedWorkflowName = input.workflowName;
    }
    return {
      url: srv.authUrl,
      title: "Loadmaster",
    };
  },
  actions: [
    {
      name: "inspect_state",
      description: "Returns a summary of catalog workflows, active draft, and session runs.",
      async handler() {
        const rt = requireRuntime();
        const sdkRuns = await bridge.listSdkRuns().catch(() => []);
        return {
          sessionId: bridge.sessionId,
          catalog: rt.catalog.list().entries,
          activeDraftId: uiState.activeDraft?.draftId ?? null,
          traceRuns: rt.traceStore.listSummaries(),
          sdkRunCount: sdkRuns.length,
        };
      },
    },
    {
      name: "open_draft",
      description: "Stages a YAML draft into the Draft Review tab and focuses it.",
      inputSchema: {
        type: "object",
        required: ["yamlText"],
        properties: {
          yamlText: { type: "string" },
          prefillInputs: { type: "object" },
        },
      },
      handler(ctx) {
        const obj = (ctx.input ?? {}) as Record<string, unknown>;
        const draft = bridge.proposeDraft({
          yamlText: String(obj.yamlText ?? ""),
          prefillInputs:
            obj.prefillInputs && typeof obj.prefillInputs === "object" && !Array.isArray(obj.prefillInputs)
              ? (obj.prefillInputs as JsonObject)
              : undefined,
        });
        return { draftId: draft.draftId, name: draft.name, audit: draft.audit };
      },
    },
    {
      name: "open_run",
      description: "Focuses a specific run in the Loadmaster canvas.",
      inputSchema: {
        type: "object",
        required: ["runId"],
        properties: {
          runId: { type: "string" },
        },
      },
      handler(ctx) {
        const runId = String(((ctx.input ?? {}) as Record<string, unknown>).runId ?? "");
        bridge.setUiState({ activeTab: "run", selectedRunId: runId });
        return { focused: runId };
      },
    },
    {
      name: "open_history",
      description: "Switches the Loadmaster canvas to the Session Execution History tab.",
      handler() {
        const rt = requireRuntime();
        bridge.setUiState({ activeTab: "history" });
        return { activeTab: "history", runCount: rt.traceStore.listSummaries().length };
      },
    },
  ],
});

type ExtensionTools = NonNullable<NonNullable<JoinSessionOptions["tools"]>["definitions"]>;

const tools: ExtensionTools = [
  {
    name: "loadmaster_guide",
    description:
      "Returns the Loadmaster v1 authoring guide, built-in and trusted executable actions, schemas, pinned identities and plugin diagnostics.",
    parameters: { type: "object", properties: {} },
    handler() {
      const rt = requireRuntime();
      return {
        guide: LOADMASTER_AUTHORING_GUIDE,
        executableActions: [...rt.plugins.identities].map(([name, identity]) => {
          const action = rt.plugins.actions.get(name);
          return { name, ...identity, description: action?.description,
            inputSchema: action?.inputSchema, outputSchema: action?.outputSchema, outcomes: action?.outcomes };
        }),
        pluginDiagnostics: rt.plugins.diagnostics,
        catalogWorkflows: rt.catalog.list().entries.map((w) => ({
          name: w.name,
          version: w.version,
          digest: w.digest,
          description: w.description,
        })),
      };
    },
  },
  {
    name: "loadmaster_validate",
    description:
      "Validates a Loadmaster YAML state machine and returns path-accurate diagnostics and capability audit.",
    parameters: {
      type: "object",
      required: ["yaml"],
      properties: {
        yaml: { type: "string", description: "Complete Loadmaster YAML workflow definition." },
      },
    },
    handler(rawArgs: unknown) {
      const rt = requireRuntime();
      const args = (rawArgs ?? {}) as { yaml?: unknown };
      if (typeof args.yaml !== "string") {
        return { ok: false, diagnostics: [{ path: "/yaml", message: "yaml must be a string." }] };
      }
      const parsed = parseStateMachineYaml(args.yaml, rt.plugins.parseOptions());
      if (!parsed.ok) {
        return { ok: false, diagnostics: parsed.diagnostics };
      }
      const resolved = rt.catalog.resolveBundleFromYaml(args.yaml);
      if (!resolved.ok) return { ok: false, diagnostics: [{ path: "/imports", message: resolved.error }] };
      const existing = rt.catalog.get(parsed.value.metadata.name);
      return {
        ok: true,
        name: parsed.value.metadata.name,
        version: parsed.value.metadata.version,
        existingDigest: existing?.digest ?? null,
        audit: buildCapabilityAudit(parsed.value, resolved.bundle.submachines, resolved.bundle.actionIdentities),
        diagnostics: parsed.diagnostics,
      };
    },
  },
  {
    name: "loadmaster_propose",
    description:
      "Validates and stages a YAML workflow draft in the Loadmaster canvas for human review (Approve & Save, or Approve & Start… followed by Approve & Start).",
    parameters: {
      type: "object",
      required: ["yaml"],
      properties: {
        yaml: { type: "string", description: "Complete Loadmaster YAML workflow definition." },
        prefillInputs: { type: "object", description: "Optional pre-filled inputs for the human launch form." },
      },
    },
    handler(rawArgs: unknown) {
      const args = (rawArgs ?? {}) as { yaml?: unknown; prefillInputs?: unknown };
      const draft = bridge.proposeDraft({
        yamlText: typeof args.yaml === "string" ? args.yaml : "",
        prefillInputs:
          args.prefillInputs && typeof args.prefillInputs === "object" && !Array.isArray(args.prefillInputs)
            ? (args.prefillInputs as JsonObject)
            : undefined,
      });
      return {
        draftId: draft.draftId,
        name: draft.name,
        version: draft.version,
        bundleDigest: draft.bundleDigest,
        audit: draft.audit,
        diff: draft.diff,
        nextStep: "Open the 'loadmaster' canvas for review. Choose Approve & Save to save only, or Approve & Start… to review inputs and confirm with Approve & Start.",
      };
    },
  },
  {
    name: "loadmaster_run",
    description:
      "Starts a saved Loadmaster workflow from the catalog by name and validated JSON inputs.",
    parameters: {
      type: "object",
      required: ["workflowName"],
      properties: {
        workflowName: { type: "string", description: "Catalog workflow name (e.g. 'pr-review-watch')." },
        inputs: { type: "object", description: "JSON inputs matching the workflow's inputs.schema." },
      },
    },
    async handler(rawArgs: unknown) {
      const args = (rawArgs ?? {}) as { workflowName?: unknown; inputs?: unknown };
      return bridge.startWorkflowRun({
        workflowName: typeof args.workflowName === "string" ? args.workflowName : "",
        inputs:
          args.inputs && typeof args.inputs === "object" && !Array.isArray(args.inputs)
            ? (args.inputs as JsonObject)
            : {},
      });
    },
  },
  {
    name: "loadmaster_control",
    description:
      "Controls an existing Loadmaster run: pause a running run, resume a paused/halted run, cancel a running run, or stop its recurring schedule.",
    parameters: {
      type: "object",
      required: ["runId", "action"],
      properties: {
        runId: { type: "string" },
        action: { type: "string", enum: ["pause", "resume", "cancel", "stop_schedule"] },
        reason: { type: "string" },
      },
    },
    async handler(rawArgs: unknown) {
      const args = (rawArgs ?? {}) as { runId?: unknown; action?: unknown; reason?: unknown };
      const runId = typeof args.runId === "string" ? args.runId : "";
      if (!runId) {
        throw new Error("loadmaster_control requires a non-empty runId.");
      }
      const action = args.action;
      switch (action) {
        case "pause":
          return bridge.pauseWorkflowRun!(runId);
        case "resume":
          return bridge.resumeWorkflowRun(runId);
        case "cancel":
          return bridge.cancelWorkflowRun(runId);
        case "stop_schedule":
          return bridge.stopRunSchedule(
            runId,
            typeof args.reason === "string" && args.reason.trim().length > 0
              ? args.reason.trim()
              : "Stopped via loadmaster_control.",
          );
        default:
          throw new Error(
            `Unknown loadmaster_control action "${String(action)}". Expected "pause", "resume", "cancel", or "stop_schedule".`,
          );
      }
    },
  },
  {
    name: "loadmaster_complete_stage",
    description:
      "Completes an active Loadmaster session_task or checkpoint gate with an outcome and structured JSON output, then resumes the run.",
    parameters: {
      type: "object",
      required: ["runId", "stageToken"],
      properties: {
        runId: { type: "string", description: "Active Loadmaster run ID." },
        stageToken: {
          type: "string",
          description: "Required stage token from the Loadmaster steering prompt to guard against stale completions.",
        },
        stateId: {
          type: "string",
          description: "Optional state ID sanity check.",
        },
        outcome: {
          type: "string",
          description: "Declared transition outcome (defaults to the sole outcome when only one exists).",
        },
        output: {
          type: "object",
          description: "Structured JSON output object matching the stage's outputSchema.",
        },
        note: {
          type: "string",
          description: "Optional handoff note forwarded to downstream stages.",
        },
        metadata: {
          type: "object",
          description: "Optional telemetry metadata object stored on the VisitRecord.",
        },
      },
    },
    async handler(rawArgs: unknown) {
      if (!isPlainObject(rawArgs)) {
        throw new HttpError(400, "loadmaster_complete_stage arguments must be a JSON object.");
      }
      const args = rawArgs;
      const runId = typeof args.runId === "string" ? args.runId.trim() : "";
      if (!runId) {
        throw new HttpError(400, "loadmaster_complete_stage requires a non-empty runId.");
      }
      const stageToken = typeof args.stageToken === "string" ? args.stageToken.trim() : "";
      if (!stageToken) {
        throw new HttpError(409, "loadmaster_complete_stage requires a non-empty stageToken.");
      }
      if (args.stateId !== undefined && typeof args.stateId !== "string") {
        throw new HttpError(400, "stateId must be a string when provided.");
      }
      if (args.outcome !== undefined && typeof args.outcome !== "string") {
        throw new HttpError(400, "outcome must be a string when provided.");
      }
      if (args.note !== undefined && typeof args.note !== "string") {
        throw new HttpError(400, "note must be a string when provided.");
      }
      if (args.output !== undefined && (!isPlainObject(args.output) || hasForbiddenProtoKey(args.output))) {
        throw new HttpError(400, "output must be a plain JSON object when provided.");
      }
      if (args.metadata !== undefined && (!isPlainObject(args.metadata) || hasForbiddenProtoKey(args.metadata))) {
        throw new HttpError(400, "metadata must be a plain JSON object when provided.");
      }
      return bridge.resolveRunGate!({
        runId,
        stageToken,
        stateId: typeof args.stateId === "string" ? args.stateId : undefined,
        outcome: typeof args.outcome === "string" ? args.outcome : undefined,
        note: typeof args.note === "string" ? args.note : undefined,
        output: args.output as JsonObject | undefined,
        metadata: args.metadata as JsonObject | undefined,
        completedBy: "agent",
      });
    },
  },
  {
    name: "loadmaster_portfolio",
    description:
      "Inspect or mutate an active pr-portfolio-watch run in this session without restarting it. Supports inspect, add, remove, reassign (preserving cursors/history), and set_interval (per-target or default).",
    parameters: {
      type: "object",
      required: ["runId", "action"],
      properties: {
        runId: {
          type: "string",
          description: "Run ID of the pr-portfolio-watch run owned by this session.",
        },
        action: {
          type: "string",
          enum: ["inspect", "add", "remove", "reassign", "set_interval"],
          description: "Portfolio operation to perform.",
        },
        targets: {
          type: "array",
          description:
            "For action='add': array of { prUrl, ownerSessionId, routingKey?, pollMinutes?, cursor?: { headSha?, discussionFingerprint? } }.",
        },
        prUrl: {
          type: "string",
          description:
            "Target PR URL (canonicalized automatically) for remove, reassign, or per-target set_interval (or single-target add).",
        },
        ownerSessionId: {
          type: "string",
          description: "Trusted registered owner Copilot session ID (for reassign or single-target add).",
        },
        routingKey: {
          type: "string",
          description: "Optional operator routing key/label (for reassign or single-target add).",
        },
        clearRoutingKey: {
          type: "boolean",
          description: "For reassign: set true to remove an existing routingKey.",
        },
        pollMinutes: {
          type: "number",
          description: "Poll interval in minutes (0.25..1440) for set_interval or single-target add.",
        },
        cursor: {
          type: "object",
          description:
            "Optional seed cursor { headSha?, discussionFingerprint? } for single-target add.",
        },
      },
    },
    async handler(rawArgs: unknown) {
      if (!isPlainObject(rawArgs) || hasForbiddenProtoKey(rawArgs)) {
        throw new HttpError(400, "loadmaster_portfolio arguments must be a plain JSON object.");
      }
      const rt = requireRuntime();
      const args = rawArgs;
      const runId = typeof args.runId === "string" ? args.runId.trim() : "";
      if (!runId) {
        throw new HttpError(400, "loadmaster_portfolio requires a non-empty runId.");
      }
      const trace = rt.traceStore.load(runId);
      if (!trace) {
        throw new HttpError(404, `Run "${runId}" was not found in this session.`);
      }
      const action = typeof args.action === "string" ? args.action : "";

      if (action === "inspect") {
        const state = rt.traceStore.portfolioStore.load(runId);
        if (!state) {
          throw new HttpError(
            404,
            `Run "${runId}" has no portfolio state yet (it may not be a pr-portfolio-watch run or has not completed its first initialization step).`,
          );
        }
        return {
          runId,
          domainStatus: trace.domainStatus,
          scheduleState: trace.scheduleState,
          activeWait: trace.activeWait,
          portfolio: summarizePortfolioState(state),
        };
      }

      if (
        trace.superseded === true ||
        trace.domainStatus === "cancelled" ||
        trace.domainStatus === "succeeded" ||
        trace.domainStatus === "failed"
      ) {
        throw new HttpError(
          409,
          `Run "${runId.slice(0, 8)}" is "${trace.domainStatus}" and cannot accept live portfolio mutations.`,
        );
      }

      switch (action) {
        case "add": {
          const rawList: readonly unknown[] | null = Array.isArray(args.targets)
            ? args.targets
            : args.prUrl !== undefined
              ? [
                  {
                    prUrl: args.prUrl,
                    ownerSessionId: args.ownerSessionId,
                    ...(args.routingKey !== undefined ? { routingKey: args.routingKey } : {}),
                    ...(args.pollMinutes !== undefined ? { pollMinutes: args.pollMinutes } : {}),
                    ...(args.cursor !== undefined ? { cursor: args.cursor } : {}),
                  },
                ]
              : null;
          if (rawList === null) {
            throw new HttpError(
              400,
              'loadmaster_portfolio action="add" requires "targets" (array) or "prUrl" + "ownerSessionId".',
            );
          }
          const res = rt.traceStore.portfolioStore.addTargets(runId, rawList);
          if (!res.ok) {
            throw new HttpError(400, res.error);
          }
          httpServer?.broadcast("portfolio_updated", {
            runId,
            action: "add",
            revision: res.state.revision,
            added: res.added.map((t) => t.canonicalUrl),
          });
          return {
            runId,
            action: "add",
            added: res.added,
            portfolio: summarizePortfolioState(res.state),
          };
        }

        case "remove": {
          if (typeof args.prUrl !== "string" || args.prUrl.trim().length === 0) {
            throw new HttpError(400, 'loadmaster_portfolio action="remove" requires a non-empty "prUrl".');
          }
          const res = rt.traceStore.portfolioStore.removeTarget(runId, args.prUrl);
          if (!res.ok) {
            throw new HttpError(400, res.error);
          }
          httpServer?.broadcast("portfolio_updated", {
            runId,
            action: "remove",
            revision: res.state.revision,
            removed: res.target.canonicalUrl,
          });
          return {
            runId,
            action: "remove",
            target: res.target,
            portfolio: summarizePortfolioState(res.state),
          };
        }

        case "reassign": {
          if (typeof args.prUrl !== "string" || args.prUrl.trim().length === 0) {
            throw new HttpError(400, 'loadmaster_portfolio action="reassign" requires a non-empty "prUrl".');
          }
          const effectiveRoutingKey = args.clearRoutingKey === true ? "" : args.routingKey;
          const res = rt.traceStore.portfolioStore.reassignTarget(
            runId,
            args.prUrl,
            args.ownerSessionId,
            effectiveRoutingKey,
          );
          if (!res.ok) {
            throw new HttpError(400, res.error);
          }
          httpServer?.broadcast("portfolio_updated", {
            runId,
            action: "reassign",
            revision: res.state.revision,
            target: res.target.canonicalUrl,
            ownerSessionId: res.target.ownerSessionId,
          });
          return {
            runId,
            action: "reassign",
            target: res.target,
            portfolio: summarizePortfolioState(res.state),
          };
        }

        case "set_interval": {
          if (args.prUrl !== undefined && typeof args.prUrl !== "string") {
            throw new HttpError(400, '"prUrl" must be a string when provided.');
          }
          const res = rt.traceStore.portfolioStore.setInterval(
            runId,
            typeof args.prUrl === "string" ? args.prUrl : undefined,
            args.pollMinutes,
          );
          if (!res.ok) {
            throw new HttpError(400, res.error);
          }
          const scopeLabel = res.target ? res.target.canonicalUrl : "defaultPollMinutes";
          httpServer?.broadcast("portfolio_updated", {
            runId,
            action: "set_interval",
            revision: res.state.revision,
            scope: scopeLabel,
          });
          return {
            runId,
            action: "set_interval",
            scope: scopeLabel,
            ...(res.target ? { target: res.target } : {}),
            portfolio: summarizePortfolioState(res.state),
          };
        }

        default:
          throw new HttpError(
            400,
            `Unknown loadmaster_portfolio action "${String(action)}". Expected "inspect", "add", "remove", "reassign", or "set_interval".`,
          );
      }
    },
  },
  {
    name: "loadmaster_review_playbooks",
    description:
      "Access Loadmaster's 13 packaged Society-of-Thought specialist playbooks (list, compose_panel, get_playbook) and distinct bundled coordinator authoring guides & annotated templates (list_authoring, get_authoring_playbook for scope-doc and impl-plan).",
    parameters: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: ["list", "compose_panel", "get_playbook", "list_authoring", "get_authoring_playbook"],
          description: "Operation to perform.",
        },
        phase: {
          type: "string",
          enum: ["plan", "impl", "pr_feedback"],
          description: 'For action="compose_panel": review phase selecting mandatory core specialists.',
        },
        models: {
          type: "array",
          items: { type: "string" },
          description: 'For action="compose_panel": non-Anthropic model pool.',
        },
        riskAddOns: {
          type: "array",
          items: { type: "string" },
          description: 'For action="compose_panel": risk-selected specialist add-ons.',
        },
        requestedAddOns: {
          type: "array",
          items: { type: "string" },
          description: 'For action="compose_panel": operator-requested specialist add-ons.',
        },
        reasoningEffort: {
          type: "string",
          enum: ["low", "medium", "high"],
          description: 'For action="compose_panel": explicit reasoning effort (default "medium").',
        },
        specialist: {
          type: "string",
          description: 'For action="get_playbook": specialist ID (e.g., "type-safety", "ponytail", "angry-reviewer").',
        },
        guide: {
          type: "string",
          enum: ["scope-doc", "impl-plan"],
          description: 'For action="get_authoring_playbook": bundled authoring guide ID ("scope-doc" or "impl-plan").',
        },
        perspective: {
          type: "string",
          enum: ["baseline", "premortem", "red-team", "retrospective"],
          description: "Optional perspective overlay (default baseline).",
        },
      },
    },
    handler(rawArgs: unknown) {
      if (!isPlainObject(rawArgs) || hasForbiddenProtoKey(rawArgs)) {
        throw new HttpError(400, "loadmaster_review_playbooks arguments must be a plain JSON object.");
      }
      const rt = requireRuntime();
      const action = rawArgs.action;
      switch (action) {
        case "list":
          return {
            specialists: rt.playbooks.listSpecialists(),
            coreRosters: {
              plan: PLAN_CORE_SPECIALISTS,
              impl: IMPL_CORE_SPECIALISTS,
              pr_feedback: IMPL_CORE_SPECIALISTS,
            },
            perspectives: PERSPECTIVE_OVERLAYS,
            limits: {
              maxPanelSize: MAX_PANEL_SIZE,
              maxDebateGlobalRounds: MAX_DEBATE_GLOBAL_ROUNDS,
              maxDebateThreadFollowups: MAX_DEBATE_THREAD_FOLLOWUPS,
              maxReviewPasses: MAX_REVIEW_PASSES,
              maxRemediationPasses: MAX_REMEDIATION_PASSES,
            },
          };

        case "list_authoring":
          return {
            authoringPlaybooks: rt.playbooks.listAuthoringPlaybooks(),
          };

        case "get_authoring_playbook": {
          if (!isAuthoringPlaybookId(rawArgs.guide)) {
            throw new HttpError(
              400,
              `Unknown authoring guide "${String(rawArgs.guide)}". Expected one of: ${AUTHORING_PLAYBOOK_IDS.join(", ")}.`,
            );
          }
          const loaded = rt.playbooks.getAuthoringPlaybook(rawArgs.guide);
          if (!loaded.ok) {
            throw new HttpError(500, loaded.error);
          }
          return loaded.value;
        }

        case "compose_panel": {
          const res = composeReviewPanel({
            phase: rawArgs.phase,
            models: rawArgs.models,
            riskAddOns: rawArgs.riskAddOns,
            requestedAddOns: rawArgs.requestedAddOns,
            reasoningEffort: rawArgs.reasoningEffort,
            contextTier: "default",
            perspective: rawArgs.perspective,
          });
          if (!res.ok) {
            throw new HttpError(400, res.error);
          }
          return res.panel;
        }

        case "get_playbook": {
          if (!isSpecialistId(rawArgs.specialist)) {
            throw new HttpError(
              400,
              `Unknown specialist "${String(rawArgs.specialist)}". Call action="list" to view all 13 packaged specialists (shared-protocol and type-driven-development are automatically inlined inside assembledBrief; scope-doc and impl-plan are authoring guides fetched via action="get_authoring_playbook").`,
            );
          }
          const perspective = rawArgs.perspective ?? "baseline";
          if (!isPerspectiveOverlay(perspective)) {
            throw new HttpError(
              400,
              `Invalid perspective "${String(perspective)}". Expected baseline, premortem, red-team, or retrospective.`,
            );
          }
          const loaded = rt.playbooks.getPlaybook(rawArgs.specialist, perspective);
          if (!loaded.ok) {
            throw new HttpError(500, loaded.error);
          }
          return loaded.value;
        }

        default:
          throw new HttpError(
            400,
            `Unknown loadmaster_review_playbooks action "${String(action)}". Expected "list", "compose_panel", "get_playbook", "list_authoring", or "get_authoring_playbook".`,
          );
      }
    },
  },
  {
    name: "loadmaster_history",
    description:
      "Lists all Loadmaster runs in the current session (with revision, status, visit count, wake count) or inspects one run's trace.",
    parameters: {
      type: "object",
      properties: {
        runId: { type: "string", description: "Optional runId to inspect detailed visit history." },
      },
    },
    async handler(rawArgs: unknown) {
      const rt = requireRuntime();
      const args = (rawArgs ?? {}) as { runId?: unknown };
      if (typeof args.runId === "string" && args.runId.length > 0) {
        const trace = rt.traceStore.load(args.runId);
        const sdkDetail = await bridge.getSdkRunDetail(args.runId).catch(() => null);
        return { trace, sdkDetail };
      }
      const runs = await reconcileRunSummaries(bridge);
      return {
        runs,
        totalRuns: runs.length,
      };
    },
  },
];

async function main(): Promise<void> {
  const session = await joinSession({
    workflows: [loadmasterRunWorkflow],
    canvases: { definitions: [loadmasterCanvas] },
    tools: { definitions: tools },
  });

  const { bundledWorkflowsDir, bundledPlaybooksDir } = resolveAssetDirs(__dirname);
  const plugins = new ActionPlugins();
  const catalog = await initializeCatalog({
    ...plugins.parseOptions(),
    actionIdentities: Object.fromEntries(plugins.identities),
    assertActionIntegrity: (name) => plugins.actions.get(name)?.assertIntegrity?.(),
    bundledWorkflowsDir,
    workspaceDir: session.workspacePath
      ? path.join(session.workspacePath, ".loadmaster", "workflows")
      : undefined,
  });
  const playbooks = new ReviewPlaybookStore(bundledPlaybooksDir);

  const traceStore = new TraceStore(resolveSessionTraceDir(session.sessionId, session.workspacePath));
  traceStore.subscribe((_runId, trace) => {
    httpServer?.broadcast("trace_updated", {
      runId: trace.runId,
      domainStatus: trace.domainStatus,
      currentStateId: trace.currentStateId,
      activeWait: trace.activeWait,
      visitCount: trace.visits.length,
      wakeCount: trace.outbox.filter((e) => e.status === "admitted").length,
    });
  });

  runtimeState = { session, catalog, traceStore, playbooks, plugins };
  for (const diagnostic of plugins.diagnostics) await session.log(`Loadmaster executable action unavailable: ${diagnostic}`);

  await session.log(
    `Loadmaster ready (session=${session.sessionId}, catalog=${catalog.list().entries.length} workflows)`,
  );
}

await main().catch((err) => {
  process.stderr.write(`Loadmaster extension fatal error: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exitCode = 1;
});
