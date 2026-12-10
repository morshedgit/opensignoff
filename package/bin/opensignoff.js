#!/usr/bin/env node
// The opensignoff command (docs/embed.md sections 3 and 4), run as
//   npx github:morshedgit/opensignoff#<tag> <command>
// Plain JavaScript with no dependencies: npx runs it from the release tag's
// tree with nothing to install or build (design fact 8). Only --help and
// --version work so far; add, sync and check are issue #133 (E6) and #134 (E7).
import { readFileSync } from "node:fs";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

const HELP = `opensignoff ${pkg.version}: install opensignoff inside an Astro site on Cloudflare.

Usage: npx github:morshedgit/opensignoff#v${pkg.version} <command>

Commands:
  add        set up opensignoff in this site's repo (not built yet)
  sync       update the opensignoff/ folder and config (not built yet)
  check      run the build checks by hand (not built yet)

Options:
  --help     show this text
  --version  show the version
`;

const args = process.argv.slice(2);
if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
  process.stdout.write(HELP);
} else if (args.includes("--version") || args.includes("-v")) {
  process.stdout.write(`${pkg.version}\n`);
} else if (["add", "sync", "check"].includes(args[0])) {
  process.stderr.write(`opensignoff ${args[0]} is not built yet in ${pkg.version}. See --help.\n`);
  process.exitCode = 2;
} else {
  process.stderr.write(`Unknown command: ${args[0]}. See --help.\n`);
  process.exitCode = 2;
}
