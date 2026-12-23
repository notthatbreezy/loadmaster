import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { ActionContext, ActionHandlers, JsonObject, JsonValue } from "../../src/actions/contract.js";
import { withInitializationLock } from "../../src/storage/initialization-lock.js";

const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const ALIAS = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
function hash(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function object(value: JsonValue | undefined): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected structured Git watch data.");
  return value;
}
function text(value: JsonValue | undefined): string {
  if (typeof value !== "string" || !value) throw new Error("Expected a nonempty Git watch string.");
  return value;
}
function sha(value: JsonValue | undefined): string {
  const result = text(value);
  if (!SHA.test(result)) throw new Error("Expected a full Git object ID.");
  return result;
}

async function git(cwd: string, args: string[], ctx: ActionContext, allowNonzero = false) {
  ctx.signal.throwIfAborted();
  const hooks = join(ctx.dataDirectory, "empty-hooks");
  mkdirSync(hooks, { recursive: true });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const command = args[0] === "--git-dir" ? args[2] : args[0];
  return new Promise<{ output: string; code: number }>((resolve, reject) => {
    execFile("git", ["-c", `core.hooksPath=${hooks}`, "-c", "core.fsmonitor=false", "-c", "core.longpaths=true", "-c", "protocol.ext.allow=never", ...args], {
      cwd, signal: ctx.signal, timeout: 60_000, maxBuffer: 1024 * 1024,
      env: { ...env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GIT_OPTIONAL_LOCKS: "0" },
      windowsHide: true,
    }, (error, stdout) => {
      if (error && (!allowNonzero || typeof error.code !== "number")) {
        // Git diagnostics can contain credential-bearing remote URLs; do not journal them.
        reject(new Error(`Git ${command} failed; inspect your local Git configuration and connectivity (exit ${typeof error.code === "number" ? error.code : "unavailable"}).`));
      } else resolve({ output: stdout.trim(), code: error && typeof error.code === "number" ? error.code : 0 });
    });
  });
}

interface Cursor {
  readonly handled: string;
  readonly pending: null | { readonly owner: string; readonly visit: string; readonly from: string; readonly to: string; readonly rewrite: boolean };
}
function cursor(value: JsonValue): Cursor | null {
  if (value === null) return null;
  const v = object(value);
  const handled = sha(v.handled);
  const p = v.pending === null ? null : object(v.pending);
  if (!p) return { handled, pending: null };
  const rewrite = p.rewrite;
  if (typeof rewrite !== "boolean" || p.from !== handled || p.to === handled) {
    throw new Error("Persisted Git cursor has a contradictory pending range.");
  }
  return { handled, pending: {
    owner: text(p.owner), visit: text(p.visit), from: sha(p.from), to: sha(p.to), rewrite,
  } };
}

async function target(input: JsonObject, ctx: ActionContext) {
  const alias = text(input.repository);
  const branch = text(input.branch);
  if (!ALIAS.test(alias) || branch.startsWith("-") || branch.length > 255) throw new Error("Invalid repository alias or branch.");
  const repositories = object(ctx.config.repositories);
  const config = object(repositories[alias]);
  const repository = text(config.path);
  const remote = text(config.remote);
  if (!isAbsolute(repository) || !ALIAS.test(remote)) throw new Error("Configure an absolute local repository path and safe remote alias in user-local config.json.");
  const valid = await git(repository, ["check-ref-format", `refs/heads/${branch}`], ctx, true);
  if (valid.code !== 0) throw new Error("Expected an exact valid Git branch name.");
  const common = await git(repository, ["rev-parse", "--path-format=absolute", "--git-common-dir"], ctx);
  const url = (await git(repository, ["remote", "get-url", remote], ctx)).output;
  if (!url || url.startsWith("-") || /[\r\n]/.test(url)) throw new Error("Invalid configured Git remote.");
  if (process.platform === "win32" && /^[a-z]:[^/\\]/i.test(url)) throw new Error("Use an absolute path for a drive-relative Git remote.");
  // Git treats a colon before the first slash as a transport or SCP-style address.
  const remoteUrl = isAbsolute(url) || /^[^/\\:]+:/.test(url) ? url : resolve(realpathSync(repository), url);
  const generation = typeof input.watchKey === "string" ? input.watchKey : "default";
  const scope = hash(JSON.stringify([realpathSync(common.output), remote, remoteUrl, branch, generation]));
  const cacheDirectory = join(ctx.dataDirectory, "git-cache", `${Buffer.from(scope, "hex").toString("base64url")}.git`);
  return { alias, branch, repository, remoteUrl, scope, cacheDirectory };
}

function event(t: { alias: string; branch: string; scope: string; cacheDirectory: string }, c: NonNullable<Cursor["pending"]>, revision: number) {
  return { repository: t.alias, branch: t.branch, scope: t.scope, from: c.from, to: c.to,
    rewrite: c.rewrite, observedVisitKey: c.visit, revision, cacheDirectory: t.cacheDirectory };
}

export const actions: ActionHandlers = {
  "git.branch.poll": async (input, ctx) => {
    const t = await target(input, ctx);
    const snapshot = await ctx.state.read(t.scope);
    const current = cursor(snapshot.value);
    if (current?.pending && ctx.state.ownerActive(current.pending.owner)) {
      if (current.pending.owner === ctx.runId && current.pending.visit === ctx.visitKey) {
        return { outcome: "changed", output: event(t, current.pending, snapshot.revision) };
      }
      return { outcome: "busy", output: { repository: t.alias, branch: t.branch } };
    }
    const output = { repository: t.alias, branch: t.branch };
    const branchRef = `refs/heads/${t.branch}`;
    const lookup = await git(t.repository, ["ls-remote", "--exit-code", "--refs", t.remoteUrl, branchRef], ctx);
    const fields = lookup.output.split(/\s+/);
    if (fields.length !== 2 || fields[1] !== branchRef) throw new Error("Remote did not return the exact requested branch.");
    const advertised = sha(fields[0]);
    const initialized = () => existsSync(join(t.cacheDirectory, "HEAD"));
    if (current?.handled === advertised && !current.pending && initialized()) return { outcome: "unchanged", output };

    // Serialize cache replacement through claim publication so a losing poll cannot evict a pending range.
    return withInitializationLock(t.cacheDirectory, async () => {
      if ((await ctx.state.read(t.scope)).revision !== snapshot.revision) return { outcome: "busy", output };
      const format = advertised.length === 64 ? "sha256" : "sha1";
      const cache = (args: string[], allowNonzero = false) =>
        git(t.cacheDirectory, ["--git-dir", t.cacheDirectory, ...args], ctx, allowNonzero);
      const from = current?.handled ?? (input.startSha ? sha(input.startSha) : null);
      if (from && from.length !== advertised.length) throw new Error("Starting/previous SHA does not match the remote object format.");
      const existing = initialized();
      if (!existing) {
        await git(t.cacheDirectory, ["init", "--bare", "--quiet", `--object-format=${format}`,
          `--template=${join(ctx.dataDirectory, "empty-hooks")}`], ctx);
      } else if ((await cache(["rev-parse", "--show-object-format"])).output !== format) {
        throw new Error("Git cache object format differs from the remote; choose a new watchKey.");
      }
      const retain = (id: string) => cache(["update-ref", "refs/loadmaster/previous", id]);
      if (current && existing) await retain(current.handled);
      const ref = "refs/loadmaster/observed";
      await cache(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--no-auto-maintenance",
        t.remoteUrl, `+${branchRef}:${ref}`]);
      // The branch can advance between ls-remote and fetch. Review the tip actually fetched.
      const tip = sha((await cache(["rev-parse", "--verify", ref])).output);
      if (!from || from === tip) {
        if (!current || current.pending) await ctx.state.write(t.scope, snapshot.revision, { handled: tip, pending: null });
        return { outcome: "unchanged", output };
      }
      const ancestor = await cache(["merge-base", "--is-ancestor", from, tip], true);
      if (ancestor.code > 1) throw new Error("Starting/previous SHA is unavailable in the private cache; choose a reachable starting SHA or a new watchKey to baseline.");
      if (!current || !existing) await retain(from);
      const pending = { owner: ctx.runId, visit: ctx.visitKey, from, to: tip, rewrite: ancestor.code === 1 };
      const claimed = await ctx.state.write(t.scope, snapshot.revision, { handled: from, pending });
      return { outcome: "changed", output: event(t, pending, claimed.revision) };
    });
  },
  "git.branch.acknowledge": async (input, ctx) => {
    const e = object(input.event);
    const scope = text(e.scope);
    const snapshot = await ctx.state.read(scope);
    const current = cursor(snapshot.value);
    const to = sha(e.to);
    const from = sha(e.from);
    const observedVisitKey = text(e.observedVisitKey);
    if (!current?.pending || current.pending.owner !== ctx.runId || current.pending.visit !== observedVisitKey ||
        current.pending.from !== from || current.pending.to !== to || snapshot.revision !== e.revision) {
      // Exact receipt recovery is performed by the state API, using the original revision/value.
      if (current?.handled !== to || current.pending) throw new Error("Stale or foreign Git review acknowledgement.");
    }
    if (typeof e.revision !== "number") throw new Error("Invalid Git review revision.");
    await ctx.state.commitAfterTask(scope, e.revision, { handled: to, pending: null },
      { stateId: "review", afterVisitKey: observedVisitKey, outcome: "reviewed" });
    return { outcome: "acknowledged", output: { repository: e.repository ?? null, branch: e.branch ?? null, handled: to } };
  },
};
