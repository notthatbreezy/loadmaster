import { build } from "esbuild";
import fs from "node:fs";

await build({
  entryPoints: ["src/extension/index.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  outfile: "dist/extension.mjs",
  external: ["@microsoft/copilot-sdk", "@microsoft/copilot-sdk/extension", "@github/copilot-sdk", "@github/copilot-sdk/extension"],
  banner: {
    js: 'import { createRequire as __loadmasterCreateRequire } from "node:module"; const require = __loadmasterCreateRequire(import.meta.url);',
  },
});

console.log("Built dist/extension.mjs");

await build({
  entryPoints: ["src/actions/admin.ts"],
  bundle: true, platform: "node", format: "esm", target: "node22",
  outfile: "dist/action-admin.mjs",
  banner: { js: 'import { createRequire as __loadmasterCreateRequire } from "node:module"; const require = __loadmasterCreateRequire(import.meta.url);' },
});
const example = await build({
  entryPoints: ["examples/git-branch/action.ts"],
  bundle: true, platform: "node", format: "esm", target: "node22",
  outfile: "dist/examples/git-branch/action.mjs", metafile: true,
});
for (const output of Object.values(example.metafile.outputs)) {
  if (output.imports.some((dependency) => !dependency.path.startsWith("node:"))) {
    throw new Error("Example action must be self-contained, with only Node built-in imports.");
  }
}
for (const name of ["manifest.json", "workflow.yaml"]) {
  fs.copyFileSync(`examples/git-branch/${name}`, `dist/examples/git-branch/${name}`);
}
