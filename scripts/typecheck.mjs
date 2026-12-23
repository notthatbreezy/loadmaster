import { existsSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const repoRoot = process.cwd();

function discoverCopilotSdkDir() {
  const candidates = [];
  if (process.env.COPILOT_SDK_PATH) {
    candidates.push(process.env.COPILOT_SDK_PATH);
  }
  if (process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, "Programs", "GitHub Copilot", "copilot-sdk"));
  }
  candidates.push(
    path.join(homedir(), "AppData", "Local", "Programs", "GitHub Copilot", "copilot-sdk"),
    "/Applications/GitHub Copilot.app/Contents/Resources/copilot-sdk",
    path.join(homedir(), ".local", "share", "github-copilot", "copilot-sdk"),
    path.join(repoRoot, "node_modules", "@microsoft", "copilot-sdk"),
  );

  for (const dir of candidates) {
    if (existsSync(path.join(dir, "extension.d.ts"))) {
      return dir;
    }
  }
  return null;
}

const sdkDir = discoverCopilotSdkDir();
if (!sdkDir) {
  console.error(
    "Could not locate installed Copilot SDK type definitions (extension.d.ts). Set COPILOT_SDK_PATH to the copilot-sdk directory.",
  );
  process.exit(1);
}

const toPosix = (p) => p.replace(/\\/g, "/");
const extensionDts = toPosix(path.join(sdkDir, "extension.d.ts"));
const indexDts = toPosix(path.join(sdkDir, "index.d.ts"));

const tempConfigPath = path.join(repoRoot, ".tsconfig.typecheck.json");
const config = {
  extends: "./tsconfig.json",
  compilerOptions: {
    paths: {
      "@microsoft/copilot-sdk/extension": [extensionDts],
      ...(existsSync(path.join(sdkDir, "index.d.ts"))
        ? { "@microsoft/copilot-sdk": [indexDts] }
        : {}),
    },
  },
};

writeFileSync(tempConfigPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");

const tscScript = path.join(repoRoot, "node_modules", "typescript", "bin", "tsc");

try {
  const res = spawnSync(process.execPath, [tscScript, "-p", tempConfigPath, "--noEmit"], {
    stdio: "inherit",
  });
  process.exitCode = res.status ?? 1;
} finally {
  try {
    rmSync(tempConfigPath, { force: true });
  } catch {
    // ignore cleanup error
  }
}
