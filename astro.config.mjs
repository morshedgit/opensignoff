// @ts-check
import { defineConfig } from "astro/config";

// The admin shell builds to dist/ as static files. The hand-written Worker
// (worker/index.ts) serves them through `assets` in wrangler.jsonc; Astro
// does not touch the Worker. No Vite plugins and no adapter.
export default defineConfig({
  output: "static",
  srcDir: "./src",
  outDir: "./dist",
  publicDir: "./public",
  build: {
    // External files only, so the Content-Security-Policy in public/_headers
    // can forbid inline scripts and styles.
    inlineStylesheets: "never",
  },
  vite: {
    build: {
      // Never inline scripts or assets as data: URLs.
      assetsInlineLimit: 0,
    },
  },
});
