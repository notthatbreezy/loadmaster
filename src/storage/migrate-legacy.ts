import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { atomicWriteFile, getDefaultCopilotHome } from "./catalog.js";

interface MigrationJournal {
  version: 1;
  complete: boolean;
  copied: Record<string, string>;
}

function readJournal(file: string): MigrationJournal {
  if (!existsSync(file)) return { version: 1, complete: false, copied: {} };
  const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!raw || typeof raw !== "object" || !("version" in raw) || raw.version !== 1 ||
      !("complete" in raw) || typeof raw.complete !== "boolean" ||
      !("copied" in raw) || !raw.copied || typeof raw.copied !== "object" || Array.isArray(raw.copied) ||
      Object.values(raw.copied).some((v) => typeof v !== "string" || !/^[a-f0-9]{64}$/.test(v))) {
    throw new Error("Invalid Loadmaster legacy migration journal; preserve it and resolve manually before restarting.");
  }
  return { version: 1, complete: raw.complete, copied: Object.fromEntries(Object.entries(raw.copied)) };
}

function assertNoLinks(home: string, target: string): void {
  const root = resolve(home);
  const full = resolve(target);
  if (full !== root && !full.startsWith(root + sep)) throw new Error("Migration path escapes Copilot home.");
  let current = full;
  while (true) {
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) {
      throw new Error(`Refusing legacy migration through symbolic link: ${current}`);
    }
    if (current !== full && stat && !stat.isDirectory()) {
      throw new Error(`Legacy migration requires a directory at ${current}.`);
    }
    if (current === root) break;
    current = dirname(current);
  }
}

/** Copy data once, without importing legacy executable code or deleting the old installation. */
export function migrateLegacyData(home = getDefaultCopilotHome()): void {
  const destinationRoot = join(home, "loadmaster");
  const journalPath = join(destinationRoot, ".legacy-migration.json");
  assertNoLinks(home, journalPath);
  const journal = readJournal(journalPath);
  if (journal.complete) return;
  const sources = [join(home, "extensions", "loadmaster"), join(home, "loadmaster-legacy")];
  const plan = new Map<string, { bytes: Buffer; digest: string; keys: string[] }>();
  let found = false;
  for (const source of sources) {
    assertNoLinks(home, source);
    for (const name of ["workflows", "artifacts", "playbooks"]) {
      const dataDir = join(source, name);
      if (!existsSync(dataDir)) continue;
      found = true;
      function scan(dir: string): void {
        assertNoLinks(home, dir);
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const file = join(dir, entry.name);
          assertNoLinks(home, file);
          if (entry.isDirectory()) { scan(file); continue; }
          if (!entry.isFile()) throw new Error(`Unsupported legacy data entry: ${file}`);
          const name = relative(source, file);
          const key = relative(home, file);
          if (Object.hasOwn(journal.copied, key)) continue;
          const bytes = readFileSync(file);
          const digest = createHash("sha256").update(bytes).digest("hex");
          const previous = plan.get(name);
          if (previous && previous.digest !== digest) throw new Error(`Conflicting legacy copies of ${name}; preserve both and reconcile before restarting.`);
          if (previous) previous.keys.push(key);
          else plan.set(name, { bytes, digest, keys: [key] });
        }
      }
      scan(dataDir);
    }
  }
  if (!found) return;
  // Preflight every collision before copying any data or seeding the catalog.
  for (const [name, { bytes }] of plan) {
    const target = join(destinationRoot, name);
    assertNoLinks(home, target);
    if (existsSync(target) && (!lstatSync(target).isFile() || !readFileSync(target).equals(bytes))) {
      throw new Error(`Legacy migration conflict at ${name}. Both copies are preserved; reconcile them before restarting Loadmaster.`);
    }
  }
  mkdirSync(destinationRoot, { recursive: true });
  for (const [name, { bytes, digest, keys }] of plan) {
    const target = join(destinationRoot, name);
    mkdirSync(dirname(target), { recursive: true });
    assertNoLinks(home, target);
    if (!existsSync(target)) writeFileSync(target, bytes, { flag: "wx" });
    else if (!readFileSync(target).equals(bytes)) throw new Error(`Legacy migration conflict at ${name}.`);
    for (const key of keys) journal.copied[key] = digest;
    atomicWriteFile(journalPath, `${JSON.stringify(journal, null, 2)}\n`);
  }
  journal.complete = true;
  atomicWriteFile(journalPath, `${JSON.stringify(journal, null, 2)}\n`);
}
