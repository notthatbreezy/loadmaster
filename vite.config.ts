import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { resolve } from "node:path";

export default defineConfig({
  root: resolve(__dirname, "src/canvas"),
  base: "./",
  plugins: [react()],
  build: {
    outDir: resolve(__dirname, "dist/canvas"),
    emptyOutDir: true,
    sourcemap: false,
  },
});
