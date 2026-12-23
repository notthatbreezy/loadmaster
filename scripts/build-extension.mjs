import { build } from "esbuild";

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
