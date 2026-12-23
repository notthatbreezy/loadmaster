import type {
  JsonObject,
  StageCategory,
  StateDefinition,
  StateMachineDefinition,
} from "../definition/types.js";
import type { PendingGateInfo, RunTraceProjection } from "../storage/trace-store.js";

export type StageMetricStatus = "completed" | "running" | "waiting" | "failed" | "pending";

export interface StageMetricRow {
  readonly stageId: string;
  readonly label: string;
  readonly category: StageCategory | null;
  readonly stateIds: readonly string[];
  readonly totalDurationMs: number;
  readonly passCount: number;
  readonly status: StageMetricStatus;
  readonly latestMetadata?: JsonObject;
}

function humanizeId(id: string): string {
  return id
    .split(/[_-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function inferCategory(state: StateDefinition): StageCategory | null {
  if (state.stage?.category) return state.stage.category;
  switch (state.type) {
    case "session_task":
      return "agent";
    case "agent_pool":
      return "sot_review";
    case "checkpoint":
      return "human_gate";
    case "wait":
    case "submachine":
      return "watch";
    case "action":
    case "decision":
    case "terminal":
      return "action";
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}

/**
 * Projects a PendingGateInfo onto its enclosing root state ID so submachine
 * gates surface cleanly on the root graph, stage metrics, and Stage drawer.
 */
export function projectGateToRootStateId(gate: PendingGateInfo): string {
  if (gate.submachinePath === "root") return gate.stateId;
  const rest = gate.submachinePath.startsWith("root/")
    ? gate.submachinePath.slice("root/".length)
    : gate.submachinePath;
  const firstSegment = rest.split("/")[0] ?? "";
  const rootState = firstSegment.split(":")[0] ?? "";
  return rootState || gate.stateId;
}

/**
 * Rolls up root-level visits and any active pendingGate dwell time into ordered
 * stage telemetry rows for the Runs drawer.
 */
export function computeStageMetrics(
  trace: Pick<
    RunTraceProjection,
    "pinnedBundle" | "visits" | "pendingGate" | "currentStateId" | "domainStatus"
  >,
  nowMs: number = Date.now(),
): StageMetricRow[] {
  const def: StateMachineDefinition = trace.pinnedBundle.root;
  const order: string[] = [];
  const stageMap = new Map<
    string,
    {
      stageId: string;
      label: string;
      category: StageCategory | null;
      stateIds: string[];
      totalDurationMs: number;
      passCount: number;
      status: StageMetricStatus;
      latestMetadata?: JsonObject;
    }
  >();

  const ensureStage = (stateId: string, state: StateDefinition | undefined) => {
    const stageId = state?.stage?.id ?? stateId;
    let row = stageMap.get(stageId);
    if (!row) {
      const label =
        state?.stage?.label?.trim() ||
        state?.title?.trim() ||
        humanizeId(stageId);
      row = {
        stageId,
        label,
        category: state ? inferCategory(state) : null,
        stateIds: [],
        totalDurationMs: 0,
        passCount: 0,
        status: "pending",
      };
      stageMap.set(stageId, row);
      order.push(stageId);
    }
    if (!row.stateIds.includes(stateId)) {
      row.stateIds.push(stateId);
    }
    return row;
  };

  // Seed stages from root visits in execution order first so stage rollup follows real progress
  for (const visit of trace.visits) {
    if (visit.submachinePath !== "root") continue;
    const state = Object.hasOwn(def.states, visit.stateId) ? def.states[visit.stateId] : undefined;
    const row = ensureStage(visit.stateId, state);
    const durationMs =
      typeof visit.durationMs === "number" && Number.isFinite(visit.durationMs)
        ? Math.max(0, visit.durationMs)
        : 0;
    row.totalDurationMs += durationMs;
    row.passCount += 1;
    if (visit.metadata) {
      row.latestMetadata = visit.metadata;
    }
    if (visit.outcome === "failure" || visit.outcome === "failed" || visit.error) {
      row.status = "failed";
    } else {
      row.status = "completed";
    }
  }

  // Account for an active pendingGate only while the run is paused or running
  const gateActive = trace.domainStatus === "paused" || trace.domainStatus === "running";
  const gate: PendingGateInfo | null | undefined = gateActive ? trace.pendingGate : null;
  if (gate) {
    const projectedStateId = projectGateToRootStateId(gate);
    const state = Object.hasOwn(def.states, projectedStateId)
      ? def.states[projectedStateId]
      : undefined;
    const row = ensureStage(projectedStateId, state);
    const enteredMs = Date.parse(gate.enteredAt);
    if (Number.isFinite(enteredMs)) {
      row.totalDurationMs += Math.max(0, nowMs - enteredMs);
    }
    row.status = "waiting";
  } else if (
    trace.domainStatus === "running" &&
    trace.currentStateId &&
    Object.hasOwn(def.states, trace.currentStateId)
  ) {
    const state = def.states[trace.currentStateId];
    const row = ensureStage(trace.currentStateId, state);
    row.status = "running";
  }

  return order.map((id) => {
    const row = stageMap.get(id)!;
    return {
      stageId: row.stageId,
      label: row.label,
      category: row.category,
      stateIds: row.stateIds,
      totalDurationMs: row.totalDurationMs,
      passCount: row.passCount,
      status: row.status,
      ...(row.latestMetadata ? { latestMetadata: row.latestMetadata } : {}),
    };
  });
}
