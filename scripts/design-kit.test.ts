// What a design kit's stylesheet may hold (worker/kernel/card-sanitizer.ts):
// what a card's styles may, and nothing that loads, runs or leaves its box.
import assert from "node:assert/strict";
import { test } from "node:test";
import { KIT_BYTES, sanitizeCss } from "../worker/kernel/card-sanitizer.ts";
import { readFileSync } from "node:fs";
import { readCatalog } from "./catalog.ts";
import { appLook } from "../worker/kernel/kit-look.ts";
import { appStylesheet, kitErrors, readParts } from "../worker/kernel/appearance.ts";
import { partClass } from "../src/shell/parts.ts";
import { appParts } from "./app-parts.ts";
import { validateBundle } from "../contract/v0/validate.ts";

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

const kit = readCatalog().find((c) => c.name === "design-kit")!.bundle;

test("the app's own parts are written from the catalog's kit", () => {
  assert.equal(readFileSync(new URL("../src/styles/parts.css", import.meta.url), "utf8"), appParts());
});

test("on the app's screens a kit changes how a part looks", () => {
  for (const [css, out] of [
    [".kit-box{border:3px dashed var(--os-accent);border-radius:0}", ".kit-box { border: 3px dashed var(--os-accent); border-radius: 0; }"],
    [".kit-box { background: var(--os-fill) }", ".kit-box { background-color: var(--os-fill); }"],
    [".kit-status.good::before{content:\"\";width:8px;height:8px;background:currentColor}", '.kit-status.good::before { content: ""; width: 8px; height: 8px; background-color: currentColor; }'],
    ["@media (max-width: 400px){.kit-box{padding:8px}}", "@media (max-width: 400px) {\n.kit-box { padding: 8px; }\n}"],
    [".kit-title{font-size:calc(var(--os-size-lg) * 1.2)}", ".kit-title { font-size: calc(var(--os-size-lg) * 1.2); }"],
  ]) assert.equal(appLook(css).trim(), out, css);
});

test("negative: on the app's screens a kit can't hide, move, cover or blend in anything", () => {
  for (const d of [
    "display:none", "visibility:hidden", "opacity:0", "position:absolute", "top:-999px", "width:0", "max-height:0", "overflow:hidden", "margin:-900px", "order:9", "z-index:9",
    "font-size:0", "font-size:1px", "font-size:calc(var(--os-size-xs) * 0.1)", "font-size:400px", "line-height:0", "letter-spacing:-1em", "letter-spacing:9em", "padding:900px", "gap:900px", "border:900px solid var(--os-border)",
    "color:var(--os-surface)", "color:transparent", "color:#fff", "background:var(--os-text)", "background:var(--os-accent)", "background:#000", "background:url(/api/files/x)", "background:linear-gradient(var(--os-text),var(--os-text))",
    "color:color-mix(in srgb, var(--os-text) 1%, var(--os-surface))", "box-shadow:0 0 0 900px var(--os-text)", "box-shadow:inset 0 0 0 99px var(--os-surface)", "border-radius:900px", "font:0/0 a", "font-family:Wingdings",
  ]) assert.equal(appLook(`.kit-note{${d}}`), "", d);
  // Only a small empty mark, and never a rule that names it with an element.
  for (const css of ['.kit-note::before{content:"All good"}', ".kit-note::before{width:900px}", ".kit-note::before{position:absolute}", ".kit-note,.kit-note::before{color:var(--os-text)}", "@supports (display:grid){.kit-note{color:var(--os-text)}}", "p{color:var(--os-text)}", ".kit-note #x{color:var(--os-text)}"]) assert.equal(appLook(css), "", css);
  assert.ok(!sanitizeCss('.kit-a::before{content:"words"}').ok);
});

test("a kit reaches the app's stylesheet in its own layer, after a theme's fonts", () => {
  assert.match(appStylesheet(null, ".kit-box{padding:8px;display:none}"), /^@layer base, parts, kit;\n@layer kit \{\n\.kit-box \{ padding: 8px; \}\n\}\n$/);
  assert.doesNotMatch(appStylesheet(null), /@layer/);
});

test("the app's own classes are parts, each with how it stands", () => {
  const cls = (tag: string, c: string, more = {}) => partClass(tag, { class: c, ...more });
  assert.equal(cls("div", "card"), "card kit-box");
  assert.equal(cls("article", "kanban-card"), "kanban-card kit-box");
  assert.equal(cls("span", "badge state-pending"), "badge state-pending kit-status wait");
  assert.equal(cls("div", "notice error"), "notice error kit-note bad");
  assert.equal(partClass("button", {}), "kit-button");
  assert.equal(partClass("input", { type: "email" }), "kit-input");
  for (const [t, a] of [["input", { type: "checkbox" }], ["button", { class: "gh" }], ["span", { class: "plugin-icon card" }], ["p", {}]] as const) assert.equal(partClass(t, a as Record<string, string>), (a as { class?: string }).class ?? "");
});

test("each part of the kit has an example that a card may hold", () => {
  assert.deepEqual(kitErrors(kit), []);
  const { parts } = readParts(kit["parts.json"]);
  for (const p of parts) assert.ok(kit["kit.css"].includes(`.${p.name} `) || kit["kit.css"].includes(`.${p.name},`), p.name);
  const bad = (x: unknown) => kitErrors({ "kit.css": "", "parts.json": typeof x === "string" ? x : JSON.stringify(x) }).map((e) => e.code);
  for (const x of ["{", {}, [{ name: "card", title: "Card", html: "" }], [{ name: "kit-a", title: "A", html: "<script>1</script>" }], [{ name: "kit-a", title: "A", html: "<style>.kit-a{color:red}</style>" }]]) assert.deepEqual(bad(x), ["kit.parts"]);
});

test("a kit is kit.css and the manifest's kit, and parts.json comes with them", () => {
  const codes = (b: Record<string, string>) => validateBundle(b).errors.map((e) => e.code);
  const { "README.md": _r, ...files } = kit;
  assert.deepEqual(codes(files), []);
  const { "kit.css": _k, ...without } = files;
  assert.deepEqual(codes(without), ["manifest.kit", "manifest.kit"]);
});

test("a kind may sit under another of its plugin's kinds, and only there", () => {
  const { "README.md": _r, ...files } = readCatalog().find((c) => c.name === "templates")!.bundle;
  const problems = (under: string, on = "footer") => {
    const m = JSON.parse(files["manifest.json"]);
    m.store.kinds.find((k: { name: string }) => k.name === on).menu.under = under;
    return validateBundle({ ...files, "manifest.json": JSON.stringify(m) }).errors.filter((e) => e.path.endsWith("/menu/under")).length;
  };
  assert.equal(problems("template"), 0);
  assert.equal(problems("footer"), 1, "itself");
  assert.equal(problems("nothing"), 1);
  assert.ok(problems("footer", "template") > 0, "one that is itself under another");
});
