import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Background,
  BaseEdge,
  Controls,
  EdgeLabelRenderer,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  useEdgesState,
  useNodesState,
  type ColorMode,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
  type ReactFlowInstance,
} from "@xyflow/react";
import {
  Check,
  Clock,
  Code2,
  GitBranch,
  PauseCircle,
  Send,
  Square,
  Terminal,
  Users,
} from "lucide-react";
import type { SemanticDiff, StateDefinition, StateMachineDefinition } from "../../definition/types.js";
import type { PendingGateInfo } from "../../storage/trace-store.js";
import { projectGateToRootStateId } from "../stage-metrics.js";
import {
  buildGraphLayout,
  computeTopologyKey,
  pointsToBasisSvgPath,
  type StateNodeData,
  type TraversedEdge,
  type WorkflowEdgeData,
} from "../layout.js";

function humanizeStateId(id: string): string {
  return id
    .split(/[_-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function StateTypeIcon({ state }: { state: StateDefinition }) {
  switch (state.type) {
    case "action":
      return (
        <span className="lm-node-icon icon-action" aria-hidden="true">
          <Code2 size={14} strokeWidth={2} />
        </span>
      );
    case "wait":
      return (
        <span className="lm-node-icon icon-wait" aria-hidden="true">
          <Clock size={14} strokeWidth={2} />
        </span>
      );
    case "submachine":
      return (
        <span className="lm-node-icon icon-submachine" aria-hidden="true">
          <Send size={13} strokeWidth={2} />
        </span>
      );
    case "checkpoint":
      return (
        <span className="lm-node-icon icon-checkpoint" aria-hidden="true">
          <PauseCircle size={14} strokeWidth={2} />
        </span>
      );
    case "decision":
      return (
        <span className="lm-node-icon icon-decision" aria-hidden="true">
          <GitBranch size={14} strokeWidth={2} />
        </span>
      );
    case "session_task":
      return (
        <span className="lm-node-icon icon-session-task" aria-hidden="true">
          <Terminal size={13} strokeWidth={2} />
        </span>
      );
    case "agent_pool":
      return (
        <span className="lm-node-icon icon-agent-pool" aria-hidden="true">
          <Users size={13} strokeWidth={2} />
        </span>
      );
    case "terminal":
      return null;
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}

function StateNodeComponent({ data }: NodeProps) {
  const d = data as StateNodeData;
  const primaryTitle =
    d.state.title?.trim() || d.state.description?.trim() || humanizeStateId(d.stateId);

  return (
    <div
      className={[
        "lm-node",
        `type-${d.state.type}`,
        d.isActive ? "active" : "",
        d.isSelected ? "selected" : "",
        d.isReplaySelected ? "selected-replay" : "",
        d.pendingGateKind ? "has-gate" : "",
      ]
        .filter(Boolean)
        .join(" ")}
    >
      <Handle type="target" position={Position.Top} className="lm-handle-hidden" />

      <div className="lm-node-body">
        <StateTypeIcon state={d.state} />
        <div className="lm-node-text">
          <div className="lm-node-title" title={primaryTitle}>
            {primaryTitle}
          </div>
          <div className="lm-node-meta">
            <span className="lm-node-id">{d.stateId}</span>
            {d.diffBadge === "new" && <span className="lm-badge new">+NEW</span>}
            {d.diffBadge === "mod" && <span className="lm-badge mod">~MOD</span>}
            {d.visitCount > 0 && <span className="lm-badge running">×{d.visitCount}</span>}
          </div>
        </div>
      </div>

      {d.pendingGateKind && (
        <div className="lm-node-countdown">
          <span className="lm-badge gate-action">
            {d.pendingGateKind === "checkpoint" ? "Click to review" : "Waiting on session"}
          </span>
        </div>
      )}

      {d.waitCountdown && !d.pendingGateKind && (
        <div className="lm-node-countdown">
          <span className="lm-badge paused">⏳ {d.waitCountdown}</span>
        </div>
      )}

      <Handle type="source" position={Position.Bottom} className="lm-handle-hidden" />
    </div>
  );
}

function TerminalNodeComponent({ data }: NodeProps) {
  const d = data as StateNodeData;
  const status = d.state.type === "terminal" ? d.state.status : "succeeded";

  return (
    <div
      className={[
        "lm-terminal-node",
        `status-${status}`,
        d.isActive ? "active" : "",
        d.isSelected ? "selected" : "",
        d.isReplaySelected ? "selected-replay" : "",
      ]
        .filter(Boolean)
        .join(" ")}
    >
      <Handle type="target" position={Position.Top} className="lm-handle-hidden" />
      <div className={`lm-terminal-circle status-${status}`} aria-hidden="true">
        {status === "succeeded" ? (
          <Check size={14} strokeWidth={2.6} />
        ) : status === "blocked" ? (
          <Square size={10} fill="currentColor" strokeWidth={0} />
        ) : (
          <Square size={10} fill="currentColor" strokeWidth={0} />
        )}
      </div>
      <div className="lm-terminal-label">{d.stateId}</div>
    </div>
  );
}

function RoutedWorkflowEdge({ id, data, markerEnd }: EdgeProps) {
  const d = data as WorkflowEdgeData | undefined;
  if (!d) return null;

  const path = pointsToBasisSvgPath(d.points);
  const isError = d.category === "error";
  const isActive = d.isActive;

  const strokeColor = isError
    ? isActive
      ? "var(--lm-danger)"
      : "var(--lm-edge-error)"
    : isActive
      ? "var(--lm-edge-active)"
      : "var(--lm-edge-stroke)";
  const strokeWidth = isError ? (isActive ? 2.4 : 1.25) : isActive ? 2.2 : 1.5;

  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        markerEnd={markerEnd}
        style={{
          stroke: strokeColor,
          strokeWidth,
          strokeDasharray: isError && !isActive ? "4 4" : undefined,
        }}
      />
      <EdgeLabelRenderer>
        <div
          className={[
            "lm-edge-pill",
            isError ? "is-error" : "",
            isActive ? "is-active" : "",
          ]
            .filter(Boolean)
            .join(" ")}
          style={{
            transform: `translate(-50%, -50%) translate(${d.labelX}px, ${d.labelY}px)`,
          }}
        >
          {d.label}
        </div>
      </EdgeLabelRenderer>
    </>
  );
}

const nodeTypes = {
  stateNode: StateNodeComponent,
  terminalNode: TerminalNodeComponent,
};

const edgeTypes = {
  routedWorkflow: RoutedWorkflowEdge,
};

function readHostColorMode(): ColorMode {
  if (typeof document === "undefined") return "dark";
  const mode =
    document.documentElement.dataset.colorMode ??
    document.body?.dataset.colorMode;
  return mode === "light" ? "light" : "dark";
}

function useHostColorMode(): ColorMode {
  const [colorMode, setColorMode] = useState<ColorMode>(readHostColorMode);

  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") {
      return;
    }
    const sync = () => setColorMode(readHostColorMode());
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-color-mode", "data-light-theme", "data-dark-theme"],
    });
    if (document.body) {
      observer.observe(document.body, {
        attributes: true,
        attributeFilter: ["data-color-mode", "data-light-theme", "data-dark-theme"],
      });
    }
    return () => observer.disconnect();
  }, []);

  return colorMode;
}

export function StateMachineGraph(props: {
  definition: StateMachineDefinition;
  activeStateId?: string | null;
  selectedStateId?: string | null;
  replayStateId?: string | null;
  lastTraversedEdge?: TraversedEdge | null;
  visitCounts?: ReadonlyMap<string, number>;
  waitCountdown?: { stateId: string; text: string } | null;
  pendingGate?: PendingGateInfo | null;
  diff?: SemanticDiff | null;
  topLeftOverlay?: React.ReactNode;
  topRightOverlay?: React.ReactNode;
  onSelectState?: (stateId: string) => void;
  onClearSelection?: () => void;
}) {
  const colorMode = useHostColorMode();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const rfInstanceRef = useRef<ReactFlowInstance<Node<StateNodeData>, Edge<WorkflowEdgeData>> | null>(null);
  const needsFitOnVisibleRef = useRef<boolean>(true);
  const wasHiddenRef = useRef<boolean>(false);

  // Run dagre topology layout strictly when definition or diff content changes — never on 1Hz SSE ticks
  // that parse fresh identical JSON objects (which would otherwise re-fire fitView and snap zoom back out).
  const latestTopologyInputsRef = useRef({
    definition: props.definition,
    diff: props.diff,
  });
  latestTopologyInputsRef.current = {
    definition: props.definition,
    diff: props.diff,
  };
  const topologyKey = useMemo(
    () => computeTopologyKey(props.definition, props.diff),
    [props.definition, props.diff],
  );
  const baseLayout = useMemo(
    () =>
      buildGraphLayout({
        definition: latestTopologyInputsRef.current.definition,
        diff: latestTopologyInputsRef.current.diff,
      }),
    [topologyKey],
  );

  const [nodes, setNodes, onNodesChange] = useNodesState<Node<StateNodeData>>(baseLayout.nodes);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge<WorkflowEdgeData>>(baseLayout.edges);
  const lastBaseLayoutRef = useRef(baseLayout);

  const fitIfVisible = useCallback(() => {
    const el = containerRef.current;
    const rf = rfInstanceRef.current;
    if (!el || !rf) {
      needsFitOnVisibleRef.current = true;
      return;
    }
    if (el.clientWidth > 40 && el.clientHeight > 40) {
      needsFitOnVisibleRef.current = false;
      requestAnimationFrame(() => {
        const curEl = containerRef.current;
        const curRf = rfInstanceRef.current;
        if (curEl && curRf && curEl.clientWidth > 40 && curEl.clientHeight > 40) {
          curRf.fitView({ padding: 0.2, duration: 0 });
        }
      });
    } else {
      needsFitOnVisibleRef.current = true;
    }
  }, []);

  // Apply dynamic overlays while preserving existing node.measured and node.position on same topology.
  useEffect(() => {
    const overlayNode = (node: Node<StateNodeData>): Node<StateNodeData> => {
      const id = node.id;
      const isActive = props.activeStateId === id;
      const isSelected = props.selectedStateId === id;
      const isReplaySelected = props.replayStateId === id;
      const visitCount = props.visitCounts?.get(id) ?? 0;
      const waitCountdown =
        props.waitCountdown?.stateId === id ? props.waitCountdown.text : null;
      const pendingGateKind =
        props.pendingGate && projectGateToRootStateId(props.pendingGate) === id
          ? props.pendingGate.kind
          : null;

      if (
        node.data.isActive === isActive &&
        node.data.isSelected === isSelected &&
        node.data.isReplaySelected === isReplaySelected &&
        node.data.visitCount === visitCount &&
        node.data.waitCountdown === waitCountdown &&
        node.data.pendingGateKind === pendingGateKind
      ) {
        return node;
      }
      return {
        ...node,
        data: {
          ...node.data,
          isActive,
          isSelected,
          isReplaySelected,
          visitCount,
          waitCountdown,
          pendingGateKind,
        },
      };
    };

    const overlayEdge = (edge: Edge<WorkflowEdgeData>): Edge<WorkflowEdgeData> => {
      const data = edge.data;
      if (!data) return edge;
      const matchesTraversed =
        Boolean(props.lastTraversedEdge) &&
        props.lastTraversedEdge!.source === edge.source &&
        props.lastTraversedEdge!.target === edge.target;
      const matchesDesignSelection =
        !props.lastTraversedEdge &&
        !props.activeStateId &&
        !props.replayStateId &&
        props.selectedStateId === edge.source;
      const isActive = matchesTraversed || matchesDesignSelection;
      const animated =
        Boolean(props.activeStateId) && matchesTraversed && data.category !== "error";
      const strokeColor =
        data.category === "error"
          ? "var(--lm-edge-error)"
          : isActive
            ? "var(--lm-edge-active)"
            : "var(--lm-edge-stroke)";

      if (data.isActive === isActive && edge.animated === animated) {
        return edge;
      }
      return {
        ...edge,
        animated,
        markerEnd: {
          type: MarkerType.ArrowClosed,
          width: 14,
          height: 14,
          color: strokeColor,
        },
        data: {
          ...data,
          isActive,
        },
      };
    };

    const topologyChanged = lastBaseLayoutRef.current !== baseLayout;
    if (topologyChanged) {
      lastBaseLayoutRef.current = baseLayout;
      setNodes(baseLayout.nodes.map(overlayNode));
      setEdges(baseLayout.edges.map(overlayEdge));
      needsFitOnVisibleRef.current = true;
      fitIfVisible();
    } else {
      setNodes((prev) => prev.map(overlayNode));
      setEdges((prev) => prev.map(overlayEdge));
    }
  }, [
    baseLayout,
    props.activeStateId,
    props.selectedStateId,
    props.replayStateId,
    props.lastTraversedEdge,
    props.visitCounts,
    props.waitCountdown,
    props.pendingGate,
    setNodes,
    setEdges,
    fitIfVisible,
  ]);

  // Re-fit safely whenever the canvas tab transitions from hidden (0x0) back to visible
  // or when the viewport is degenerate.
  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;

    const observer = new ResizeObserver(() => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (w <= 40 || h <= 40) {
        wasHiddenRef.current = true;
        return;
      }
      const rf = rfInstanceRef.current;
      const vp = rf?.getViewport();
      const degenerate =
        !vp ||
        !Number.isFinite(vp.zoom) ||
        vp.zoom <= 0.05 ||
        !Number.isFinite(vp.x) ||
        !Number.isFinite(vp.y);

      if (needsFitOnVisibleRef.current || wasHiddenRef.current || degenerate) {
        wasHiddenRef.current = false;
        fitIfVisible();
      }
    });

    observer.observe(el);
    return () => observer.disconnect();
  }, [fitIfVisible]);

  return (
    <div
      ref={containerRef}
      style={{ width: "100%", height: "100%", flex: 1, minHeight: 0, position: "relative" }}
    >
      {props.topLeftOverlay}
      {props.topRightOverlay}
      <ReactFlow
        nodes={nodes}
        edges={edges}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        colorMode={colorMode}
        minZoom={0.1}
        maxZoom={2.5}
        nodesDraggable={false}
        nodesConnectable={false}
        onInit={(instance) => {
          rfInstanceRef.current = instance;
          fitIfVisible();
        }}
        onNodeClick={(_ev, node) => props.onSelectState?.(node.id)}
        onPaneClick={() => props.onClearSelection?.()}
        proOptions={{ hideAttribution: true }}
      >
        <Background bgColor="transparent" color="var(--lm-grid-dot)" gap={20} size={1} />
        <Controls showInteractive={false} />
      </ReactFlow>
    </div>
  );
}
