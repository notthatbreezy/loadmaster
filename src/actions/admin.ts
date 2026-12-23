import { mkdirSync, existsSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { actionHome, inspectPlugin, PLUGIN_ID, readTrust, readLocalFile } from "./plugins.js";
import { atomicWriteFile, getDefaultCopilotHome } from "../storage/catalog.js";
import { withInitializationLock } from "../storage/initialization-lock.js";

/** Local operator CLI only. Never registered as an agent tool or workflow action. */
export async function administer(args: readonly string[], home = getDefaultCopilotHome()): Promise<unknown> {
  const [command, target, approval, extra] = args;
  if (extra !== undefined) throw new Error("Unexpected action-admin argument.");
  const root = actionHome(home);
  if (command === "inspect" && target && !approval) {
    const plugin = inspectPlugin(resolve(target));
    return { ...plugin.manifest, digest: plugin.digest, warning: "Executable code has full local privileges. Inspection does not execute it." };
  }
  return withInitializationLock(root, () => {
    const trust = readTrust(home);
    if (command === "install" && target && !approval) {
      const plugin = inspectPlugin(resolve(target));
      const directory = join(root, "installed", plugin.manifest.id);
      mkdirSync(directory, { recursive: true });
      // Revoke before any replacement; an interrupted update cannot retain approval.
      const pinned = { ...trust.pinned };
      delete pinned[plugin.manifest.id];
      atomicWriteFile(join(root, "trust.json"), JSON.stringify({ ...trust, pinned }, null, 2));
      atomicWriteFile(join(directory, "manifest.json"), readLocalFile(join(resolve(target), "manifest.json")));
      atomicWriteFile(join(directory, "action.mjs"), plugin.source);
      atomicWriteFile(join(directory, "config.json"), existsSync(join(resolve(target), "config.json"))
        ? readLocalFile(join(resolve(target), "config.json")) : "{}");
      return { id: plugin.manifest.id, directory, digest: inspectPlugin(directory).digest, trusted: false };
    }
    if ((command === "trust" || command === "revoke" || command === "remove") && target && PLUGIN_ID.test(target)) {
      const pinned = { ...trust.pinned };
      if (command === "trust") {
        const plugin = inspectPlugin(join(root, "installed", target));
        if (plugin.manifest.id !== target || approval !== plugin.digest) throw new Error("Approval must specify the exact inspected SHA-256 digest.");
        pinned[target] = plugin.digest;
      } else {
        if (approval !== undefined) throw new Error("Unexpected approval argument.");
        delete pinned[target];
      }
      atomicWriteFile(join(root, "trust.json"), JSON.stringify({ ...trust, pinned }, null, 2));
      if (command === "remove") {
        const directory = join(root, "installed", target);
        if (existsSync(directory)) {
          if (inspectPlugin(directory).manifest.id !== target) throw new Error("Plugin directory and manifest ID differ.");
          for (const name of ["config.json", "action.mjs", "manifest.json"]) {
            const file = join(directory, name);
            if (existsSync(file)) unlinkSync(file);
          }
          if (readdirSync(directory).length === 0) rmdirSync(directory);
        }
      }
      return { id: target, trusted: command === "trust", reloadRequired: true };
    }
    if (command === "directory" && ["enable", "disable"].includes(target ?? "") && !approval) {
      const directory = join(root, "trusted");
      mkdirSync(directory, { recursive: true });
      atomicWriteFile(join(root, "trust.json"), JSON.stringify({ ...trust, trustedDirectory: target === "enable" }, null, 2));
      return { directory, enabled: target === "enable",
        warning: "Every plugin in this user-managed directory is executable with full local privileges. Changes become eligible on reload." };
    }
    throw new Error("Usage: action-admin inspect <directory> | install <directory> | trust <id> <sha256> | revoke <id> | remove <id> | directory enable|disable");
  });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try { console.log(JSON.stringify(await administer(process.argv.slice(2)), null, 2)); }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
