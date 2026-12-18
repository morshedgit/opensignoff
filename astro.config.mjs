// @ts-check
import { defineConfig } from "astro/config";

// The admin shell builds as static files with base /_os/app/, into
// dist/_os/app/, so a file's path under dist/ is its URL path. The
// hand-written Worker (worker/index.ts) serves them through the ASSETS
// binding (wrangler.jsonc, run_worker_first), on the app host only (the host
// map, worker/kernel/host-dispatch.ts), with the shell's security headers
// set in code. The embedded release builds the same base (scripts/release.ts).
// No Vite plugins and no adapter.
export default defineConfig({
  output: "static",
  srcDir: "./src",
  outDir: "./dist/_os/app",
  base: "/_os/app/",
  publicDir: "./public",
  build: {
    // External files only, so the Content-Security-Policy can forbid inline
    // scripts and styles.
    inlineStylesheets: "never",
  },
  vite: {
    build: {
      // Never inline scripts or assets as data: URLs.
      assetsInlineLimit: 0,
    },
  },
});
