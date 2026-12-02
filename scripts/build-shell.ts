// Builds the admin shell (src/) to dist/ with Astro's own build. Run by
// `npm run build` and at the start of `npm test`. A Node script rather than
// `astro build` on the command line so telemetry is off on every platform.
process.env.ASTRO_TELEMETRY_DISABLED = "1";
const { build } = await import("astro");
const root = new URL("..", import.meta.url);
await build({ root, logLevel: "warn" });
