import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PanelRightClose, PanelRightOpen, Play, Sparkles, X } from "lucide-react";
import { supportsStageInstructions, type JsonObject } from "../definition/types.js";
import type { RunTraceProjection } from "../storage/trace-store.js";
import { api, ApiError, getEventsUrl, type CatalogDetailResponse, type HostStateResponse } from "./api.js";
import { RunsView } from "./components/RunsView.js";
import { StartRunModal, type StartModalTarget } from "./components/StartRunModal.js";
import { WorkflowView, type SubViewMode } from "./components/WorkflowView.js";
import { extractLatestCursorInputs, groupRunsIntoTargetStreams } from "./run-cycles.js";

type AppScope = "workflow" | "runs";

interface DraftNotice {
  readonly draftId: string;
  readonly text: string;
}

const DRAFT_OPTION_PREFIX = "__draft__:";

export function App() {
  const [hostState, setHostState] = useState<HostStateResponse | null>(null);
  const [scope, setScope] = useState<AppScope>("workflow");
  const [workflowSubView, setWorkflowSubView] = useState<SubViewMode>("graph");
  const [runSubView, setRunSubView] = useState<SubViewMode>("graph");
  const [workflowInspectorOpen, setWorkflowInspectorOpen] = useState<boolean>(false);
  const [runsInspectorOpen, setRunsInspectorOpen] = useState<boolean>(true);

  const [selectedWorkflowName, setSelectedWorkflowName] = useState<string>("");
  const [catalogDetail, setCatalogDetail] = useState<CatalogDetailResponse | null>(null);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [tracesByRunId, setTracesByRunId] = useState<Record<string, RunTraceProjection>>({});
  const [viewingCatalogOverDraft, setViewingCatalogOverDraft] = useState<boolean>(false);
  const [workflowYamlDirty, setWorkflowYamlDirty] = useState<boolean>(false);

  // Non-intrusive banner keyed by draftId when an agent proposes a draft while in Runs or editing YAML
  const [draftNotice, setDraftNotice] = useState<DraftNotice | null>(null);
  const [resumeErrorsByRun, setResumeErrorsByRun] = useState<Record<string, string | null>>({});

  // Closed discriminated union pinning the exact launch target while the modal is open
  const [startModalTarget, setStartModalTarget] = useState<StartModalTarget | null>(null);

  const initializedScopeRef = useRef<boolean>(false);
  const hasInitializedRunRef = useRef<boolean>(false);
  const scopeRef = useRef<AppScope>(scope);
  scopeRef.current = scope;
  const workflowYamlDirtyRef = useRef<boolean>(workflowYamlDirty);
  workflowYamlDirtyRef.current = workflowYamlDirty;
  const selectedRunIdRef = useRef<string | null>(selectedRunId);
  selectedRunIdRef.current = selectedRunId;
  const selectedWorkflowNameRef = useRef<string>(selectedWorkflowName);
  selectedWorkflowNameRef.current = selectedWorkflowName;
  const displayedDraftRef = useRef<HostStateResponse["ui"]["activeDraft"]>(null);
  const localStartedRunIdsRef = useRef<Set<string>>(new Set());
  const pendingSelectedRunIdRef = useRef<string | null>(null);

  const latestStateSeqRef = useRef<number>(0);
  const refreshInFlightRef = useRef<boolean>(false);
  const refreshQueuedRef = useRef<boolean>(false);
  const refreshPromiseRef = useRef<Promise<void> | null>(null);
  const catalogFetchSeqRef = useRef<number>(0);
  const modalInstanceSeqRef = useRef<number>(0);
  const runAgainReqSeqRef = useRef<number>(0);
  const loadedTraceFingerprintsRef = useRef<Record<string, string>>({});
  const inFlightTraceFetchesRef = useRef<Record<string, string>>({});

  const fetchCatalogDetailGuarded = useCallback(async (workflowName: string) => {
    if (!workflowName) {
      setCatalogDetail(null);
      return null;
    }
    if (selectedWorkflowNameRef.current !== workflowName) {
      return null;
    }
    const reqSeq = ++catalogFetchSeqRef.current;
    try {
      const detail = await api.getCatalogDetail(workflowName);
      if (catalogFetchSeqRef.current !== reqSeq || selectedWorkflowNameRef.current !== workflowName) {
        return null;
      }
      setCatalogDetail(detail);
      return detail;
    } catch {
      if (catalogFetchSeqRef.current !== reqSeq || selectedWorkflowNameRef.current !== workflowName) {
        return null;
      }
      setCatalogDetail(null);
      return null;
    }
  }, []);

  const refreshState = useCallback(async () => {
    if (refreshInFlightRef.current) {
      refreshQueuedRef.current = true;
      return refreshPromiseRef.current ?? undefined;
    }
    refreshInFlightRef.current = true;
    const runLoop = (async () => {
      try {
        do {
          refreshQueuedRef.current = false;
          const state = await api.getState();
        if (typeof state.snapshotSeq === "number") {
          if (state.snapshotSeq < latestStateSeqRef.current) {
            continue;
          }
          latestStateSeqRef.current = state.snapshotSeq;
        }
        setHostState(state);

        // Initialize default workflow selection once
        setSelectedWorkflowName((prev) => {
          if (prev) return prev;
          if (state.ui.selectedWorkflowName) return state.ui.selectedWorkflowName;
          if (state.catalog.length === 0) return "";
          return (
            state.catalog.find((w) => w.name === "pr-review-watch")?.name ??
            state.catalog[0]!.name
          );
        });

        // Reconcile draftNotice against authoritative activeDraft so SSE reconnects never leave stale notices
        setDraftNotice((prev) => {
          if (!prev) return null;
          const currentDraft = state.ui.activeDraft;
          if (!currentDraft) return null;
          if (currentDraft.draftId !== prev.draftId) {
            return {
              draftId: currentDraft.draftId,
              text: `New draft staged for ${currentDraft.bundle.rootName}`,
            };
          }
          return prev;
        });

        const pendingId = pendingSelectedRunIdRef.current;
        if (pendingId && state.runs.some((r) => r.runId === pendingId)) {
          pendingSelectedRunIdRef.current = null;
        }

        // Initialize selectedRunId ONCE at startup; afterwards never override an explicit null
        // or a freshly started run that has not appeared in state.runs yet.
        if (!hasInitializedRunRef.current) {
          hasInitializedRunRef.current = true;
          setSelectedRunId((prev) => {
            if (prev && (prev === pendingId || state.runs.some((r) => r.runId === prev))) {
              return prev;
            }
            if (state.ui.selectedRunId && state.runs.some((r) => r.runId === state.ui.selectedRunId)) {
              return state.ui.selectedRunId;
            }
            const active = state.runs.find(
              (r) => r.domainStatus === "running" || r.domainStatus === "resuming",
            );
            return active?.runId ?? state.runs[0]?.runId ?? null;
          });
        } else {
          setSelectedRunId((prev) => {
            if (!prev) return null;
            if (prev === pendingId) return prev;
            return state.runs.some((r) => r.runId === prev) ? prev : null;
          });
        }

        // Set initial scope ONCE on mount — NEVER steal tabs on subsequent SSE ticks!
        if (!initializedScopeRef.current) {
          initializedScopeRef.current = true;
          if (state.ui.activeDraft) {
            setScope("workflow");
          } else if (
            (state.ui.activeTab === "run" || state.ui.activeTab === "history") &&
            state.runs.length > 0
          ) {
            setScope("runs");
          } else if (
            state.runs.some((r) => r.domainStatus === "running" || r.domainStatus === "resuming")
          ) {
            setScope("runs");
          } else {
            setScope("workflow");
          }
        }
      } while (refreshQueuedRef.current);
      } finally {
        refreshInFlightRef.current = false;
        refreshPromiseRef.current = null;
      }
    })();
    refreshPromiseRef.current = runLoop;
    return runLoop;
  }, []);

  useEffect(() => {
    refreshState().catch(() => {});
  }, [refreshState]);

  useEffect(() => {
    const es = new EventSource(getEventsUrl());
    const onUpdate = () => {
      refreshState().catch(() => {});
    };
    es.addEventListener("connected", onUpdate);
    es.addEventListener("draft_proposed", (ev) => {
      let draftId = "";
      let name = "workflow";
      try {
        const data = JSON.parse((ev as MessageEvent).data) as {
          draft?: { draftId?: string; bundle?: { rootName?: string } };
        };
        draftId = data.draft?.draftId ?? "";
        name = data.draft?.bundle?.rootName ?? "workflow";
      } catch {
        // ignore malformed payload
      }
      if (scopeRef.current === "runs" || workflowYamlDirtyRef.current) {
        // Non-intrusive notification instead of stealing focus or clobbering unsaved YAML!
        if (workflowYamlDirtyRef.current && displayedDraftRef.current === null) {
          setViewingCatalogOverDraft(true);
        }
        setDraftNotice({
          draftId,
          text: workflowYamlDirtyRef.current
            ? `New draft staged for ${name} (unsaved YAML edits preserved)`
            : `New draft staged for ${name}`,
        });
      } else {
        setViewingCatalogOverDraft(false);
        setDraftNotice(null);
      }
      onUpdate();
    });
    es.addEventListener("draft_discarded", (ev) => {
      let discardedId: string | undefined;
      try {
        const data = JSON.parse((ev as MessageEvent).data) as { draftId?: string };
        discardedId = data.draftId;
      } catch {
        // ignore
      }
      setDraftNotice((prev) => {
        if (!prev) return null;
        if (!discardedId || prev.draftId === discardedId) return null;
        return prev;
      });
      onUpdate();
    });
    es.addEventListener("run_started", (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data) as { runId?: string };
        if (
          data.runId &&
          (selectedRunIdRef.current === null || localStartedRunIdsRef.current.has(data.runId))
        ) {
          setSelectedRunId(data.runId);
        }
      } catch {
        // ignore
      }
      onUpdate();
    });
    es.addEventListener("run_resume_error", (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data) as { runId?: string; error?: string };
        if (data.runId && data.error) {
          setResumeErrorsByRun((prev) => ({ ...prev, [data.runId!]: data.error! }));
        }
      } catch {
        // ignore
      }
      onUpdate();
    });
    es.addEventListener("run_resumed", (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data) as { runId?: string };
        if (data.runId) {
          setResumeErrorsByRun((prev) => ({ ...prev, [data.runId!]: null }));
        }
      } catch {
        // ignore
      }
      onUpdate();
    });
    es.addEventListener("trace_updated", onUpdate);
    es.addEventListener("catalog_updated", onUpdate);
    es.addEventListener("run_settled", onUpdate);
    es.addEventListener("run_paused", onUpdate);
    es.addEventListener("run_cancelled", onUpdate);
    es.addEventListener("schedule_stopped", onUpdate);
    es.addEventListener("ui_state", onUpdate);
    return () => es.close();
  }, [refreshState]);

  // Guard catalog detail fetch against out-of-order async responses
  useEffect(() => {
    fetchCatalogDetailGuarded(selectedWorkflowName).catch(() => {});
  }, [selectedWorkflowName, hostState?.catalog, fetchCatalogDetailGuarded]);

  const allTargetStreams = useMemo(
    () => groupRunsIntoTargetStreams(hostState?.runs ?? []),
    [hostState?.runs],
  );

  const selectedTargetStream = useMemo(() => {
    if (!selectedRunId) return null;
    return (
      allTargetStreams.find((s) => s.executions.some((e) => e.runId === selectedRunId)) ?? null
    );
  }, [allTargetStreams, selectedRunId]);

  const selectedStreamFetchKey = useMemo(() => {
    if (!selectedTargetStream) return "";
    return selectedTargetStream.executions
      .map(
        (e) =>
          `${e.runId}:${e.updatedAt}:${e.visitCount}:${e.domainStatus}:${e.sdkStatus}:${e.pendingGate?.visitKey ?? ""}`,
      )
      .join("|");
  }, [selectedTargetStream]);

  const isMountedRef = useRef<boolean>(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // Fetch and cache each execution's trace independently by (runId, signature) so
  // live ticks on the active execution never cancel in-flight historical trace fetches.
  useEffect(() => {
    if (!selectedTargetStream) return;

    for (const exec of selectedTargetStream.executions) {
      if (!exec.hasTrace) continue;
      const fp = `${exec.updatedAt}:${exec.visitCount}:${exec.domainStatus}:${exec.sdkStatus}:${exec.pendingGate?.visitKey ?? ""}`;
      if (
        loadedTraceFingerprintsRef.current[exec.runId] === fp ||
        inFlightTraceFetchesRef.current[exec.runId] === fp
      ) {
        continue;
      }

      inFlightTraceFetchesRef.current[exec.runId] = fp;
      const runId = exec.runId;
      api
        .getRunDetail(runId)
        .then((res) => {
          if (!isMountedRef.current || !res.trace) return;
          // Ignore stale response if a newer fetch for this same runId has already started
          if (inFlightTraceFetchesRef.current[runId] !== fp) return;
          loadedTraceFingerprintsRef.current[runId] = fp;
          setTracesByRunId((prev) => ({ ...prev, [runId]: res.trace! }));
        })
        .catch(() => {
          // Leave fingerprint unset so the next state tick can retry cleanly
        })
        .finally(() => {
          if (inFlightTraceFetchesRef.current[runId] === fp) {
            delete inFlightTraceFetchesRef.current[runId];
          }
        });
    }
  }, [selectedTargetStream, selectedStreamFetchKey]);

  const activeDraft = hostState?.ui.activeDraft ?? null;
  const displayedDraft = viewingCatalogOverDraft ? null : activeDraft;
  displayedDraftRef.current = displayedDraft;
  const matchedCatalogDetail =
    catalogDetail && catalogDetail.name === selectedWorkflowName ? catalogDetail : null;

  const runningWorkflowNames = useMemo(() => {
    const set = new Set<string>();
    for (const r of hostState?.runs ?? []) {
      if (r.domainStatus === "running" || r.domainStatus === "resuming") {
        set.add(r.workflowName);
      }
    }
    return set;
  }, [hostState?.runs]);

  const handleWorkflowSelectChange = (rawValue: string) => {
    if (rawValue.startsWith(DRAFT_OPTION_PREFIX)) {
      setViewingCatalogOverDraft(false);
      setDraftNotice(null);
      setScope("workflow");
      return;
    }
    const nextWorkflowName = rawValue;
    setSelectedWorkflowName(nextWorkflowName);
    if (activeDraft && activeDraft.bundle.rootName !== nextWorkflowName) {
      setViewingCatalogOverDraft(true);
    } else {
      setViewingCatalogOverDraft(false);
    }
    // Preserve current scope! When in Run History mode, reconcile selectedRunId to the selected workflow's primary target execution.
    if (scope === "runs" && hostState) {
      pendingSelectedRunIdRef.current = null;
      const matchingStream = allTargetStreams.find((s) => s.workflowName === nextWorkflowName);
      setSelectedRunId(matchingStream?.primaryExecution.runId ?? null);
    }
  };

  // Invalidate any pending async Run Again lookup when navigating to another workflow or run
  useEffect(() => {
    runAgainReqSeqRef.current += 1;
  }, [selectedWorkflowName, selectedRunId]);

  const closeStartModal = useCallback(() => {
    runAgainReqSeqRef.current += 1;
    setStartModalTarget(null);
  }, []);

  const openSavedStartModal = (
    detail: CatalogDetailResponse,
    prefill?: JsonObject,
    notice?: string,
  ) => {
    if (!detail.bundleDigest) return;
    runAgainReqSeqRef.current += 1;
    setStartModalTarget({
      instanceId: String(++modalInstanceSeqRef.current),
      kind: "saved",
      workflowName: detail.name,
      version: detail.version,
      bundleDigest: detail.bundleDigest,
      definition: detail.definition,
      prefill,
      notice,
    });
  };

  const openDraftStartModal = () => {
    if (!displayedDraft) return;
    runAgainReqSeqRef.current += 1;
    setStartModalTarget({
      instanceId: String(++modalInstanceSeqRef.current),
      kind: "draft",
      draftId: displayedDraft.draftId,
      bundleDigest: displayedDraft.bundleDigest,
      workflowName: displayedDraft.bundle.rootName,
      version: displayedDraft.version,
      definition: displayedDraft.bundle.root,
      prefill: displayedDraft.prefilledInputs,
    });
  };

  const handleRunAgain = async (
    wfName: string,
    prevVersion: string,
    prevInputs: JsonObject,
    prevStageOverrides?: Record<string, string>,
  ) => {
    const reqSeq = ++runAgainReqSeqRef.current;
    const detail = await api.getCatalogDetail(wfName);
    if (runAgainReqSeqRef.current !== reqSeq) return;
    if (!detail.bundleDigest) {
      throw new Error(detail.bundleError ?? "Workflow imports failed to resolve.");
    }
    const schemaProps = (detail.definition.inputs.schema.properties ?? {}) as Record<string, unknown>;
    const allowAdditional = detail.definition.inputs.schema.additionalProperties !== false;
    const compatiblePrefill: JsonObject = {};
    for (const [k, v] of Object.entries(prevInputs)) {
      if (k in schemaProps || allowAdditional) {
        compatiblePrefill[k] = v;
      }
    }
    const compatibleOverrides: Record<string, string> = {};
    if (prevStageOverrides) {
      for (const [k, v] of Object.entries(prevStageOverrides)) {
        if (
          Object.hasOwn(detail.definition.states, k) &&
          supportsStageInstructions(detail.definition.states[k]!)
        ) {
          compatibleOverrides[k] = v;
        }
      }
    }
    const notice =
      detail.version !== prevVersion
        ? `Workflow updated since that run (v${prevVersion} → v${detail.version}). Compatible inputs were prefilled.`
        : undefined;
    setStartModalTarget({
      instanceId: String(++modalInstanceSeqRef.current),
      kind: "saved",
      workflowName: detail.name,
      version: detail.version,
      bundleDigest: detail.bundleDigest,
      definition: detail.definition,
      prefill: compatiblePrefill,
      initialStageOverrides:
        Object.keys(compatibleOverrides).length > 0 ? compatibleOverrides : undefined,
      notice,
    });
  };

  const handleEditRun = async (trace: RunTraceProjection) => {
    const reqSeq = ++runAgainReqSeqRef.current;
    const detail = await api.getCatalogDetail(trace.workflowName);
    if (runAgainReqSeqRef.current !== reqSeq) return;
    if (!detail.bundleDigest) {
      throw new Error(detail.bundleError ?? "Workflow imports failed to resolve.");
    }
    const cursorInputs = extractLatestCursorInputs(trace, detail.definition.inputs.schema);
    const schemaProps = (detail.definition.inputs.schema.properties ?? {}) as Record<string, unknown>;
    const allowAdditional = detail.definition.inputs.schema.additionalProperties !== false;
    const compatiblePrefill: JsonObject = {};
    for (const [k, v] of Object.entries(cursorInputs)) {
      if (k in schemaProps || allowAdditional) {
        compatiblePrefill[k] = v;
      }
    }
    const compatibleOverrides: Record<string, string> = {};
    if (trace.stageInstructionOverrides) {
      for (const [k, v] of Object.entries(trace.stageInstructionOverrides)) {
        if (
          Object.hasOwn(detail.definition.states, k) &&
          supportsStageInstructions(detail.definition.states[k]!)
        ) {
          compatibleOverrides[k] = v;
        }
      }
    }
    const notice =
      detail.version !== trace.workflowVersion
        ? `Workflow updated since this run started (v${trace.workflowVersion} → v${detail.version}). Saving restarts on v${detail.version} with your current cursor.`
        : undefined;
    setStartModalTarget({
      instanceId: String(++modalInstanceSeqRef.current),
      kind: "reconfigure",
      replaceRunId: trace.runId,
      workflowName: detail.name,
      version: detail.version,
      bundleDigest: detail.bundleDigest,
      definition: detail.definition,
      prefill: compatiblePrefill,
      initialStageOverrides:
        Object.keys(compatibleOverrides).length > 0 ? compatibleOverrides : undefined,
      notice,
    });
  };

  const handleStartModalSubmit = async (
    target: StartModalTarget,
    inputs: JsonObject,
    stageInstructionOverrides?: Record<string, string>,
  ) => {
    switch (target.kind) {
      case "draft": {
        const currentDraft = hostState?.ui.activeDraft;
        if (
          !currentDraft ||
          currentDraft.draftId !== target.draftId ||
          currentDraft.bundleDigest !== target.bundleDigest
        ) {
          throw new Error(
            "This draft was updated or discarded while the dialog was open. Close and reopen to review the latest revision.",
          );
        }
        const res = await api.approveDraft(
          target.draftId,
          true,
          inputs,
          target.bundleDigest,
          stageInstructionOverrides,
        );
        setDraftNotice(null);
        setViewingCatalogOverDraft(false);
        setSelectedWorkflowName(res.saved.name);
        if (res.launched?.runId) {
          localStartedRunIdsRef.current.add(res.launched.runId);
          pendingSelectedRunIdRef.current = res.launched.runId;
          setSelectedRunId(res.launched.runId);
        }
        setScope("runs");
        await refreshState();
        return;
      }

      case "reconfigure": {
        try {
          const res = await api.startRun(
            target.workflowName,
            inputs,
            target.bundleDigest,
            target.replaceRunId,
            stageInstructionOverrides,
          );
          localStartedRunIdsRef.current.add(res.runId);
          pendingSelectedRunIdRef.current = res.runId;
          setSelectedRunId(res.runId);
          setScope("runs");
          await refreshState();
          return;
        } catch (err) {
          if (err instanceof ApiError && err.replacedStopped) {
            // Downgrade to "saved" while preserving instanceId so StartRunModal stays mounted
            // with the user's edited inputs and retrying won't attempt to re-cancel replaceRunId.
            setStartModalTarget((prev) =>
              prev && prev.instanceId === target.instanceId && prev.kind === "reconfigure"
                ? {
                    instanceId: prev.instanceId,
                    kind: "saved",
                    workflowName: prev.workflowName,
                    version: prev.version,
                    bundleDigest: prev.bundleDigest,
                    definition: prev.definition,
                    prefill: prev.prefill,
                    initialStageOverrides: prev.initialStageOverrides,
                    notice: prev.notice,
                  }
                : prev,
            );
            refreshState().catch(() => {});
          }
          throw err;
        }
      }

      case "saved": {
        const res = await api.startRun(
          target.workflowName,
          inputs,
          target.bundleDigest,
          undefined,
          stageInstructionOverrides,
        );
        localStartedRunIdsRef.current.add(res.runId);
        pendingSelectedRunIdRef.current = res.runId;
        setSelectedRunId(res.runId);
        setScope("runs");
        await refreshState();
        return;
      }

      default: {
        const _exhaustive: never = target;
        return _exhaustive;
      }
    }
  };

  const workflowTargetCount = selectedWorkflowName
    ? allTargetStreams.filter((s) => s.workflowName === selectedWorkflowName).length
    : allTargetStreams.length;
  const draftOptionValue = activeDraft ? `${DRAFT_OPTION_PREFIX}${activeDraft.draftId}` : null;
  const activeDraftInCatalog = Boolean(
    activeDraft && hostState?.catalog.some((w) => w.name === activeDraft.bundle.rootName),
  );
  const selectValue =
    scope === "workflow" && displayedDraft && (!activeDraftInCatalog || displayedDraft.bundle.rootName !== selectedWorkflowName)
      ? draftOptionValue ?? selectedWorkflowName
      : selectedWorkflowName;

  return (
    <div className="lm-app">
      <header className="lm-header">
        <div className="lm-header-left">
          {hostState && (
            <select
              className="lm-select lm-workflow-select"
              aria-label="Select workflow"
              value={selectValue}
              onChange={(e) => handleWorkflowSelectChange(e.target.value)}
            >
              {activeDraft && (!activeDraftInCatalog || selectValue === draftOptionValue) && (
                <option value={draftOptionValue!}>
                  ✎ Draft: {activeDraft.bundle.root.metadata.title?.trim() || activeDraft.name} · v{activeDraft.version}
                </option>
              )}
              {hostState.catalog.map((w) => {
                const label = w.title?.trim() || w.name;
                const isRunning = runningWorkflowNames.has(w.name);
                const hasDraft = activeDraft?.bundle.rootName === w.name;
                const suffix = [isRunning ? "●" : "", hasDraft ? "✎" : ""]
                  .filter(Boolean)
                  .join(" ");
                return (
                  <option key={w.name} value={w.name}>
                    {label} · v{w.version}
                    {suffix ? ` ${suffix}` : ""}
                  </option>
                );
              })}
            </select>
          )}
        </div>

        <nav className="lm-tabs" role="tablist" aria-label="Loadmaster scope">
          <button
            type="button"
            role="tab"
            aria-selected={scope === "workflow"}
            className={`lm-tab ${scope === "workflow" ? "active" : ""}`}
            onClick={() => {
              setScope("workflow");
              setViewingCatalogOverDraft(false);
              setDraftNotice(null);
            }}
          >
            <span>Workflow</span>
            {activeDraft && <span className="lm-tab-pill">Draft</span>}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={scope === "runs"}
            className={`lm-tab ${scope === "runs" ? "active" : ""}`}
            onClick={() => {
              setScope("runs");
              if (hostState && selectedWorkflowName) {
                const currentStillMatches = hostState.runs.some(
                  (r) => r.runId === selectedRunId && r.workflowName === selectedWorkflowName,
                );
                if (!currentStillMatches) {
                  const matchingStream = allTargetStreams.find(
                    (s) => s.workflowName === selectedWorkflowName,
                  );
                  if (matchingStream) setSelectedRunId(matchingStream.primaryExecution.runId);
                }
              }
            }}
          >
            <span>Run History</span>
            <span className="lm-tab-count">{workflowTargetCount}</span>
          </button>
        </nav>

        <div className="lm-header-right">
          {scope === "workflow" ? (
            <>
              {!displayedDraft && (
                <button
                  type="button"
                  className="lm-btn primary"
                  disabled={!matchedCatalogDetail?.bundleDigest || workflowYamlDirty}
                  title={
                    workflowYamlDirty
                      ? "Stage your YAML edits before launching"
                      : matchedCatalogDetail && !matchedCatalogDetail.bundleDigest
                        ? (matchedCatalogDetail.bundleError ?? "Workflow imports failed to resolve.")
                        : undefined
                  }
                  onClick={() => {
                    if (matchedCatalogDetail?.bundleDigest) {
                      openSavedStartModal(matchedCatalogDetail);
                    }
                  }}
                >
                  <Play size={11} fill="currentColor" strokeWidth={0} />
                  <span>Start Run…</span>
                </button>
              )}
              <button
                type="button"
                className={`lm-btn ${workflowInspectorOpen ? "active" : ""}`}
                onClick={() => setWorkflowInspectorOpen((v) => !v)}
                aria-expanded={workflowInspectorOpen}
                title={workflowInspectorOpen ? "Close inspector" : "Inspect workflow"}
              >
                {workflowInspectorOpen ? (
                  <PanelRightClose size={13} strokeWidth={1.9} />
                ) : (
                  <PanelRightOpen size={13} strokeWidth={1.9} />
                )}
                <span className="lm-hide-xs">Inspect</span>
              </button>
            </>
          ) : (
            <button
              type="button"
              className={`lm-btn ${runsInspectorOpen ? "active" : ""}`}
              onClick={() => setRunsInspectorOpen((v) => !v)}
              aria-expanded={runsInspectorOpen}
              title={runsInspectorOpen ? "Close runs panel" : "Show runs & steps"}
            >
              {runsInspectorOpen ? (
                <PanelRightClose size={13} strokeWidth={1.9} />
              ) : (
                <PanelRightOpen size={13} strokeWidth={1.9} />
              )}
              <span className="lm-hide-xs">Runs</span>
            </button>
          )}
        </div>
      </header>

      {draftNotice && activeDraft && (
        <div className="lm-draft-toast" role="status">
          <div className="lm-row" style={{ gap: 6 }}>
            <Sparkles size={13} />
            <span>{draftNotice.text}</span>
          </div>
          <div className="lm-row" style={{ gap: 6 }}>
            <button
              type="button"
              className="lm-btn primary"
              onClick={() => {
                setViewingCatalogOverDraft(false);
                setDraftNotice(null);
                setScope("workflow");
              }}
            >
              Review Draft
            </button>
            <button
              type="button"
              className="lm-icon-btn"
              onClick={() => setDraftNotice(null)}
              aria-label="Dismiss notification"
            >
              <X size={13} />
            </button>
          </div>
        </div>
      )}

      {scope === "workflow" ? (
        <WorkflowView
          draft={displayedDraft}
          catalogDetail={matchedCatalogDetail}
          subView={workflowSubView}
          inspectorOpen={workflowInspectorOpen}
          onSubViewChange={setWorkflowSubView}
          onInspectorOpenChange={setWorkflowInspectorOpen}
          onYamlDirtyChange={setWorkflowYamlDirty}
          onOpenStartRun={(mode) => {
            if (mode === "approve-and-start" && displayedDraft) {
              openDraftStartModal();
            } else if (matchedCatalogDetail) {
              openSavedStartModal(matchedCatalogDetail);
            }
          }}
          onDraftApproved={(savedName) => {
            setDraftNotice(null);
            setViewingCatalogOverDraft(false);
            setSelectedWorkflowName(savedName);
            refreshState().catch(() => {});
          }}
          onDraftDiscarded={() => {
            setDraftNotice(null);
            setViewingCatalogOverDraft(false);
            refreshState().catch(() => {});
          }}
          onDraftStaged={async () => {
            setViewingCatalogOverDraft(false);
            await refreshState();
          }}
          onMetadataUpdated={async () => {
            await refreshState();
            if (selectedWorkflowName) {
              await fetchCatalogDetailGuarded(selectedWorkflowName);
            }
          }}
        />
      ) : (
        <RunsView
          runs={hostState?.runs ?? []}
          selectedRunId={selectedRunId}
          selectedWorkflowName={selectedWorkflowName || null}
          tracesByRunId={tracesByRunId}
          resumeErrorsByRun={resumeErrorsByRun}
          subView={runSubView}
          inspectorOpen={runsInspectorOpen}
          onSelectRun={(id) => {
            pendingSelectedRunIdRef.current = null;
            setSelectedRunId(id);
          }}
          onSubViewChange={setRunSubView}
          onInspectorOpenChange={setRunsInspectorOpen}
          onEditRun={handleEditRun}
          onRunAgain={handleRunAgain}
          onActionComplete={refreshState}
        />
      )}

      {startModalTarget && (
        <StartRunModal
          key={startModalTarget.instanceId}
          target={startModalTarget}
          onClose={closeStartModal}
          onSubmit={handleStartModalSubmit}
        />
      )}
    </div>
  );
}

