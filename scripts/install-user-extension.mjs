import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { releaseFiles } from "./stage-release.mjs";

const copilotHome = process.env.COPILOT_HOME?.trim() || path.join(os.homedir(), ".copilot");
const targetDir = path.join(copilotHome, "extensions", "loadmaster");
const files = releaseFiles();
// Preserve mutable legacy data and custom files. Refuse redirected install trees.
function assertNoLinks(target) {
  if (fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`Refusing to install through a symbolic link: ${target}`);
  }
  const parent = path.dirname(target);
  if (parent !== target) assertNoLinks(parent);
}
for (const name of files.keys()) assertNoLinks(path.join(targetDir, name));
for (const [name, bytes] of files) {
  const destination = path.join(targetDir, name);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(destination, bytes);
}
console.log(`Installed contributor build to ${targetDir}. Disable any marketplace copy before reloading.`);
