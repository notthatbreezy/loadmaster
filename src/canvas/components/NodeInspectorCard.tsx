import React from "react";
import { ArrowRight } from "lucide-react";
import type { StateDefinition } from "../../definition/types.js";

function formatStateTypeLabel(state: StateDefinition): string {
  switch (state.type) {
    case "action":
      return "Action";
    case "wait":
      return state.cron !== undefined ? "Cron Wait" : "Interval Wait";
    case "decision":
      return "Decision";
    case "submachine":
      return "Submachine";
    case "checkpoint":
      return "Checkpoint";
    case "session_task":
      return "Session Stage";
    case "agent_pool":
      return "Agent Pool";
    case "terminal":
      return `Terminal (${state.status})`;
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}

function renderStateDetails(state: StateDefinition): React.ReactNode {
  switch (state.type) {
    case "action":
      return (
        <div className="lm-inspector-section">
          <div className="lm-inspector-kv">
            <span className="lm-muted">Action</span>
            <code className="lm-code-inline">{state.action}</code>
          </div>
          {state.with && Object.keys(state.with).length > 0 && (
            <div className="lm-stack" style={{ gap: 4, marginTop: 6 }}>
              <div className="lm-inspector-sublabel">Bound Inputs</div>
              {Object.entries(state.with).map(([k, v]) => (
                <div key={k} className="lm-inspector-kv">
                  <span className="lm-muted">{k}</span>
                  <code className="lm-code-inline">{formatBindingValue(v)}</code>
                </div>
              ))}
            </div>
          )}
        </div>
      );

    case "wait":
      return (
        <div className="lm-inspector-section">
          <div className="lm-inspector-kv">
            <span className="lm-muted">Mode</span>
            <span>{state.cron !== undefined ? "cron" : "interval"}</span>
          </div>
          {state.cron !== undefined ? (
            <div className="lm-inspector-kv">
              <span className="lm-muted">Schedule</span>
              <code className="lm-code-inline">{formatBindingValue(state.cron)}</code>
            </div>
          ) : (
            <div className="lm-inspector-kv">
              <span className="lm-muted">Duration</span>
              <code className="lm-code-inline">
                {state.minutes !== undefined
                  ? `${formatBindingValue(state.minutes)} min`
                  : state.seconds !== undefined
                    ? `${formatBindingValue(state.seconds)} sec`
                    : "default"}
              </code>
            </div>
          )}
        </div>
      );

    case "checkpoint":
      return state.prompt || state.instructions ? (
        <div className="lm-inspector-section">
          {state.prompt && (
            <>
              <div className="lm-inspector-sublabel">Checkpoint Prompt</div>
              <div className="lm-muted" style={{ fontSize: 11.5, lineHeight: 1.45, whiteSpace: "pre-wrap" }}>
                {state.prompt.length > 260 ? `${state.prompt.slice(0, 260)}…` : state.prompt}
              </div>
            </>
          )}
          {state.instructions && (
            <div style={{ marginTop: state.prompt ? 6 : 0 }}>
              <div className="lm-inspector-sublabel">Instructions</div>
              <div className="lm-muted" style={{ fontSize: 11.5, lineHeight: 1.45, whiteSpace: "pre-wrap" }}>
                {state.instructions.length > 260
                  ? `${state.instructions.slice(0, 260)}…`
                  : state.instructions}
              </div>
            </div>
          )}
        </div>
      ) : null;

    case "session_task":
      return (
        <div className="lm-inspector-section">
          <div className="lm-inspector-sublabel">Session Stage Instructions</div>
          <div className="lm-muted" style={{ fontSize: 11.5, lineHeight: 1.45, whiteSpace: "pre-wrap" }}>
            {state.instructions.length > 320
              ? `${state.instructions.slice(0, 320)}…`
              : state.instructions}
          </div>
          {state.with && Object.keys(state.with).length > 0 && (
            <div className="lm-stack" style={{ gap: 4, marginTop: 6 }}>
              <div className="lm-inspector-sublabel">Bound Inputs</div>
              {Object.entries(state.with).map(([k, v]) => (
                <div key={k} className="lm-inspector-kv">
                  <span className="lm-muted">{k}</span>
                  <code className="lm-code-inline">{formatBindingValue(v)}</code>
                </div>
              ))}
            </div>
          )}
        </div>
      );

    case "agent_pool":
      return (
        <div className="lm-inspector-section">
          <div className="lm-inspector-kv">
            <span className="lm-muted">Models</span>
            <code className="lm-code-inline">
              {Array.isArray(state.models)
                ? state.models.join(", ")
                : formatBindingValue(state.models)}
            </code>
          </div>
          <div className="lm-inspector-kv">
            <span className="lm-muted">Specialists</span>
            <code className="lm-code-inline">
              {Array.isArray(state.specialists)
                ? state.specialists.join(", ")
                : formatBindingValue(state.specialists)}
            </code>
          </div>
          {state.count !== undefined && (
            <div className="lm-inspector-kv">
              <span className="lm-muted">Reviewers</span>
              <code className="lm-code-inline">{formatBindingValue(state.count)}</code>
            </div>
          )}
          <div className="lm-inspector-kv">
            <span className="lm-muted">Reasoning</span>
            <span>{state.reasoningEffort ?? "medium"}</span>
          </div>
          <div className="lm-inspector-kv">
            <span className="lm-muted">Remediate On</span>
            <span>{state.remediateOn ?? "must-fix"}</span>
          </div>
        </div>
      );

    case "submachine":
      return (
        <div className="lm-inspector-section">
          <div className="lm-inspector-kv">
            <span className="lm-muted">Submachine</span>
            <code className="lm-code-inline">{state.machine}</code>
          </div>
          {state.with && Object.keys(state.with).length > 0 && (
            <div className="lm-stack" style={{ gap: 4, marginTop: 6 }}>
              <div className="lm-inspector-sublabel">Bound Inputs</div>
              {Object.entries(state.with).map(([k, v]) => (
                <div key={k} className="lm-inspector-kv">
                  <span className="lm-muted">{k}</span>
                  <code className="lm-code-inline">{formatBindingValue(v)}</code>
                </div>
              ))}
            </div>
          )}
        </div>
      );

    case "decision":
      return (
        <div className="lm-inspector-section">
          <div className="lm-inspector-kv">
            <span className="lm-muted">Rules</span>
            <span>
              {state.cases.length} branch case{state.cases.length === 1 ? "" : "s"}
            </span>
          </div>
          {state.defaultOutcome && (
            <div className="lm-inspector-kv">
              <span className="lm-muted">Default</span>
              <code className="lm-code-inline">{state.defaultOutcome}</code>
            </div>
          )}
        </div>
      );

    case "terminal":
      return (
        <div className="lm-inspector-section">
          <div className="lm-inspector-kv">
            <span className="lm-muted">Outcome Status</span>
            <span className={`lm-badge ${state.status}`}>{state.status}</span>
          </div>
          {state.output !== undefined && (
            <div className="lm-inspector-kv">
              <span className="lm-muted">Output</span>
              <code className="lm-code-inline">{formatBindingValue(state.output)}</code>
            </div>
          )}
        </div>
      );

    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}

function formatBindingValue(val: unknown): string {
  if (val && typeof val === "object" && !Array.isArray(val) && "$bind" in val) {
    return String((val as { $bind: unknown }).$bind);
  }
  if (typeof val === "string") return val;
  return JSON.stringify(val);
}

export function NodeInspectorCard(props: {
  stateId: string;
  state: StateDefinition;
  isInitial: boolean;
  onSelectState: (stateId: string) => void;
}) {
  const { stateId, state, isInitial, onSelectState } = props;

  const transitions: Array<[string, string]> =
    state.type !== "terminal" ? Object.entries(state.transitions) : [];

  return (
    <div className="lm-card lm-node-inspector-card">
      <div className="lm-row" style={{ justifyContent: "space-between", alignItems: "flex-start" }}>
        <div className="lm-stack" style={{ gap: 2 }}>
          <div style={{ fontWeight: 600, fontSize: 13 }}>{stateId}</div>
          {state.description && (
            <div className="lm-muted" style={{ fontSize: 12, lineHeight: 1.4 }}>
              {state.description}
            </div>
          )}
        </div>
        <div className="lm-row" style={{ gap: 4, flexShrink: 0 }}>
          {isInitial && <span className="lm-badge running">initial</span>}
          <span className="lm-badge">{formatStateTypeLabel(state)}</span>
        </div>
      </div>

      {renderStateDetails(state)}

      {transitions.length > 0 && (
        <div className="lm-inspector-section">
          <div className="lm-inspector-sublabel">Outcomes</div>
          <div className="lm-stack" style={{ gap: 4 }}>
            {transitions.map(([outcome, target]) => (
              <button
                key={`${outcome}-${target}`}
                type="button"
                className="lm-outcome-row"
                onClick={() => onSelectState(target)}
                title={`Inspect ${target}`}
              >
                <span className={`lm-badge ${outcome === "failure" ? "failed" : ""}`}>
                  {outcome}
                </span>
                <ArrowRight size={12} className="lm-muted" />
                <span style={{ fontWeight: 500 }}>{target}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      <details className="lm-raw-disclosure">
        <summary>View raw state JSON</summary>
        <pre className="lm-pre" style={{ marginTop: 6 }}>
          {JSON.stringify(state, null, 2)}
        </pre>
      </details>
    </div>
  );
}
