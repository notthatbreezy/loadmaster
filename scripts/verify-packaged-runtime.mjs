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
  const result = spawnSync(process.execPath, ["--no-warnings", "--experimental-loader", pathToFileURL(loader).href, entry], {
    env: { ...process.env, COPILOT_HOME: home }, encoding: "utf8", timeout: 30_000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /catalog=6 workflows/);
  assert.equal(fs.readdirSync(path.join(home, "loadmaster", "workflows")).filter(n => /\.ya?ml$/.test(n)).length, 6);
  assert(fs.existsSync(path.join(home, "loadmaster", "artifacts", "sessions", "isolated-packaged-check", "runs")));
  console.log(result.stdout.trim());
} finally {
  fs.rmSync(temporary, { recursive: true, force: true });
}
