import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildCapabilityAudit,
  bumpPatchVersion,
  computeSemanticDiff,
  parseStateMachineYaml,
  updateWorkflowYamlMetadata,
} from "../src/definition/parser.js";
import { validateAgainstSchema } from "../src/definition/schema.js";
import { WorkflowCatalog } from "../src/storage/catalog.js";

const REPO_WORKFLOWS = path.resolve(process.cwd(), "workflows");

describe("Loadmaster definition parser, schema validation, and catalog bundling", () => {
  it("parses bundled starter workflows and resolves an immutable pinned bundle", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lm-cat-"));
    try {
      const catalog = new WorkflowCatalog({ globalDir: tmpDir });
      catalog.seedBundledWorkflows(REPO_WORKFLOWS);

      const list = catalog.list();
      expect(list.invalidFiles).toEqual([]);
      expect(list.entries.map((e) => e.name).sort()).toEqual([
        "dev-feature-lifecycle",
        "getting-started",
        "pr-portfolio-watch",
        "pr-review-watch",
        "pr-reviewer-watch",
        "session-wake",
      ]);

      const resolved = catalog.resolveBundle("pr-review-watch");
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) return;

      expect(resolved.bundle.rootName).toBe("pr-review-watch");
      expect(Object.keys(resolved.bundle.submachines)).toContain("session-wake@1");

      const audit = buildCapabilityAudit(resolved.bundle.root, resolved.bundle.submachines);
      expect(audit.wakesOwningSession).toBe(true);
      expect(audit.hasSchedulingOrWaits).toBe(true);
      expect(audit.hasCheckpoints).toBe(false);
      expect(audit.submachinesImported).toContain("session-wake@1");

      const validInputs = validateAgainstSchema(
        resolved.bundle.root.inputs.schema,
        {
          prUrl: "https://github.com/example-org/example-repo/pull/42",
          lastReviewedHeadSha: "01234567",
          pollMinutes: 5,
        },
        "/inputs",
        resolved.bundle.root.schemas,
      );
      expect(validInputs.ok).toBe(true);

      const invalidInputs = validateAgainstSchema(
        resolved.bundle.root.inputs.schema,
        { prUrl: "not-a-uri", pollSeconds: 2 },
        "/inputs",
        resolved.bundle.root.schemas,
      );
      expect(invalidInputs.ok).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("rejects dangling transitions and missing terminal states with path diagnostics", () => {
    const brokenYaml = `
apiVersion: loadmaster/v1
kind: StateMachine
metadata:
  name: broken-wf
  version: "1"
  description: Invalid graph
inputs:
  schema:
    type: object
    properties: {}
initial: step_a
states:
  step_a:
    type: action
    action: data.pass
    transitions:
      ok: nonexistent_state
      failure: step_a
`;
    const parsed = parseStateMachineYaml(brokenYaml);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.diagnostics.some((d) => d.path.includes("step_a"))).toBe(true);
    expect(parsed.diagnostics.some((d) => d.message.toLowerCase().includes("terminal"))).toBe(true);
  });

  it("computes semantic state diffs for draft review badges", () => {
    const baseYaml = fs.readFileSync(path.join(REPO_WORKFLOWS, "session-wake.yaml"), "utf8");
    const baseParsed = parseStateMachineYaml(baseYaml);
    expect(baseParsed.ok).toBe(true);
    if (!baseParsed.ok) return;

    const modifiedYaml = baseYaml.replace("done_continue:", "done_continue:\n    summary: Updated summary\n  extra_terminal:\n    type: terminal\n    status: blocked\n  _placeholder_unused:");
    // Cleanly add a new terminal state instead of a placeholder
    const cleanModified = `${baseYaml}
  extra_blocked:
    type: terminal
    status: blocked
    summary: Added in draft
`;
    const nextParsed = parseStateMachineYaml(cleanModified);
    expect(nextParsed.ok).toBe(true);
    if (!nextParsed.ok) return;

    const diff = computeSemanticDiff(baseParsed.value, "rev-base", nextParsed.value);
    expect(diff.states.extra_blocked?.badge).toBe("added");
    expect(diff.states.wake_owning_session?.badge).toBe("unchanged");
    void modifiedYaml;
  });

  it("updates metadata.title and Markdown metadata.description while preserving YAML comments", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lm-meta-"));
    try {
      const commentedYaml = `# Top-level comment preserved across metadata edits
apiVersion: loadmaster/v1
kind: StateMachine
metadata:
  name: custom-watch
  version: "1.0.0"
  description: Original description
inputs:
  schema:
    type: object
    properties: {}
initial: done
states:
  # Terminal comment preserved
  done:
    type: terminal
    status: succeeded
`;
      const catalog = new WorkflowCatalog({ globalDir: tmpDir });
      const saved = catalog.saveDefinition(commentedYaml);
      expect(saved.ok).toBe(true);

      const updated = catalog.updateMetadata("custom-watch", {
        title: "PR Review Watch",
        description: "## Schedule\n- Polls every **5 min**\n- [x] Zero LLM turns while idle",
      });
      expect(updated.ok).toBe(true);
      if (!updated.ok) return;

      expect(updated.saved.definition.metadata.title).toBe("PR Review Watch");
      expect(updated.saved.definition.metadata.description).toContain("## Schedule");
      expect(updated.saved.yaml).toContain("# Top-level comment preserved across metadata edits");
      expect(updated.saved.yaml).toContain("# Terminal comment preserved");

      // Clearing title removes metadata.title cleanly
      const clearedYaml = updateWorkflowYamlMetadata(updated.saved.yaml, { title: null });
      const reparsed = parseStateMachineYaml(clearedYaml);
      expect(reparsed.ok).toBe(true);
      if (!reparsed.ok) return;
      expect(reparsed.value.metadata.title).toBeUndefined();
      expect(clearedYaml).toContain("# Top-level comment preserved across metadata edits");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("ships pr-review-watch v1.3.0 with pollMinutes default 30 and warns when editing saved YAML without bumping version", () => {
    const prYaml = fs.readFileSync(path.join(REPO_WORKFLOWS, "pr-review-watch.yaml"), "utf8");
    const parsed = parseStateMachineYaml(prYaml);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.metadata.version).toBe("1.3.0");
    const pollMinutesProp = (
      parsed.value.inputs.schema.properties as Record<string, Record<string, unknown>>
    )?.pollMinutes;
    expect(pollMinutesProp?.default).toBe(30);
    expect(pollMinutesProp?.minimum).toBe(0.25);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lm-ver-guard-"));
    try {
      const catalog = new WorkflowCatalog({ globalDir: tmpDir });
      catalog.seedBundledWorkflows(REPO_WORKFLOWS);

      // Modify description without bumping version -> version_not_bumped warning
      const modifiedSameVersion = updateWorkflowYamlMetadata(prYaml, {
        description: "Updated description without version bump",
      });
      const draftWarn = catalog.buildDraft(modifiedSameVersion);
      expect(draftWarn.ok).toBe(true);
      if (!draftWarn.ok) return;
      expect(draftWarn.draft.diagnostics.some((d) => d.code === "version_not_bumped")).toBe(true);

      // Bumping version via updateWorkflowYamlMetadata clears the warning
      const bumpedVersion = bumpPatchVersion(parsed.value.metadata.version);
      expect(bumpedVersion).toBe("1.3.1");
      const modifiedBumped = updateWorkflowYamlMetadata(modifiedSameVersion, {
        version: bumpedVersion,
      });
      const draftClean = catalog.buildDraft(modifiedBumped);
      expect(draftClean.ok).toBe(true);
      if (!draftClean.ok) return;
      expect(draftClean.draft.diagnostics.some((d) => d.code === "version_not_bumped")).toBe(false);
      expect(draftClean.draft.version).toBe("1.3.1");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
