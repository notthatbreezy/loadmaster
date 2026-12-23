import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const releaseDir = path.join(root, "extensions", "loadmaster");

export function releaseFiles() {
  const files = new Map();
  function addTree(source, prefix) {
    for (const entry of fs.readdirSync(source, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(source, entry.name);
      const relative = path.join(prefix, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`Release input is a symbolic link: ${relative}`);
      if (entry.isDirectory()) addTree(full, relative);
      else if (entry.isFile()) files.set(relative, fs.readFileSync(full));
    }
  }
  files.set("extension.mjs", fs.readFileSync(path.join(root, "dist", "extension.mjs")));
  files.set("action-admin.mjs", fs.readFileSync(path.join(root, "dist", "action-admin.mjs")));
  files.set(path.join("action-api", "contract.ts"), fs.readFileSync(path.join(root, "src", "actions", "contract.ts")));
  const exampleRoot = path.join(root, "dist", "examples");
  const example = path.join(exampleRoot, "git-branch");
  if (!fs.lstatSync(exampleRoot).isDirectory() || !fs.lstatSync(example).isDirectory()) {
    throw new Error("Expected local example build directories.");
  }
  for (const name of ["action.mjs", "manifest.json", "workflow.yaml"]) {
    const source = path.join(example, name);
    if (!fs.lstatSync(source).isFile()) throw new Error(`Expected a regular Git example file: ${name}`);
    files.set(path.join("action-examples", "git-branch", name), fs.readFileSync(source));
  }
  files.set(path.join("action-api", "README.md"), Buffer.from("# Public action API\n\nCopy `contract.ts` for compile-time types. See [Custom TypeScript actions](../docs/reference/custom-actions.md) and [Git branch review watch](../docs/how-to/git-branch-watch.md).\n"));
  files.set(path.join("docs", "reference", "custom-actions.md"), fs.readFileSync(path.join(root, "docs", "reference", "custom-actions.md")));
  files.set(path.join("docs", "how-to", "git-branch-watch.md"), fs.readFileSync(path.join(root, "docs", "how-to", "git-branch-watch.md")));
  addTree(path.join(root, "dist", "canvas"), "canvas");
  for (const name of fs.readdirSync(path.join(root, "workflows")).sort()) {
    if (/\.ya?ml$/.test(name)) files.set(path.join("workflow-seeds", name), fs.readFileSync(path.join(root, "workflows", name)));
  }
  addTree(path.join(root, "playbooks"), "playbooks");
  files.set("THIRD_PARTY_NOTICES.md", fs.readFileSync(path.join(root, "THIRD_PARTY_NOTICES.md")));
  files.set("LICENSE", Buffer.from(fs.readFileSync(path.join(root, "LICENSE"), "utf8").replace(/\r+\n/g, "\n")));
  for (const [name, bytes] of files) {
    if (/\.(?:mjs|js|ts|json|css|html|md|ya?ml)$/.test(name)) {
      files.set(name, Buffer.from(bytes.toString("utf8").replace(/\r+\n/g, "\n")));
    }
  }
  return files;
}

export function stageRelease(target = releaseDir, check = false) {
  const expected = releaseFiles();
  if (check) {
    const actual = new Map();
    function scan(dir, prefix = "") {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const relative = path.join(prefix, entry.name);
        if (entry.isDirectory()) scan(path.join(dir, entry.name), relative);
        else if (entry.isFile()) actual.set(relative, fs.readFileSync(path.join(dir, entry.name)));
        else throw new Error(`Unexpected packaged entry: ${relative}`);
      }
    }
    scan(target);
    if (actual.size !== expected.size || [...expected].some(([name, bytes]) => !actual.get(name)?.equals(bytes))) {
      throw new Error("Packaged runtime is stale. Run npm run package:stage and commit extensions/loadmaster.");
    }
    return;
  }
  // Only this generated release tree is replaceable; installers preserve user-owned files.
  fs.rmSync(target, { recursive: true, force: true });
  for (const [name, bytes] of expected) {
    const destination = path.join(target, name);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, bytes);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  stageRelease(releaseDir, process.argv.includes("--check"));
  console.log(process.argv.includes("--check") ? "Packaged runtime matches source." : "Staged extensions/loadmaster.");
}
