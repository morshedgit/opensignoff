// Reads a plugin bundle from plugins/<name>/ as validate.ts takes it: every
// file by its relative POSIX path. `tests/` is skipped: a plugin's own tests
// sit next to its bundle and are never part of it (docs/contract.md section
// 13). Any other stray file is kept, so validateBundle still reports it.
import { readdirSync, readFileSync, statSync } from "node:fs";
import type { Bundle } from "../contract/v0/validate.ts";

export const PLUGINS_DIR = new URL("../plugins/", import.meta.url);

export function readPluginBundle(name: string): Bundle {
  const root = new URL(`${name}/`, PLUGINS_DIR);
  const files: Bundle = {};
  const walk = (rel: string) => {
    for (const entry of readdirSync(new URL(rel || ".", root)).sort()) {
      const path = rel + entry;
      if (path === "tests") continue;
      if (statSync(new URL(path, root)).isDirectory()) walk(`${path}/`);
      else files[path] = readFileSync(new URL(path, root), "utf8");
    }
  };
  walk("");
  return files;
}
