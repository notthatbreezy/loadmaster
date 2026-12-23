import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const distDir = path.join(repoRoot, "dist");
const bundledWorkflowsDir = path.join(repoRoot, "workflows");
const bundledPlaybooksDir = path.join(repoRoot, "playbooks");

const copilotHome = process.env.COPILOT_HOME || path.join(os.homedir(), ".copilot");
const targetDir = path.join(copilotHome, "extensions", "loadmaster");
const targetCanvasDir = path.join(targetDir, "canvas");
const targetWorkflowSeedsDir = path.join(targetDir, "workflow-seeds");
const targetPlaybooksDir = path.join(targetDir, "playbooks");

const extSource = path.join(distDir, "extension.mjs");
const canvasSource = path.join(distDir, "canvas");

if (!fs.existsSync(extSource) || !fs.existsSync(canvasSource)) {
  console.error("Build artifacts missing. Run `npm run build` before `npm run install:user`.");
  process.exit(1);
}

fs.mkdirSync(targetDir, { recursive: true });
fs.copyFileSync(extSource, path.join(targetDir, "extension.mjs"));

fs.rmSync(targetCanvasDir, { recursive: true, force: true });
fs.cpSync(canvasSource, targetCanvasDir, { recursive: true });

// Copy bundled starter workflows into `<targetDir>/workflow-seeds/` (strictly separate from
// the editable global catalog at `<targetDir>/workflows/`). On startup, WorkflowCatalog
// compares seeds against live catalog files, archives unmodified stock revisions, upgrades
// stock workflows cleanly, and preserves any user-customized YAML untouched.
fs.rmSync(targetWorkflowSeedsDir, { recursive: true, force: true });
fs.mkdirSync(targetWorkflowSeedsDir, { recursive: true });
if (fs.existsSync(bundledWorkflowsDir)) {
  for (const entry of fs.readdirSync(bundledWorkflowsDir)) {
    if (!entry.endsWith(".yaml") && !entry.endsWith(".yml")) continue;
    const src = path.join(bundledWorkflowsDir, entry);
    const dst = path.join(targetWorkflowSeedsDir, entry);
    fs.copyFileSync(src, dst);
  }
}

// Copy bundled review playbooks file-by-file without deleting `<targetDir>/playbooks/`
// so user-owned custom playbooks under `playbooks/` are never removed on upgrade.
function copyTreePreservingUserFiles(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyTreePreservingUserFiles(srcPath, dstPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

if (fs.existsSync(bundledPlaybooksDir)) {
  copyTreePreservingUserFiles(bundledPlaybooksDir, targetPlaybooksDir);
}

const thirdPartyNotices = path.join(repoRoot, "THIRD_PARTY_NOTICES.md");
if (fs.existsSync(thirdPartyNotices)) {
  fs.copyFileSync(thirdPartyNotices, path.join(targetDir, "THIRD_PARTY_NOTICES.md"));
}

console.log(`Installed Loadmaster extension to ${targetDir}`);
