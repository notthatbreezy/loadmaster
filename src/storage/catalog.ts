import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { DEFAULT_KNOWN_ACTIONS } from "../definition/builtin-actions.js";
import {
  buildCapabilityAudit,
  computeContentDigest,
  computeSemanticDiff,
  parseStateMachineYaml,
  updateWorkflowYamlMetadata,
} from "../definition/parser.js";

const SAFE_WORKFLOW_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/**
 * LF-normalized SHA-256 digests of previously shipped bundled starter workflows.
 * Used by `seedBundledWorkflows` to upgrade unmodified stock files cleanly
 * without ever overwriting user-customized YAML.
 */
export const KNOWN_LEGACY_BUNDLED_DIGESTS: ReadonlySet<string> = new Set([
  "7a02575f0d50cf30148549b0e6ec7dce8bf292bd7201dfd88bd5f961fb09e947", // pr-review-watch before marketplace packaging
  "79fa8bf8cdc0db7a7c583574f408031773526d52206dcddffb6027789f0952df", // pr-reviewer-watch before marketplace packaging
  "5e6f5b2903bf967ce907fadcaec8d888ab39d2e05304691f747056b659ae29f0", // pr-portfolio-watch before marketplace packaging
  "3cee6862ace080fd28d82c5c939200f049cc5207faf9ee8a1a6c3f5efd1568a8", // pr-review-watch v1.0.0
  "863115daee4fa4048db9e6533b071066d5b05d12d97af71df4d5ab1a866624de", // pr-review-watch v1.0.0
  "65851c02652745fe41148fea17eb1886e9827e7f1735e40c48c15adf19359b51", // pr-review-watch v1.0.0
  "858991bacfee39de7dcf3834b26241ee5721b07f2284029365f322f2309515a0", // pr-review-watch v1.0.0
  "b1a60ef979ab6cb6806d59904b236284cec94ac85e7aa926d2187f281e81f13b", // pr-review-watch v1.3.0
  "67f2a5bb785f9196a84139d0bd5d6618612cd15b28207cde60e0e73b5e7d8b86", // pr-review-watch v1.3.0
  "411986a346b566a7159e1b08b07f34a89735435cf3e1410880f3aee197a1d179", // pr-review-watch before PR Author Watch rename
  "33960f82fd9e94573dc9f358bf8ee0339b2bec127d7b1fefc55c5f8960eba68a", // pr-reviewer-watch v1.0.0
  "ae711ef70b751e467fae29abba8273fc542ed53ef4977a26889b6e69e93b7e17", // pr-portfolio-watch v1.0.0
  "f98caa2e1b8962d3c06b4a06a2ad4c5c3e0335930874e46731c1c09138caf690", // dev-feature-lifecycle v1.0.0
  "6d37ef429e922f31a3ef0904ad13a4b551532e3a450343be7f356030196907ba", // dev-feature-lifecycle v2.0.0
  "a9af11159c34e676b5df6e6a3e10826dc167e19e7246ef52f9245eb83eebfe21", // titled dev-feature-lifecycle v2.0.0
]);

function normalizeLf(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

function sha256Lf(text: string): string {
  return createHash("sha256").update(normalizeLf(text), "utf8").digest("hex");
}

export function isValidWorkflowName(name: string): boolean {
  return SAFE_WORKFLOW_NAME_RE.test(name);
}

function resolveContainedFile(baseDir: string, fileName: string): string | null {
  const root = resolve(baseDir);
  const candidate = resolve(root, fileName);
  if (!candidate.startsWith(root + sep)) {
    return null;
  }
  return candidate;
}
import {
  ENGINE_FORMAT_VERSION,
  type CapabilityAudit,
  type JsonObject,
  type PinnedDefinitionBundle,
  type PinnedSubmachineEntry,
  type SemanticDiff,
  type StateMachineDefinition,
  type ValidationDiagnostic,
} from "../definition/types.js";

export type CatalogSource = "global" | "workspace" | "bundled";

export interface CatalogEntrySummary {
  readonly name: string;
  readonly title?: string;
  readonly version: string;
  readonly digest: string;
  readonly description: string;
  readonly source: CatalogSource;
  readonly filePath: string;
  readonly updatedAt: string;
  readonly audit: CapabilityAudit;
}

export interface CatalogLoadedDefinition extends CatalogEntrySummary {
  readonly yaml: string;
  readonly definition: StateMachineDefinition;
}

export interface CatalogListResult {
  readonly entries: readonly CatalogEntrySummary[];
  readonly conflicts: readonly { readonly name: string; readonly sources: readonly CatalogSource[] }[];
  readonly invalidFiles: readonly { readonly filePath: string; readonly diagnostics: readonly ValidationDiagnostic[] }[];
}

export interface ProposedDraft {
  readonly draftId: string;
  readonly name: string;
  readonly version: string;
  readonly digest: string;
  readonly bundleDigest: string;
  readonly bundle: PinnedDefinitionBundle;
  readonly yaml: string;
  readonly definition: StateMachineDefinition;
  readonly audit: CapabilityAudit;
  readonly diff: SemanticDiff;
  readonly diagnostics: readonly ValidationDiagnostic[];
  readonly prefilledInputs?: JsonObject;
  readonly createdAt: string;
}

export function getDefaultCopilotHome(): string {
  return process.env.COPILOT_HOME?.trim() || join(homedir(), ".copilot");
}

export function getGlobalCatalogDir(copilotHome = getDefaultCopilotHome()): string {
  return join(copilotHome, "loadmaster", "workflows");
}

const ATOMIC_RENAME_RETRY_DELAYS_MS = [5, 10, 20, 40, 80, 120, 180, 250] as const;
const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const SYNC_SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(delayMs: number): void {
  Atomics.wait(SYNC_SLEEP_BUFFER, 0, 0, delayMs);
}

export function atomicWriteFile(filePath: string, content: string): void {
  if (existsSync(filePath)) {
    const stat = lstatSync(filePath);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to write through symbolic link: ${filePath}`);
    }
  }
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  writeFileSync(tmpPath, content, { encoding: "utf8", flag: "wx" });
  let renamed = false;
  try {
    for (let attempt = 0; attempt <= ATOMIC_RENAME_RETRY_DELAYS_MS.length; attempt += 1) {
      try {
        renameSync(tmpPath, filePath);
        renamed = true;
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code && RETRYABLE_RENAME_CODES.has(code)) {
          const delayMs = ATOMIC_RENAME_RETRY_DELAYS_MS[attempt];
          if (delayMs !== undefined) {
            sleepSyncMs(delayMs);
            continue;
          }
        }
        throw err;
      }
    }
  } finally {
    if (!renamed) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // Best-effort temp cleanup
      }
    }
  }
}

export class WorkflowCatalog {
  private readonly globalDir: string;
  private readonly workspaceDir?: string;
  private readonly enableWorkspace: boolean;
  private readonly knownActions?: ReadonlySet<string>;
  private readonly actionOutcomes?: ReadonlyMap<string, ReadonlySet<string>>;
  private readonly actionIdentities: Readonly<Record<string, import("../definition/types.js").PinnedActionIdentity>>;
  private readonly assertActionIntegrity?: (name: string) => void;
  private readonly legacyBundledDigests: ReadonlySet<string>;

  constructor(options?: {
    globalDir?: string;
    workspaceDir?: string;
    enableWorkspace?: boolean;
    knownActions?: ReadonlySet<string>;
    actionOutcomes?: ReadonlyMap<string, ReadonlySet<string>>;
    actionIdentities?: Readonly<Record<string, import("../definition/types.js").PinnedActionIdentity>>;
    assertActionIntegrity?: (name: string) => void;
    legacyBundledDigests?: ReadonlySet<string>;
  }) {
    this.globalDir = options?.globalDir ?? getGlobalCatalogDir();
    this.workspaceDir = options?.workspaceDir;
    this.enableWorkspace = Boolean(options?.enableWorkspace);
    this.knownActions = options?.knownActions;
    this.actionOutcomes = options?.actionOutcomes;
    this.actionIdentities = options?.actionIdentities ?? {};
    this.assertActionIntegrity = options?.assertActionIntegrity;
    this.legacyBundledDigests = options?.legacyBundledDigests ?? KNOWN_LEGACY_BUNDLED_DIGESTS;
    mkdirSync(this.globalDir, { recursive: true });
    mkdirSync(join(this.globalDir, "revisions"), { recursive: true });
  }

  getGlobalDirectory(): string {
    return this.globalDir;
  }

  /**
   * Seed bundled starter workflows into the global catalog, and safely upgrade
   * unmodified bundled workflows (plus legacy pr-review-watch v1.0.0 -> v1.3.0
   * when lacking lastDiscussionFingerprint) while archiving prior revisions.
   */
  seedBundledWorkflows(bundledDir: string): void {
    if (!existsSync(bundledDir)) return;
    const digestManifestPath = join(this.globalDir, ".bundled-digests.json");
    let bundledDigests: Record<string, string> = {};
    if (existsSync(digestManifestPath)) {
      try {
        const parsedManifest: unknown = JSON.parse(readFileSync(digestManifestPath, "utf8"));
        if (!parsedManifest || typeof parsedManifest !== "object" || Array.isArray(parsedManifest)) {
          throw new Error("Expected a filename-to-SHA-256 object.");
        }
        for (const [k, v] of Object.entries(parsedManifest)) {
          if (!/^[a-z0-9][a-z0-9_-]*\.ya?ml$/.test(k) || typeof v !== "string" || !/^[a-f0-9]{64}$/.test(v)) {
            throw new Error(`Invalid seed manifest entry: ${k}.`);
          }
          bundledDigests[k] = v;
        }
      } catch (error) {
        throw new Error(`Cannot read bundled seed manifest ${digestManifestPath}: ${String(error)}`);
      }
    }

    let manifestDirty = false;
    const files = readdirSync(bundledDir).filter((f) => f.endsWith(".yaml") || f.endsWith(".yml"));
    for (const file of files) {
      const target = join(this.globalDir, file);
      const content = readFileSync(join(bundledDir, file), "utf8");
      const bundledParsed = parseStateMachineYaml(content, { knownActions: this.knownActions, actionOutcomes: this.actionOutcomes });
      if (!bundledParsed.ok) continue;
      const bundledNorm = normalizeLf(content);
      const bundledDigest = sha256Lf(bundledNorm);

      if (!existsSync(target)) {
        // A remembered seed removed by the user stays removed on upgrade.
        if (Object.hasOwn(bundledDigests, file)) continue;
        this.saveDefinition(content);
        bundledDigests[file] = bundledDigest;
        manifestDirty = true;
        continue;
      }

      const existingContent = readFileSync(target, "utf8");
      const existingNorm = normalizeLf(existingContent);
      const existingNormDigest = sha256Lf(existingNorm);
      if (existingNorm === bundledNorm) {
        if (bundledDigests[file] !== bundledDigest) {
          bundledDigests[file] = bundledDigest;
          manifestDirty = true;
        }
        continue;
      }

      const isKnownUnmodifiedBundled =
        bundledDigests[file] === existingNormDigest ||
        this.legacyBundledDigests.has(existingNormDigest);

      if (isKnownUnmodifiedBundled) {
        const revDir = join(this.globalDir, "revisions", bundledParsed.value.metadata.name);
        mkdirSync(revDir, { recursive: true });
        atomicWriteFile(
          join(revDir, `${computeContentDigest(existingContent)}.yaml`),
          existingContent,
        );
        this.saveDefinition(content);
        bundledDigests[file] = bundledDigest;
        manifestDirty = true;
      } else if (bundledDigests[file] !== bundledDigest) {
        bundledDigests[file] = bundledDigest;
        manifestDirty = true;
      }
    }

    if (manifestDirty) {
      atomicWriteFile(digestManifestPath, `${JSON.stringify(bundledDigests, null, 2)}\n`);
    }
  }

  list(): CatalogListResult {
    const byName = new Map<string, CatalogEntrySummary[]>();
    const invalidFiles: { filePath: string; diagnostics: ValidationDiagnostic[] }[] = [];

    const scanDir = (dir: string, source: CatalogSource) => {
      if (!existsSync(dir)) return;
      const files = readdirSync(dir).filter((f) => f.endsWith(".yaml") || f.endsWith(".yml"));
      for (const file of files) {
        const filePath = join(dir, file);
        const yaml = readFileSync(filePath, "utf8");
        const parsed = parseStateMachineYaml(yaml, { knownActions: this.knownActions, actionOutcomes: this.actionOutcomes });
        if (!parsed.ok) {
          invalidFiles.push({ filePath, diagnostics: [...parsed.diagnostics] });
          continue;
        }
        const def = parsed.value;
        const resolved = this.resolveBundleFromYaml(yaml);
        const entry: CatalogEntrySummary = {
          name: def.metadata.name,
          ...(def.metadata.title ? { title: def.metadata.title } : {}),
          version: def.metadata.version,
          digest: computeContentDigest(yaml),
          description: def.metadata.description,
          source,
          filePath,
          updatedAt: new Date().toISOString(),
          audit: buildCapabilityAudit(def, resolved.ok ? resolved.bundle.submachines : undefined, this.actionIdentities),
        };
        const existing = byName.get(entry.name) ?? [];
        existing.push(entry);
        byName.set(entry.name, existing);
      }
    };

    scanDir(this.globalDir, "global");
    if (this.enableWorkspace && this.workspaceDir) {
      scanDir(this.workspaceDir, "workspace");
    }

    const entries: CatalogEntrySummary[] = [];
    const conflicts: { name: string; sources: CatalogSource[] }[] = [];

    for (const [name, list] of byName.entries()) {
      if (list.length > 1) {
        conflicts.push({ name, sources: list.map((e) => e.source) });
      }
      // Prefer global unless conflict is resolved explicitly
      entries.push(list[0]!);
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));
    return { entries, conflicts, invalidFiles };
  }

  get(name: string): CatalogLoadedDefinition | null {
    if (!isValidWorkflowName(name)) {
      return null;
    }
    const candidateDirs: { dir: string; source: CatalogSource }[] = [
      { dir: this.globalDir, source: "global" },
    ];
    if (this.enableWorkspace && this.workspaceDir) {
      candidateDirs.push({ dir: this.workspaceDir, source: "workspace" });
    }

    for (const { dir, source } of candidateDirs) {
      const yamlPath = resolveContainedFile(dir, `${name}.yaml`);
      const ymlPath = resolveContainedFile(dir, `${name}.yml`);
      const target =
        yamlPath && existsSync(yamlPath)
          ? yamlPath
          : ymlPath && existsSync(ymlPath)
            ? ymlPath
            : null;
      if (!target) continue;
      const yaml = readFileSync(target, "utf8");
      const parsed = parseStateMachineYaml(yaml, {
        knownActions: this.knownActions ?? DEFAULT_KNOWN_ACTIONS,
        actionOutcomes: this.actionOutcomes,
      });
      if (!parsed.ok) continue;
      return {
        name: parsed.value.metadata.name,
        ...(parsed.value.metadata.title ? { title: parsed.value.metadata.title } : {}),
        version: parsed.value.metadata.version,
        digest: computeContentDigest(yaml),
        description: parsed.value.metadata.description,
        source,
        filePath: target,
        updatedAt: new Date().toISOString(),
        audit: buildCapabilityAudit(parsed.value, undefined, this.actionIdentities),
        yaml,
        definition: parsed.value,
      };
    }
    return null;
  }

  saveDefinition(
    yaml: string,
    options?: { expectedDigest?: string | null },
  ):
    | { ok: true; saved: CatalogLoadedDefinition }
    | { ok: false; code: "validation_failed" | "revision_conflict"; diagnostics: ValidationDiagnostic[]; message: string } {
    const parsed = parseStateMachineYaml(yaml, { knownActions: this.knownActions, actionOutcomes: this.actionOutcomes });
    if (!parsed.ok) {
      return {
        ok: false,
        code: "validation_failed",
        diagnostics: [...parsed.diagnostics],
        message: "Workflow YAML failed validation.",
      };
    }

    const def = parsed.value;
    const existing = this.get(def.metadata.name);
    if (
      options?.expectedDigest !== undefined &&
      options.expectedDigest !== null &&
      existing &&
      existing.digest !== options.expectedDigest
    ) {
      return {
        ok: false,
        code: "revision_conflict",
        diagnostics: [],
        message: `Revision conflict: expected digest ${options.expectedDigest}, current is ${existing.digest}.`,
      };
    }

    const digest = computeContentDigest(yaml);
    const revDir = join(this.globalDir, "revisions", def.metadata.name);
    mkdirSync(revDir, { recursive: true });
    atomicWriteFile(join(revDir, `${digest}.yaml`), yaml);

    const latestPath = join(this.globalDir, `${def.metadata.name}.yaml`);
    atomicWriteFile(latestPath, yaml);

    return {
      ok: true,
      saved: {
        name: def.metadata.name,
        ...(def.metadata.title ? { title: def.metadata.title } : {}),
        version: def.metadata.version,
        digest,
        description: def.metadata.description,
        source: "global",
        filePath: latestPath,
        updatedAt: new Date().toISOString(),
        audit: buildCapabilityAudit(def, undefined, this.actionIdentities),
        yaml,
        definition: def,
      },
    };
  }

  /**
   * Update metadata.title and/or metadata.description for a saved catalog workflow
   * while preserving YAML comments and structure.
   */
  updateMetadata(
    name: string,
    patch: { readonly title?: string | null; readonly description?: string },
  ):
    | { ok: true; saved: CatalogLoadedDefinition }
    | { ok: false; code: "not_found" | "validation_failed" | "revision_conflict"; message: string } {
    const existing = this.get(name);
    if (!existing) {
      return { ok: false, code: "not_found", message: `Workflow "${name}" not found.` };
    }
    let updatedYaml: string;
    try {
      updatedYaml = updateWorkflowYamlMetadata(existing.yaml, patch);
    } catch (err) {
      return {
        ok: false,
        code: "validation_failed",
        message: err instanceof Error ? err.message : String(err),
      };
    }
    const saveRes = this.saveDefinition(updatedYaml, { expectedDigest: existing.digest });
    if (!saveRes.ok) {
      return { ok: false, code: saveRes.code, message: saveRes.message };
    }
    return { ok: true, saved: saveRes.saved };
  }

  /**
   * Build a ProposedDraft for human visual review (without saving yet).
   * Resolves the full transitive submachine bundle and computes capability audit
   * across root + all imported submachines so review matches exact launch behavior.
   */
  buildDraft(
    yaml: string,
    prefilledInputs?: JsonObject,
  ): { ok: true; draft: ProposedDraft } | { ok: false; diagnostics: ValidationDiagnostic[] } {
    const parsed = parseStateMachineYaml(yaml, {
      knownActions: this.knownActions ?? DEFAULT_KNOWN_ACTIONS,
      actionOutcomes: this.actionOutcomes,
    });
    if (!parsed.ok) {
      return { ok: false, diagnostics: [...parsed.diagnostics] };
    }
    const def = parsed.value;
    const bundleRes = this.resolveBundleFromYaml(yaml);
    if (!bundleRes.ok) {
      return {
        ok: false,
        diagnostics: [
          ...parsed.diagnostics,
          {
            severity: "error",
            code: "bundle_resolution_failed",
            path: "/imports",
            message: bundleRes.error,
          },
        ],
      };
    }
    const { bundle } = bundleRes;
    const existing = this.get(def.metadata.name);
    const digest = computeContentDigest(yaml);
    const diff = computeSemanticDiff(existing?.definition ?? null, existing?.digest ?? null, def);
    const diagnostics: ValidationDiagnostic[] = [...parsed.diagnostics];
    if (existing && existing.digest !== digest && def.metadata.version === existing.version) {
      diagnostics.push({
        severity: "warning",
        code: "version_not_bumped",
        path: "/metadata/version",
        message: `YAML changed from saved v${existing.version} without bumping metadata.version`,
      });
    }

    return {
      ok: true,
      draft: {
        draftId: `draft-${def.metadata.name}-${digest}`,
        name: def.metadata.name,
        version: def.metadata.version,
        digest,
        bundleDigest: bundle.bundleDigest,
        bundle,
        yaml,
        definition: def,
        audit: buildCapabilityAudit(def, bundle.submachines, bundle.actionIdentities),
        diff,
        diagnostics,
        ...(prefilledInputs ? { prefilledInputs } : {}),
        createdAt: new Date().toISOString(),
      },
    };
  }

  /**
   * Resolve a root workflow and all imported submachines into an immutable PinnedDefinitionBundle.
   * Rejects missing submachines, version mismatches, and recursive cycles.
   */
  resolveBundle(
    rootName: string,
  ): { ok: true; bundle: PinnedDefinitionBundle } | { ok: false; error: string } {
    const rootLoaded = this.get(rootName);
    if (!rootLoaded) {
      return { ok: false, error: `Workflow "${rootName}" was not found in the catalog.` };
    }
    return this.resolveBundleFromLoaded(rootLoaded);
  }

  resolveBundleFromYaml(
    yaml: string,
  ): { ok: true; bundle: PinnedDefinitionBundle } | { ok: false; error: string } {
    const parsed = parseStateMachineYaml(yaml, { knownActions: this.knownActions, actionOutcomes: this.actionOutcomes });
    if (!parsed.ok) {
      return {
        ok: false,
        error: parsed.diagnostics.map((d) => `${d.path}: ${d.message}`).join("; "),
      };
    }
    const digest = computeContentDigest(yaml);
    const loaded: CatalogLoadedDefinition = {
      name: parsed.value.metadata.name,
      version: parsed.value.metadata.version,
      digest,
      description: parsed.value.metadata.description,
      source: "global",
      filePath: resolve(this.globalDir, `${parsed.value.metadata.name}.yaml`),
      updatedAt: new Date().toISOString(),
      audit: buildCapabilityAudit(parsed.value, undefined, this.actionIdentities),
      yaml,
      definition: parsed.value,
    };
    return this.resolveBundleFromLoaded(loaded);
  }

  resolveBundleFromLoaded(
    rootLoaded: CatalogLoadedDefinition,
  ): { ok: true; bundle: PinnedDefinitionBundle } | { ok: false; error: string } {
    const submachines: Record<string, PinnedSubmachineEntry> = {};
    const stack = new Set<string>([rootLoaded.name]);

    const resolveDeps = (def: StateMachineDefinition): string | null => {
      const imports = def.imports ?? {};
      for (const [alias, ref] of Object.entries(imports)) {
        const err = resolveSingleRef(alias, ref);
        if (err) return err;
      }
      for (const st of Object.values(def.states)) {
        if (st.type === "submachine" && !imports[st.machine]) {
          const err = resolveSingleRef(st.machine, st.machine);
          if (err) return err;
        }
      }
      return null;
    };

    const resolveSingleRef = (alias: string, ref: string): string | null => {
      const [refName, refVersion] = ref.split("@");
      if (!refName || !isValidWorkflowName(refName)) {
        return `Invalid submachine reference "${ref}": workflow name must match ${SAFE_WORKFLOW_NAME_RE.source}.`;
      }
      if (stack.has(refName)) {
        return `Recursive submachine composition is not supported: cycle involving "${refName}".`;
      }
      if (submachines[ref]) return null;

      const loaded = this.get(refName);
      if (!loaded) {
        return `Imported submachine "${ref}" (alias "${alias}") was not found in the catalog.`;
      }
      if (refVersion && !versionMatches(loaded.version, refVersion)) {
        return `Submachine "${refName}" version "${loaded.version}" does not match required "@${refVersion}".`;
      }

      stack.add(refName);
      const childErr = resolveDeps(loaded.definition);
      stack.delete(refName);
      if (childErr) return childErr;

      submachines[ref] = {
        alias,
        ref,
        name: loaded.name,
        version: loaded.version,
        digest: loaded.digest,
        yaml: loaded.yaml,
        definition: loaded.definition,
      };
      return null;
    };

    const depErr = resolveDeps(rootLoaded.definition);
    if (depErr) return { ok: false, error: depErr };

    const sortedSubDigests = Object.keys(submachines)
      .sort()
      .map((k) => `${k}:${submachines[k]!.digest}`)
      .join("|");
    const usedActions = new Set([rootLoaded.definition, ...Object.values(submachines).map((s) => s.definition)]
      .flatMap((def) => Object.values(def.states).flatMap((st) => st.type === "action" ? [st.action] : [])));
    const actionIdentities = Object.fromEntries([...usedActions].sort()
      .flatMap((name) => this.actionIdentities[name] ? [[name, this.actionIdentities[name]]] : []));
    try {
      for (const name of usedActions) this.assertActionIntegrity?.(name);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    const bundleDigest = computeContentDigest(
      `v${ENGINE_FORMAT_VERSION}|${rootLoaded.digest}|${sortedSubDigests}${Object.keys(actionIdentities).length ? `|${JSON.stringify(actionIdentities)}` : ""}`,
    );

    return {
      ok: true,
      bundle: {
        engineFormatVersion: ENGINE_FORMAT_VERSION,
        bundleDigest,
        rootName: rootLoaded.name,
        rootVersion: rootLoaded.version,
        rootDigest: rootLoaded.digest,
        rootYaml: rootLoaded.yaml,
        root: rootLoaded.definition,
        submachines,
        ...(Object.keys(actionIdentities).length ? { actionIdentities } : {}),
      },
    };
  }
}

function versionMatches(actual: string, requested: string): boolean {
  if (actual === requested) return true;
  // Support major-version pin like `@1` matching `1.0.0`
  if (/^\d+$/.test(requested)) {
    return actual.startsWith(`${requested}.`);
  }
  return false;
}
