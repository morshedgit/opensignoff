// What a design kit's stylesheet may hold (worker/kernel/card-sanitizer.ts):
// what a card's styles may, and nothing that loads, runs or leaves its box.
import assert from "node:assert/strict";
import { test } from "node:test";
import { KIT_BYTES, sanitizeCss } from "../worker/kernel/card-sanitizer.ts";
import { readCatalog } from "./catalog.ts";

test("the catalog's kit is allowed as it is", () => {
  const css = readCatalog().find((c) => c.name === "design-kit")!.bundle["kit.css"];
  assert.deepEqual(sanitizeCss(css), { ok: true, css: css.trim() });
});

test("each selector of a kit starts with one of its own class names, so it changes nothing drawn without them", () => {
  for (const css of [".kit-a{color:red}", ".kit-a p,.kit-b:hover{color:red}", "@media (max-width:400px){.kit-a:is(p,b){color:red}}"]) assert.equal(sanitizeCss(css).ok, true, css);
  for (const css of ["p,a{display:none}", ".kit-a,p{display:none}", "p:not(.kit-a){display:none}", ".other{display:none}", "body .kit-a{color:red}", "@media (min-width:1px){p{display:none}}"]) {
    const r = sanitizeCss(css);
    assert.ok(!r.ok && r.problems.some((p) => p.code === "kit.selector"), css);
  }
});

test("negative: a kit that loads, leaves its box, sets a theme's variable or is too large is refused", () => {
  for (const css of ["@import url(https://example.com/x.css);", ".kit-a{background:url(https://example.com/x.png)}", ".kit-a{position:fixed}", "*{color:red}", "a[href]{color:red}", ":root{--os-text:red}", ".a{color:red}</style><script>", `.a{color:red}${" ".repeat(KIT_BYTES)}`])
    assert.equal(sanitizeCss(css).ok, false, css.slice(0, 60));
});
