// Issue #216: filesWithCR, the check that `npm run release` and release.test.ts share.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { filesWithCR } from "./release.ts";

const dir = mkdtempSync(join(tmpdir(), "opensignoff-cr-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("filesWithCR names text files with a CR, in any folder, and skips wasm", () => {
  mkdirSync(join(dir, "a/b"), { recursive: true });
  writeFileSync(join(dir, "ok.txt"), "one\ntwo\n");
  writeFileSync(join(dir, "a/icon.svg"), "<svg>\r\n</svg>\r\n");
  writeFileSync(join(dir, "a/b/lone.js"), "x\ry\n");
  writeFileSync(join(dir, "a/b/m.wasm"), Buffer.from([0, 13, 10, 0]));
  assert.deepEqual(filesWithCR(dir), ["a/b/lone.js", "a/icon.svg"]);
});

test("filesWithCR is empty for a folder of LF files", () => {
  const clean = join(dir, "clean");
  mkdirSync(clean);
  writeFileSync(join(clean, "a.json"), "{}\n");
  assert.deepEqual(filesWithCR(clean), []);
});
