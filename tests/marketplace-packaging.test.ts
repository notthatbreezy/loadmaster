import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { loadHostSdk } from "../src/extension/host-sdk.js";
import { getGlobalCatalogDir, WorkflowCatalog } from "../src/storage/catalog.js";
import { initializeCatalog } from "../src/storage/migrate-legacy.js";

const homes: string[] = [];
function makeHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "loadmaster-data-test-"));
  homes.push(home);
  return home;
}
function put(home: string, name: string, text: string) {
  const file = path.join(home, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}
function initialize(home: string) {
  const bundledWorkflowsDir = path.join(home, "empty-seeds");
  fs.mkdirSync(bundledWorkflowsDir, { recursive: true });
  return initializeCatalog({ home, bundledWorkflowsDir });
}
afterEach(() => {
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

describe("Marketplace data durability", () => {
  it("stages only shipped Git example files and rejects extra packaged data during freshness checks", () => {
    const home = makeHome();
    const script = put(home, "scripts/stage-release.mjs", fs.readFileSync("scripts/stage-release.mjs", "utf8"));
    for (const file of ["dist/extension.mjs", "dist/action-admin.mjs", "src/actions/contract.ts", "dist/canvas/index.html",
      "docs/how-to/git-branch-watch.md", "docs/reference/custom-actions.md", "workflows/seed.yaml", "playbooks/example.md",
      "THIRD_PARTY_NOTICES.md", "LICENSE"]) put(home, file, "fixture");
    const exampleFiles = ["action.mjs", "manifest.json", "workflow.yaml"];
    for (const file of exampleFiles) put(home, `dist/examples/git-branch/${file}`, "shipped");
    put(home, "dist/examples/git-branch/config.json", "local");
    put(home, "dist/examples/git-branch/old/note.txt", "unrelated");
    put(home, "dist/examples/local-plugin/action.mjs", "unrelated");
    const stage = (...args: string[]) => execFileSync(process.execPath, [script, ...args], { cwd: home, stdio: "pipe" });
    stage();
    expect(fs.readFileSync(path.join(home, "extensions", "loadmaster", "LICENSE"), "utf8")).toBe("fixture");
    const examples = path.join(home, "extensions", "loadmaster", "action-examples");
    expect(fs.readdirSync(examples)).toEqual(["git-branch"]);
    expect(fs.readdirSync(path.join(examples, "git-branch")).sort()).toEqual(exampleFiles);
    stage("--check");
    put(examples, "git-branch/config.json", "local");
    expect(() => stage("--check")).toThrow(/stale/);
  });

  it("migrates a disabled/moved install, revisions, seed manifest, traces, portfolios and custom playbooks without deleting originals or resurrecting data", async () => {
    const home = makeHome();
    const files = [
      "workflows/custom.yaml",
      "workflows/revisions/custom/previous.yaml",
      "workflows/.bundled-digests.json",
      "artifacts/sessions/session-1/runs/run-1.json",
      "artifacts/sessions/session-1/runs/run-1.portfolio.json",
      "playbooks/custom/notes.md",
    ];
    const content = (name: string) => name.endsWith(".bundled-digests.json") ? "{}" : name;
    for (const name of files) put(home, path.join("loadmaster-legacy", name), content(name));
    await initialize(home);
    expect(getGlobalCatalogDir(home)).toBe(path.join(home, "loadmaster", "workflows"));
    for (const name of files) {
      expect(fs.readFileSync(path.join(home, "loadmaster", name), "utf8")).toBe(content(name));
      expect(fs.readFileSync(path.join(home, "loadmaster-legacy", name), "utf8")).toBe(content(name));
    }
    fs.unlinkSync(path.join(home, "loadmaster", files[0]!));
    put(home, path.join("loadmaster", files[3]!), "edited");
    await initialize(home);
    expect(fs.existsSync(path.join(home, "loadmaster", files[0]!))).toBe(false);
    expect(fs.readFileSync(path.join(home, "loadmaster", files[3]!), "utf8")).toBe("edited");
  });

  it("preflights existing destination conflicts before copying or seeding", async () => {
    const home = makeHome();
    put(home, "extensions/loadmaster/workflows/a.yaml", "legacy a");
    put(home, "extensions/loadmaster/workflows/z.yaml", "legacy z");
    put(home, "loadmaster/workflows/z.yaml", "new z");
    await expect(initialize(home)).rejects.toThrow(/conflict.*z.yaml/i);
    expect(fs.existsSync(path.join(home, "loadmaster", "workflows", "a.yaml"))).toBe(false);
    expect(fs.readFileSync(path.join(home, "loadmaster", "workflows", "z.yaml"), "utf8")).toBe("new z");
    expect(fs.existsSync(path.join(home, "loadmaster", ".legacy-migration.json"))).toBe(false);
  });

  it("resumes an interrupted migration without overwriting a copied file subsequently edited by the user", async () => {
    const home = makeHome();
    const key = path.join("extensions", "loadmaster", "workflows", "a.yaml");
    put(home, key, "original");
    put(home, "extensions/loadmaster/artifacts/sessions/s/runs/r.portfolio.json", "portfolio");
    put(home, "loadmaster/workflows/a.yaml", "user edit");
    put(home, "loadmaster/.legacy-migration.json", JSON.stringify({
      version: 1, complete: false,
      copied: { [key]: createHash("sha256").update("original").digest("hex") },
    }));
    await initialize(home);
    expect(fs.readFileSync(path.join(home, "loadmaster", "workflows", "a.yaml"), "utf8")).toBe("user edit");
    expect(fs.readFileSync(path.join(home, "loadmaster", "artifacts", "sessions", "s", "runs", "r.portfolio.json"), "utf8")).toBe("portfolio");
  });

  it("rejects inconsistent legacy locations and damaged journals without changing user data", async () => {
    const home = makeHome();
    put(home, "extensions/loadmaster/workflows/custom.yaml", "first");
    put(home, "loadmaster-legacy/workflows/custom.yaml", "second");
    await expect(initialize(home)).rejects.toThrow(/Conflicting legacy copies/);
    put(home, "loadmaster/.legacy-migration.json", '{"version":1,"complete":"yes","copied":{}}');
    await expect(initialize(home)).rejects.toThrow(/Invalid.*journal/);
    expect(fs.existsSync(path.join(home, "loadmaster", "workflows"))).toBe(false);
  });

  it("refuses redirected legacy or destination data directories without writing outside the home", async () => {
    const home = makeHome();
    const other = makeHome();
    put(home, "extensions/loadmaster/workflows/custom.yaml", "legacy");
    fs.mkdirSync(path.join(home, "loadmaster"), { recursive: true });
    fs.symlinkSync(other, path.join(home, "loadmaster", "workflows"), process.platform === "win32" ? "junction" : "dir");
    await expect(initialize(home)).rejects.toThrow(/symbolic link/);
    expect(fs.readdirSync(other)).toEqual([]);
  });

  it("normalizes interrupted receipts across source moves and separators without restoring deleted or colliding with edited targets", async () => {
    const home = makeHome();
    const copied = {
      "extensions\\loadmaster\\workflows\\edited.yaml": createHash("sha256").update("original edit").digest("hex"),
      "loadmaster-legacy/workflows/deleted.yaml": createHash("sha256").update("original deletion").digest("hex"),
    };
    put(home, "loadmaster-legacy/workflows/edited.yaml", "original edit");
    put(home, "loadmaster-legacy/workflows/deleted.yaml", "original deletion");
    put(home, "loadmaster-legacy/artifacts/sessions/s/runs/new.json", "new trace");
    put(home, "loadmaster/workflows/edited.yaml", "new user edit");
    put(home, "loadmaster/.legacy-migration.json", JSON.stringify({ version: 1, complete: false, copied }));
    await initialize(home);
    expect(fs.readFileSync(path.join(home, "loadmaster", "workflows", "edited.yaml"), "utf8")).toBe("new user edit");
    expect(fs.existsSync(path.join(home, "loadmaster", "workflows", "deleted.yaml"))).toBe(false);
    expect(fs.readFileSync(path.join(home, "loadmaster", "artifacts", "sessions", "s", "runs", "new.json"), "utf8")).toBe("new trace");
    const journal = JSON.parse(fs.readFileSync(path.join(home, "loadmaster", ".legacy-migration.json"), "utf8"));
    expect(Object.keys(journal.copied)).toEqual(expect.arrayContaining(["workflows/edited.yaml", "workflows/deleted.yaml"]));
    expect(Object.keys(journal.copied).every((key) => !key.includes("\\") && !key.startsWith("extensions/") && !key.startsWith("loadmaster-legacy/"))).toBe(true);
  });

  it("ignores newly shipped ZIP playbooks alone and recovers older playbook-only completion markers when real data arrives", async () => {
    const home = makeHome();
    put(home, "extensions/loadmaster/playbooks/shipped.md", "stock");
    await initialize(home);
    const journal = path.join(home, "loadmaster", ".legacy-migration.json");
    expect(fs.existsSync(journal)).toBe(false);
    expect(fs.existsSync(path.join(home, "loadmaster", "playbooks"))).toBe(false);
    put(home, "loadmaster/.legacy-migration.json", JSON.stringify({
      version: 1, complete: true,
      copied: { "extensions/loadmaster/playbooks/shipped.md": createHash("sha256").update("stock").digest("hex") },
    }));
    put(home, "loadmaster-legacy/workflows/custom.yaml", "real custom data");
    await initialize(home);
    expect(fs.readFileSync(path.join(home, "loadmaster", "workflows", "custom.yaml"), "utf8")).toBe("real custom data");
    expect(JSON.parse(fs.readFileSync(journal, "utf8")).phase).toBe("complete");
  });

  it("retains an interrupted copy obligation across repeated restarts until its missing original is restored", async () => {
    const home = makeHome();
    const file = "artifacts/sessions/s/runs/r.json";
    const fileName = `.loadmaster-migrate-${"0".repeat(32)}.tmp`;
    put(home, `loadmaster/artifacts/sessions/s/runs/${fileName}`, "partial");
    put(home, "loadmaster/.legacy-migration.json", JSON.stringify({
      version: 2, phase: "copying", copied: {},
      staged: { path: file, digest: createHash("sha256").update("complete trace").digest("hex"), fileName },
    }));
    await expect(initialize(home)).rejects.toThrow(/requires its original data/);
    await expect(initialize(home)).rejects.toThrow(/requires its original data/);
    put(home, `loadmaster-legacy/${file}`, "complete trace");
    await initialize(home);
    expect(fs.readFileSync(path.join(home, "loadmaster", file), "utf8")).toBe("complete trace");
    expect(fs.existsSync(path.join(home, "loadmaster", "artifacts", "sessions", "s", "runs", fileName))).toBe(false);
  });

  it("preserves customized and removed seed workflows across upgrades", () => {
    const home = makeHome();
    const globalDir = getGlobalCatalogDir(home);
    const catalog = new WorkflowCatalog({ globalDir });
    const seeds = path.join(process.cwd(), "workflows");
    catalog.seedBundledWorkflows(seeds);
    const removed = path.join(globalDir, "getting-started.yaml");
    fs.unlinkSync(removed);
    const custom = path.join(globalDir, "pr-review-watch.yaml");
    const customized = fs.readFileSync(custom, "utf8").replace("name: pr-review-watch", "name: pr-review-watch\n  title: My custom watcher");
    fs.writeFileSync(custom, customized);
    catalog.seedBundledWorkflows(seeds);
    expect(fs.existsSync(removed)).toBe(false);
    expect(fs.readFileSync(custom, "utf8")).toBe(customized);
    put(home, "loadmaster/workflows/.bundled-digests.json", '{"getting-started.yaml":false}');
    expect(() => catalog.seedBundledWorkflows(seeds)).toThrow(/Cannot read bundled seed manifest/);
    expect(fs.existsSync(removed)).toBe(false);
  });
});

describe("Host SDK compatibility boundary", () => {
  const exports = { createCanvas() {}, joinSession() {}, defineWorkflow() {} };
  it("supports either host namespace and only retries a missing package", async () => {
    const attempts: string[] = [];
    expect(await loadHostSdk(async (name) => {
      attempts.push(name);
      if (name.startsWith("@github/")) {
        throw Object.assign(new Error("Cannot find package '@github/copilot-sdk' imported from extension.mjs"), { code: "ERR_MODULE_NOT_FOUND" });
      }
      return exports;
    })).toBe(exports);
    expect(attempts).toEqual(["@github/copilot-sdk/extension", "@microsoft/copilot-sdk/extension"]);
    expect(await loadHostSdk(async () => exports)).toBe(exports);
  });

  it("surfaces missing exports, transitive dependencies and initialization failures without falling back", async () => {
    for (const failure of [
      new Error("host initialization failed"),
      Object.assign(new Error("Cannot find package 'transitive-dependency' imported from sdk.mjs"), { code: "ERR_MODULE_NOT_FOUND" }),
    ]) {
      let calls = 0;
      await expect(loadHostSdk(async () => { calls++; throw failure; })).rejects.toBe(failure);
      expect(calls).toBe(1);
    }
    await expect(loadHostSdk(async () => ({ createCanvas() {}, joinSession() {} }))).rejects.toThrow(/must export defineWorkflow/);
  });
});
