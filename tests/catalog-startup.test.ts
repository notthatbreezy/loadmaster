import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { build } from "esbuild";
import { afterEach, beforeAll, afterAll, describe, expect, it } from "vitest";

const homes: string[] = [];
const children = new Set<ChildProcess>();
let fixtureDir: string;
let fixtureModule: string;
beforeAll(async () => {
  fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "loadmaster-startup-module-"));
  fixtureModule = path.join(fixtureDir, "startup.mjs");
  await build({
    stdin: {
      contents: 'export { initializeCatalog } from "../src/storage/migrate-legacy"; export { withInitializationLock } from "../src/storage/initialization-lock";',
      resolveDir: path.join(process.cwd(), "tests"), loader: "ts",
    },
    bundle: true, platform: "node", format: "esm", target: "node22", outfile: fixtureModule,
    banner: { js: 'import {createRequire} from "node:module";const require=createRequire(import.meta.url);' },
  });
});
async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill("SIGKILL");
  await exited;
}
afterEach(async () => {
  await Promise.all([...children].map(stop));
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});
afterAll(() => fs.rmSync(fixtureDir, { recursive: true, force: true }));
function home() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loadmaster-startup-"));
  homes.push(dir);
  return dir;
}
function put(root: string, relative: string, content: string) {
  const target = path.join(root, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  return target;
}
function launch(root: string, mode = "start", seeds = path.join(process.cwd(), "workflows")) {
  const child = spawn(process.execPath, [
    path.join(process.cwd(), "tests", "fixtures", "catalog-startup.mjs"), fixtureModule, root, seeds, mode,
  ], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
  children.add(child);
  child.once("exit", () => children.delete(child));
  return child;
}
function waitFor(child: ChildProcess, phase: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error(`Child did not reach ${phase}.`)), 15_000);
    function finish(error?: Error) {
      clearTimeout(timer);
      child.off("message", message);
      child.off("exit", exit);
      error ? reject(error) : resolve();
    }
    function message(raw: unknown) {
      if (!raw || typeof raw !== "object" || !("phase" in raw)) return;
      if (raw.phase === "failed") finish(new Error("message" in raw ? String(raw.message) : "Startup failed."));
      else if (raw.phase === phase) finish();
    }
    function exit() { finish(new Error(`Child exited before ${phase}.`)); }
    child.on("message", message);
    child.once("exit", exit);
    child.once("error", (error) => finish(error));
  });
}
function digest(text: string) {
  return createHash("sha256").update(text).digest("hex");
}
function assertNoStages(dir: string) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    expect(entry.name.startsWith(".loadmaster-migrate-")).toBe(false);
    if (entry.isDirectory()) assertNoStages(path.join(dir, entry.name));
  }
}

describe("Cross-process first-launch durability", () => {
  it("serializes migration and seeding, never steals an active owner, and releases ownership on a crash", async () => {
    const root = home();
    const stock = fs.readFileSync(path.join(process.cwd(), "workflows", "pr-review-watch.yaml"), "utf8");
    const prior = `${stock}\n# previous stock revision\n`;
    put(root, "extensions/loadmaster/workflows/pr-review-watch.yaml", prior);
    put(root, "extensions/loadmaster/workflows/revisions/pr-review-watch/earlier.yaml", "earlier revision");
    put(root, "extensions/loadmaster/workflows/.bundled-digests.json", JSON.stringify({
      "pr-review-watch.yaml": digest(prior.replace(/\r\n/g, "\n")), "user-owned.yaml": digest("user-owned"),
    }));
    const first = launch(root, "seeded");
    await waitFor(first, "seeded");
    const catalog = path.join(root, "loadmaster", "workflows");
    const edited = `${fs.readFileSync(path.join(catalog, "pr-review-watch.yaml"), "utf8")}\n# user edit after initial seed\n`;
    fs.writeFileSync(path.join(catalog, "pr-review-watch.yaml"), edited);
    fs.unlinkSync(path.join(catalog, "getting-started.yaml"));
    const second = launch(root);
    const completed = waitFor(second, "done");
    await waitFor(second, "started");
    const didFinish = await Promise.race([completed.then(() => true), new Promise<false>((resolve) => setTimeout(() => resolve(false), 150))]);
    expect(didFinish).toBe(false);
    await stop(first);
    await completed;
    await Promise.all([waitFor(launch(root), "done"), waitFor(launch(root), "done")]);
    expect(fs.readFileSync(path.join(catalog, "pr-review-watch.yaml"), "utf8")).toBe(edited);
    expect(fs.existsSync(path.join(catalog, "getting-started.yaml"))).toBe(false);
    expect(fs.readFileSync(path.join(catalog, "revisions", "pr-review-watch", "earlier.yaml"), "utf8")).toBe("earlier revision");
    expect(fs.readdirSync(path.join(catalog, "revisions", "pr-review-watch")).length).toBeGreaterThanOrEqual(2);
    const manifest = JSON.parse(fs.readFileSync(path.join(catalog, ".bundled-digests.json"), "utf8"));
    expect(manifest["getting-started.yaml"]).toBeDefined();
    expect(manifest["user-owned.yaml"]).toBe(digest("user-owned"));
    expect(JSON.parse(fs.readFileSync(path.join(root, "loadmaster", ".legacy-migration.json"), "utf8")).phase).toBe("complete");
  }, 30_000);

  it.each(["partial", "published"])("recovers a process killed during %s publication, including a source move, without partial targets or orphaned owned stages", async (mode) => {
    const root = home();
    const content = JSON.stringify({ syntheticTrace: "complete trace bytes", payload: "x".repeat(128 * 1024) });
    const target = path.join(root, "loadmaster", "artifacts", "sessions", "s", "runs", "r.json");
    put(root, "extensions/loadmaster/artifacts/sessions/s/runs/r.json", content);
    const seeds = path.join(root, "empty-seeds");
    fs.mkdirSync(seeds);
    const interrupted = launch(root, mode, seeds);
    await waitFor(interrupted, mode);
    if (mode === "partial") expect(fs.existsSync(target)).toBe(false);
    else expect(fs.readFileSync(target, "utf8")).toBe(content);
    await stop(interrupted);
    fs.renameSync(path.join(root, "extensions", "loadmaster"), path.join(root, "loadmaster-legacy"));
    await waitFor(launch(root, "start", seeds), "done");
    expect(fs.readFileSync(target, "utf8")).toBe(content);
    assertNoStages(path.join(root, "loadmaster"));
    fs.unlinkSync(target);
    await waitFor(launch(root, "start", seeds), "done");
    expect(fs.existsSync(target)).toBe(false);
  }, 30_000);

  it("releases an OS-owned initialization lock after an owner dies before reading or writing a journal", async () => {
    const root = home();
    const owner = launch(root, "hold");
    await waitFor(owner, "locked");
    const follower = launch(root);
    const completed = waitFor(follower, "done");
    await waitFor(follower, "started");
    expect(fs.existsSync(path.join(root, "loadmaster"))).toBe(false);
    await stop(owner);
    await completed;
    expect(fs.readdirSync(path.join(root, "loadmaster", "workflows")).filter(n => n.endsWith(".yaml")).length).toBe(6);
  }, 30_000);
});
