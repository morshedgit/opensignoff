// Reads a plugin bundle from a folder as validate.ts takes it: every file by
// its relative POSIX path. `tests/` is skipped: a plugin's own tests sit next
// to its bundle and are never part of it (docs/contract.md section 13). Any
// other stray file is kept, so validateBundle still reports it.
//
// A name is a folder under scripts/fixtures/ (the neutral sample plugin the
// tests use, event-checkin); a URL is any folder, such as the contract's
// example in contract/v0/example/.
import { readdirSync, readFileSync, statSync } from "node:fs";
import type { Bundle } from "../contract/v0/validate.ts";

export const PLUGINS_DIR = new URL("./fixtures/", import.meta.url);
export const EXAMPLE_DIR = new URL("../contract/v0/example/", import.meta.url);

export function readPluginBundle(name: string | URL): Bundle {
  const root = typeof name === "string" ? new URL(`${name}/`, PLUGINS_DIR) : name;
  const files: Bundle = {};
  const walk = (rel: string) => {
    for (const entry of readdirSync(new URL(rel || ".", root)).sort()) {
      const path = rel + entry;
      if (path === "tests") continue;
      if (statSync(new URL(path, root)).isDirectory()) walk(`${path}/`);
      // A bundle holds text: a PNG icon travels as base64 (issue #270).
      else files[path] = path === "icon.png" ? readFileSync(new URL(path, root)).toString("base64") : readFileSync(new URL(path, root), "utf8");
    }
  };
  walk("");
  return files;
}
