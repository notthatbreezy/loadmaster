import type { JsonObject, JsonValue } from "../definition/types.js";

export interface GateProposalReply {
  readonly threadId: string;
  readonly commentId?: string;
  readonly body: string;
}

export interface GateProposalField {
  readonly label: string;
  readonly value: string;
  readonly monospace?: boolean;
}

export interface ExtractedGateProposal {
  readonly fields: readonly GateProposalField[];
  readonly proposedActions: readonly string[];
  readonly proposedReplies: readonly GateProposalReply[];
  readonly openAssumptions: readonly string[];
  readonly warnings: readonly string[];
  readonly rawJson: string | null;
}

function asNonEmptyString(val: unknown): string | null {
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asStringArray(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  const out: string[] = [];
  for (const item of val) {
    if (typeof item === "string" && item.trim().length > 0) {
      out.push(item.trim());
    }
  }
  return out;
}

function extractReplies(val: unknown): GateProposalReply[] {
  if (!Array.isArray(val)) return [];
  const out: GateProposalReply[] = [];
  for (const item of val) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const body = asNonEmptyString(obj.body);
    const commentId =
      asNonEmptyString(obj.commentId) ??
      (typeof obj.commentId === "number" && Number.isFinite(obj.commentId)
        ? String(obj.commentId)
        : undefined);
    const threadId = asNonEmptyString(obj.threadId) ?? commentId ?? "(top-level)";
    if (body) {
      out.push({ threadId, ...(commentId ? { commentId } : {}), body });
    }
  }
  return out;
}

/**
 * Extract structured, immutable proposal details from a checkpoint gate's
 * `currentInput` so human reviewers see pinned artifact refs/versions, full
 * base/head SHAs, review synthesis, test evidence, proposed actions, and exact
 * PR reply bodies before clicking an approval button.
 */
export function extractGateProposal(currentInput: JsonValue | undefined): ExtractedGateProposal {
  if (!currentInput || typeof currentInput !== "object" || Array.isArray(currentInput)) {
    return {
      fields: [],
      proposedActions: [],
      proposedReplies: [],
      openAssumptions: [],
      warnings: [],
      rawJson: currentInput !== undefined ? JSON.stringify(currentInput, null, 2) : null,
    };
  }

  const root = currentInput as JsonObject;
  const nestedProposal =
    root.proposal && typeof root.proposal === "object" && !Array.isArray(root.proposal)
      ? (root.proposal as JsonObject)
      : null;

  const pick = (key: string): unknown =>
    nestedProposal && nestedProposal[key] !== undefined ? nestedProposal[key] : root[key];

  const fields: GateProposalField[] = [];
  const addField = (label: string, val: unknown, monospace = false): void => {
    const s = asNonEmptyString(val);
    if (s) fields.push({ label, value: s, monospace });
  };

  const scopeRef = asNonEmptyString(pick("scopeArtifactRef"));
  const scopeVer = asNonEmptyString(pick("scopeArtifactVersion"));
  const scopeSection = asNonEmptyString(pick("scopeArtifactSection"));
  if (scopeRef) {
    const verSuffix = scopeVer ? ` (v${scopeVer.replace(/^v/i, "")})` : "";
    const secSuffix = scopeSection && !scopeRef.includes("#") ? ` § ${scopeSection}` : "";
    fields.push({
      label: "Scope Artifact",
      value: `${scopeRef}${secSuffix}${verSuffix}`,
      monospace: true,
    });
  }

  const planRef = asNonEmptyString(pick("planArtifactRef"));
  const planVer = asNonEmptyString(pick("planArtifactVersion"));
  const planSection = asNonEmptyString(pick("planArtifactSection"));
  if (planRef) {
    const verSuffix = planVer ? ` (v${planVer.replace(/^v/i, "")})` : "";
    const secSuffix = planSection && !planRef.includes("#") ? ` § ${planSection}` : "";
    fields.push({
      label: "Plan Artifact",
      value: `${planRef}${secSuffix}${verSuffix}`,
      monospace: true,
    });
  }

  addField("Report Destination", pick("reportDestination"));
  addField("Shared Document", pick("pinnedSharedDocRef"), true);
  addField("PR URL", pick("prUrl"), true);
  addField("Event ID", pick("eventId") ?? pick("batchId"), true);
  addField("Repository", pick("repoPath"), true);
  const branch = asNonEmptyString(pick("branch"));
  const baseBranch = asNonEmptyString(pick("baseBranch"));
  if (branch) {
    fields.push({
      label: "Branch",
      value: baseBranch ? `${branch} → ${baseBranch}` : branch,
      monospace: true,
    });
  }

  // Always show FULL base and head SHAs — never truncate approval-critical revisions.
  addField("Base SHA", pick("baseSha") ?? pick("expectedBaseSha") ?? pick("reviewedBaseSha"), true);
  const expectedRemoteHeadSha = asNonEmptyString(pick("expectedRemoteHeadSha"));
  const headSha = asNonEmptyString(
    pick("headSha") ?? pick("expectedHeadSha") ?? pick("reviewedHeadSha"),
  );
  if (expectedRemoteHeadSha) {
    fields.push({ label: "Expected Remote Head", value: expectedRemoteHeadSha, monospace: true });
    if (headSha) {
      fields.push({ label: "Approved Local Head", value: headSha, monospace: true });
    }
  } else if (headSha) {
    fields.push({ label: "Head SHA", value: headSha, monospace: true });
  }
  addField("Scope Summary", pick("scopeSummary"));
  addField("Plan Summary", pick("planSummary"));
  addField("Implementation Summary", pick("implementationSummary") ?? pick("fixSummary"));
  addField("Test Evidence", pick("testEvidence"));
  const reportRef = asNonEmptyString(pick("findingsReportRef"));
  const reportSection = asNonEmptyString(pick("findingsReportSection"));
  if (reportRef) {
    const secSuffix = reportSection && !reportRef.includes("#") ? ` § ${reportSection}` : "";
    fields.push({
      label: "Review Report",
      value: `${reportRef}${secSuffix}`,
      monospace: true,
    });
  }
  addField("Review Synthesis", pick("findingsSummary"));
  addField("Dissent / Open Notes", pick("dissentSummary"));
  addField("Escalation Reason", pick("escalationReason"));

  const reviewPass = pick("reviewPass");
  const remediationPass = pick("remediationPass");
  if (typeof reviewPass === "number") {
    fields.push({
      label: "Review / Remediation Pass",
      value:
        typeof remediationPass === "number"
          ? `Review ${reviewPass} · Remediation ${remediationPass}`
          : `Review ${reviewPass}`,
    });
  }

  const proposedActions = asStringArray(pick("proposedActions"));
  const proposedReplies = extractReplies(pick("proposedReplies"));
  const openAssumptions = asStringArray(pick("openAssumptions"));

  const warnings: string[] = [];
  const skipNote = asNonEmptyString(pick("antiSpecAnchoringNote"));
  const gateProv = pick("gateProvenance");
  if (gateProv && typeof gateProv === "object" && !Array.isArray(gateProv)) {
    const gp = gateProv as Record<string, unknown>;
    if (gp.scopeSkipped === true) {
      warnings.push("Scope human gate was skipped (unapproved assumptions).");
    }
    if (gp.planSkipped === true) {
      warnings.push("Plan human gate was skipped (unapproved assumptions).");
    }
    const provNote = asNonEmptyString(gp.antiSpecAnchoringNote);
    if (provNote && (gp.scopeSkipped === true || gp.planSkipped === true)) {
      warnings.push(provNote);
    }
  } else if (skipNote) {
    warnings.push(skipNote);
  }

  return {
    fields,
    proposedActions,
    proposedReplies,
    openAssumptions,
    warnings,
    rawJson: JSON.stringify(currentInput, null, 2),
  };
}
