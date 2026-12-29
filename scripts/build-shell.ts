// Builds the admin shell (src/) to dist/ with Astro's own build. Run by
// `npm run build` and at the start of `npm test`. A Node script rather than
// `astro build` on the command line so telemetry is off on every platform.
//
// First it regenerates contract/digest.ts (scripts/gen-contract-digest.ts),
// so the shell embeds the digest of the contract/v0 it is built from, and
// worker/kernel/contract-text.ts (scripts/gen-contract-text.ts), the contract
// text the MCP get_contract tool serves.
process.env.ASTRO_TELEMETRY_DISABLED = "1";
const { writeDigestModule } = await import("./gen-contract-digest.ts");
writeDigestModule();
const { writeContractTextModule } = await import("./gen-contract-text.ts");
writeContractTextModule();
// The catalog as data for the Worker (scripts/catalog.ts, issue #343).
const { writeCatalogModule } = await import("./catalog.ts");
writeCatalogModule();
// The app's own parts, from the catalog's design kit: one source for how a
// card or a button looks (worker/kernel/kit-look.ts).
const { writeAppParts } = await import("./app-parts.ts");
writeAppParts();
const { build } = await import("astro");
const root = new URL("..", import.meta.url);
// Issue #374: a clean dist/, so no file from an earlier layout (dist/index.html,
// dist/_astro, dist/_headers) is ever uploaded next to the shell.
const { rmSync } = await import("node:fs");
rmSync(new URL("dist", root), { recursive: true, force: true });
await build({ root, logLevel: "warn" });
