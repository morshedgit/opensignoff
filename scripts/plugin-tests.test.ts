// Every plugin carries its own tests (CLAUDE.md risk 1, docs/contract.md
// section 13). A directory under plugins/ with a manifest.json is a plugin
// and needs at least one plugins/<name>/tests/**/*.test.ts. Directories
// without a manifest (the spike's probe) are not plugins. `npm test` also
// type-checks those tests (tsconfig.plugin-tests.json) and runs nested ones.
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../plugins/", import.meta.url));

function testFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? testFiles(`${dir}/${e.name}`) : e.name.endsWith(".test.ts") ? [e.name] : []));
}

test("every plugin has at least one test", () => {
  const plugins = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && existsSync(`${root}${e.name}/manifest.json`));
  assert.ok(plugins.length > 0, "found no plugins");
  const missing = plugins.map((e) => e.name).filter((name) => testFiles(`${root}${name}/tests`).length === 0);
  assert.deepEqual(missing, [], `plugins without a test in plugins/<name>/tests: ${missing.join(", ")}`);
});
