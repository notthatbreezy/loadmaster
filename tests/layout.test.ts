import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildGraphLayout,
  computeTopologyKey,
  pointsToBasisSvgPath,
} from "../src/canvas/layout.js";
import { parseStateMachineYaml } from "../src/definition/parser.js";
import type { SemanticDiff } from "../src/definition/types.js";

describe("Loadmaster dagre workflow graph layout", () => {
  const prWatchYaml = fs.readFileSync(
    path.resolve(process.cwd(), "workflows", "pr-review-watch.yaml"),
    "utf8",
  );
  const parsed = parseStateMachineYaml(prWatchYaml);
  if (!parsed.ok) {
    throw new Error(`Expected pr-review-watch.yaml to parse: ${JSON.stringify(parsed.diagnostics)}`);
  }
  const definition = parsed.value;

  it("coalesces parallel (source, target) transitions into one edge", () => {
    const parallelYaml = `
apiVersion: loadmaster/v1
kind: StateMachine
metadata:
  name: parallel-edges-test
  version: "1.0.0"
  description: Test parallel edge coalescing
inputs:
  schema:
    type: object
    properties: {}
initial: decide
states:
  decide:
    type: decision
    cases:
      - when:
          path: /input/flag
          op: eq
          value: true
        outcome: path_a
      - when:
          path: /input/flag
          op: eq
          value: false
        outcome: path_b
    defaultOutcome: path_b
    transitions:
      path_a: done
      path_b: done
  done:
    type: terminal
    status: succeeded
`;
    const parsedParallel = parseStateMachineYaml(parallelYaml);
    expect(parsedParallel.ok).toBe(true);
    if (!parsedParallel.ok) return;
    const { edges } = buildGraphLayout({ definition: parsedParallel.value });
    const decideToDone = edges.filter(
      (e) => e.source === "decide" && e.target === "done",
    );
    expect(decideToDone).toHaveLength(1);
    expect(decideToDone[0]?.data?.label).toBe("path_a / path_b");
    expect(decideToDone[0]?.data?.category).toBe("outcome");
  });

  it("assigns distinct non-overlapping label coordinates to 2-node cycles (poll_pr <-> wait_poll)", () => {
    const { edges } = buildGraphLayout({ definition });
    const forward = edges.find((e) => e.source === "poll_pr" && e.target === "wait_poll");
    const backward = edges.find((e) => e.source === "wait_poll" && e.target === "poll_pr");

    expect(forward?.data).toBeDefined();
    expect(backward?.data).toBeDefined();

    const dist = Math.hypot(
      forward!.data!.labelX - backward!.data!.labelX,
      forward!.data!.labelY - backward!.data!.labelY,
    );
    expect(dist).toBeGreaterThanOrEqual(40);

    // Both edges produce valid SVG basis spline paths
    expect(pointsToBasisSvgPath(forward!.data!.points)).toMatch(/^M /);
    expect(pointsToBasisSvgPath(backward!.data!.points)).toMatch(/^M /);
  });

  it("places terminal 'failed' below all non-terminal states and uses compact terminal nodes", () => {
    const { nodes, edges } = buildGraphLayout({ definition });
    const failedNode = nodes.find((n) => n.id === "failed");
    expect(failedNode).toBeDefined();
    expect(failedNode?.type).toBe("terminalNode");

    for (const n of nodes) {
      expect(typeof n.initialWidth).toBe("number");
      expect(n.initialWidth).toBeGreaterThan(0);
      expect(typeof n.initialHeight).toBe("number");
      expect(n.initialHeight).toBeGreaterThan(0);
    }

    const nonTerminalNodes = nodes.filter((n) => n.data.state.type !== "terminal");
    expect(nonTerminalNodes.length).toBe(4);
    for (const n of nonTerminalNodes) {
      expect(n.type).toBe("stateNode");
      expect(failedNode!.position.y).toBeGreaterThan(n.position.y);
    }

    // Pure error edges use the quiet "✕ error" pill label and category "error"
    const errorEdges = edges.filter((e) => e.data?.category === "error");
    expect(errorEdges.length).toBeGreaterThan(0);
    for (const e of errorEdges) {
      expect(e.data?.label).toBe("✕ error");
    }
  });

  it("keeps all edge label pills free of bounding-box collisions in pr-review-watch", () => {
    const { edges } = buildGraphLayout({ definition });
    const boxes = edges.map((e) => {
      const label = e.data?.label ?? "";
      const w = Math.ceil(label.length * 6.2) + 14;
      const h = 20;
      const cx = e.data?.labelX ?? 0;
      const cy = e.data?.labelY ?? 0;
      return { id: e.id, label, left: cx - w / 2, right: cx + w / 2, top: cy - h / 2, bottom: cy + h / 2 };
    });

    const collisions: string[] = [];
    for (let i = 0; i < boxes.length; i += 1) {
      for (let j = i + 1; j < boxes.length; j += 1) {
        const a = boxes[i]!;
        const b = boxes[j]!;
        const overlapsX = a.left < b.right && a.right > b.left;
        const overlapsY = a.top < b.bottom && a.bottom > b.top;
        if (overlapsX && overlapsY) {
          collisions.push(`${a.id} (${a.label}) <-> ${b.id} (${b.label})`);
        }
      }
    }
    expect(collisions).toEqual([]);
  });

  it("highlights only the single lastTraversedEdge during live runs instead of all outgoing edges", () => {
    const { edges } = buildGraphLayout({
      definition,
      activeStateId: "wait_poll",
      lastTraversedEdge: { source: "poll_pr", target: "wait_poll", outcome: "unchanged" },
    });

    const activeEdges = edges.filter((e) => e.data?.isActive);
    expect(activeEdges.map((e) => e.id)).toEqual(["poll_pr-->wait_poll"]);
    expect(activeEdges[0]?.animated).toBe(true);

    // Outgoing edges of wait_poll (wait_poll-->poll_pr and wait_poll-->done) stay inactive
    const waitOutgoing = edges.filter((e) => e.source === "wait_poll");
    expect(waitOutgoing.every((e) => !e.data?.isActive && !e.animated)).toBe(true);
  });

  it("produces an identical topologyKey across cloned definition and diff objects and changes on real edits", () => {
    const clonedDefinition = JSON.parse(JSON.stringify(definition));
    expect(clonedDefinition).not.toBe(definition);

    // Null and undefined diff normalize identically
    expect(computeTopologyKey(definition, undefined)).toBe(
      computeTopologyKey(clonedDefinition, null),
    );

    const diffA: SemanticDiff = {
      baseRevision: "abc123",
      baseVersion: "1.0.0",
      targetVersion: "1.1.0",
      metadataChanged: false,
      inputsSchemaChanged: false,
      states: {
        poll_pr: {
          stateId: "poll_pr",
          badge: "modified",
          details: ["transitions changed"],
        },
        notify: {
          stateId: "notify",
          badge: "added",
          details: ["added state"],
        },
      },
      summaryLines: ["1 state added", "1 state modified"],
    };
    const diffB: SemanticDiff = JSON.parse(JSON.stringify(diffA));
    expect(diffB).not.toBe(diffA);
    expect(computeTopologyKey(definition, diffA)).toBe(
      computeTopologyKey(clonedDefinition, diffB),
    );

    // A real topology change alters topologyKey
    const diffChanged: SemanticDiff = {
      ...diffA,
      states: {
        ...diffA.states,
        escalate: {
          stateId: "escalate",
          badge: "added",
          details: ["added escalate state"],
        },
      },
    };
    expect(computeTopologyKey(definition, diffChanged)).not.toBe(
      computeTopologyKey(definition, diffA),
    );
  });
});
