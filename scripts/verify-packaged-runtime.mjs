import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

// Test SDK transport registrations without joining a real session or executing a workflow.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "loadmaster-runtime-check-"));
try {
  const sdk = path.join(temporary, "sdk.mjs");
  fs.writeFileSync(sdk, `
import assert from "node:assert/strict";
export const createCanvas = (definition) => definition;
export const defineWorkflow = (definition) => definition;
export async function joinSession(options) {
  assert.equal(options.canvases.definitions[0].id, "loadmaster");
  assert.equal(options.workflows[0].meta.name, "loadmaster-run");
  const names = options.tools.definitions.map(t => t.name);
  for (const name of ["loadmaster_guide", "loadmaster_run", "loadmaster_history", "loadmaster_review_playbooks"]) assert(names.includes(name));
  console.log(JSON.stringify({canvas: "loadmaster", workflow: "loadmaster-run", tools: names.length}));
  return {sessionId: "isolated-packaged-check", async log(message) { console.log(message); }};
}
`);
  const loader = path.join(temporary, "loader.mjs");
  fs.writeFileSync(loader, `
export async function resolve(specifier, context, next) {
  if (specifier === "@github/copilot-sdk/extension") return {url: ${JSON.stringify(pathToFileURL(sdk).href)}, shortCircuit: true};
  return next(specifier, context);
}
`);
  const home = path.join(temporary, "home");
  const entry = process.argv[2] ? path.resolve(process.argv[2]) : path.join(root, "extensions", "loadmaster", "extension.mjs");
  const installation = path.join(temporary, "installation");
  fs.cpSync(path.dirname(entry), installation, { recursive: true });
  function administer(args) {
    const result = spawnSync(process.execPath, [path.join(installation, "action-admin.mjs"), ...args], {
      cwd: temporary, env: { ...process.env, COPILOT_HOME: home }, encoding: "utf8", timeout: 30_000,
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  const example = path.join(installation, "action-examples", "git-branch");
  const inspected = administer(["inspect", example]);
  assert.equal(inspected.id, "git-branch");
  const installed = administer(["install", example]);
  assert.equal(installed.trusted, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, "loadmaster", "actions", "trust.json"), "utf8")).pinned, {});
  const local = administer(["inspect", path.join(home, "loadmaster", "actions", "installed", "git-branch")]);
  assert.equal(local.digest, inspected.digest);
  administer(["trust", "git-branch", local.digest]);
  const result = spawnSync(process.execPath, ["--no-warnings", "--experimental-loader", pathToFileURL(loader).href, path.join(installation, "extension.mjs")], {
    cwd: temporary, env: { ...process.env, COPILOT_HOME: home }, encoding: "utf8", timeout: 30_000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /catalog=6 workflows/);
  assert.equal(fs.readdirSync(path.join(home, "loadmaster", "workflows")).filter(n => /\.ya?ml$/.test(n)).length, 6);
  assert(fs.existsSync(path.join(home, "loadmaster", "artifacts", "sessions", "isolated-packaged-check", "runs")));
  administer(["revoke", "git-branch"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, "loadmaster", "actions", "trust.json"), "utf8")).pinned, {});
  console.log("Portable action inspect/install/approve/revoke passed in an isolated home without npm.");
  console.log(result.stdout.trim());
} finally {
  fs.rmSync(temporary, { recursive: true, force: true });
}
