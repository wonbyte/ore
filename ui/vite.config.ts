// Builds the web UI's browser bundle: one ES module with its imports
// inlined, written where Workers static assets serve it (/ui/client.js).

import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

export default defineConfig({
  publicDir: false,
  build: {
    outDir: fileURLToPath(new URL("../public/ui", import.meta.url)),
    emptyOutDir: false,
    target: "es2022",
    sourcemap: false,
    // Sizes are held by the budget (ui/budget.json, scripts/budget.mjs),
    // compressed as browsers fetch them; rollup's own warning measures the
    // raw file and says nothing more.
    chunkSizeWarningLimit: 1024,
    rollupOptions: {
      input: fileURLToPath(new URL("./client.ts", import.meta.url)),
      output: {
        format: "es",
        entryFileNames: "client.js",
        codeSplitting: false,
      },
    },
  },
});
