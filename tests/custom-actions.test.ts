import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { build } from "esbuild";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { administer } from "../src/actions/admin.js";
import { ActionPlugins, actionHome, inspectPlugin, parseActionManifest } from "../src/actions/plugins.js";
import type { ActionExecutionContext } from "../src/actions/registry.js";
import { parseStateMachineYaml } from "../src/definition/parser.js";
import type { JsonValue, PinnedDefinitionBundle } from "../src/definition/types.js";
import { runPinnedBundle, type WorkflowRuntimeAdapter } from "../src/engine/interpreter.js";
import { createActionState, actionStateDirectory } from "../src/storage/action-state.js";
import { WorkflowCatalog } from "../src/storage/catalog.js";
import { TraceStore } from "../src/storage/trace-store.js";

const temporary: string[] = [];
const root = process.cwd();
function temp() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "loadmaster-actions-"));
  temporary.push(directory);
  return directory;
}
function put(directory: string, name: string, content: string) {
  const file = path.join(directory, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}
afterEach(() => { for (const directory of temporary.splice(0)) fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); });

const manifest = {
  apiVersion: "loadmaster/action-plugin/v1", id: "example", version: "1.0.0", description: "Example",
  actions: [{ name: "example.action", description: "Example action", inputSchema: { type: "object" },
    outputSchema: { type: "object", additionalProperties: false, required: ["value"], properties: { value: { type: "number" } } },
    outcomes: ["ok", "failure"] }],
};
const yaml = `apiVersion: loadmaster/v1
kind: StateMachine
metadata: {name: example, version: "1.0.0", description: Example}
inputs: {schema: {type: object}}
initial: act
states:
  act:
    type: action
    action: example.action
    transitions: {ok: done, failure: failed}
  done: {type: terminal, status: succeeded}
  failed: {type: terminal, status: failed}
`;
function plugin(home: string, source: string, id = "example") {
  const directory = path.join(home, "source", id);
  put(directory, "manifest.json", JSON.stringify({ ...manifest, id }));
  put(directory, "action.mjs", source);
  return directory;
}
async function install(home: string, directory: string) {
  await administer(["install", directory], home);
  const id = inspectPlugin(directory).manifest.id;
  const installed = path.join(actionHome(home), "installed", id);
  await administer(["trust", id, inspectPlugin(installed).digest], home);
  return new ActionPlugins(home);
}
function catalog(home: string, plugins: ActionPlugins) {
  return new WorkflowCatalog({ globalDir: path.join(home, "catalog"), ...plugins.parseOptions(),
    actionIdentities: Object.fromEntries(plugins.identities),
    assertActionIntegrity: (name) => plugins.actions.get(name)?.assertIntegrity?.() });
}
const noGit = {
  async getJson<T>(): Promise<T> { throw new Error("No live APIs"); },
  async getPaginatedArray<T>(): Promise<T[]> { throw new Error("No live APIs"); },
};
function context(home: string, runId = "r", visitKey = "visit"): ActionExecutionContext {
  return { runId, visitKey, sessionId: "owner", signal: new AbortController().signal,
    traceStore: new TraceStore(path.join(home, "runs")), githubClient: noGit,
    wakeOwningSession: async () => { throw new Error("No agent turns"); } };
}
function resolved(cat: WorkflowCatalog, source: string): PinnedDefinitionBundle {
  const result = cat.resolveBundleFromYaml(source);
  if (!result.ok) throw new Error(result.error);
  return result.bundle;
}

describe("Executable action trust and pinned replay", () => {
  it("never imports on inspection/install/validation; requires exact approval and rejects changed or revoked artifacts even on replay", async () => {
    const home = temp();
    const marker = path.join(home, "executed");
    const source = plugin(home, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'executed');
export const actions = {'example.action': async () => ({outcome: 'ok', output: {value: 1}})};`);
    inspectPlugin(source);
    await administer(["install", source], home);
    expect(new ActionPlugins(home).actions.has("example.action")).toBe(false);
    expect(parseStateMachineYaml(yaml).ok).toBe(false);
    expect(fs.existsSync(marker)).toBe(false);
    await expect(administer(["trust", "example", "0".repeat(64)], home)).rejects.toThrow(/exact/);
    const plugins = await install(home, source);
    const cat = catalog(home, plugins);
    const draft = cat.buildDraft(yaml);
    if (!draft.ok) throw new Error("Expected draft");
    expect(draft.draft.audit.highlights.join(" ")).toContain("full local privileges");
    expect(draft.draft.bundle.actionIdentities?.["example.action"]?.digest).toHaveLength(64);
    expect(fs.existsSync(marker)).toBe(false);
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(plugins.actions.get("example.action")!.execute({}, { ...context(home), signal: cancelled.signal })).rejects.toThrow();
    expect(fs.existsSync(marker)).toBe(false);
    const journal = new Map<string, JsonValue>();
    const runtime: WorkflowRuntimeAdapter = { runId: "r", async step(key, produce) {
      if (journal.has(key)) return journal.get(key)!;
      const result = await produce(); journal.set(key, result); return result;
    }, async pause() { throw new Error("No pause"); }, phase() {}, log() {} };
    const ctx = context(home);
    const identity = draft.draft.bundle.actionIdentities?.["example.action"];
    if (!identity) throw new Error("Missing action identity");
    const { digest, trustMode, version, pluginId } = identity;
    const transported = { ...draft.draft.bundle, actionIdentities: { "example.action": { digest, trustMode, version, pluginId } } };
    plugins.assertBundle(transported);
    const run = () => runPinnedBundle({ runtime, sessionId: "owner", bundle: transported,
      rawInputs: {}, traceStore: ctx.traceStore, githubClient: noGit, actions: plugins.actions, wakeOwningSession: ctx.wakeOwningSession });
    await expect(run()).resolves.toMatchObject({ status: "succeeded" });
    expect(fs.existsSync(marker)).toBe(true);
    fs.unlinkSync(marker);
    await run();
    expect(fs.existsSync(marker)).toBe(false);
    const installed = path.join(actionHome(home), "installed", "example");
    put(installed, "config.json", '{"changed":true}');
    expect(cat.buildDraft(yaml)).toMatchObject({ ok: false });
    expect(() => plugins.assertBundle(draft.draft.bundle)).toThrow(/changed/);
    await expect(run()).rejects.toThrow(/changed/);
    expect(new ActionPlugins(home).diagnostics.join(" ")).toContain("fresh local approval");
    await administer(["revoke", "example"], home);
    expect(() => plugins.assertBundle(draft.draft.bundle)).toThrow(/revoked/);
    expect(() => new ActionPlugins(home).assertBundle(draft.draft.bundle)).toThrow(/missing/);
  });

  it("admits directory edits only after opt-in/reload and keeps running identities pinned", async () => {
    const home = temp();
    const directory = path.join(actionHome(home), "trusted", "example");
    put(directory, "manifest.json", JSON.stringify(manifest));
    put(directory, "action.mjs", "export const actions = {'example.action': async () => ({outcome:'ok', output:{value:1}})};");
    expect(new ActionPlugins(home).actions.has("example.action")).toBe(false);
    await administer(["directory", "enable"], home);
    const first = new ActionPlugins(home);
    const bundle = resolved(catalog(home, first), yaml);
    expect(bundle.actionIdentities?.["example.action"]?.trustMode).toBe("directory");
    put(directory, "action.mjs", "export const actions = {'example.action': async () => ({outcome:'ok', output:{value:2}})};");
    expect(() => first.assertBundle(bundle)).toThrow(/changed/);
    const second = new ActionPlugins(home);
    expect(resolved(catalog(home, second), yaml).bundleDigest).not.toBe(bundle.bundleDigest);
    expect(() => second.assertBundle(bundle)).toThrow(/differs/);
    const secondBundle = resolved(catalog(home, second), yaml);
    await administer(["directory", "disable"], home);
    expect(() => second.assertBundle(secondBundle)).toThrow(/revoked/);
  });

  it("rejects collisions, invalid manifests/schemas and undeclared transitions; pins actions in imported submachines", async () => {
    expect(() => parseActionManifest({ ...manifest, actions: [{ ...manifest.actions[0], name: "data.pass" }] })).toThrow(/collision/);
    expect(() => parseActionManifest({ ...manifest, actions: [{ ...manifest.actions[0], inputSchema: { $ref: "https://example.invalid/schema" } }] })).toThrow(/self-contained/);
    expect(() => parseActionManifest({ ...manifest, actions: [{ ...manifest.actions[0], outputSchema: { type: "nonsense" } }] })).toThrow(/schema/);
    const home = temp();
    const plugins = await install(home, plugin(home, "export const actions = {'example.action': async () => ({outcome:'ok', output:{value:1}})};"));
    expect(parseStateMachineYaml(yaml.replace("ok: done", "undeclared: done"), plugins.parseOptions()).ok).toBe(false);
    const cat = catalog(home, plugins);
    expect(cat.saveDefinition(yaml).ok).toBe(true);
    const outer = `apiVersion: loadmaster/v1
kind: StateMachine
metadata: {name: outer, version: "1.0.0", description: Outer}
inputs: {schema: {type: object}}
imports: {child: example@1}
initial: child
states:
  child: {type: submachine, machine: child, transitions: {succeeded: done, failed: done}}
  done: {type: terminal, status: succeeded}
`;
    const bundle = resolved(cat, outer);
    expect(bundle.actionIdentities?.["example.action"]).toBeDefined();
    expect(cat.buildDraft(outer)).toMatchObject({ ok: true, draft: { audit: { executableActions: { "example.action": expect.anything() } } } });
    const other = plugin(home, "export const actions = {};", "other");
    await administer(["install", other], home);
    await administer(["trust", "other", inspectPlugin(path.join(actionHome(home), "installed", "other")).digest], home);
    const ambiguous = new ActionPlugins(home);
    expect(ambiguous.diagnostics.join(" ")).toMatch(/collision.*example.action/i);
    expect(ambiguous.actions.has("data.pass")).toBe(true);
    expect(ambiguous.actions.has("example.action")).toBe(false);
    expect(() => ambiguous.assertBundle(bundle)).toThrow(/missing/);
  });

  it("isolates stray files and overlapping trust IDs even when the two manifests name different actions", async () => {
    const home = temp();
    await install(home, plugin(home, "export const actions = {};"));
    await administer(["directory", "enable"], home);
    const trusted = path.join(actionHome(home), "trusted");
    put(trusted, ".DS_Store", "ignored");
    for (const id of ["example", "independent"]) {
      put(trusted, `${id}/manifest.json`, JSON.stringify({ ...manifest, id, actions: [{ ...manifest.actions[0], name: `${id}.local` }] }));
      put(trusted, `${id}/action.mjs`, "export const actions = {};");
    }
    const registry = new ActionPlugins(home);
    expect(registry.diagnostics.join(" ")).toContain(".DS_Store");
    expect(registry.diagnostics.join(" ")).toMatch(/duplicate plugin ID example/i);
    expect([...registry.identities.keys()]).toEqual(["independent.local"]);
    const cat = catalog(home, registry);
    cat.seedBundledWorkflows(path.join(root, "workflows"));
    expect(cat.list().entries).toHaveLength(6);
  });

  it("removes only installed action files and leaves adjacent user data intact", async () => {
    const home = temp();
    await install(home, plugin(home, "export const actions = {};"));
    const directory = path.join(actionHome(home), "installed", "example");
    put(directory, "notes.txt", "keep");
    put(directory, "backup/config.json", "also keep");
    await administer(["remove", "example"], home);
    expect(fs.readdirSync(directory).sort()).toEqual(["backup", "notes.txt"]);
    expect(fs.readFileSync(path.join(directory, "backup", "config.json"), "utf8")).toBe("also keep");
    expect(new ActionPlugins(home).diagnostics).toEqual([]);
  });

  it.each([
    "{outcome:'unknown',output:{value:1}}",
    "{outcome:'ok',output:{value:NaN}}",
    "{outcome:'ok',output:{value:undefined}}",
    "{outcome:'ok',output:{value:'wrong'}}",
    "{outcome:'ok',output:{get value(){return 1}}}",
  ])("rejects invalid executable results before journaling success: %s", async (result) => {
    const home = temp();
    const plugins = await install(home, plugin(home, `export const actions = {'example.action': async () => (${result})};`));
    await expect(plugins.actions.get("example.action")!.execute({}, context(home))).rejects.toThrow();
  });

  it("cannot resolve unpinned relative helper imports and does not discover workspace/legacy actions", async () => {
    const home = temp();
    const source = plugin(home, "import './helper.mjs'; export const actions = {'example.action':async()=>({outcome:'ok',output:{value:1}})};");
    put(source, "helper.mjs", "throw new Error('must not load');");
    put(home, ".github/extensions/example/action.mjs", "throw new Error('workspace');");
    put(home, "extensions/loadmaster/actions/example/action.mjs", "throw new Error('legacy');");
    const plugins = await install(home, source);
    await expect(plugins.actions.get("example.action")!.execute({}, context(home))).rejects.toThrow();
    const plain = new ActionPlugins(temp());
    const cat = catalog(temp(), plain);
    cat.seedBundledWorkflows(path.join(root, "workflows"));
    expect(cat.list().entries).toHaveLength(6);
  });

  it("rejects redirected installs and preserves title upgrades and customized starter YAML", async () => {
    const home = temp();
    const source = plugin(home, "export const actions = {};");
    const outside = temp();
    fs.symlinkSync(source, path.join(outside, "redirected"), process.platform === "win32" ? "junction" : "dir");
    expect(() => inspectPlugin(path.join(outside, "redirected"))).toThrow(/redirected/);
    const seeds = path.join(home, "seeds");
    const stock = fs.readFileSync(path.join(root, "workflows", "dev-feature-lifecycle.yaml"), "utf8");
    const prior = stock.replace("  title: Agent Implementation Lifecycle\n", "")
      .replace("Agent Implementation Lifecycle encountered", "Dev Feature Lifecycle encountered");
    put(seeds, "dev-feature-lifecycle.yaml", prior);
    const cat = new WorkflowCatalog({ globalDir: path.join(home, "cat") });
    cat.seedBundledWorkflows(seeds);
    put(seeds, "dev-feature-lifecycle.yaml", stock);
    cat.seedBundledWorkflows(seeds);
    expect(cat.get("dev-feature-lifecycle")?.title).toBe("Agent Implementation Lifecycle");
    expect(fs.readdirSync(path.join(home, "cat", "revisions", "dev-feature-lifecycle")).length).toBeGreaterThan(1);
    const customized = stock.replace("title: Agent Implementation Lifecycle", "title: My implementation workflow");
    expect(cat.saveDefinition(customized).ok).toBe(true);
    cat.seedBundledWorkflows(seeds);
    expect(cat.get("dev-feature-lifecycle")?.yaml).toBe(customized);
  });
});

describe("Scoped plugin state publication", () => {
  it("serializes competing CAS writes, recovers receipts, isolates scopes and refuses cancelled/unsupported acknowledgements", async () => {
    const home = temp();
    const traceStore = new TraceStore(path.join(home, "runs"));
    const bundle = resolved(new WorkflowCatalog({ globalDir: path.join(home, "cat") }), yaml.replace("example.action", "data.pass").replace("ok: done", "ok: done"));
    traceStore.initRun({ runId: "r", sessionId: "owner", bundle, inputs: {} });
    const state = (visitKey: string, sessionId = "owner") => createActionState({
      home, pluginId: "example", sessionId, runId: "r", visitKey, traceStore, signal: new AbortController().signal,
    });
    const first = state("first");
    const second = state("second");
    const results = await Promise.allSettled([first.write("branch", 0, "a"), second.write("branch", 0, "b")]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    const original = await first.read("branch");
    const winner = results[0]?.status === "fulfilled" ? "first" : "second";
    // Simulate death after state publication and before its receipt publication.
    const stateDirectory = actionStateDirectory(home, "example", "owner");
    const receipt = fs.readdirSync(stateDirectory).find((file) => file.endsWith(".receipt.json"))!;
    fs.unlinkSync(path.join(stateDirectory, receipt));
    await expect(state(winner).write("branch", 0, original.value)).resolves.toEqual(original);
    await state("third").write("branch", 1, "newer");
    await expect(state(winner).write("branch", 0, original.value)).resolves.toEqual(original);
    expect((await state("read").read("branch")).value).toBe("newer");
    expect((await state("read", "other-session").read("branch")).revision).toBe(0);
    expect((await state("read").read("other-branch")).revision).toBe(0);
    await expect(state("bad-ack").commitAfterTask("branch", 2, "skip", { stateId: "review", afterVisitKey: "first", outcome: "reviewed" })).rejects.toThrow(/successfully/);
    const trace = traceStore.load("r")!;
    trace.domainStatus = "cancelled"; traceStore.save(trace);
    await expect(state("cancelled").write("branch", 2, "skip")).rejects.toThrow(/Inactive/);
  });
});

class Boundary extends Error {}
let exampleSource: string;
beforeAll(async () => {
  const result = await build({ entryPoints: [path.join(root, "examples", "git-branch", "action.ts")],
    bundle: true, platform: "node", format: "esm", write: false, target: "node22" });
  exampleSource = result.outputFiles[0]!.text;
});
function gitFixture(home: string, format: "sha1" | "sha256") {
  const work = path.join(home, "work");
  const remote = path.join(home, "remote.git");
  fs.mkdirSync(work);
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "Example", GIT_AUTHOR_EMAIL: "example@example.invalid",
      GIT_COMMITTER_NAME: "Example", GIT_COMMITTER_EMAIL: "example@example.invalid" }, stdio: ["ignore", "pipe", "pipe"] }).trim();
  git(home, "init", "--bare", `--object-format=${format}`, remote);
  git(work, "init", "--initial-branch=main", `--object-format=${format}`);
  git(work, "remote", "add", "origin", remote);
  let count = 0;
  const commit = () => {
    put(work, "file.txt", `commit ${++count}\n`);
    git(work, "add", "file.txt"); git(work, "commit", "-m", `Commit ${count}`);
    git(work, "push", "--quiet", "origin", "main");
    return git(work, "rev-parse", "HEAD");
  };
  return { work, remote, git, commit, baseline: commit() };
}
async function gitWatch(home: string, format: "sha1" | "sha256" = "sha1") {
  const fixture = gitFixture(home, format);
  const directory = path.join(home, "source", "git-branch");
  put(directory, "manifest.json", fs.readFileSync(path.join(root, "examples", "git-branch", "manifest.json"), "utf8"));
  put(directory, "action.mjs", exampleSource);
  put(directory, "config.json", JSON.stringify({ repositories: { project: { path: fixture.work, remote: "origin" } } }));
  const plugins = await install(home, directory);
  const bundle = resolved(catalog(home, plugins), fs.readFileSync(path.join(root, "examples", "git-branch", "workflow.yaml"), "utf8"));
  const traceStore = new TraceStore(path.join(home, "runs"));
  const prompts: string[] = [];
  const journals = new Map<string, Map<string, JsonValue>>();
  const run = (runId: string, input: Record<string, JsonValue> = {}) => {
    const journal = journals.get(runId) ?? new Map<string, JsonValue>();
    journals.set(runId, journal);
    return runPinnedBundle({
      sessionId: "owner", bundle, traceStore, githubClient: noGit, actions: plugins.actions,
      rawInputs: { repository: "project", branch: "main", ...input },
      wakeOwningSession: async (prompt) => { prompts.push(prompt); return { messageId: `${prompts.length}` }; },
      runtime: { runId, async step(key, producer) {
        if (key.includes(":wait:")) throw new Boundary("wait");
        if (journal.has(key)) return journal.get(key)!;
        const result = await producer(); journal.set(key, result); return result;
      }, async pause() { throw new Boundary("review"); }, phase() {}, log() {} },
    });
  };
  const finish = (runId: string, outcome: string, summary = "Explained the complete observed range in chat.") => {
    const trace = traceStore.load(runId)!;
    const gate = trace.pendingGate!;
    traceStore.save({ ...trace, gateResolutions: { ...trace.gateResolutions, [gate.visitKey]: {
      outcome, output: { summary }, completedAt: new Date().toISOString(), completedBy: "agent",
    } } });
  };
  const stop = (runId: string) => {
    const trace = traceStore.load(runId)!; trace.domainStatus = "cancelled"; traceStore.save(trace);
  };
  const pollEvent = (runId: string) => traceStore.load(runId)!.visits.find((v) => v.stateId === "poll")!.output;
  const forgetAcknowledgement = (runId: string) => {
    const journal = journals.get(runId)!;
    for (const key of journal.keys()) if (key.includes(":acknowledge:")) journal.delete(key);
  };
  return { ...fixture, plugins, bundle, traceStore, prompts, run, finish, stop, pollEvent, forgetAcknowledgement };
}

describe("Offline Git branch watch against a real bare remote", () => {
  it("resolves relative remotes, skips fetch on quiet polls and retains only the two SHA-256 range endpoints", async () => {
    const home = temp();
    const watch = await gitWatch(home, "sha256");
    watch.git(watch.work, "remote", "set-url", "origin", "../remote.git");
    await expect(watch.run("baseline")).rejects.toThrow("wait");
    const caches = path.join(actionStateDirectory(home, "git-branch", "owner"), "git-cache");
    const cache = path.join(caches, fs.readdirSync(caches)[0]!);
    const cached = (...args: string[]) => watch.git(cache, "-c", "core.longpaths=true", "--git-dir", cache, ...args);
    const refs = () => cached("for-each-ref", "--format=%(objectname)").split("\n").sort();
    expect(refs()).toEqual([watch.baseline]);
    // A quiet poll must not even try to fetch or repair refs in a healthy cache.
    cached("config", "protocol.file.allow", "never");
    for (const id of ["quiet-1", "quiet-2", "quiet-3"]) await expect(watch.run(id)).rejects.toThrow("wait");
    expect(refs()).toEqual([watch.baseline]);
    expect(watch.prompts).toHaveLength(0);
    cached("config", "--unset", "protocol.file.allow");
    const observed = watch.commit();
    await expect(watch.run("review")).rejects.toThrow("review");
    const late = watch.commit();
    expect(refs()).toEqual([watch.baseline, observed].sort());
    watch.finish("review", "reviewed");
    await expect(watch.run("review")).rejects.toThrow("wait");
    await expect(watch.run("next")).rejects.toThrow("review");
    expect(watch.pollEvent("next")).toMatchObject({ from: observed, to: late });
    expect(refs()).toEqual([observed, late].sort());
  }, 60_000);

  it("baselines silently, reviews the complete range, acknowledges only success and keeps arrivals during review for the next start", async () => {
    const watch = await gitWatch(temp());
    await expect(watch.run("quiet")).rejects.toThrow("wait");
    expect(watch.prompts).toHaveLength(0);
    const first = watch.commit();
    const observed = watch.commit();
    await expect(watch.run("review-1")).rejects.toThrow("review");
    expect(watch.pollEvent("review-1")).toMatchObject({ from: watch.baseline, to: observed, rewrite: false });
    const captured = watch.pollEvent("review-1");
    if (!captured || typeof captured !== "object" || Array.isArray(captured) || typeof captured.cacheDirectory !== "string") throw new Error("Expected captured range");
    expect(watch.git(captured.cacheDirectory, "-c", "core.longpaths=true", "--git-dir", captured.cacheDirectory,
      "rev-list", `${watch.baseline}..${observed}`).split("\n").sort()).toEqual([first, observed].sort());
    expect(watch.prompts).toHaveLength(1);
    const arrived = watch.commit();
    // A competing owner stays quiet while the first range is claimed.
    await expect(watch.run("racing")).rejects.toThrow("wait");
    expect(watch.prompts).toHaveLength(1);
    watch.finish("review-1", "reviewed");
    await expect(watch.run("review-1")).rejects.toThrow("wait");
    watch.forgetAcknowledgement("review-1");
    await expect(watch.run("review-1")).rejects.toThrow("wait");
    expect(watch.prompts).toHaveLength(1);
    watch.stop("review-1");
    await expect(watch.run("review-2")).rejects.toThrow("review");
    expect(watch.pollEvent("review-2")).toMatchObject({ from: observed, to: arrived });
    watch.finish("review-2", "reviewed");
    await expect(watch.run("review-2")).rejects.toThrow("wait");
    watch.stop("review-2");
    await expect(watch.run("restart-quiet")).rejects.toThrow("wait");
    expect(watch.prompts).toHaveLength(2);
    expect(first).not.toBe(observed);
    const event = watch.pollEvent("review-1");
    expect(JSON.stringify(event)).not.toContain(watch.remote);
  }, 60_000);

  it("retains rejected/cancelled ranges, marks rewrites, isolates reset keys and rejects unsafe branch/path inputs", async () => {
    const watch = await gitWatch(temp());
    await expect(watch.run("baseline")).rejects.toThrow("wait");
    const changed = watch.commit();
    await expect(watch.run("rejected")).rejects.toThrow("review");
    watch.finish("rejected", "rejected");
    await expect(watch.run("rejected")).resolves.toMatchObject({ status: "failed" });
    await expect(watch.run("retry")).rejects.toThrow("review");
    expect(watch.pollEvent("retry")).toMatchObject({ from: watch.baseline, to: changed });
    watch.finish("retry", "reviewed", "");
    await expect(watch.run("retry")).resolves.toMatchObject({ status: "failed" });
    await expect(watch.run("after-cancel")).rejects.toThrow("review");
    expect(watch.pollEvent("after-cancel")).toMatchObject({ from: watch.baseline, to: changed });
    watch.finish("after-cancel", "reviewed");
    await expect(watch.run("after-cancel")).rejects.toThrow("wait");
    watch.stop("after-cancel");
    // Rewind the remote to an existing object without changing the working checkout.
    watch.git(watch.work, "push", "--force", "origin", `${watch.baseline}:refs/heads/main`);
    await expect(watch.run("rewrite")).rejects.toThrow("review");
    expect(watch.pollEvent("rewrite")).toMatchObject({ from: changed, to: watch.baseline, rewrite: true });
    const rewritten = watch.pollEvent("rewrite");
    if (!rewritten || typeof rewritten !== "object" || Array.isArray(rewritten) || typeof rewritten.cacheDirectory !== "string") throw new Error("Expected rewrite range");
    expect(watch.git(rewritten.cacheDirectory, "-c", "core.longpaths=true", "--git-dir", rewritten.cacheDirectory,
      "for-each-ref", "--format=%(objectname)").split("\n").sort()).toEqual([changed, watch.baseline].sort());
    watch.stop("rewrite");
    const before = watch.prompts.length;
    await expect(watch.run("reset", { watchKey: "reset-1" })).rejects.toThrow("wait");
    expect(watch.prompts).toHaveLength(before);
    await expect(watch.run("bad-branch", { branch: "main;echo bad" })).resolves.toMatchObject({ status: "failed" });
    await expect(watch.run("path-in-yaml", { repository: watch.work })).resolves.toMatchObject({ status: "failed" });
    expect(watch.prompts).toHaveLength(before);
  }, 60_000);

  it("uses an explicit starting SHA only for new state and fails missing refs without advancing existing state", async () => {
    const watch = await gitWatch(temp());
    const tip = watch.commit();
    await expect(watch.run("start", { startSha: watch.baseline })).rejects.toThrow("review");
    expect(watch.pollEvent("start")).toMatchObject({ from: watch.baseline, to: tip });
    watch.finish("start", "reviewed");
    await expect(watch.run("start", { startSha: watch.baseline })).rejects.toThrow("wait");
    watch.stop("start");
    watch.git(watch.work, "push", "origin", ":refs/heads/main");
    await expect(watch.run("missing")).resolves.toMatchObject({ status: "failed" });
    watch.git(watch.work, "push", "origin", "main");
    const before = watch.prompts.length;
    await expect(watch.run("restored", { startSha: watch.baseline })).rejects.toThrow("wait");
    expect(watch.prompts).toHaveLength(before);
  }, 60_000);
});
