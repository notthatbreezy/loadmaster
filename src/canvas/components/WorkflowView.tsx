import React, { useEffect, useState } from "react";
import { ArrowUpRight, Check, Code2, Network, Play, Trash2, X } from "lucide-react";
import type { ProposedDraft } from "../../storage/catalog.js";
import type { CatalogDetailResponse } from "../api.js";
import { api } from "../api.js";
import { bumpPatchVersion } from "../../definition/version.js";
import { StateMachineGraph } from "./StateMachineGraph.js";
import { WorkflowOverviewCard } from "./WorkflowOverviewCard.js";
import { NodeInspectorCard } from "./NodeInspectorCard.js";

export type SubViewMode = "graph" | "yaml";

export function WorkflowView(props: {
  draft: ProposedDraft | null;
  catalogDetail: CatalogDetailResponse | null;
  subView: SubViewMode;
  inspectorOpen: boolean;
  onSubViewChange: (mode: SubViewMode) => void;
  onInspectorOpenChange: (open: boolean) => void;
  onOpenStartRun: (mode: "start" | "approve-and-start") => void;
  onYamlDirtyChange?: (dirty: boolean) => void;
  onDraftApproved: (savedName: string) => void;
  onDraftDiscarded: () => void;
  onDraftStaged: (draft: ProposedDraft) => Promise<void> | void;
  onMetadataUpdated: () => Promise<void>;
}) {
  const { draft, catalogDetail, subView, inspectorOpen } = props;
  const activeDef = draft?.bundle.root ?? catalogDetail?.definition ?? null;
  const activeAudit = draft?.audit ?? catalogDetail?.audit ?? null;
  const sourceYaml = draft?.yaml ?? catalogDetail?.rawYaml ?? "";

  const [selectedStateId, setSelectedStateId] = useState<string | null>(null);
  const [yamlText, setYamlText] = useState<string>(sourceYaml);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const yamlDirty = yamlText !== sourceYaml;

  useEffect(() => {
    props.onYamlDirtyChange?.(yamlDirty);
  }, [yamlDirty, props.onYamlDirtyChange]);

  useEffect(() => {
    return () => {
      props.onYamlDirtyChange?.(false);
    };
  }, [props.onYamlDirtyChange]);

  useEffect(() => {
    setYamlText(sourceYaml);
    setSelectedStateId(null);
    setError(null);
  }, [draft?.draftId, catalogDetail?.name, catalogDetail?.digest, sourceYaml]);

  // Close inspector overlay on Escape
  useEffect(() => {
    if (!inspectorOpen) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        props.onInspectorOpenChange(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [inspectorOpen, props.onInspectorOpenChange]);

  const handleStageYaml = async (): Promise<ProposedDraft | null> => {
    setBusy(true);
    setError(null);
    try {
      const res = await api.proposeDraft(yamlText);
      await props.onDraftStaged(res.draft);
      return res.draft;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return null;
    } finally {
      setBusy(false);
    }
  };

  const handleApproveSave = async () => {
    if (!draft) return;
    if (yamlDirty) {
      setError("You have unstaged YAML edits. Click \"Stage Edited YAML\" first before approving.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await api.approveDraft(draft.draftId, false, undefined, draft.bundleDigest);
      props.onDraftApproved(res.saved.name);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleApproveAndStart = () => {
    if (!draft) return;
    if (yamlDirty) {
      setError("You have unstaged YAML edits. Click \"Stage Edited YAML\" first before approving.");
      return;
    }
    props.onOpenStartRun("approve-and-start");
  };

  const handleDiscardDraft = async () => {
    if (!draft) return;
    setBusy(true);
    setError(null);
    try {
      await api.discardDraft(draft.draftId);
      props.onDraftDiscarded();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveMetadata = async (patch: { title: string | null; description: string }) => {
    if (draft) {
      await api.updateDraftMetadata(draft.draftId, patch);
    } else if (catalogDetail) {
      await api.updateCatalogMetadata(catalogDetail.name, patch);
    }
    await props.onMetadataUpdated();
  };

  const versionNotBumpedDiag =
    draft?.diagnostics.find((d) => d.code === "version_not_bumped") ?? null;
  const suggestedNextVersion = draft ? bumpPatchVersion(draft.version) : null;

  const handleBumpVersion = async () => {
    if (!draft || !suggestedNextVersion) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.updateDraftMetadata(draft.draftId, {
        version: suggestedNextVersion,
      });
      setYamlText(res.draft.yaml);
      await props.onDraftStaged(res.draft);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  if (!activeDef || !activeAudit) {
    return (
      <div className="lm-empty-stage">
        <div className="lm-card" style={{ maxWidth: 420 }}>
          <div style={{ fontWeight: 600, marginBottom: 4 }}>No workflow selected</div>
          <div className="lm-muted">
            Select a workflow from the catalog picker above, or ask the Copilot agent to propose a new state machine draft.
          </div>
        </div>
      </div>
    );
  }

  const diffCounts = draft
    ? Object.values(draft.diff.states).reduce(
        (acc, entry) => {
          if (entry.badge === "added") acc.added += 1;
          else if (entry.badge === "modified") acc.modified += 1;
          else if (entry.badge === "removed") acc.removed += 1;
          return acc;
        },
        { added: 0, modified: 0, removed: 0 },
      )
    : null;

  const selectedState = selectedStateId ? activeDef.states[selectedStateId] ?? null : null;

  const graphYamlCornerPill = (
    <div className="lm-corner-toggle" role="group" aria-label="Workflow representation">
      <button
        type="button"
        className={`lm-seg-btn ${subView === "graph" ? "active" : ""}`}
        onClick={() => props.onSubViewChange("graph")}
      >
        <Network size={13} strokeWidth={1.9} />
        <span>Graph</span>
      </button>
      <button
        type="button"
        className={`lm-seg-btn ${subView === "yaml" ? "active" : ""}`}
        onClick={() => props.onSubViewChange("yaml")}
      >
        <Code2 size={13} strokeWidth={1.9} />
        <span>YAML</span>
      </button>
    </div>
  );

  return (
    <div className="lm-scope-shell">
      {draft && (
        <div className="lm-draft-bar" role="region" aria-label="Draft review decision bar">
          <div className="lm-draft-bar-info">
            <span className="lm-badge paused">Draft</span>
            <span style={{ fontWeight: 600 }}>
              {draft.bundle.root.metadata.title?.trim() || draft.bundle.rootName}
            </span>
            <span className="lm-muted" style={{ fontSize: 11.5 }}>
              {draft.diff.baseVersion
                ? `v${draft.diff.baseVersion} → v${draft.diff.targetVersion}`
                : `New · v${draft.diff.targetVersion}`}
            </span>
            {diffCounts && (
              <div className="lm-row" style={{ gap: 4 }}>
                {diffCounts.added > 0 && (
                  <span className="lm-badge succeeded">+{diffCounts.added} added</span>
                )}
                {diffCounts.modified > 0 && (
                  <span className="lm-badge paused">~{diffCounts.modified} modified</span>
                )}
                {diffCounts.removed > 0 && (
                  <span className="lm-badge failed">-{diffCounts.removed} removed</span>
                )}
                {draft.diff.inputsSchemaChanged && (
                  <span className="lm-badge">inputs changed</span>
                )}
              </div>
            )}
            <span className="lm-muted lm-draft-pin-note">
              Active runs stay pinned to their existing revision.
            </span>
          </div>

          <div className="lm-draft-bar-actions">
            {versionNotBumpedDiag && suggestedNextVersion && !yamlDirty && (
              <button
                type="button"
                className="lm-btn"
                disabled={busy}
                title={versionNotBumpedDiag.message}
                onClick={() => handleBumpVersion().catch(() => {})}
              >
                <ArrowUpRight size={13} strokeWidth={2} />
                <span>
                  Bump version (v{draft.version} → v{suggestedNextVersion})
                </span>
              </button>
            )}
            {yamlDirty && (
              <button
                type="button"
                className="lm-btn"
                disabled={busy}
                onClick={() => handleStageYaml().catch(() => {})}
              >
                Stage Edited YAML
              </button>
            )}
            <button
              type="button"
              className="lm-btn"
              disabled={busy}
              onClick={() => handleDiscardDraft().catch(() => {})}
              title="Discard this staged draft"
            >
              <Trash2 size={13} strokeWidth={1.9} />
              <span>Discard</span>
            </button>
            <button
              type="button"
              className="lm-btn"
              disabled={busy || yamlDirty}
              onClick={() => handleApproveSave().catch(() => {})}
            >
              <Check size={13} strokeWidth={2} />
              <span>Approve &amp; Save</span>
            </button>
            <button
              type="button"
              className="lm-btn primary"
              disabled={busy || yamlDirty}
              onClick={handleApproveAndStart}
            >
              <Play size={11} fill="currentColor" strokeWidth={0} />
              <span>Approve &amp; Start…</span>
            </button>
          </div>
        </div>
      )}

      {error && (
        <div className="lm-bar-error" role="alert">
          <span>{error}</span>
          <button
            type="button"
            className="lm-icon-btn"
            onClick={() => setError(null)}
            aria-label="Dismiss error"
          >
            <X size={13} />
          </button>
        </div>
      )}

      <div className="lm-main">
        <div className="lm-canvas-wrap">
          {subView === "graph" ? (
            <StateMachineGraph
              definition={activeDef}
              selectedStateId={selectedStateId}
              diff={draft?.diff ?? null}
              onSelectState={(id) => {
                setSelectedStateId(id);
                props.onInspectorOpenChange(true);
              }}
              onClearSelection={() => setSelectedStateId(null)}
              topLeftOverlay={
                <WorkflowOverviewCard
                  definition={activeDef}
                  audit={activeAudit}
                  isDraft={Boolean(draft)}
                  onSaveMetadata={handleSaveMetadata}
                />
              }
              topRightOverlay={graphYamlCornerPill}
            />
          ) : (
            <div className="lm-yaml-stage">
              <div className="lm-yaml-toolbar">
                <span className="lm-muted" style={{ fontSize: 11.5 }}>
                  {draft ? "Editing staged draft YAML" : `Catalog YAML · ${activeDef.metadata.name} v${activeDef.metadata.version}`}
                  {yamlDirty ? " · unsaved edits" : ""}
                </span>
                <div className="lm-row" style={{ gap: 8 }}>
                  {yamlDirty && (
                    <button
                      type="button"
                      className="lm-btn primary"
                      disabled={busy}
                      onClick={() => handleStageYaml().catch(() => {})}
                    >
                      Stage Edited YAML as Draft
                    </button>
                  )}
                  {graphYamlCornerPill}
                </div>
              </div>
              <textarea
                className="lm-yaml-editor"
                value={yamlText}
                readOnly={busy}
                onChange={(e) => setYamlText(e.target.value)}
                spellCheck={false}
                aria-label="Workflow YAML definition"
              />
            </div>
          )}
        </div>

        {inspectorOpen && (
          <aside className="lm-inspector" aria-label="Workflow inspector">
            <div className="lm-inspector-header">
              <span style={{ fontWeight: 600, fontSize: 12 }}>
                {selectedStateId ? `State: ${selectedStateId}` : "Workflow Inspector"}
              </span>
              <button
                type="button"
                className="lm-icon-btn"
                onClick={() => props.onInspectorOpenChange(false)}
                aria-label="Close inspector"
                title="Close (Esc)"
              >
                <X size={14} />
              </button>
            </div>

            <div className="lm-inspector-scroll">
              {selectedState && selectedStateId ? (
                <NodeInspectorCard
                  stateId={selectedStateId}
                  state={selectedState}
                  isInitial={activeDef.initial === selectedStateId}
                  onSelectState={(nextId) => setSelectedStateId(nextId)}
                />
              ) : (
                <div className="lm-card lm-muted" style={{ fontSize: 12, lineHeight: 1.5 }}>
                  Click any state node on the graph to inspect its configuration, bound inputs, and outgoing transitions.
                </div>
              )}

              <div className="lm-card">
                <div className="lm-inspector-sublabel" style={{ marginBottom: 6 }}>
                  Capabilities
                </div>
                <div className="lm-row" style={{ flexWrap: "wrap", gap: 4 }}>
                  <span className="lm-badge">
                    {Object.keys(activeDef.states).length} states
                  </span>
                  {activeAudit.wakesOwningSession && <span className="lm-badge">wakes session</span>}
                  {activeAudit.hasSchedulingOrWaits && <span className="lm-badge">scheduled wait</span>}
                  {activeAudit.hasCheckpoints && <span className="lm-badge">checkpoints</span>}
                  {activeAudit.submachinesImported.length > 0 && (
                    <span className="lm-badge">
                      {activeAudit.submachinesImported.length} submachine{activeAudit.submachinesImported.length === 1 ? "" : "s"}
                    </span>
                  )}
                  {activeAudit.actionsUsed.map((act) => (
                    <span key={act} className={activeAudit.executableActions?.[act] ? "lm-badge failed" : "lm-badge"}
                      title={activeAudit.executableActions?.[act]
                        ? `Executable third-party action; full local privileges; SHA-256 ${activeAudit.executableActions[act].digest}`
                        : undefined}>
                      {activeAudit.executableActions?.[act] ? `Executable: ${act}` : act}
                    </span>
                  ))}
                </div>
                {activeAudit.executableActions && (
                  <div className="lm-muted" style={{ marginTop: 8, fontSize: 12 }}>
                    Installed executable actions have full local privileges. YAML approval grants no plugin trust.
                    {Object.entries(activeAudit.executableActions).map(([name, identity]) => (
                      <div key={name} style={{ overflowWrap: "anywhere" }}>
                        {name}: {identity.pluginId}@{identity.version}; trust {identity.trustMode}; SHA-256 {identity.digest}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}
