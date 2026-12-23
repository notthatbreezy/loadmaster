import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { loadHostSdk } from "../src/extension/host-sdk.js";
import { getGlobalCatalogDir, WorkflowCatalog } from "../src/storage/catalog.js";
import { migrateLegacyData } from "../src/storage/migrate-legacy.js";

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
afterEach(() => {
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

describe("Marketplace data durability", () => {
  it("migrates a disabled/moved install, revisions, seed manifest, traces, portfolios and custom playbooks without deleting originals or resurrecting data", () => {
    const home = makeHome();
    const files = [
      "workflows/custom.yaml",
      "workflows/revisions/custom/previous.yaml",
      "workflows/.bundled-digests.json",
      "artifacts/sessions/session-1/runs/run-1.json",
      "artifacts/sessions/session-1/runs/run-1.portfolio.json",
      "playbooks/custom/notes.md",
    ];
    for (const name of files) put(home, path.join("loadmaster-legacy", name), name);
    migrateLegacyData(home);
    expect(getGlobalCatalogDir(home)).toBe(path.join(home, "loadmaster", "workflows"));
    for (const name of files) {
      expect(fs.readFileSync(path.join(home, "loadmaster", name), "utf8")).toBe(name);
      expect(fs.readFileSync(path.join(home, "loadmaster-legacy", name), "utf8")).toBe(name);
    }
    fs.unlinkSync(path.join(home, "loadmaster", files[0]!));
    put(home, path.join("loadmaster", files[3]!), "edited");
    migrateLegacyData(home);
    expect(fs.existsSync(path.join(home, "loadmaster", files[0]!))).toBe(false);
    expect(fs.readFileSync(path.join(home, "loadmaster", files[3]!), "utf8")).toBe("edited");
  });

  it("preflights existing destination conflicts before copying or seeding", () => {
    const home = makeHome();
    put(home, "extensions/loadmaster/workflows/a.yaml", "legacy a");
    put(home, "extensions/loadmaster/workflows/z.yaml", "legacy z");
    put(home, "loadmaster/workflows/z.yaml", "new z");
    expect(() => migrateLegacyData(home)).toThrow(/conflict.*z.yaml/i);
    expect(fs.existsSync(path.join(home, "loadmaster", "workflows", "a.yaml"))).toBe(false);
    expect(fs.readFileSync(path.join(home, "loadmaster", "workflows", "z.yaml"), "utf8")).toBe("new z");
    expect(fs.existsSync(path.join(home, "loadmaster", ".legacy-migration.json"))).toBe(false);
  });

  it("resumes an interrupted migration without overwriting a copied file subsequently edited by the user", () => {
    const home = makeHome();
    const key = path.join("extensions", "loadmaster", "workflows", "a.yaml");
    put(home, key, "original");
    put(home, "extensions/loadmaster/artifacts/sessions/s/runs/r.portfolio.json", "portfolio");
    put(home, "loadmaster/workflows/a.yaml", "user edit");
    put(home, "loadmaster/.legacy-migration.json", JSON.stringify({
      version: 1, complete: false,
      copied: { [key]: createHash("sha256").update("original").digest("hex") },
    }));
    migrateLegacyData(home);
    expect(fs.readFileSync(path.join(home, "loadmaster", "workflows", "a.yaml"), "utf8")).toBe("user edit");
    expect(fs.readFileSync(path.join(home, "loadmaster", "artifacts", "sessions", "s", "runs", "r.portfolio.json"), "utf8")).toBe("portfolio");
  });

  it("rejects inconsistent legacy locations and damaged journals without changing user data", () => {
    const home = makeHome();
    put(home, "extensions/loadmaster/workflows/custom.yaml", "first");
    put(home, "loadmaster-legacy/workflows/custom.yaml", "second");
    expect(() => migrateLegacyData(home)).toThrow(/Conflicting legacy copies/);
    put(home, "loadmaster/.legacy-migration.json", '{"version":1,"complete":"yes","copied":{}}');
    expect(() => migrateLegacyData(home)).toThrow(/Invalid.*journal/);
    expect(fs.existsSync(path.join(home, "loadmaster", "workflows"))).toBe(false);
  });

  it("refuses redirected legacy or destination data directories without writing outside the home", () => {
    const home = makeHome();
    const other = makeHome();
    put(home, "extensions/loadmaster/workflows/custom.yaml", "legacy");
    fs.mkdirSync(path.join(home, "loadmaster"), { recursive: true });
    fs.symlinkSync(other, path.join(home, "loadmaster", "workflows"), process.platform === "win32" ? "junction" : "dir");
    expect(() => migrateLegacyData(home)).toThrow(/symbolic link/);
    expect(fs.readdirSync(other)).toEqual([]);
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
