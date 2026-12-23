import dagre from "dagre";
import { MarkerType, type Edge, type Node } from "@xyflow/react";
import type { SemanticDiff, StateDefinition, StateMachineDefinition } from "../definition/types.js";

export const PROCESS_NODE_WIDTH = 220;
export const PROCESS_NODE_HEIGHT = 74;
export const TERMINAL_NODE_WIDTH = 104;
export const TERMINAL_NODE_HEIGHT = 56;

export interface LayoutPoint {
  readonly x: number;
  readonly y: number;
}

export type EdgeCategory = "outcome" | "error" | "mixed";

export interface StateNodeData extends Record<string, unknown> {
  readonly stateId: string;
  readonly state: StateDefinition;
  readonly isInitial: boolean;
  readonly isActive: boolean;
  readonly isSelected: boolean;
  readonly isReplaySelected: boolean;
  readonly visitCount: number;
  readonly waitCountdown?: string | null;
  readonly pendingGateKind?: "checkpoint" | "session_task" | null;
  readonly diffBadge?: "new" | "mod" | null;
}

export interface WorkflowEdgeData extends Record<string, unknown> {
  readonly label: string;
  readonly outcomes: readonly string[];
  readonly category: EdgeCategory;
  readonly isActive: boolean;
  readonly points: readonly LayoutPoint[];
  readonly labelX: number;
  readonly labelY: number;
}

export function computeTopologyKey(
  definition: StateMachineDefinition,
  diff?: SemanticDiff | null,
): string {
  return JSON.stringify({ def: definition, diff: diff ?? null });
}

interface CoalescedTransition {
  readonly source: string;
  readonly target: string;
  readonly outcomes: string[];
  readonly category: EdgeCategory;
  readonly label: string;
}

function nodeDimensions(state: StateDefinition): { width: number; height: number } {
  if (state.type === "terminal") {
    return { width: TERMINAL_NODE_WIDTH, height: TERMINAL_NODE_HEIGHT };
  }
  return { width: PROCESS_NODE_WIDTH, height: PROCESS_NODE_HEIGHT };
}

function coalesceTransitions(definition: StateMachineDefinition): CoalescedTransition[] {
  const grouped = new Map<string, { source: string; target: string; outcomes: string[] }>();

  for (const [source, state] of Object.entries(definition.states)) {
    if (state.type === "terminal") continue;
    for (const [outcome, target] of Object.entries(state.transitions)) {
      if (!definition.states[target]) continue;
      const key = `${source}-->${target}`;
      let entry = grouped.get(key);
      if (!entry) {
        entry = { source, target, outcomes: [] };
        grouped.set(key, entry);
      }
      if (!entry.outcomes.includes(outcome)) {
        entry.outcomes.push(outcome);
      }
    }
  }

  const result: CoalescedTransition[] = [];
  for (const entry of grouped.values()) {
    const businessOutcomes = entry.outcomes.filter((o) => o !== "failure");
    const hasError = entry.outcomes.includes("failure");
    const category: EdgeCategory =
      hasError && businessOutcomes.length === 0
        ? "error"
        : hasError
          ? "mixed"
          : "outcome";

    let label: string;
    if (category === "error") {
      label = "✕ error";
    } else if (category === "mixed") {
      label = `${businessOutcomes.join(" / ")} / ✕ error`;
    } else {
      label = businessOutcomes.join(" / ");
    }

    result.push({
      source: entry.source,
      target: entry.target,
      outcomes: entry.outcomes,
      category,
      label,
    });
  }

  return result;
}

/**
 * Generates a smooth uniform open cubic B-spline SVG path (equivalent to D3 curveBasis)
 * through a sequence of dagre waypoints.
 */
export function pointsToBasisSvgPath(points: readonly LayoutPoint[]): string {
  if (points.length === 0) return "";
  if (points.length === 1) return `M ${points[0]!.x.toFixed(1)} ${points[0]!.y.toFixed(1)}`;
  if (points.length === 2) {
    return `M ${points[0]!.x.toFixed(1)} ${points[0]!.y.toFixed(1)} L ${points[1]!.x.toFixed(1)} ${points[1]!.y.toFixed(1)}`;
  }

  const first = points[0]!;
  const second = points[1]!;
  const startMidX = (first.x + second.x) / 2;
  const startMidY = (first.y + second.y) / 2;
  const parts: string[] = [
    `M ${first.x.toFixed(1)} ${first.y.toFixed(1)}`,
    `L ${startMidX.toFixed(1)} ${startMidY.toFixed(1)}`,
  ];

  for (let i = 1; i < points.length - 1; i += 1) {
    const p0 = points[i - 1]!;
    const p1 = points[i]!;
    const p2 = points[i + 1]!;
    const c1x = (2 * p0.x + p1.x) / 3;
    const c1y = (2 * p0.y + p1.y) / 3;
    const c2x = (p0.x + 2 * p1.x) / 3;
    const c2y = (p0.y + 2 * p1.y) / 3;
    const endX = (p0.x + 4 * p1.x + p2.x) / 6;
    const endY = (p0.y + 4 * p1.y + p2.y) / 6;
    if (i === 1) {
      // Smoothly connect startMid -> end of first basis segment
      parts.push(
        `C ${((startMidX + p1.x) / 2).toFixed(1)} ${((startMidY + p1.y) / 2).toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${endX.toFixed(1)} ${endY.toFixed(1)}`,
      );
    } else {
      parts.push(
        `C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${endX.toFixed(1)} ${endY.toFixed(1)}`,
      );
    }
  }

  const prev = points[points.length - 2]!;
  const last = points[points.length - 1]!;
  const c1x = (2 * prev.x + last.x) / 3;
  const c1y = (2 * prev.y + last.y) / 3;
  parts.push(
    `C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${((prev.x + 2 * last.x) / 3).toFixed(1)} ${((prev.y + 2 * last.y) / 3).toFixed(1)}, ${last.x.toFixed(1)} ${last.y.toFixed(1)}`,
  );

  return parts.join(" ");
}

function midpointOfPolyline(points: readonly LayoutPoint[]): LayoutPoint {
  if (points.length === 0) return { x: 0, y: 0 };
  if (points.length === 1) return points[0]!;

  let totalLen = 0;
  const segLens: number[] = [];
  for (let i = 0; i < points.length - 1; i += 1) {
    const dx = points[i + 1]!.x - points[i]!.x;
    const dy = points[i + 1]!.y - points[i]!.y;
    const len = Math.hypot(dx, dy);
    segLens.push(len);
    totalLen += len;
  }

  if (totalLen === 0) return points[0]!;
  const half = totalLen / 2;
  let acc = 0;
  for (let i = 0; i < segLens.length; i += 1) {
    const seg = segLens[i]!;
    if (acc + seg >= half && seg > 0) {
      const t = (half - acc) / seg;
      return {
        x: points[i]!.x + (points[i + 1]!.x - points[i]!.x) * t,
        y: points[i]!.y + (points[i + 1]!.y - points[i]!.y) * t,
      };
    }
    acc += seg;
  }
  return points[Math.floor(points.length / 2)]!;
}

/**
 * Separates reciprocal 2-node cycles (A -> B and B -> A) laterally so their curves
 * and label pills never overlap.
 */
function separateReciprocalEdge(
  points: LayoutPoint[],
  labelX: number,
  labelY: number,
  sourceCenter: LayoutPoint,
  targetCenter: LayoutPoint,
): { points: LayoutPoint[]; labelX: number; labelY: number } {
  const dx = targetCenter.x - sourceCenter.x;
  const dy = targetCenter.y - sourceCenter.y;
  const dist = Math.hypot(dx, dy) || 1;
  // Perpendicular to directed travel vector (source -> target):
  // A -> B and B -> A have opposite travel vectors, so they bow cleanly to opposite sides.
  const nx = -dy / dist;
  const ny = dx / dist;
  const curveOffset = 30;

  const adjusted = points.map((pt, idx) => {
    if (idx === 0 || idx === points.length - 1) {
      // Shift anchor slightly along the perpendicular so entry/exit points also separate cleanly
      return {
        x: pt.x + nx * 14,
        y: pt.y + ny * 6,
      };
    }
    return {
      x: pt.x + nx * curveOffset,
      y: pt.y + ny * curveOffset,
    };
  });

  // If dagre only returned 2 points, insert a bowed midpoint so the spline curves cleanly
  let finalPoints = adjusted;
  if (adjusted.length === 2) {
    const p0 = adjusted[0]!;
    const p1 = adjusted[1]!;
    finalPoints = [
      p0,
      {
        x: (p0.x + p1.x) / 2 + nx * curveOffset,
        y: (p0.y + p1.y) / 2 + ny * curveOffset,
      },
      p1,
    ];
  }

  return {
    points: finalPoints,
    labelX: labelX + nx * curveOffset,
    labelY: labelY + ny * curveOffset,
  };
}

export interface TraversedEdge {
  readonly source: string;
  readonly target: string;
  readonly outcome?: string;
}

export function buildGraphLayout(params: {
  definition: StateMachineDefinition;
  activeStateId?: string | null;
  selectedStateId?: string | null;
  replayStateId?: string | null;
  lastTraversedEdge?: TraversedEdge | null;
  visitCounts?: ReadonlyMap<string, number>;
  waitCountdown?: { stateId: string; text: string } | null;
  diff?: SemanticDiff | null;
}): { nodes: Node<StateNodeData>[]; edges: Edge<WorkflowEdgeData>[] } {
  const {
    definition,
    activeStateId,
    selectedStateId,
    replayStateId,
    lastTraversedEdge,
    visitCounts,
    waitCountdown,
    diff,
  } = params;

  const stateIds = Object.keys(definition.states);
  const coalesced = coalesceTransitions(definition);

  const g = new dagre.graphlib.Graph({
    directed: true,
    multigraph: false,
    compound: false,
  });
  g.setGraph({
    rankdir: "TB",
    nodesep: 64,
    edgesep: 28,
    ranksep: 72,
    marginx: 36,
    marginy: 36,
  });
  g.setDefaultEdgeLabel(() => ({}));

  for (const id of stateIds) {
    const st = definition.states[id]!;
    const dims = nodeDimensions(st);
    g.setNode(id, { width: dims.width, height: dims.height });
  }

  const pairSet = new Set(coalesced.map((t) => `${t.source}-->${t.target}`));

  for (const t of coalesced) {
    const isPureError = t.category === "error";
    const isExhaustedOnly =
      t.category === "outcome" && t.outcomes.length === 1 && t.outcomes[0] === "exhausted";
    const weight = isPureError ? 1 : isExhaustedOnly ? 2 : 3;

    g.setEdge(t.source, t.target, {
      weight,
      minlen: 1,
      width: Math.ceil(t.label.length * 6.4) + 18,
      height: 22,
      labelpos: "c",
    });
  }

  dagre.layout(g);

  const nodeCenters = new Map<string, LayoutPoint>();
  const nodes: Node<StateNodeData>[] = stateIds.map((id) => {
    const st = definition.states[id]!;
    const dims = nodeDimensions(st);
    const laid = g.node(id) as { x: number; y: number } | undefined;
    const cx = laid?.x ?? 0;
    const cy = laid?.y ?? 0;
    nodeCenters.set(id, { x: cx, y: cy });

    const diffEntry = diff?.states[id];
    const diffBadge =
      diffEntry?.badge === "added"
        ? "new"
        : diffEntry?.badge === "modified"
          ? "mod"
          : null;

    return {
      id,
      type: st.type === "terminal" ? "terminalNode" : "stateNode",
      initialWidth: dims.width,
      initialHeight: dims.height,
      position: {
        x: cx - dims.width / 2,
        y: cy - dims.height / 2,
      },
      data: {
        stateId: id,
        state: st,
        isInitial: definition.initial === id,
        isActive: activeStateId === id,
        isSelected: selectedStateId === id,
        isReplaySelected: replayStateId === id,
        visitCount: visitCounts?.get(id) ?? 0,
        waitCountdown: waitCountdown?.stateId === id ? waitCountdown.text : null,
        diffBadge,
      },
    };
  });

  const edges: Edge<WorkflowEdgeData>[] = coalesced.map((t) => {
    const laidEdge = g.edge(t.source, t.target) as
      | { points?: LayoutPoint[]; x?: number; y?: number }
      | undefined;

    const srcCenter = nodeCenters.get(t.source) ?? { x: 0, y: 0 };
    const tgtCenter = nodeCenters.get(t.target) ?? { x: 0, y: 0 };

    let points: LayoutPoint[] =
      laidEdge?.points && laidEdge.points.length >= 2
        ? laidEdge.points.map((p) => ({ x: p.x, y: p.y }))
        : [srcCenter, tgtCenter];

    const fallbackMid = midpointOfPolyline(points);
    let labelX = typeof laidEdge?.x === "number" ? laidEdge.x : fallbackMid.x;
    let labelY = typeof laidEdge?.y === "number" ? laidEdge.y : fallbackMid.y;

    // Separate reciprocal 2-node cycles (e.g. poll_pr <-> wait_poll) cleanly on opposite sides
    if (pairSet.has(`${t.target}-->${t.source}`)) {
      const separated = separateReciprocalEdge(
        points,
        labelX,
        labelY,
        srcCenter,
        tgtCenter,
      );
      points = separated.points;
      labelX = separated.labelX;
      labelY = separated.labelY;
    }

    const matchesTraversed =
      Boolean(lastTraversedEdge) &&
      lastTraversedEdge!.source === t.source &&
      lastTraversedEdge!.target === t.target;
    const matchesDesignSelection =
      !lastTraversedEdge &&
      !activeStateId &&
      !replayStateId &&
      selectedStateId === t.source;
    const isActive = matchesTraversed || matchesDesignSelection;
    const isAnimated = Boolean(activeStateId) && matchesTraversed && t.category !== "error";
    const strokeColor =
      t.category === "error"
        ? "var(--lm-edge-error)"
        : isActive
          ? "var(--lm-edge-active)"
          : "var(--lm-edge-stroke)";

    return {
      id: `${t.source}-->${t.target}`,
      source: t.source,
      target: t.target,
      type: "routedWorkflow",
      animated: isAnimated,
      markerEnd: {
        type: MarkerType.ArrowClosed,
        width: 14,
        height: 14,
        color: strokeColor,
      },
      data: {
        label: t.label,
        outcomes: t.outcomes,
        category: t.category,
        isActive,
        points,
        labelX,
        labelY,
      },
    };
  });

  return { nodes, edges };
}
