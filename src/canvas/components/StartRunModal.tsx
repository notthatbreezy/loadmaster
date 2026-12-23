import React, { useEffect, useRef, useState } from "react";
import { Check, Play, X } from "lucide-react";
import { supportsStageInstructions, type JsonObject, type StateMachineDefinition } from "../../definition/types.js";
import { api } from "../api.js";
import {
  buildInitialFormValues,
  getSchemaNumericErrors,
  hasMissingRequiredValues,
  SchemaForm,
  type SchemaFieldNote,
} from "./SchemaForm.js";

const PR_URL_PATTERN = /^https:\/\/[^/]+\/[^/]+\/[^/]+\/pull\/\d+(?:[/?#].*)?$/i;

export type StartModalTarget =
  | {
      readonly instanceId: string;
      readonly kind: "saved";
      readonly workflowName: string;
      readonly version: string;
      readonly bundleDigest: string;
      readonly definition: StateMachineDefinition;
      readonly prefill?: JsonObject;
      readonly initialStageOverrides?: Record<string, string>;
      readonly notice?: string;
    }
  | {
      readonly instanceId: string;
      readonly kind: "draft";
      readonly draftId: string;
      readonly bundleDigest: string;
      readonly workflowName: string;
      readonly version: string;
      readonly definition: StateMachineDefinition;
      readonly prefill?: JsonObject;
      readonly initialStageOverrides?: Record<string, string>;
      readonly notice?: string;
    }
  | {
      readonly instanceId: string;
      readonly kind: "reconfigure";
      readonly replaceRunId: string;
      readonly workflowName: string;
      readonly version: string;
      readonly bundleDigest: string;
      readonly definition: StateMachineDefinition;
      readonly prefill: JsonObject;
      readonly initialStageOverrides?: Record<string, string>;
      readonly notice?: string;
    };

export function StartRunModal(props: {
  target: StartModalTarget;
  busy?: boolean;
  error?: string | null;
  onClose: () => void;
  onSubmit: (
    target: StartModalTarget,
    inputs: JsonObject,
    stageInstructionOverrides?: Record<string, string>,
  ) => Promise<void>;
}) {
  const { target, onClose, onSubmit } = props;
  const definition = target.definition;
  const displayTitle = definition.metadata.title?.trim() || definition.metadata.name;

  const configurableStages = Object.entries(definition.states)
    .filter(([, s]) => supportsStageInstructions(s))
    .map(([id, s]) => ({
      id,
      label: s.title?.trim() || s.stage?.label?.trim() || id,
      defaultInstructions:
        s.type === "session_task" || s.type === "agent_pool"
          ? s.instructions
          : s.type === "checkpoint"
            ? s.instructions ?? ""
            : "",
    }));

  const [stageOverrides, setStageOverrides] = useState<Record<string, string>>(() => ({
    ...(target.initialStageOverrides ?? {}),
  }));
  const customizedStageCount = configurableStages.filter((st) => {
    const val = stageOverrides[st.id];
    return typeof val === "string" && val.trim().length > 0 && val !== st.defaultInstructions;
  }).length;

  const [inputs, setInputs] = useState<JsonObject>(() =>
    buildInitialFormValues(definition.inputs.schema, target.prefill),
  );
  const inputsRef = useRef<JsonObject>(inputs);
  inputsRef.current = inputs;

  const [formValid, setFormValid] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [prHeadNote, setPrHeadNote] = useState<SchemaFieldNote | undefined>(undefined);

  const initialPrUrl = typeof inputs.prUrl === "string" ? inputs.prUrl.trim() : "";
  const initialSha =
    typeof inputs.lastReviewedHeadSha === "string" ? inputs.lastReviewedHeadSha.trim() : "";

  const lastAutoFilledShaRef = useRef<string | null>(null);
  const initialPrContextRef = useRef<{ prUrl: string; sha: string } | null>(
    initialPrUrl && initialSha ? { prUrl: initialPrUrl, sha: initialSha } : null,
  );
  const lastFetchedPrUrlRef = useRef<string>(initialPrUrl);

  // Close on Escape
  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  // Live PR HEAD auto-fill for workflows with `prUrl` + `lastReviewedHeadSha`
  const inputProps = (definition.inputs.schema.properties ?? {}) as Record<string, unknown>;
  const supportsPrHeadAutofill = "prUrl" in inputProps && "lastReviewedHeadSha" in inputProps;
  const hasDiscussionFingerprintInput = "lastDiscussionFingerprint" in inputProps;
  const prUrlValue = typeof inputs.prUrl === "string" ? inputs.prUrl.trim() : "";

  useEffect(() => {
    if (!supportsPrHeadAutofill) {
      setPrHeadNote(undefined);
      return;
    }

    const prUrlChanged = prUrlValue !== lastFetchedPrUrlRef.current;
    lastFetchedPrUrlRef.current = prUrlValue;

    // Clear stale auto-filled SHA OR stale prefilled SHA belonging to a previous PR URL,
    // and reset lastDiscussionFingerprint to "baseline" whenever prUrl changes.
    const clearStaleCursor = () => {
      const curSha =
        typeof inputsRef.current.lastReviewedHeadSha === "string"
          ? inputsRef.current.lastReviewedHeadSha.trim()
          : "";
      const matchesAutoFilled =
        curSha.length > 0 &&
        lastAutoFilledShaRef.current !== null &&
        curSha === lastAutoFilledShaRef.current;
      const initCtx = initialPrContextRef.current;
      const matchesStalePrefill =
        curSha.length > 0 &&
        initCtx !== null &&
        prUrlValue !== initCtx.prUrl &&
        curSha === initCtx.sha;
      const shouldClearSha = matchesAutoFilled || matchesStalePrefill;
      const shouldResetFp =
        hasDiscussionFingerprintInput &&
        inputsRef.current.lastDiscussionFingerprint !== "baseline";

      if (shouldClearSha) {
        lastAutoFilledShaRef.current = null;
        if (matchesStalePrefill) initialPrContextRef.current = null;
      }
      if (shouldClearSha || shouldResetFp) {
        setInputs((prev) => ({
          ...prev,
          ...(shouldClearSha ? { lastReviewedHeadSha: "" } : {}),
          ...(shouldResetFp ? { lastDiscussionFingerprint: "baseline" } : {}),
        }));
      }
    };

    if (!prUrlValue || !PR_URL_PATTERN.test(prUrlValue)) {
      if (prUrlChanged) clearStaleCursor();
      setPrHeadNote(undefined);
      return;
    }

    if (prUrlChanged) {
      clearStaleCursor();
    }

    // If a non-empty, non-baseline SHA is already present for this exact PR URL, leave it alone
    const existingSha =
      typeof inputsRef.current.lastReviewedHeadSha === "string"
        ? inputsRef.current.lastReviewedHeadSha.trim()
        : "";
    if (
      !prUrlChanged &&
      existingSha.length > 0 &&
      existingSha !== "baseline" &&
      existingSha !== lastAutoFilledShaRef.current
    ) {
      setPrHeadNote(undefined);
      return;
    }

    let cancelled = false;
    setPrHeadNote({ text: "Looking up current PR HEAD…", tone: "muted" });

    const timer = window.setTimeout(() => {
      api
        .getPullRequestHead(prUrlValue)
        .then((info) => {
          if (cancelled) return;
          const currentSha =
            typeof inputsRef.current.lastReviewedHeadSha === "string"
              ? inputsRef.current.lastReviewedHeadSha.trim()
              : "";
          const shouldWrite =
            currentSha.length === 0 ||
            currentSha === "baseline" ||
            currentSha === lastAutoFilledShaRef.current;
          if (shouldWrite) {
            lastAutoFilledShaRef.current = info.headSha;
            setInputs((prev) => ({ ...prev, lastReviewedHeadSha: info.headSha }));
            setPrHeadNote({
              text: `Auto-filled current HEAD from PR #${info.prNumber} (${info.owner}/${info.repo})`,
              tone: "muted",
            });
          } else {
            setPrHeadNote(undefined);
          }
        })
        .catch(() => {
          if (cancelled) return;
          setPrHeadNote({
            text: "Could not look up PR HEAD automatically — enter a baseline SHA or leave blank.",
            tone: "warn",
          });
        });
    }, 350);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [supportsPrHeadAutofill, hasDiscussionFingerprintInput, prUrlValue]);

  const modalCopy = (() => {
    switch (target.kind) {
      case "draft":
        return {
          ariaLabel: `Approve and start ${displayTitle}`,
          title: "Approve Draft & Start Run",
          subtitleSuffix: "",
          submittingLabel: "Starting…",
          submitLabel: "Approve & Start",
        };
      case "reconfigure":
        return {
          ariaLabel: `Edit run: ${displayTitle}`,
          title: "Edit Run Inputs & Schedule",
          subtitleSuffix: " · replaces active run in place",
          submittingLabel: "Updating…",
          submitLabel: "Save & Restart Run",
        };
      case "saved":
        return {
          ariaLabel: `Start run: ${displayTitle}`,
          title: "Start Run",
          subtitleSuffix: "",
          submittingLabel: "Starting…",
          submitLabel: "Start Run",
        };
      default: {
        const _exhaustive: never = target;
        return _exhaustive;
      }
    }
  })();

  const missingRequired = hasMissingRequiredValues(definition.inputs.schema, inputs);
  const numericErrors = getSchemaNumericErrors(definition.inputs.schema, inputs);
  const canSubmit =
    formValid &&
    !missingRequired &&
    Object.keys(numericErrors).length === 0 &&
    !submitting &&
    !props.busy;
  const combinedError = localError ?? props.error ?? null;

  const handleSubmit = async (ev: React.FormEvent) => {
    ev.preventDefault();
    if (!canSubmit) return;
    setSubmitting(true);
    setLocalError(null);
    try {
      const effectiveOverrides: Record<string, string> = {};
      for (const st of configurableStages) {
        const val = stageOverrides[st.id];
        if (typeof val === "string" && val.trim().length > 0 && val !== st.defaultInstructions) {
          effectiveOverrides[st.id] = val.trim();
        }
      }
      await onSubmit(
        target,
        inputs,
        Object.keys(effectiveOverrides).length > 0 ? effectiveOverrides : undefined,
      );
      onClose();
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="lm-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={modalCopy.ariaLabel}
      onClick={(ev) => {
        if (ev.target === ev.currentTarget) onClose();
      }}
    >
      <form className="lm-modal-sheet" onSubmit={handleSubmit}>
        <div className="lm-modal-header">
          <div>
            <div className="lm-modal-title">{modalCopy.title}</div>
            <div className="lm-muted" style={{ fontSize: 11.5 }}>
              {displayTitle} · v{target.version}
              {modalCopy.subtitleSuffix}
            </div>
          </div>
          <button
            type="button"
            className="lm-icon-btn"
            onClick={onClose}
            aria-label="Close start run dialog"
            title="Close (Esc)"
          >
            <X size={15} />
          </button>
        </div>

        <div className="lm-modal-body">
          {target.notice && (
            <div className="lm-muted" style={{ fontSize: 11.5, marginBottom: 10 }}>
              {target.notice}
            </div>
          )}
          {combinedError && (
            <div className="lm-inline-error" style={{ marginBottom: 10 }}>
              {combinedError}
            </div>
          )}
          <SchemaForm
            schema={definition.inputs.schema}
            values={inputs}
            onChange={setInputs}
            onValidityChange={setFormValid}
            fieldNotes={prHeadNote ? { lastReviewedHeadSha: prHeadNote } : undefined}
          />

          {configurableStages.length > 0 && (
            <details className="lm-stage-overrides-disclosure">
              <summary className="lm-stage-overrides-summary">
                <span>Customize Stage Instructions</span>
                {customizedStageCount > 0 && (
                  <span className="lm-badge running">{customizedStageCount} customized</span>
                )}
              </summary>
              <div className="lm-stack" style={{ gap: 10, marginTop: 10 }}>
                {configurableStages.map((st) => {
                  const currentVal = stageOverrides[st.id] ?? st.defaultInstructions;
                  const isCustom =
                    typeof stageOverrides[st.id] === "string" &&
                    stageOverrides[st.id]!.trim().length > 0 &&
                    stageOverrides[st.id] !== st.defaultInstructions;
                  return (
                    <div key={st.id} className="lm-stage-override-item">
                      <div className="lm-row" style={{ justifyContent: "space-between", marginBottom: 4 }}>
                        <label
                          htmlFor={`stage-override-input-${st.id}`}
                          style={{ fontWeight: 600, fontSize: 11.5 }}
                        >
                          {st.label} <span className="lm-muted">({st.id})</span>
                        </label>
                        {isCustom && (
                          <button
                            type="button"
                            className="lm-link-btn"
                            onClick={() =>
                              setStageOverrides((prev) => {
                                const next = { ...prev };
                                delete next[st.id];
                                return next;
                              })
                            }
                          >
                            Reset
                          </button>
                        )}
                      </div>
                      <textarea
                        id={`stage-override-input-${st.id}`}
                        className="lm-stage-textarea"
                        rows={3}
                        value={currentVal}
                        onChange={(ev) => {
                          const nextVal = ev.target.value;
                          setStageOverrides((prev) => ({ ...prev, [st.id]: nextVal }));
                        }}
                      />
                    </div>
                  );
                })}
              </div>
            </details>
          )}
        </div>

        <div className="lm-modal-footer">
          <button type="button" className="lm-btn" onClick={onClose} disabled={submitting}>
            Cancel
          </button>
          <button type="submit" className="lm-btn primary" disabled={!canSubmit}>
            {target.kind === "reconfigure" ? (
              <Check size={13} strokeWidth={2.2} />
            ) : (
              <Play size={11} fill="currentColor" strokeWidth={0} />
            )}
            <span>{submitting ? modalCopy.submittingLabel : modalCopy.submitLabel}</span>
          </button>
        </div>
      </form>
    </div>
  );
}
