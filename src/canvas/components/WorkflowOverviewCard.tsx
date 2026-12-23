import React, { useEffect, useState } from "react";
import { Check, ChevronDown, ChevronRight, Pencil, X } from "lucide-react";
import type { CapabilityAudit, StateMachineDefinition } from "../../definition/types.js";
import { MarkdownContent } from "./MarkdownContent.js";

export function WorkflowOverviewCard(props: {
  definition: StateMachineDefinition;
  audit: CapabilityAudit;
  isDraft: boolean;
  onSaveMetadata: (patch: { title: string | null; description: string }) => Promise<void>;
}) {
  const { definition, audit, isDraft, onSaveMetadata } = props;
  const displayTitle = definition.metadata.title?.trim() || definition.metadata.name;

  const [minimized, setMinimized] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth < 900 : true,
  );
  const [editing, setEditing] = useState(false);
  const [titleInput, setTitleInput] = useState(definition.metadata.title ?? "");
  const [descInput, setDescInput] = useState(definition.metadata.description);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    setEditing(false);
    setSaveError(null);
    setTitleInput(definition.metadata.title ?? "");
    setDescInput(definition.metadata.description);
  }, [definition.metadata.name, definition.metadata.title, definition.metadata.description, isDraft]);

  const startEditing = () => {
    setTitleInput(definition.metadata.title ?? "");
    setDescInput(definition.metadata.description);
    setSaveError(null);
    setMinimized(false);
    setEditing(true);
  };

  const cancelEditing = () => {
    setEditing(false);
    setSaveError(null);
    setTitleInput(definition.metadata.title ?? "");
    setDescInput(definition.metadata.description);
  };

  const handleSave = async () => {
    const trimmedDesc = descInput.trim();
    if (!trimmedDesc) {
      setSaveError("Description cannot be empty.");
      return;
    }
    setSaving(true);
    setSaveError(null);
    try {
      const trimmedTitle = titleInput.trim();
      await onSaveMetadata({
        title: trimmedTitle.length > 0 ? trimmedTitle : null,
        description: trimmedDesc,
      });
      setEditing(false);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleKeyDown = (ev: React.KeyboardEvent) => {
    if (ev.key === "Escape") {
      ev.preventDefault();
      cancelEditing();
    } else if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) {
      ev.preventDefault();
      handleSave().catch(() => {});
    }
  };

  return (
    <div
      className={`lm-overview-card ${minimized && !editing ? "minimized" : ""}`}
      onKeyDown={editing ? handleKeyDown : undefined}
    >
      <div className="lm-overview-header">
        <button
          type="button"
          className="lm-icon-btn"
          onClick={() => setMinimized((v) => !v)}
          aria-label={minimized ? "Expand workflow overview" : "Minimize workflow overview"}
          title={minimized ? "Expand overview" : "Minimize overview"}
        >
          {minimized ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
        </button>

        <div className="lm-overview-title-group">
          <span className="lm-overview-title" title={displayTitle}>
            {displayTitle}
          </span>
          <span className="lm-badge">v{audit.version}</span>
          {isDraft && <span className="lm-badge paused">Draft</span>}
        </div>

        {!editing && (
          <button
            type="button"
            className="lm-icon-btn"
            onClick={startEditing}
            aria-label="Edit workflow title and description"
            title="Edit title & description (Markdown)"
          >
            <Pencil size={13} />
          </button>
        )}
      </div>

      {editing ? (
        <div className="lm-overview-editor">
          <label className="lm-field-label">
            <span>Title</span>
            <input
              type="text"
              className="lm-input"
              value={titleInput}
              placeholder={definition.metadata.name}
              onChange={(e) => setTitleInput(e.target.value)}
              disabled={saving}
              autoFocus
            />
          </label>

          <label className="lm-field-label">
            <span>Description (Markdown)</span>
            <textarea
              className="lm-textarea"
              rows={5}
              value={descInput}
              onChange={(e) => setDescInput(e.target.value)}
              disabled={saving}
              placeholder="Describe what this workflow does (supports Markdown headings, lists, links, and code)."
            />
          </label>

          {saveError && (
            <div className="lm-badge failed" style={{ borderRadius: 6, padding: "4px 8px" }}>
              {saveError}
            </div>
          )}

          <div className="lm-row">
            <span className="lm-muted" style={{ fontSize: 11 }}>
              Ctrl+Enter to save · Esc to cancel
            </span>
            <div style={{ display: "flex", gap: 6 }}>
              <button
                type="button"
                className="lm-btn"
                disabled={saving}
                onClick={cancelEditing}
                style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
              >
                <X size={12} />
                <span>Cancel</span>
              </button>
              <button
                type="button"
                className="lm-btn primary"
                disabled={saving}
                onClick={() => handleSave().catch(() => {})}
                style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
              >
                <Check size={12} />
                <span>{saving ? "Saving..." : "Save"}</span>
              </button>
            </div>
          </div>
        </div>
      ) : (
        !minimized && (
          <div className="lm-overview-body">
            <MarkdownContent text={definition.metadata.description} />
            <div className="lm-overview-chips">
              {audit.hasSchedulingOrWaits && <span className="lm-badge">scheduled / wait</span>}
              {audit.wakesOwningSession && (
                <span className="lm-badge running">wakes owning session</span>
              )}
              {audit.hasCheckpoints && <span className="lm-badge paused">human checkpoint</span>}
              {audit.submachinesImported.map((m) => (
                <span key={m} className="lm-badge">
                  submachine: {m}
                </span>
              ))}
            </div>
          </div>
        )
      )}
    </div>
  );
}
