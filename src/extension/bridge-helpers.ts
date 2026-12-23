import fs from "node:fs";
import path from "node:path";
import type { PendingGateInfo } from "../storage/trace-store.js";
import { HttpError } from "./server.js";

/**
 * Resolve extension asset directories for both dev-repo (`dist/extension.mjs`)
 * and installed (`~/.copilot/extensions/loadmaster/extension.mjs`) layouts.
 *
 * Installed layout stores bundled workflow seeds in `<extDir>/workflow-seeds/`
 * so they remain strictly separate from the user's editable global catalog at
 * `<extDir>/workflows/`.
 */
export function resolveAssetDirs(baseDir: string): {
  canvasDistDir: string;
  bundledWorkflowsDir: string;
  bundledPlaybooksDir: string;
} {
  const sameDirCanvas = path.join(baseDir, "canvas");
  const siblingWorkflowSeeds = path.join(baseDir, "workflow-seeds");
  const parentWorkflows = path.resolve(baseDir, "..", "workflows");
  const siblingPlaybooks = path.join(baseDir, "playbooks");
  const parentPlaybooks = path.resolve(baseDir, "..", "playbooks");

  return {
    canvasDistDir: sameDirCanvas,
    bundledWorkflowsDir: fs.existsSync(siblingWorkflowSeeds)
      ? siblingWorkflowSeeds
      : parentWorkflows,
    bundledPlaybooksDir: fs.existsSync(siblingPlaybooks) ? siblingPlaybooks : parentPlaybooks,
  };
}

/**
 * Determine whether a raw Resume call (without an explicit gate resolution) may
 * auto-complete a pending checkpoint. `humanOnly: true` checkpoints can NEVER be
 * auto-completed by raw Resume, even when their sole outcome is `"resumed"`.
 */
export function canAutoResumePendingGate(gate: PendingGateInfo): boolean {
  return (
    gate.kind === "checkpoint" &&
    !gate.humanOnly &&
    gate.allowedOutcomes.length === 1 &&
    gate.allowedOutcomes[0] === "resumed"
  );
}

/**
 * Enforce `humanOnly` barrier at the host bridge boundary before resolving a gate.
 */
export function assertGateCompletionAuthorized(
  gate: PendingGateInfo,
  completedBy: "agent" | "user" | undefined,
): void {
  if (gate.kind === "checkpoint" && gate.humanOnly && completedBy !== "user") {
    throw new HttpError(
      403,
      `Checkpoint "${gate.stateId}" requires direct human confirmation in the Loadmaster canvas and cannot be completed by an agent.`,
    );
  }
}
