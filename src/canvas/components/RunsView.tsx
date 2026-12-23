import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Code2,
  Network,
  Pause,
  Play,
  RotateCcw,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { supportsStageInstructions, type JsonObject } from "../../definition/types.js";
import type { MergedRunSummary } from "../../extension/server.js";
import type { RunTraceProjection } from "../../storage/trace-store.js";
import { api } from "../api.js";
import {
  findLastTraversedEdge,
  formatDurationShort,
  groupRunsIntoTargetStreams,
  projectVisitToRootStateId,
  stitchTargetTracesIntoRuns,
} from "../run-cycles.js";
import {
  computeStageMetrics,
  projectGateToRootStateId,
  type StageMetricStatus,
} from "../stage-metrics.js";
import { extractGateProposal } from "../gate-proposal.js";
import { NodeInspectorCard } from "./NodeInspectorCard.js";
import { StateMachineGraph } from "./StateMachineGraph.js";
import type { SubViewMode } from "./WorkflowView.js";

function formatRemaining(targetIso: string, nowMs: number): string {
  const diffSec = Math.max(0, Math.ceil((new Date(targetIso).getTime() - nowMs) / 1000));
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
}

function statusDotClass(status: string): string {
  if (status === "running" || status === "resuming") return "running";
  if (status === "paused" || status === "halted") return "paused";
  if (status === "succeeded" || status === "completed") return "succeeded";
  if (status === "failed" || status === "error" || status === "cancelled" || status === "blocked") {
    return "failed";
  }
  return "";
}

function stageMetricDotClass(status: StageMetricStatus): string {
  switch (status) {
    case "running":
      return "running";
    case "waiting":
      return "paused";
    case "completed":
      return "succeeded";
    case "failed":
      return "failed";
    case "pending":
      return "";
    default: {
      const _exhaustive: never = status;
      return _exhaustive;
    }
  }
}

interface SelectedStepRef {
  readonly runId: string;
  readonly visitIndex: number;
}

export function RunsView(props: {
  runs: readonly MergedRunSummary[];
  selectedRunId: string | null;
  selectedWorkflowName: string | null;
  tracesByRunId: Readonly<Record<string, RunTraceProjection>>;
  resumeErrorsByRun?: Readonly<Record<string, string | null>>;
  subView: SubViewMode;
  inspectorOpen: boolean;
  onSelectRun: (runId: string) => void;
  onSubViewChange: (mode: SubViewMode) => void;
  onInspectorOpenChange: (open: boolean) => void;
  onEditRun: (trace: RunTraceProjection) => Promise<void> | void;
  onRunAgain: (
    workflowName: string,
    prevVersion: string,
    inputs: JsonObject,
    prevStageOverrides?: Record<string, string>,
  ) => Promise<void> | void;
  onActionComplete: () => Promise<void>;
}) {
  const {
    runs,
    selectedRunId,
    selectedWorkflowName,
    tracesByRunId,
    resumeErrorsByRun,
    subView,
    inspectorOpen,
  } = props;

  const [nowMs, setNowMs] = useState(() => Date.now());
  const [runPickerOpen, setRunPickerOpen] = useState(false);
  const [showAllWorkflows, setShowAllWorkflows] = useState(false);
  const [stopMenuOpen, setStopMenuOpen] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionErrorsByRun, setActionErrorsByRun] = useState<Record<string, string | null>>({});

  const [expandedRuns, setExpandedRuns] = useState<Set<string>>(() => new Set());
  const [selectedStep, setSelectedStep] = useState<SelectedStepRef | null>(null);
  const [selectedStageId, setSelectedStageId] = useState<string | null>(null);
  const [drawerTab, setDrawerTab] = useState<"runs" | "stage">("runs");
  const [hideQuietRuns, setHideQuietRuns] = useState(false);

  const [gateNote, setGateNote] = useState("");
  const [manualOutcome, setManualOutcome] = useState("");
  const [manualOutputJson, setManualOutputJson] = useState("{}");
  const [overrideDrafts, setOverrideDrafts] = useState<Record<string, string>>({});
  const [overrideSavedKey, setOverrideSavedKey] = useState<string | null>(null);

  const pickerRef = useRef<HTMLDivElement | null>(null);
  const stopMenuRef = useRef<HTMLDivElement | null>(null);

  const allStreams = useMemo(() => groupRunsIntoTargetStreams(runs), [runs]);

  const selectedStream = useMemo(() => {
    if (!selectedRunId) return null;
    return allStreams.find((s) => s.executions.some((e) => e.runId === selectedRunId)) ?? null;
  }, [allStreams, selectedRunId]);

  const selectedSummary = useMemo(
    () =>
      selectedStream?.primaryExecution ??
      runs.find((r) => r.runId === selectedRunId) ??
      null,
    [selectedStream, runs, selectedRunId],
  );

  const orderedStreamTraces = useMemo(() => {
    if (!selectedStream) {
      const single = selectedRunId ? tracesByRunId[selectedRunId] : undefined;
      return single ? [single] : [];
    }
    const traces: RunTraceProjection[] = [];
    for (const exec of selectedStream.executions) {
      const t = tracesByRunId[exec.runId];
      if (t) traces.push(t);
    }
    return traces;
  }, [selectedStream, selectedRunId, tracesByRunId]);

  // Exact primary trace binding: NEVER fall back to an older execution's cached trace
  // for Edit / Run again / status actions.
  const primaryTrace = useMemo(() => {
    return selectedSummary ? (tracesByRunId[selectedSummary.runId] ?? null) : null;
  }, [selectedSummary, tracesByRunId]);

  // Filter target streams in picker by selected workflow unless "All workflows" is enabled or selected workflow has 0 targets
  const workflowStreams = useMemo(
    () =>
      selectedWorkflowName
        ? allStreams.filter((s) => s.workflowName === selectedWorkflowName)
        : allStreams,
    [allStreams, selectedWorkflowName],
  );
  const visiblePickerStreams =
    showAllWorkflows || workflowStreams.length === 0 ? allStreams : workflowStreams;

  // Tick countdown/dwell clock while an active wait or pending gate is present
  const hasActiveWait = Boolean(primaryTrace?.activeWait || selectedSummary?.activeWait);
  const hasActiveGate = Boolean(primaryTrace?.pendingGate || selectedSummary?.pendingGate);
  useEffect(() => {
    if (!hasActiveWait && !hasActiveGate) return;
    const t = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [hasActiveWait, hasActiveGate]);

  // Reset per-target UI state only when switching to a different target stream
  const activeTargetKey = selectedStream?.targetKey ?? selectedRunId ?? "";
  useEffect(() => {
    setSelectedStep(null);
    setSelectedStageId(null);
    setDrawerTab("runs");
    setExpandedRuns(new Set());
    setStopMenuOpen(false);
    setGateNote("");
    setManualOutcome("");
    setManualOutputJson("{}");
  }, [activeTargetKey]);

  // Close popovers on outside click / Escape
  useEffect(() => {
    const onPointerDown = (ev: MouseEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(ev.target as Node)) {
        setRunPickerOpen(false);
      }
      if (stopMenuRef.current && !stopMenuRef.current.contains(ev.target as Node)) {
        setStopMenuOpen(false);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        setRunPickerOpen(false);
        setStopMenuOpen(false);
        if (inspectorOpen) props.onInspectorOpenChange(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [inspectorOpen, props.onInspectorOpenChange]);

  const stitchedRuns = useMemo(
    () => stitchTargetTracesIntoRuns(orderedStreamTraces),
    [orderedStreamTraces],
  );

  const hasMultipleVersions = useMemo(
    () => new Set(stitchedRuns.map((r) => r.workflowVersion)).size > 1,
    [stitchedRuns],
  );

  const quietRunCount = useMemo(
    () => stitchedRuns.filter((r) => r.isQuiet).length,
    [stitchedRuns],
  );

  const displayedRuns = useMemo(() => {
    const list = hideQuietRuns ? stitchedRuns.filter((r) => !r.isQuiet) : stitchedRuns;
    return [...list].reverse();
  }, [stitchedRuns, hideQuietRuns]);

  const activeViewTrace = useMemo(() => {
    if (selectedStep && tracesByRunId[selectedStep.runId]) {
      return tracesByRunId[selectedStep.runId]!;
    }
    return primaryTrace ?? orderedStreamTraces[orderedStreamTraces.length - 1] ?? null;
  }, [selectedStep, tracesByRunId, primaryTrace, orderedStreamTraces]);

  const selectedVisit =
    selectedStep && tracesByRunId[selectedStep.runId]
      ? tracesByRunId[selectedStep.runId]!.visits[selectedStep.visitIndex] ?? null
      : null;

  const selectedVisitRunNum = useMemo(() => {
    if (!selectedStep) return null;
    for (const r of stitchedRuns) {
      if (
        r.steps.some(
          (s) => s.runId === selectedStep.runId && s.visitIndex === selectedStep.visitIndex,
        )
      ) {
        return r.runNumber;
      }
    }
    return null;
  }, [stitchedRuns, selectedStep]);

  const visitCounts = useMemo(() => {
    const map = new Map<string, number>();
    if (!activeViewTrace) return map;
    for (const v of activeViewTrace.visits) {
      if (v.submachinePath !== "root") continue;
      map.set(v.stateId, (map.get(v.stateId) ?? 0) + 1);
    }
    return map;
  }, [activeViewTrace]);

  const lastTraversedEdge = useMemo(() => {
    if (!activeViewTrace) return null;
    const upToIdx =
      selectedStep && selectedStep.runId === activeViewTrace.runId
        ? selectedStep.visitIndex
        : null;
    return findLastTraversedEdge(activeViewTrace.visits, upToIdx);
  }, [activeViewTrace, selectedStep]);

  const activeWait = primaryTrace?.activeWait ?? selectedSummary?.activeWait ?? null;
  const effectiveStatus = selectedSummary?.domainStatus ?? primaryTrace?.domainStatus ?? "unknown";
  const isRunning = effectiveStatus === "running" || effectiveStatus === "resuming";
  const isPaused = effectiveStatus === "paused" || effectiveStatus === "halted";
  const isTerminal =
    effectiveStatus === "succeeded" ||
    effectiveStatus === "completed" ||
    effectiveStatus === "failed" ||
    effectiveStatus === "error" ||
    effectiveStatus === "cancelled" ||
    effectiveStatus === "blocked" ||
    effectiveStatus === "exhausted";

  const waitCountdown =
    isRunning &&
    activeWait &&
    (!selectedStep || selectedStep.runId === primaryTrace?.runId)
      ? { stateId: activeWait.stateId, text: formatRemaining(activeWait.targetAt, nowMs) }
      : null;

  const toggleRunExpanded = (groupKey: string) => {
    setExpandedRuns((prev) => {
      const next = new Set(prev);
      if (next.has(groupKey)) next.delete(groupKey);
      else next.add(groupKey);
      return next;
    });
  };

  const handleSelectGraphNode = (stateId: string) => {
    if (!activeViewTrace) return;
    setSelectedStageId(stateId);
    setDrawerTab("stage");
    // Also highlight the latest step matching this stateId if one exists
    for (let i = activeViewTrace.visits.length - 1; i >= 0; i -= 1) {
      const v = activeViewTrace.visits[i]!;
      if (v.submachinePath === "root" && v.stateId === stateId) {
        setSelectedStep({ runId: activeViewTrace.runId, visitIndex: i });
        const ownerRun = stitchedRuns.find((r) =>
          r.steps.some((s) => s.runId === activeViewTrace.runId && s.visitIndex === i),
        );
        if (ownerRun) {
          setExpandedRuns((prev) => new Set(prev).add(ownerRun.groupKey));
        }
        break;
      }
    }
    props.onInspectorOpenChange(true);
  };

  const rawPendingGate = primaryTrace?.pendingGate ?? selectedSummary?.pendingGate ?? null;
  const activePendingGate = isPaused || isRunning ? rawPendingGate : null;
  const projectedGateStateId = activePendingGate
    ? projectGateToRootStateId(activePendingGate)
    : null;
  const requiresExplicitGateChoice =
    isPaused &&
    activePendingGate !== null &&
    (activePendingGate.kind === "session_task" ||
      activePendingGate.humanOnly === true ||
      activePendingGate.allowedOutcomes.length > 1);

  const gateProposal = useMemo(
    () =>
      activePendingGate?.kind === "checkpoint"
        ? extractGateProposal(activePendingGate.currentInput)
        : null,
    [activePendingGate],
  );

  const stageMetrics = useMemo(
    () => (activeViewTrace ? computeStageMetrics(activeViewTrace, nowMs) : []),
    [activeViewTrace, nowMs],
  );

  // Reset gate form drafts & stale errors whenever the active gate visitKey or selected run changes
  useEffect(() => {
    setGateNote("");
    setManualOutputJson("{}");
    if (activePendingGate && activePendingGate.allowedOutcomes.length > 0) {
      setManualOutcome(activePendingGate.allowedOutcomes[0]!);
    } else {
      setManualOutcome("");
    }
    const curRunId = selectedSummary?.runId;
    if (curRunId) {
      setActionErrorsByRun((prev) =>
        prev[curRunId] ? { ...prev, [curRunId]: null } : prev,
      );
    }
  }, [activePendingGate?.visitKey, selectedSummary?.runId]);

  const runAction = async (targetRunId: string, label: string, fn: () => Promise<void>) => {
    setBusyAction(label);
    setActionErrorsByRun((prev) => ({ ...prev, [targetRunId]: null }));
    setStopMenuOpen(false);
    try {
      await fn();
      await props.onActionComplete();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setActionErrorsByRun((prev) => ({ ...prev, [targetRunId]: msg }));
    } finally {
      setBusyAction(null);
    }
  };

  const activeErrorRunId = selectedSummary?.runId ?? selectedRunId;
  const currentActionError = activeErrorRunId ? actionErrorsByRun[activeErrorRunId] ?? null : null;
  const currentResumeError = activeErrorRunId ? resumeErrorsByRun?.[activeErrorRunId] ?? null : null;
  const displayedRunError = currentActionError ?? currentResumeError ?? null;

  const projectedReplayStateId = selectedVisit ? projectVisitToRootStateId(selectedVisit) : null;
  const projectedActiveStateId = useMemo(() => {
    if (!activeViewTrace || !isRunning) return null;
    if (selectedStep && selectedStep.runId !== primaryTrace?.runId) return null;
    if (
      activeViewTrace.currentStateId &&
      activeViewTrace.currentStateId in activeViewTrace.pinnedBundle.root.states
    ) {
      return activeViewTrace.currentStateId;
    }
    const latestVisit = activeViewTrace.visits[activeViewTrace.visits.length - 1];
    return latestVisit
      ? projectVisitToRootStateId(latestVisit)
      : activeViewTrace.currentStateId ?? null;
  }, [activeViewTrace, isRunning, selectedStep, primaryTrace?.runId]);

  if (runs.length === 0) {
    return (
      <div className="lm-empty-stage">
        <div className="lm-card" style={{ maxWidth: 420 }}>
          <div style={{ fontWeight: 600, marginBottom: 4 }}>No runs in this session yet</div>
          <div className="lm-muted">
            Switch to the <strong>Workflow</strong> tab and click <strong>Start Run…</strong> to launch a workflow execution.
          </div>
        </div>
      </div>
    );
  }

  const graphYamlCornerPill = (
    <div className="lm-corner-toggle" role="group" aria-label="Run representation">
      <button
        type="button"
        className={`lm-seg-btn ${subView === "graph" ? "active" : ""}`}
        onClick={() => props.onSubViewChange("graph")}
      >
        <Network size={12} />
        <span>Graph</span>
      </button>
      <button
        type="button"
        className={`lm-seg-btn ${subView === "yaml" ? "active" : ""}`}
        onClick={() => props.onSubViewChange("yaml")}
      >
        <Code2 size={12} />
        <span>YAML</span>
      </button>
    </div>
  );

  return (
    <div className="lm-scope-shell">
      {/* Run Sub-Bar: Run Switcher + Explicitly Bound Run Controls */}
      <div className="lm-run-subbar" role="region" aria-label="Selected run controls">
        <div className="lm-run-picker-wrap" ref={pickerRef}>
          <button
            type="button"
            className="lm-run-picker-btn"
            aria-expanded={runPickerOpen}
            aria-haspopup="listbox"
            onClick={() => setRunPickerOpen((v) => !v)}
          >
            <span className={`lm-status-dot ${statusDotClass(effectiveStatus)}`} />
            <span className="lm-run-picker-label">
              {selectedSummary?.displayLabel ?? selectedRunId?.slice(0, 8) ?? "Select run"}
            </span>
            <span className={`lm-badge ${statusDotClass(effectiveStatus)}`}>
              {effectiveStatus}
            </span>
            {stitchedRuns.length > 0 && (
              <span className="lm-muted lm-run-meta">
                Run {stitchedRuns.length}
              </span>
            )}
            {waitCountdown && (
              <span className="lm-muted lm-run-meta">
                · next run {waitCountdown.text}
              </span>
            )}
            <ChevronDown size={13} className="lm-muted" style={{ flexShrink: 0 }} />
          </button>

          {runPickerOpen && (
            <div className="lm-run-popover" role="listbox" aria-label="Tracked targets">
              <div className="lm-run-popover-head">
                <span style={{ fontWeight: 600, fontSize: 11.5 }}>
                  Targets ({visiblePickerStreams.length})
                </span>
                {selectedWorkflowName && allStreams.length > workflowStreams.length && (
                  <button
                    type="button"
                    className="lm-link-btn"
                    onClick={() => setShowAllWorkflows((v) => !v)}
                  >
                    {showAllWorkflows
                      ? `Only ${selectedWorkflowName}`
                      : `All workflows (${allStreams.length})`}
                  </button>
                )}
              </div>
              <div className="lm-run-popover-list">
                {visiblePickerStreams.map((stream) => {
                  const primary = stream.primaryExecution;
                  const isCurrent = selectedStream?.targetKey === stream.targetKey;
                  return (
                    <button
                      key={stream.targetKey}
                      type="button"
                      role="option"
                      aria-selected={isCurrent}
                      className={`lm-run-popover-item ${isCurrent ? "selected" : ""}`}
                      onClick={() => {
                        props.onSelectRun(primary.runId);
                        setRunPickerOpen(false);
                      }}
                    >
                      <div className="lm-row" style={{ justifyContent: "space-between", width: "100%" }}>
                        <div className="lm-row" style={{ gap: 6, minWidth: 0 }}>
                          <span className={`lm-status-dot ${statusDotClass(primary.domainStatus)}`} />
                          <span
                            style={{
                              fontWeight: 600,
                              fontSize: 12,
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {stream.displayLabel}
                          </span>
                        </div>
                        <span className={`lm-badge ${statusDotClass(primary.domainStatus)}`}>
                          {primary.domainStatus}
                        </span>
                      </div>
                      <div className="lm-row" style={{ justifyContent: "space-between", width: "100%", fontSize: 11 }}>
                        <span className="lm-muted">
                          {stream.workflowName} v{primary.workflowVersion} · {stream.totalVisitCount} steps
                          {stream.totalWakeCount > 0 ? ` · ${stream.totalWakeCount} wakes` : ""}
                        </span>
                        <span className="lm-muted">
                          {new Date(stream.latestUpdatedAt).toLocaleTimeString([], {
                            hour: "2-digit",
                            minute: "2-digit",
                          })}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* Controls bound strictly to selectedSummary */}
        {selectedSummary && (
          <div className="lm-run-controls">
            {(isRunning || isPaused) && (primaryTrace || selectedSummary.hasTrace) && (
              <button
                type="button"
                className="lm-btn"
                disabled={busyAction !== null || !primaryTrace}
                title={
                  primaryTrace
                    ? "Edit inputs and schedule in place"
                    : "Loading run details…"
                }
                onClick={() => {
                  if (!primaryTrace) return;
                  const targetRunId = selectedSummary.runId;
                  setActionErrorsByRun((prev) => ({ ...prev, [targetRunId]: null }));
                  Promise.resolve(props.onEditRun(primaryTrace)).catch((err) => {
                    const msg = err instanceof Error ? err.message : String(err);
                    setActionErrorsByRun((prev) => ({ ...prev, [targetRunId]: msg }));
                  });
                }}
              >
                <SlidersHorizontal size={13} strokeWidth={1.9} />
                <span>Edit…</span>
              </button>
            )}

            {isRunning && (
              <button
                type="button"
                className="lm-btn"
                disabled={busyAction !== null}
                onClick={() =>
                  runAction(selectedSummary.runId, "pause", async () => {
                    await api.pauseRun(selectedSummary.runId);
                  })
                }
              >
                <Pause size={11} fill="currentColor" strokeWidth={0} />
                <span>{busyAction === "pause" ? "Pausing…" : "Pause"}</span>
              </button>
            )}

            {requiresExplicitGateChoice && activePendingGate ? (
              <button
                type="button"
                className="lm-btn primary"
                disabled={busyAction !== null}
                onClick={() => {
                  setSelectedStageId(projectedGateStateId ?? activePendingGate.stateId);
                  setDrawerTab("stage");
                  props.onInspectorOpenChange(true);
                }}
              >
                <Check size={13} strokeWidth={2.2} />
                <span>Review Gate…</span>
              </button>
            ) : (
              isPaused &&
              selectedSummary.canResume && (
                <button
                  type="button"
                  className="lm-btn primary"
                  disabled={busyAction !== null}
                  onClick={() =>
                    runAction(selectedSummary.runId, "resume", async () => {
                      await api.resumeRun(selectedSummary.runId);
                    })
                  }
                >
                  <Play size={11} fill="currentColor" strokeWidth={0} />
                  <span>{busyAction === "resume" ? "Resuming…" : "Resume"}</span>
                </button>
              )
            )}

            {(isRunning || isPaused) && (
              <div className="lm-stop-menu-wrap" ref={stopMenuRef}>
                <button
                  type="button"
                  className="lm-btn danger"
                  disabled={busyAction !== null}
                  aria-expanded={stopMenuOpen}
                  aria-haspopup="menu"
                  onClick={() => setStopMenuOpen((v) => !v)}
                >
                  <span className="lm-stop-glyph" aria-hidden="true" />
                  <span>{busyAction === "stop" || busyAction === "cancel" ? "Stopping…" : "Stop"}</span>
                  <ChevronDown size={13} strokeWidth={2} />
                </button>
                {stopMenuOpen && (
                  <div className="lm-stop-popover" role="menu">
                    {selectedSummary.hasTrace && selectedSummary.scheduleState?.kind === "armed" && (
                      <button
                        type="button"
                        role="menuitem"
                        className="lm-stop-option"
                        onClick={() =>
                          runAction(selectedSummary.runId, "stop", async () => {
                            const res = await api.stopSchedule(selectedSummary.runId);
                            if (!res.stopped) {
                              throw new Error("Schedule was already inactive or could not be stopped.");
                            }
                          })
                        }
                      >
                        <div style={{ fontWeight: 600, fontSize: 12 }}>Stop after current run</div>
                        <div className="lm-muted" style={{ fontSize: 11 }}>
                          Exits cleanly on the next scheduled check.
                        </div>
                      </button>
                    )}
                    <button
                      type="button"
                      role="menuitem"
                      className="lm-stop-option danger"
                      onClick={() =>
                        runAction(selectedSummary.runId, "cancel", async () => {
                          const res = await api.cancelRun(selectedSummary.runId);
                          if (!res.cancelled) {
                            throw new Error("Run could not be cancelled (it may have already settled).");
                          }
                        })
                      }
                    >
                      <div style={{ fontWeight: 600, fontSize: 12 }}>Cancel run immediately</div>
                      <div className="lm-muted" style={{ fontSize: 11 }}>
                        Halts execution right away.
                      </div>
                    </button>
                  </div>
                )}
              </div>
            )}

            {isTerminal && primaryTrace && (
              <button
                type="button"
                className="lm-btn"
                onClick={() => {
                  const targetRunId = primaryTrace.runId;
                  setActionErrorsByRun((prev) => ({ ...prev, [targetRunId]: null }));
                  Promise.resolve(
                    props.onRunAgain(
                      primaryTrace.workflowName,
                      primaryTrace.workflowVersion,
                      primaryTrace.inputs,
                      primaryTrace.stageInstructionOverrides,
                    ),
                  ).catch((err) => {
                    const msg = err instanceof Error ? err.message : String(err);
                    setActionErrorsByRun((prev) => ({ ...prev, [targetRunId]: msg }));
                  });
                }}
              >
                <RotateCcw size={13} strokeWidth={1.9} />
                <span>Run again</span>
              </button>
            )}
          </div>
        )}
      </div>

      {displayedRunError && (
        <div className="lm-bar-error" role="alert">
          <span>{displayedRunError}</span>
          {currentActionError && activeErrorRunId && (
            <button
              type="button"
              className="lm-icon-btn"
              onClick={() =>
                setActionErrorsByRun((prev) => ({ ...prev, [activeErrorRunId]: null }))
              }
              aria-label="Dismiss error"
            >
              <X size={13} />
            </button>
          )}
        </div>
      )}

      <div className="lm-main">
        <div className="lm-canvas-wrap">
          {activeViewTrace ? (
            subView === "graph" ? (
              <StateMachineGraph
                definition={activeViewTrace.pinnedBundle.root}
                activeStateId={
                  activeViewTrace.runId === selectedSummary?.runId
                    ? projectedActiveStateId
                    : null
                }
                replayStateId={projectedReplayStateId}
                selectedStateId={selectedStageId ?? projectedReplayStateId}
                lastTraversedEdge={lastTraversedEdge}
                visitCounts={visitCounts}
                waitCountdown={
                  activeViewTrace.runId === selectedSummary?.runId ? waitCountdown : null
                }
                pendingGate={
                  activeViewTrace.runId === selectedSummary?.runId ? activePendingGate : null
                }
                onSelectState={handleSelectGraphNode}
                onClearSelection={() => {
                  setSelectedStep(null);
                  setSelectedStageId(null);
                }}
                topRightOverlay={graphYamlCornerPill}
              />
            ) : (
              <div className="lm-yaml-stage">
                <div className="lm-yaml-toolbar">
                  <span className="lm-muted" style={{ fontSize: 11.5 }}>
                    Pinned run YAML (read-only) · {activeViewTrace.workflowName} v
                    {activeViewTrace.workflowVersion} · {activeViewTrace.bundleDigest.slice(0, 10)}
                  </span>
                  {graphYamlCornerPill}
                </div>
                <textarea
                  className="lm-yaml-editor"
                  value={activeViewTrace.pinnedBundle.rootYaml}
                  readOnly
                  spellCheck={false}
                  aria-label="Pinned run YAML definition"
                />
              </div>
            )
          ) : (
            <div className="lm-empty-stage">
              <div className="lm-card" style={{ maxWidth: 400 }}>
                <div style={{ fontWeight: 600, marginBottom: 4 }}>No local trace available</div>
                <div className="lm-muted">
                  This run was recorded by the SDK without a local Loadmaster trace projection.
                </div>
              </div>
            </div>
          )}
        </div>

        {inspectorOpen && activeViewTrace && (() => {
          const inspectedStateId =
            selectedStageId ??
            (activeViewTrace.runId === primaryTrace?.runId ? projectedGateStateId : null) ??
            projectedReplayStateId ??
            activeViewTrace.pinnedBundle.root.initial;
          const inspectedState =
            Object.hasOwn(activeViewTrace.pinnedBundle.root.states, inspectedStateId)
              ? activeViewTrace.pinnedBundle.root.states[inspectedStateId]!
              : null;
          const isViewingPrimary = primaryTrace !== null && activeViewTrace.runId === primaryTrace.runId;
          const gateMatchesInspected =
            isViewingPrimary &&
            activePendingGate !== null &&
            projectedGateStateId === inspectedStateId;
          const supportsInstructions =
            inspectedState !== null && supportsStageInstructions(inspectedState);
          const defaultStageInstructions =
            inspectedState?.type === "session_task" || inspectedState?.type === "agent_pool"
              ? inspectedState.instructions
              : inspectedState?.type === "checkpoint"
                ? inspectedState.instructions ?? ""
                : "";
          const overrideKey = `${activeViewTrace.runId}:${inspectedStateId}`;
          const savedOverride = primaryTrace?.stageInstructionOverrides?.[inspectedStateId];
          const currentOverrideDraft =
            overrideDrafts[overrideKey] ?? savedOverride ?? defaultStageInstructions;
          const isOverrideDirty =
            overrideDrafts[overrideKey] !== undefined &&
            overrideDrafts[overrideKey] !== (savedOverride ?? defaultStageInstructions);

          return (
            <aside className="lm-inspector lm-history-inspector" aria-label="Runs and stage detail">
              <div className="lm-inspector-header">
                <div className="lm-drawer-tabs" role="tablist" aria-label="Drawer view">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={drawerTab === "runs"}
                    className={`lm-seg-btn ${drawerTab === "runs" ? "active" : ""}`}
                    onClick={() => setDrawerTab("runs")}
                  >
                    Runs ({stitchedRuns.length})
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={drawerTab === "stage"}
                    className={`lm-seg-btn ${drawerTab === "stage" ? "active" : ""}`}
                    onClick={() => setDrawerTab("stage")}
                  >
                    Stage
                    {activePendingGate && isViewingPrimary && (
                      <span className="lm-status-dot paused" style={{ marginLeft: 4 }} />
                    )}
                  </button>
                </div>
                <div className="lm-row" style={{ gap: 6 }}>
                  {drawerTab === "runs" && quietRunCount > 0 && (
                    <button
                      type="button"
                      className="lm-link-btn"
                      onClick={() => setHideQuietRuns((v) => !v)}
                    >
                      {hideQuietRuns
                        ? `Show all (${stitchedRuns.length})`
                        : `Hide unchanged (${quietRunCount})`}
                    </button>
                  )}
                  <button
                    type="button"
                    className="lm-icon-btn"
                    onClick={() => props.onInspectorOpenChange(false)}
                    aria-label="Close runs panel"
                    title="Close (Esc)"
                  >
                    <X size={14} />
                  </button>
                </div>
              </div>

              {isViewingPrimary && activePendingGate && (!gateMatchesInspected || drawerTab !== "stage") && (
                <div className="lm-gate-banner">
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 600, fontSize: 11.5 }}>
                      {activePendingGate.kind === "checkpoint"
                        ? `Action required: ${activePendingGate.stateId}`
                        : `Waiting on session: ${activePendingGate.stateId}`}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="lm-btn primary"
                    style={{ padding: "3px 9px", minHeight: 24, fontSize: 11 }}
                    onClick={() => {
                      setSelectedStageId(projectedGateStateId ?? activePendingGate.stateId);
                      setDrawerTab("stage");
                    }}
                  >
                    Review
                  </button>
                </div>
              )}

              {drawerTab === "stage" ? (
                <div className="lm-inspector-body">
                  {gateMatchesInspected && activePendingGate && primaryTrace && (
                    <div className="lm-gate-card">
                      <div className="lm-row" style={{ justifyContent: "space-between", marginBottom: 6 }}>
                        <span className="lm-badge paused">
                          {activePendingGate.kind === "checkpoint"
                            ? activePendingGate.humanOnly
                              ? "Human Confirmation Required"
                              : "Human Review Gate"
                            : "Waiting on Session Stage"}
                        </span>
                        <span className="lm-muted" style={{ fontSize: 11 }}>
                          {formatDurationShort(
                            Math.max(0, nowMs - Date.parse(activePendingGate.enteredAt)),
                          )}
                        </span>
                      </div>

                      {activePendingGate.kind === "checkpoint" ? (
                        <div className="lm-stack" style={{ gap: 8 }}>
                          <div style={{ fontSize: 12, lineHeight: 1.45 }}>
                            {activePendingGate.prompt ??
                              "Review the completed stage output and choose how to proceed."}
                          </div>

                          {gateProposal &&
                            (gateProposal.fields.length > 0 ||
                              gateProposal.proposedActions.length > 0 ||
                              gateProposal.proposedReplies.length > 0 ||
                              gateProposal.warnings.length > 0) && (
                              <div
                                className="lm-stack"
                                style={{
                                  gap: 6,
                                  padding: "8px 10px",
                                  borderRadius: 6,
                                  border: "1px solid var(--lm-border)",
                                  background: "var(--lm-bg-subtle, rgba(127,127,127,0.06))",
                                }}
                              >
                                <span className="lm-inspector-sublabel">Pinned Proposal Details</span>

                                {gateProposal.warnings.length > 0 && (
                                  <div
                                    style={{
                                      fontSize: 11.5,
                                      padding: "6px 8px",
                                      borderRadius: 4,
                                      border: "1px solid var(--lm-warn-border, #d29922)",
                                      lineHeight: 1.4,
                                    }}
                                  >
                                    {gateProposal.warnings.map((w, idx) => (
                                      <div key={idx}>{w}</div>
                                    ))}
                                  </div>
                                )}

                                {gateProposal.fields.map((f) => (
                                  <div key={f.label} style={{ fontSize: 11.5, lineHeight: 1.4 }}>
                                    <span className="lm-muted">{f.label}: </span>
                                    {f.monospace ? (
                                      <code style={{ wordBreak: "break-all" }}>{f.value}</code>
                                    ) : (
                                      <span>{f.value}</span>
                                    )}
                                  </div>
                                ))}

                                {gateProposal.openAssumptions.length > 0 && (
                                  <div style={{ fontSize: 11.5 }}>
                                    <div className="lm-muted">Open Assumptions:</div>
                                    <ul style={{ margin: "3px 0 0 16px", padding: 0 }}>
                                      {gateProposal.openAssumptions.map((a, idx) => (
                                        <li key={idx}>{a}</li>
                                      ))}
                                    </ul>
                                  </div>
                                )}

                                {gateProposal.proposedActions.length > 0 && (
                                  <div style={{ fontSize: 11.5 }}>
                                    <div className="lm-muted">Proposed Actions:</div>
                                    <ul style={{ margin: "3px 0 0 16px", padding: 0 }}>
                                      {gateProposal.proposedActions.map((act, idx) => (
                                        <li key={idx}>{act}</li>
                                      ))}
                                    </ul>
                                  </div>
                                )}

                                {gateProposal.proposedReplies.length > 0 && (
                                  <div className="lm-stack" style={{ gap: 4, fontSize: 11.5 }}>
                                    <div className="lm-muted">Proposed PR Replies:</div>
                                    {gateProposal.proposedReplies.map((rep, idx) => (
                                      <div
                                        key={`${rep.threadId}-${idx}`}
                                        style={{
                                          padding: "5px 7px",
                                          borderRadius: 4,
                                          border: "1px solid var(--lm-border)",
                                        }}
                                      >
                                        <div className="lm-muted" style={{ fontSize: 11 }}>
                                          Thread: <code>{rep.threadId}</code>
                                          {rep.commentId ? (
                                            <>
                                              {" "}
                                              · Comment: <code>{rep.commentId}</code>
                                            </>
                                          ) : null}
                                        </div>
                                        <div style={{ whiteSpace: "pre-wrap", marginTop: 2 }}>
                                          {rep.body}
                                        </div>
                                      </div>
                                    ))}
                                  </div>
                                )}

                                {gateProposal.rawJson && (
                                  <details>
                                    <summary
                                      className="lm-muted"
                                      style={{ cursor: "pointer", fontSize: 11 }}
                                    >
                                      Raw Pinned Payload (JSON)
                                    </summary>
                                    <pre className="lm-pre" style={{ marginTop: 4 }}>
                                      {gateProposal.rawJson}
                                    </pre>
                                  </details>
                                )}
                              </div>
                            )}

                          <label className="lm-stack" style={{ gap: 4 }}>
                            <span className="lm-inspector-sublabel">Handoff Note (optional)</span>
                            <textarea
                              className="lm-stage-textarea"
                              rows={2}
                              placeholder="Optional feedback or instructions for the next stage…"
                              value={gateNote}
                              onChange={(ev) => setGateNote(ev.target.value)}
                            />
                          </label>

                          <div className="lm-gate-actions">
                            {activePendingGate.allowedOutcomes.map((outcome) => {
                              const opt = activePendingGate.options?.[outcome];
                              const btnClass =
                                opt?.style === "primary"
                                  ? "lm-btn primary"
                                  : opt?.style === "danger"
                                    ? "lm-btn danger"
                                    : "lm-btn";
                              return (
                                <button
                                  key={outcome}
                                  type="button"
                                  className={btnClass}
                                  disabled={busyAction !== null}
                                  title={opt?.description}
                                  onClick={() =>
                                    runAction(primaryTrace.runId, `gate:${outcome}`, async () => {
                                      await api.resolveRunGate(primaryTrace.runId, {
                                        visitKey: activePendingGate.visitKey,
                                        outcome,
                                        note: gateNote.trim() || undefined,
                                      });
                                      setGateNote("");
                                    })
                                  }
                                >
                                  {busyAction === `gate:${outcome}`
                                    ? "Submitting…"
                                    : opt?.label ?? outcome}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      ) : (
                        <div className="lm-stack" style={{ gap: 8 }}>
                          <div style={{ fontSize: 12, lineHeight: 1.45 }}>
                            Waiting on session stage:{" "}
                            <strong>{inspectedState?.title ?? activePendingGate.stateId}</strong>.
                            The owning session will advance this stage via{" "}
                            <code>loadmaster_complete_stage</code>.
                          </div>

                          {activePendingGate.effectiveInstructions && (
                            <details open>
                              <summary className="lm-inspector-sublabel" style={{ cursor: "pointer" }}>
                                Effective Instructions Sent to Session
                              </summary>
                              <pre className="lm-pre" style={{ marginTop: 4 }}>
                                {activePendingGate.effectiveInstructions}
                              </pre>
                            </details>
                          )}

                          <details className="lm-manual-complete">
                            <summary className="lm-link-btn" style={{ cursor: "pointer" }}>
                              Complete manually…
                            </summary>
                            <div className="lm-stack" style={{ gap: 6, marginTop: 8 }}>
                              <label className="lm-stack" style={{ gap: 3 }}>
                                <span className="lm-inspector-sublabel">Outcome</span>
                                <select
                                  className="lm-select"
                                  value={manualOutcome || activePendingGate.allowedOutcomes[0] || ""}
                                  onChange={(ev) => setManualOutcome(ev.target.value)}
                                >
                                  {activePendingGate.allowedOutcomes.map((o) => (
                                    <option key={o} value={o}>
                                      {o}
                                    </option>
                                  ))}
                                </select>
                              </label>
                              <label className="lm-stack" style={{ gap: 3 }}>
                                <span className="lm-inspector-sublabel">Output JSON</span>
                                <textarea
                                  className="lm-stage-textarea"
                                  rows={3}
                                  value={manualOutputJson}
                                  onChange={(ev) => setManualOutputJson(ev.target.value)}
                                />
                              </label>
                              <button
                                type="button"
                                className="lm-btn primary"
                                disabled={busyAction !== null}
                                onClick={() =>
                                  runAction(primaryTrace.runId, "gate:manual", async () => {
                                    let parsedOutput: JsonObject = {};
                                    const trimmed = manualOutputJson.trim();
                                    if (trimmed.length > 0) {
                                      const parsed: unknown = JSON.parse(trimmed);
                                      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                                        throw new Error("Manual output must be a JSON object.");
                                      }
                                      parsedOutput = parsed as JsonObject;
                                    }
                                    await api.resolveRunGate(primaryTrace.runId, {
                                      visitKey: activePendingGate.visitKey,
                                      outcome:
                                        manualOutcome || activePendingGate.allowedOutcomes[0]!,
                                      output: parsedOutput,
                                    });
                                    setManualOutputJson("{}");
                                  })
                                }
                              >
                                {busyAction === "gate:manual" ? "Completing…" : "Complete Stage"}
                              </button>
                            </div>
                          </details>
                        </div>
                      )}
                    </div>
                  )}

                  {supportsInstructions && isViewingPrimary && !isTerminal && primaryTrace && (
                    <div className="lm-stage-override-card">
                      <div className="lm-row" style={{ justifyContent: "space-between", marginBottom: 6 }}>
                        <span className="lm-inspector-sublabel">Instructions for this Run</span>
                        {savedOverride !== undefined && (
                          <span className="lm-badge running">Customized</span>
                        )}
                      </div>
                      <textarea
                        className="lm-stage-textarea"
                        rows={4}
                        value={currentOverrideDraft}
                        onChange={(ev) => {
                          const val = ev.target.value;
                          setOverrideDrafts((prev) => ({ ...prev, [overrideKey]: val }));
                          if (overrideSavedKey === overrideKey) setOverrideSavedKey(null);
                        }}
                      />
                      <div className="lm-row" style={{ gap: 6, marginTop: 6, justifyContent: "flex-end" }}>
                        {overrideSavedKey === overrideKey && (
                          <span className="lm-muted" style={{ fontSize: 11, marginRight: "auto" }}>
                            Saved for this run
                          </span>
                        )}
                        {savedOverride !== undefined && (
                          <button
                            type="button"
                            className="lm-btn"
                            disabled={busyAction !== null}
                            onClick={() =>
                              runAction(primaryTrace.runId, "override:reset", async () => {
                                await api.updateStageInstructions(
                                  primaryTrace.runId,
                                  inspectedStateId,
                                  null,
                                );
                                setOverrideDrafts((prev) => {
                                  const next = { ...prev };
                                  delete next[overrideKey];
                                  return next;
                                });
                                setOverrideSavedKey(null);
                              })
                            }
                          >
                            Reset to default
                          </button>
                        )}
                        <button
                          type="button"
                          className="lm-btn primary"
                          disabled={busyAction !== null || (!isOverrideDirty && savedOverride === undefined && currentOverrideDraft === defaultStageInstructions)}
                          onClick={() =>
                            runAction(primaryTrace.runId, "override:save", async () => {
                              await api.updateStageInstructions(
                                primaryTrace.runId,
                                inspectedStateId,
                                currentOverrideDraft.trim() || null,
                              );
                              setOverrideSavedKey(overrideKey);
                            })
                          }
                        >
                          {busyAction === "override:save" ? "Saving…" : "Save for this run"}
                        </button>
                      </div>
                    </div>
                  )}

                  {inspectedState && (
                    <div style={{ marginTop: 10 }}>
                      <NodeInspectorCard
                        stateId={inspectedStateId}
                        state={inspectedState}
                        isInitial={inspectedStateId === activeViewTrace.pinnedBundle.root.initial}
                        onSelectState={(nextId) => setSelectedStageId(nextId)}
                      />
                    </div>
                  )}
                </div>
              ) : (
                <>
                  <div className="lm-history-runs-pane">
                    {primaryTrace?.error && (
                      <div className="lm-inline-error" style={{ marginBottom: 8 }}>
                        <strong>Run error:</strong> {primaryTrace.error}
                      </div>
                    )}

                    {stageMetrics.length > 0 && (
                      <details className="lm-stage-metrics" style={{ marginBottom: 10 }}>
                        <summary className="lm-stage-metrics-summary">
                          <span className="lm-row" style={{ gap: 5 }}>
                            <Clock size={12} />
                            <span>Stage Timing ({stageMetrics.length})</span>
                          </span>
                        </summary>
                        <div className="lm-stage-metrics-list">
                          {stageMetrics.map((m) => (
                            <button
                              key={m.stageId}
                              type="button"
                              className="lm-stage-metric-row"
                              onClick={() => {
                                setSelectedStageId(m.stateIds[0] ?? null);
                                setDrawerTab("stage");
                              }}
                            >
                              <div className="lm-row" style={{ gap: 6, minWidth: 0 }}>
                                <span className={`lm-status-dot ${stageMetricDotClass(m.status)}`} />
                                <span
                                  style={{
                                    fontSize: 11.5,
                                    fontWeight: 500,
                                    overflow: "hidden",
                                    textOverflow: "ellipsis",
                                    whiteSpace: "nowrap",
                                  }}
                                >
                                  {m.label}
                                </span>
                                {m.passCount > 1 && (
                                  <span className="lm-muted" style={{ fontSize: 10.5 }}>
                                    ×{m.passCount}
                                  </span>
                                )}
                              </div>
                              <span className="lm-muted" style={{ fontSize: 11, flexShrink: 0 }}>
                                {formatDurationShort(m.totalDurationMs)}
                              </span>
                            </button>
                          ))}
                        </div>
                      </details>
                    )}

                    {displayedRuns.length === 0 ? (
                      <div className="lm-muted" style={{ fontSize: 12 }}>
                        {stitchedRuns.length === 0
                          ? "Waiting for first step…"
                          : "All runs so far were unchanged."}
                      </div>
                    ) : (
                      <div className="lm-stack" style={{ gap: 6 }}>
                        {displayedRuns.map((run) => {
                          const isExpanded = expandedRuns.has(run.groupKey);
                          const hasSelectedStep =
                            selectedStep !== null &&
                            run.steps.some(
                              (s) =>
                                s.runId === selectedStep.runId &&
                                s.visitIndex === selectedStep.visitIndex,
                            );
                          return (
                            <div
                              key={run.groupKey}
                              className={`lm-run-group ${isExpanded ? "expanded" : ""} ${hasSelectedStep ? "has-selected" : ""}`}
                            >
                              <button
                                type="button"
                                className="lm-run-group-header"
                                onClick={() => toggleRunExpanded(run.groupKey)}
                                aria-expanded={isExpanded}
                              >
                                <div className="lm-row" style={{ gap: 6 }}>
                                  {isExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                                  <span style={{ fontWeight: 600, fontSize: 12 }}>
                                    Run #{run.runNumber}
                                  </span>
                                  {hasMultipleVersions && (
                                    <span className="lm-muted" style={{ fontSize: 10.5 }}>
                                      v{run.workflowVersion}
                                    </span>
                                  )}
                                  <span className="lm-muted" style={{ fontSize: 11 }}>
                                    {run.steps.length} step{run.steps.length === 1 ? "" : "s"}
                                  </span>
                                </div>
                                <div className="lm-row" style={{ gap: 6 }}>
                                  <span className="lm-muted" style={{ fontSize: 11 }}>
                                    {new Date(run.startedAt).toLocaleTimeString([], {
                                      hour: "2-digit",
                                      minute: "2-digit",
                                    })}
                                  </span>
                                  <span className={`lm-badge ${run.badgeVariant}`}>
                                    {run.outcomeLabel}
                                  </span>
                                </div>
                              </button>

                              {isExpanded && (
                                <div className="lm-run-group-steps">
                                  {run.steps.map((step) => {
                                    const isSelected =
                                      selectedStep?.runId === step.runId &&
                                      selectedStep?.visitIndex === step.visitIndex;
                                    const isSub = step.visit.submachinePath !== "root";
                                    return (
                                      <button
                                        key={`${step.runId}:${step.visit.visitKey}`}
                                        type="button"
                                        className={`lm-step-row ${isSelected ? "selected" : ""}`}
                                        style={isSub ? { paddingLeft: 20 } : undefined}
                                        onClick={() =>
                                          setSelectedStep({
                                            runId: step.runId,
                                            visitIndex: step.visitIndex,
                                          })
                                        }
                                      >
                                        <div className="lm-row" style={{ gap: 6, minWidth: 0 }}>
                                          <span className="lm-muted" style={{ fontSize: 11 }}>
                                            {step.stepNumber}.
                                          </span>
                                          <span
                                            style={{
                                              fontWeight: 600,
                                              fontSize: 12,
                                              overflow: "hidden",
                                              textOverflow: "ellipsis",
                                              whiteSpace: "nowrap",
                                            }}
                                          >
                                            {step.visit.stateId}
                                          </span>
                                        </div>
                                        <div className="lm-row" style={{ gap: 6, flexShrink: 0 }}>
                                          <span className="lm-muted" style={{ fontSize: 11 }}>
                                            {formatDurationShort(step.visit.durationMs)}
                                          </span>
                                          <span
                                            className={`lm-badge ${
                                              step.visit.outcome === "failure" ||
                                              step.visit.outcome === "failed"
                                                ? "failed"
                                                : step.visit.wakeReceipt
                                                  ? "succeeded"
                                                  : ""
                                            }`}
                                          >
                                            {step.visit.outcome || "running"}
                                          </span>
                                        </div>
                                      </button>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  <div className="lm-history-detail-pane">
                    {selectedVisit ? (
                      <div className="lm-stack" style={{ gap: 8 }}>
                        <div className="lm-row" style={{ justifyContent: "space-between" }}>
                          <span style={{ fontWeight: 600, fontSize: 12 }}>
                            Step: {selectedVisit.stateId}
                            {selectedVisitRunNum !== null ? ` (Run #${selectedVisitRunNum})` : ""}
                          </span>
                          <span className="lm-muted" style={{ fontSize: 11 }}>
                            {formatDurationShort(selectedVisit.durationMs)}
                          </span>
                        </div>

                        {selectedVisit.error && (
                          <div className="lm-inline-error">{selectedVisit.error}</div>
                        )}

                        {selectedVisit.metadata && Object.keys(selectedVisit.metadata).length > 0 && (
                          <div className="lm-stack" style={{ gap: 3 }}>
                            <div className="lm-inspector-sublabel">Metadata</div>
                            <pre className="lm-pre">
                              {JSON.stringify(selectedVisit.metadata, null, 2)}
                            </pre>
                          </div>
                        )}

                        {selectedVisit.effectiveInstructions && (
                          <details>
                            <summary className="lm-inspector-sublabel" style={{ cursor: "pointer" }}>
                              Effective Instructions
                            </summary>
                            <pre className="lm-pre" style={{ marginTop: 4 }}>
                              {selectedVisit.effectiveInstructions}
                            </pre>
                          </details>
                        )}

                        {selectedVisit.wakeReceipt && (
                          <div className="lm-stack" style={{ gap: 3 }}>
                            <div className="lm-inspector-sublabel">Wake Receipt</div>
                            <pre className="lm-pre">
                              {JSON.stringify(selectedVisit.wakeReceipt, null, 2)}
                            </pre>
                          </div>
                        )}

                        {selectedVisit.input !== undefined && (
                          <div className="lm-stack" style={{ gap: 3 }}>
                            <div className="lm-inspector-sublabel">Input</div>
                            <pre className="lm-pre">
                              {JSON.stringify(selectedVisit.input, null, 2)}
                            </pre>
                          </div>
                        )}

                        {selectedVisit.output !== undefined && (
                          <div className="lm-stack" style={{ gap: 3 }}>
                            <div className="lm-inspector-sublabel">Output</div>
                            <pre className="lm-pre">
                              {JSON.stringify(selectedVisit.output, null, 2)}
                            </pre>
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="lm-muted" style={{ fontSize: 12, lineHeight: 1.5 }}>
                        Click a run to expand its steps, or click any graph node to inspect its stage controls and instructions.
                      </div>
                    )}
                  </div>
                </>
              )}
            </aside>
          );
        })()}
      </div>
    </div>
  );
}
