import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { isPlainObject } from "../definition/schema.js";
import { DEFAULT_KNOWN_ACTIONS } from "../definition/builtin-actions.js";
import { matchesActionPin, type PinnedActionIdentity, type PinnedDefinitionBundle } from "../definition/types.js";
import type { ActionManifest, ActionHandlers, JsonObject, JsonValue } from "./contract.js";
import { createBuiltinActionRegistry, type BuiltinActionDefinition } from "./registry.js";
import { getDefaultCopilotHome } from "../storage/catalog.js";
import { actionStateDirectory, createActionState } from "../storage/action-state.js";

export const PLUGIN_ID = /^[a-z][a-z0-9-]{0,63}$/;
const ACTION_NAME = /^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)+$/;
const HASH = /^[a-f0-9]{64}$/;
const pluginSchemas = new Ajv({ allErrors: true, strictSchema: true, strictTypes: false, allowUnionTypes: true, useDefaults: false });
addFormats(pluginSchemas);

export function jsonValue(value: unknown): JsonValue {
  const seen = new Set<object>();
  function visit(v: unknown): JsonValue {
    if (v === null || typeof v === "string" || typeof v === "boolean") return v;
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v !== "object" || v === null || seen.has(v)) throw new Error("Expected finite, acyclic JSON data.");
    seen.add(v);
    try {
      if (Array.isArray(v)) {
        if (Object.keys(v).length !== v.length || Object.getOwnPropertySymbols(v).length) throw new Error("Expected a dense JSON array.");
        const array: JsonValue[] = [];
        for (let index = 0; index < v.length; index += 1) {
          const descriptor = Object.getOwnPropertyDescriptor(v, String(index));
          if (!descriptor || !("value" in descriptor)) throw new Error("JSON arrays must not contain accessors.");
          array.push(visit(descriptor.value));
        }
        return array;
      }
      if (!isPlainObject(v) || Object.getOwnPropertySymbols(v).length > 0) throw new Error("Expected a plain JSON object.");
      const out: JsonObject = {};
      for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(v))) {
        if (!descriptor.enumerable || !("value" in descriptor) || ["__proto__", "constructor", "prototype"].includes(key)) {
          throw new Error("JSON data contains an accessor or forbidden property.");
        }
        out[key] = visit(descriptor.value);
      }
      return out;
    } finally { seen.delete(v); }
  }
  return visit(value);
}

function object(value: unknown): JsonObject {
  const parsed = jsonValue(value);
  if (!isPlainObject(parsed)) throw new Error("Expected a JSON object.");
  return parsed;
}

function exact(value: JsonObject, keys: readonly string[]): void {
  if (Object.keys(value).some((key) => !keys.includes(key))) throw new Error("Unexpected manifest/configuration field.");
}

export function parseActionManifest(raw: unknown): ActionManifest {
  const m = object(raw);
  exact(m, ["apiVersion", "id", "version", "description", "actions"]);
  if (m.apiVersion !== "loadmaster/action-plugin/v1" || typeof m.id !== "string" || !PLUGIN_ID.test(m.id) ||
      typeof m.version !== "string" || !/^\d+\.\d+\.\d+$/.test(m.version) ||
      typeof m.description !== "string" || !m.description.trim() || !Array.isArray(m.actions) || !m.actions.length) {
    throw new Error("Invalid v1 action plugin manifest.");
  }
  const names = new Set<string>();
  const actions = m.actions.map((rawAction) => {
    const a = object(rawAction);
    exact(a, ["name", "description", "inputSchema", "outputSchema", "outcomes"]);
    if (typeof a.name !== "string" || !ACTION_NAME.test(a.name) || DEFAULT_KNOWN_ACTIONS.has(a.name) || names.has(a.name) ||
        typeof a.description !== "string" || !a.description.trim() || !Array.isArray(a.outcomes) || !a.outcomes.length ||
        a.outcomes.some((v) => typeof v !== "string" || !/^[a-z][a-z0-9_]*$/.test(v) || v === "exhausted") ||
        new Set(a.outcomes).size !== a.outcomes.length || !a.outcomes.includes("failure")) {
      throw new Error("Invalid action declaration, collision, or missing failure outcome.");
    }
    names.add(a.name);
    const inputSchema = object(a.inputSchema);
    const outputSchema = object(a.outputSchema);
    for (const schema of [inputSchema, outputSchema]) {
      // Standalone schemas only: no filesystem/network references or external schema IDs.
      function check(v: JsonValue): void {
        if (v && typeof v === "object") {
          if (!Array.isArray(v) && ("$ref" in v || "$id" in v)) throw new Error("Plugin schemas must be self-contained (no $ref/$id).");
          for (const child of Object.values(v)) check(child);
        }
      }
      check(schema);
      pluginSchemas.compile(schema);
    }
    return { name: a.name, description: a.description, inputSchema, outputSchema,
      outcomes: a.outcomes.filter((v): v is string => typeof v === "string") };
  });
  return { apiVersion: m.apiVersion, id: m.id, version: m.version, description: m.description, actions };
}

export function actionHome(home = getDefaultCopilotHome()): string {
  return join(home, "loadmaster", "actions");
}

export interface TrustConfiguration {
  readonly version: 1;
  readonly pinned: Readonly<Record<string, string>>;
  readonly trustedDirectory: boolean;
}

export function readTrust(home: string): TrustConfiguration {
  const file = join(actionHome(home), "trust.json");
  if (!existsSync(file)) return { version: 1, pinned: {}, trustedDirectory: false };
  const raw = object(JSON.parse(readLocalFile(file)));
  exact(raw, ["version", "pinned", "trustedDirectory"]);
  if (raw.version !== 1 || typeof raw.trustedDirectory !== "boolean") throw new Error("Invalid local action trust configuration.");
  const pinned = object(raw.pinned);
  const values: Record<string, string> = {};
  for (const [id, digest] of Object.entries(pinned)) {
    if (!PLUGIN_ID.test(id) || typeof digest !== "string" || !HASH.test(digest)) throw new Error("Invalid pinned action identity.");
    values[id] = digest;
  }
  return { version: 1, pinned: values, trustedDirectory: raw.trustedDirectory };
}

/** Reject redirected files/directories; same-user filesystem mutation is not a sandbox boundary. */
export function readLocalFile(file: string): string {
  const absolute = resolve(file);
  const canonical = resolve(realpathSync(absolute));
  const samePath = process.platform === "win32" ? canonical.toLowerCase() === absolute.toLowerCase() : canonical === absolute;
  if (lstatSync(absolute).isSymbolicLink() || !samePath) {
    throw new Error("Action files must be regular local files without redirected ancestors.");
  }
  if (!lstatSync(absolute).isFile()) throw new Error("Expected a regular action file.");
  const bytes = readFileSync(absolute);
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes)) throw new Error("Action files must contain valid UTF-8.");
  return text;
}

export interface InspectedPlugin {
  readonly manifest: ActionManifest;
  readonly source: string;
  readonly config: JsonObject;
  readonly digest: string;
}

export function inspectPlugin(directory: string): InspectedPlugin {
  const manifestText = readLocalFile(join(directory, "manifest.json"));
  const source = readLocalFile(join(directory, "action.mjs"));
  const configText = existsSync(join(directory, "config.json")) ? readLocalFile(join(directory, "config.json")) : "{}";
  const manifest = parseActionManifest(JSON.parse(manifestText));
  const config = object(JSON.parse(configText));
  if (!source.trim()) throw new Error("Empty action.mjs.");
  const digest = createHash("sha256").update(JSON.stringify([manifestText, source, configText])).digest("hex");
  return { manifest, source, config, digest };
}

export class ActionPlugins {
  readonly actions = new Map<string, BuiltinActionDefinition>(createBuiltinActionRegistry());
  readonly identities = new Map<string, PinnedActionIdentity>();
  readonly diagnostics: string[] = [];
  private readonly modules = new Map<string, Promise<ActionHandlers>>();

  constructor(readonly home = getDefaultCopilotHome()) {
    let trust: TrustConfiguration;
    try {
      trust = readTrust(home);
    } catch {
      this.diagnostics.push("Cannot read local action trust configuration; check actions/trust.json. All custom actions are disabled.");
      return;
    }
    const root = actionHome(home);
    const candidates: { id: string; directory: string; mode: "hash" | "directory" }[] =
      Object.keys(trust.pinned).map((id) => ({ id, directory: join(root, "installed", id), mode: "hash" }));
    if (trust.trustedDirectory) {
      const directory = join(root, "trusted");
      if (existsSync(directory)) {
        try {
          for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            if (!entry.isDirectory() || !PLUGIN_ID.test(entry.name)) {
              this.diagnostics.push(`Ignoring invalid trusted directory entry: ${entry.name}.`);
              continue;
            }
            candidates.push({ id: entry.name, directory: join(directory, entry.name), mode: "directory" });
          }
        } catch {
          this.diagnostics.push("Cannot enumerate the trusted directory. All custom actions are disabled until conflicts can be checked.");
          return;
        }
      }
    }
    const inspected: { plugin: InspectedPlugin; candidate: typeof candidates[number] }[] = [];
    const conflicts = new Set<string>();
    const owners = new Map<string, string>();
    for (const candidate of candidates) {
      if (candidate.mode === "directory" && Object.hasOwn(trust.pinned, candidate.id)) {
        conflicts.add(candidate.id);
        this.diagnostics.push(`Duplicate plugin ID ${candidate.id} in hash and directory trust; both copies disabled.`);
      }
      let plugin: InspectedPlugin;
      try {
        plugin = inspectPlugin(candidate.directory);
        if (plugin.manifest.id !== candidate.id) throw new Error("Plugin directory and manifest ID differ.");
        if (candidate.mode === "hash" && trust.pinned[candidate.id] !== plugin.digest) throw new Error("Content changed; fresh local approval required.");
      } catch (error) {
        this.diagnostics.push(`${candidate.id}: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      inspected.push({ plugin, candidate });
      for (const { name } of plugin.manifest.actions) {
        const owner = owners.get(name);
        if (owner && owner !== candidate.id) {
          conflicts.add(owner);
          conflicts.add(candidate.id);
          this.diagnostics.push(`Action collision: ${name}. Plugins ${owner} and ${candidate.id} disabled.`);
        } else owners.set(name, candidate.id);
      }
    }
    // Resolve all claims before registering any handlers; no ambiguous plugin wins by load order.
    for (const { plugin, candidate } of inspected) {
      if (conflicts.has(candidate.id)) continue;
      for (const spec of plugin.manifest.actions) {
        const identity: PinnedActionIdentity = { pluginId: candidate.id, version: plugin.manifest.version,
          digest: plugin.digest, trustMode: candidate.mode };
        this.identities.set(spec.name, identity);
        this.actions.set(spec.name, {
          ...spec,
          identity,
          assertIntegrity: () => this.assertCurrent(spec.name, identity),
          execute: async (input, ctx) => {
            this.assertCurrent(spec.name, identity);
            const signal = ctx.signal ?? new AbortController().signal;
            signal.throwIfAborted();
            if (!ctx.sessionId) throw new Error("Custom actions require an owning session identity.");
            let loaded = this.modules.get(plugin.digest);
            if (!loaded) {
              // Import the exact hashed bytes. Relative and bare npm imports cannot resolve from data:.
              loaded = import(`data:text/javascript;base64,${Buffer.from(plugin.source).toString("base64")}#${plugin.digest}`)
                // ESM diagnostics may include the entire data URL, including private source.
                .catch(() => { throw new Error(`Executable plugin ${candidate.id} failed module initialization. Inspect its installed self-contained action.mjs locally; relative/npm imports are unsupported.`); })
                .then((module: unknown) => {
                  if (!isPlainObject(module) && (typeof module !== "object" || module === null)) throw new Error("Invalid action module.");
                  const handlers: unknown = Reflect.get(module, "actions");
                  if (!isPlainObject(handlers) || Object.keys(handlers).sort().join("|") !== plugin.manifest.actions.map((a) => a.name).sort().join("|") ||
                      Object.values(handlers).some((handler) => typeof handler !== "function")) throw new Error("Module exports must match manifest actions.");
                  // The single executable-module boundary is checked above; outputs remain unknown until parsed.
                  return handlers as ActionHandlers;
                });
              this.modules.set(plugin.digest, loaded);
            }
            const handlers = await loaded;
            const handler = handlers[spec.name];
            if (!handler) throw new Error(`Missing executable action ${spec.name}.`);
            signal.throwIfAborted();
            const result: unknown = await handler(input, {
              runId: ctx.runId, visitKey: ctx.visitKey, signal, config: structuredClone(plugin.config),
              dataDirectory: actionStateDirectory(home, candidate.id, ctx.sessionId),
              state: createActionState({ home, pluginId: candidate.id, sessionId: ctx.sessionId,
                runId: ctx.runId, visitKey: ctx.visitKey, traceStore: ctx.traceStore, signal,
                assertIntegrity: () => this.assertCurrent(spec.name, identity) }),
            });
            signal.throwIfAborted();
            this.assertCurrent(spec.name, identity);
            const parsed = object(result);
            exact(parsed, ["outcome", "output"]);
            if (typeof parsed.outcome !== "string" || !spec.outcomes.includes(parsed.outcome)) throw new Error("Plugin emitted an undeclared outcome.");
            const output = jsonValue(parsed.output);
            const validate = pluginSchemas.compile(spec.outputSchema);
            if (!validate(output)) throw new Error(`Plugin output validation failed: ${pluginSchemas.errorsText(validate.errors)}`);
            return { outcome: parsed.outcome, output };
          },
        });
      }
    }
  }

  parseOptions() {
    return { knownActions: new Set(this.actions.keys()),
      actionOutcomes: new Map([...this.actions].map(([name, action]) => [name, new Set([...action.outcomes, "failure"])])) };
  }

  assertCurrent(name: string, expected: PinnedActionIdentity): void {
    const trust = readTrust(this.home);
    if (expected.trustMode === "hash" ? trust.pinned[expected.pluginId] !== expected.digest : !trust.trustedDirectory) {
      throw new Error(`Required action ${name} is revoked or no longer trusted.`);
    }
    const plugin = inspectPlugin(join(actionHome(this.home), expected.trustMode === "hash" ? "installed" : "trusted", expected.pluginId));
    if (plugin.digest !== expected.digest) throw new Error(`Required action ${name} changed since review/launch; reload and review a new run.`);
  }

  assertBundle(bundle: PinnedDefinitionBundle): void {
    const used = new Set([bundle.root, ...Object.values(bundle.submachines).map((s) => s.definition)]
      .flatMap((def) => Object.values(def.states).flatMap((st) => st.type === "action" ? [st.action] : [])));
    for (const name of used) {
      const identity = this.identities.get(name);
      const pin = bundle.actionIdentities?.[name];
      if (!this.actions.has(name) || !matchesActionPin(pin, identity)) {
        throw new Error(`Required action ${name} is missing or differs from the reviewed bundle.`);
      }
      if (identity) this.assertCurrent(name, identity);
    }
    if (Object.keys(bundle.actionIdentities ?? {}).some((name) => !used.has(name))) throw new Error("Bundle contains unrelated action identities.");
  }
}
