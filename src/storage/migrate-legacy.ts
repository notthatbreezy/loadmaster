import { createHash, randomBytes } from "node:crypto";
import {
  closeSync, constants, copyFileSync, existsSync, fsyncSync, linkSync, lstatSync,
  mkdirSync, openSync, readFileSync, readSync, readdirSync, unlinkSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { atomicWriteFile, getDefaultCopilotHome, getGlobalCatalogDir, WorkflowCatalog } from "./catalog.js";
import { withInitializationLock } from "./initialization-lock.js";

declare const dataPathBrand: unique symbol;
type DataPath = string & { readonly [dataPathBrand]: true };
interface StagedCopy {
  readonly path: DataPath;
  readonly digest: string;
  readonly fileName: string;
}
type MigrationJournal =
  | { readonly phase: "copying"; readonly copied: Map<DataPath, string>; readonly staged?: StagedCopy }
  | { readonly phase: "complete"; readonly copied: Map<DataPath, string> };
const DIGEST_RE = /^[a-f0-9]{64}$/;
const STAGE_NAME_RE = /^\.loadmaster-migrate-[a-f0-9]{32}\.tmp$/;

function dataPath(raw: string): DataPath {
  const normalized = raw.replace(/\\/g, "/").replace(/^(?:extensions\/loadmaster|loadmaster-legacy)\//, "");
  const parts = normalized.split("/");
  if (!["workflows", "artifacts", "playbooks"].includes(parts[0] ?? "") || parts.length < 2 ||
      parts.some((part) => !part || part === "." || part === ".." || part.includes(":"))) {
    throw new Error(`Invalid destination-relative path in Loadmaster legacy migration journal: ${raw}.`);
  }
  return normalized as DataPath;
}

function invalidJournal(): never {
  throw new Error("Invalid Loadmaster legacy migration journal; preserve it and resolve manually before restarting.");
}

function readJournal(file: string): MigrationJournal {
  if (!existsSync(file)) return { phase: "copying", copied: new Map() };
  const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!raw || typeof raw !== "object" || !("version" in raw) ||
      (raw.version !== 1 && raw.version !== 2) ||
      !("copied" in raw) || !raw.copied || typeof raw.copied !== "object" || Array.isArray(raw.copied)) invalidJournal();
  const copied = new Map<DataPath, string>();
  for (const [key, digest] of Object.entries(raw.copied)) {
    if (typeof digest !== "string" || !DIGEST_RE.test(digest)) invalidJournal();
    const path = dataPath(key);
    const previous = copied.get(path);
    if (previous && previous !== digest) invalidJournal();
    copied.set(path, digest);
  }
  const phase = raw.version === 1
    ? ("complete" in raw && typeof raw.complete === "boolean" ? (raw.complete ? "complete" : "copying") : invalidJournal())
    : ("phase" in raw && (raw.phase === "copying" || raw.phase === "complete") ? raw.phase : invalidJournal());
  if (phase === "complete") {
    if ("staged" in raw) invalidJournal();
    // Older ZIP installs could wrongly complete a migration for shipped playbooks alone.
    return [...copied.keys()].some((path) => !path.startsWith("playbooks/"))
      ? { phase, copied }
      : { phase: "copying", copied };
  }
  if (!("staged" in raw)) return { phase, copied };
  const staged = raw.staged;
  if (!staged || typeof staged !== "object" ||
      !("path" in staged) || typeof staged.path !== "string" ||
      !("digest" in staged) || typeof staged.digest !== "string" || !DIGEST_RE.test(staged.digest) ||
      !("fileName" in staged) || typeof staged.fileName !== "string" || !STAGE_NAME_RE.test(staged.fileName)) invalidJournal();
  return { phase, copied, staged: { path: dataPath(staged.path), digest: staged.digest, fileName: staged.fileName } };
}

function writeJournal(file: string, journal: MigrationJournal): void {
  atomicWriteFile(file, `${JSON.stringify({
    version: 2, phase: journal.phase, copied: Object.fromEntries(journal.copied),
    ...(journal.phase === "copying" && journal.staged ? { staged: journal.staged } : {}),
  }, null, 2)}\n`);
}

function assertNoLinks(home: string, target: string): void {
  const root = resolve(home);
  const full = resolve(target);
  if (full !== root && !full.startsWith(root + sep)) throw new Error("Migration path escapes Copilot home.");
  let current = full;
  while (true) {
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) throw new Error(`Refusing legacy migration through symbolic link: ${current}`);
    if (current !== full && stat && !stat.isDirectory()) throw new Error(`Legacy migration requires a directory at ${current}.`);
    if (current === root) break;
    current = dirname(current);
  }
}

function fileDigest(file: string): string {
  const hash = createHash("sha256");
  const fd = openSync(file, "r");
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let bytes: number;
    while ((bytes = readSync(fd, buffer)) > 0) hash.update(buffer.subarray(0, bytes));
    return hash.digest("hex");
  } finally {
    closeSync(fd);
  }
}

function conflict(path: DataPath): never {
  throw new Error(`Legacy migration conflict at ${path}. Both copies are preserved; reconcile them before restarting Loadmaster.`);
}

function targetMatches(home: string, target: string, path: DataPath, digest: string): boolean {
  assertNoLinks(home, target);
  if (!existsSync(target)) return false;
  if (!lstatSync(target).isFile() || fileDigest(target) !== digest) conflict(path);
  return true;
}

function publish(home: string, stage: string, target: string, path: DataPath, digest: string): void {
  if (targetMatches(home, target, path, digest)) return;
  try {
    // A sibling hard link publishes complete bytes atomically and never replaces an existing file.
    linkSync(stage, target);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      if (targetMatches(home, target, path, digest)) return;
    }
    throw new Error(`Cannot atomically publish legacy data at ${path}. The data filesystem must support sibling hard links; original and staged bytes are preserved.`, { cause: error });
  }
}

/** Only invoked inside the shared initialization lock, including journal reads and seed writes. */
function migrateUnderLock(home: string): void {
  const destinationRoot = join(home, "loadmaster");
  const journalPath = join(destinationRoot, ".legacy-migration.json");
  assertNoLinks(home, journalPath);
  let journal = readJournal(journalPath);
  if (journal.phase === "complete") return;
  let interruptedPath: DataPath | undefined;
  if (journal.staged) {
    const { path, digest, fileName } = journal.staged;
    const target = join(destinationRoot, ...path.split("/"));
    const stage = join(dirname(target), fileName);
    assertNoLinks(home, stage);
    const stageExists = existsSync(stage);
    const completeStage = stageExists && lstatSync(stage).isFile() && fileDigest(stage) === digest;
    if (targetMatches(home, target, path, digest) || completeStage) {
      publish(home, stage, target, path, digest);
      journal.copied.set(path, digest);
    } else {
      interruptedPath = path;
    }
    if (stageExists) {
      if (!lstatSync(stage).isFile()) throw new Error(`Invalid owned migration staging file: ${stage}`);
      unlinkSync(stage);
    }
    if (!interruptedPath) {
      journal = { phase: "copying", copied: journal.copied };
      writeJournal(journalPath, journal);
    }
  }

  const sources = [join(home, "extensions", "loadmaster"), join(home, "loadmaster-legacy")];
  const plan = new Map<DataPath, { source: string; digest: string }>();
  let hasLegacyData = [...journal.copied.keys()].some((path) => !path.startsWith("playbooks/"));
  for (const name of ["workflows", "artifacts", "playbooks"]) {
    if (name === "playbooks" && !hasLegacyData) continue;
    for (const source of sources) {
      assertNoLinks(home, source);
      const dataDir = join(source, name);
      if (!existsSync(dataDir)) continue;
      function scan(dir: string): void {
        assertNoLinks(home, dir);
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const file = join(dir, entry.name);
          assertNoLinks(home, file);
          if (entry.isDirectory()) { scan(file); continue; }
          if (!entry.isFile()) throw new Error(`Unsupported legacy data entry: ${file}`);
          if (name !== "playbooks") hasLegacyData = true;
          const path = dataPath(relative(source, file));
          if (journal.copied.has(path)) continue;
          const digest = fileDigest(file);
          const previous = plan.get(path);
          if (previous && previous.digest !== digest) throw new Error(`Conflicting legacy copies of ${path}; preserve both and reconcile before restarting.`);
          plan.set(path, { source: file, digest });
        }
      }
      scan(dataDir);
    }
  }
  if (interruptedPath && !plan.has(interruptedPath)) {
    throw new Error(`Interrupted migration of ${interruptedPath} requires its original data at a supported legacy location. Existing data is preserved.`);
  }
  if (!hasLegacyData) return;
  for (const [path, { digest }] of plan) {
    targetMatches(home, join(destinationRoot, ...path.split("/")), path, digest);
  }
  mkdirSync(destinationRoot, { recursive: true });
  function copyEntry(path: DataPath, source: string, digest: string): void {
    const target = join(destinationRoot, ...path.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    assertNoLinks(home, target);
    if (!targetMatches(home, target, path, digest)) {
      const fileName = `.loadmaster-migrate-${randomBytes(16).toString("hex")}.tmp`;
      const stage = join(dirname(target), fileName);
      journal = { phase: "copying", copied: journal.copied, staged: { path, digest, fileName } };
      writeJournal(journalPath, journal);
      copyFileSync(source, stage, constants.COPYFILE_EXCL);
      if (fileDigest(stage) !== digest) throw new Error(`Legacy source changed while copying ${path}; preserve it and retry after edits stop.`);
      const fd = openSync(stage, "r+");
      try { fsyncSync(fd); } finally { closeSync(fd); }
      publish(home, stage, target, path, digest);
      unlinkSync(stage);
    }
    journal.copied.set(path, digest);
    journal = { phase: "copying", copied: journal.copied };
    writeJournal(journalPath, journal);
  }
  if (interruptedPath) {
    const interrupted = plan.get(interruptedPath);
    if (!interrupted) throw new Error(`Missing interrupted migration source for ${interruptedPath}.`);
    copyEntry(interruptedPath, interrupted.source, interrupted.digest);
    plan.delete(interruptedPath);
  }
  for (const [path, { source, digest }] of plan) copyEntry(path, source, digest);
  writeJournal(journalPath, { phase: "complete", copied: journal.copied });
}

export async function initializeCatalog(options: {
  readonly home?: string;
  readonly bundledWorkflowsDir: string;
  readonly workspaceDir?: string;
  readonly knownActions?: ReadonlySet<string>;
  readonly actionOutcomes?: ReadonlyMap<string, ReadonlySet<string>>;
  readonly actionIdentities?: Readonly<Record<string, import("../definition/types.js").PinnedActionIdentity>>;
  readonly assertActionIntegrity?: (name: string) => void;
}): Promise<WorkflowCatalog> {
  const home = options.home ?? getDefaultCopilotHome();
  return withInitializationLock(home, () => {
    migrateUnderLock(home);
    const catalog = new WorkflowCatalog({ ...options, globalDir: getGlobalCatalogDir(home) });
    catalog.seedBundledWorkflows(options.bundledWorkflowsDir);
    return catalog;
  });
}
