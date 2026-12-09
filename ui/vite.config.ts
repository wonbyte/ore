// Builds the web UI's browser bundle: an ES module (/ui/client.js) and the
// chunks it loads as pages open (/ui/chunks/), written where Workers static
// assets serve them.

import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

export default defineConfig({
  publicDir: false,
  // Chunks are found beside the bundle, wherever it was loaded from (the
  // plain /ui/client.js, or a versioned /ui/v/<version>/client.js), and so
  // are the preloads of a chunk's own imports.
  base: "./",
  build: {
    outDir: fileURLToPath(new URL("../public/ui", import.meta.url)),
    emptyOutDir: false,
    target: "es2022",
    sourcemap: false,
    // Which chunk each module became, for scripts/build-ui.mjs to name each
    // page's chunks in public/ui/pages.json (then this file is removed).
    manifest: "manifest.json",
    // Sizes are held by the budget (ui/budget.json, scripts/budget.mjs),
    // compressed as browsers fetch them; rollup's own warning measures the
    // raw file and says nothing more.
    chunkSizeWarningLimit: 1024,
    rollupOptions: {
      input: fileURLToPath(new URL("./client.ts", import.meta.url)),
      output: {
        format: "es",
        entryFileNames: "client.js",
        // A page's code is a chunk of its own (src/ui/App.ts), named after
        // a hash of its contents, so it is kept a year like the bundle.
        chunkFileNames: "chunks/[name]-[hash].js",
      },
    },
  },
});
