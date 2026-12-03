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
