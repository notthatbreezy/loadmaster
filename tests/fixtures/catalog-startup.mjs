import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { pathToFileURL } from "node:url";

const [modulePath, home, seeds, mode] = process.argv.slice(2);
function pause(phase) {
  process.send({ phase });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}
if (mode === "partial") {
  const copy = fs.copyFileSync;
  fs.copyFileSync = (source, target, flags) => {
    if (target.includes(".loadmaster-migrate-")) {
      fs.writeFileSync(target, fs.readFileSync(source).subarray(0, 3), { flag: "wx" });
      pause("partial");
    }
    return copy(source, target, flags);
  };
} else if (mode === "published") {
  const link = fs.linkSync;
  fs.linkSync = (source, target) => {
    link(source, target);
    pause("published");
  };
} else if (mode === "seeded") {
  const rename = fs.renameSync;
  fs.renameSync = (source, target) => {
    rename(source, target);
    if (target.endsWith(".bundled-digests.json") && target.includes("loadmaster")) pause("seeded");
  };
}
syncBuiltinESMExports();
const { initializeCatalog, withInitializationLock } = await import(pathToFileURL(modulePath).href);
process.send({ phase: "started" });
try {
  if (mode === "hold") {
    await withInitializationLock(home, () => pause("locked"));
  } else {
    await initializeCatalog({ home, bundledWorkflowsDir: seeds });
    process.send({ phase: "done" });
  }
} catch (error) {
  process.send({ phase: "failed", message: error instanceof Error ? error.message : String(error) });
  process.exitCode = 1;
}
