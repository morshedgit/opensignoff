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
import { fillItems, SCREENS, screenProblems, type ScreensDecl } from "../contract/v0/screens.ts";
import { arrange, screen } from "../src/shell/arrange.ts";
import { findAll, h, textContent } from "../src/shell/vdom.ts";
import { askOf } from "../src/shell/ask.ts";
import type { ShellApproval } from "../src/shell/client.ts";
import { OWN_TINTS } from "../contract/v0/theme.ts";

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
  // Only a status's dot, and never a rule that names it with an element.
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

const why = (screens: unknown) => screenProblems(screens, (s) => (s === "Approvals" ? "taken" : null)).map((p) => p.message);
const contact = (blocks: unknown[], more = {}) => ({ contact: { blocks, ...more } });

test("a layout may move, fold, group and leave out, as each piece's rule allows", () => {
  assert.deepEqual(why(contact(["title", { columns: [["consent", { fold: "Remove", blocks: ["delete"] }], ["details", { piece: "fields", as: "kit-timeline" }]], wide: 0 }, "actions"], { width: "wide" })), []);
  assert.deepEqual(why(contact(["title", "details", "actions", "consent", "delete"], { hide: ["fields"] })), []);
  // Every screen's own pieces, one after another, are an arrangement.
  for (const [id, s] of Object.entries(SCREENS)) assert.deepEqual(why({ [id]: { blocks: Object.keys(s.pieces) } }), [], id);
});

test("negative: a layout that leaves out, folds or moves down what must be there is refused", () => {
  const ok = ["title", "details", "actions", "consent", "delete"];
  for (const [screens, said] of [
    [contact(["title", "details", "actions", "delete"]), /leaves out consent/],
    [contact(ok, { hide: ["consent"] }), /can't be left out/],
    [contact(["title", "details", "actions", "delete", { fold: "More", blocks: ["consent"] }]), /must stay in the open/],
    [contact(["title", "details", "actions", "delete", { fold: "More", blocks: [{ columns: [["consent"], []] }] }]), /must stay in the open/],
    [contact([...ok, "consent"]), /placed twice/],
    [contact([...ok, "salary"]), /not a piece/],
    [contact([...ok.slice(0, 4), { piece: "delete", as: "kit-timeline" }]), /keeps the app's own component/],
    [contact([...ok, { card: "Approvals", blocks: [] }]), /taken/],
    [contact([...ok, { html: "<b>x</b>" }]), /a block is/],
    [{ payroll: { blocks: ["title"] } }, /not a screen/],
    [{ approval: { blocks: ["decision", "ask", "risks", "content", "details"] } }, /comes first/],
    [{ approval: { blocks: ["ask", "decision", "content", "details"] } }, /leaves out risks/],
    [{ approval: { blocks: ["ask", "content", "risks", "decision", "details"] } }, /comes first/],
    [{ approval: { blocks: ["ask", "risks", { card: "All safe", blocks: ["decision"] }, "content", "details"] } }, /only the app's own words/],
    [{ approval: { blocks: [{ card: "", blocks: ["ask", "risks"] }, "decision", "content", "details"] } }, /comes first/],
    [{ "sign-in": { blocks: ["title", "note", "password", "links"] } }, /leaves out providers/],
  ] as [unknown, RegExp][]) assert.ok(why(screens).some((m) => said.test(m)), `${JSON.stringify(screens)}: ${why(screens).join(" | ")}`);
});

test("the app draws an arrangement: messages always, a piece it does not know at the end, only a free piece from a template", () => {
  const page = () =>
    screen("contact", { id: "contact" }, { title: h("h1", {}, "Ann"), _status: h("p", {}, "Could not save."), details: h("p", {}, "ann@example.com"), fields: h("p", {}, "own drawing"), consent: h("p", {}, "Agreed"), delete: h("p", {}, "Delete"), actions: null }, { items: { fields: [{ title: "Level", text: "Gold" }], consent: [{ title: "Agreed" }] } });
  // Without a layout, exactly the app's own page.
  assert.equal(textContent(arrange(page(), null)), "AnnCould not save.ann@example.comown drawingAgreedDelete");
  const draw = (blocks: unknown[], more = {}, parts = {}) => arrange(page(), { screens: { contact: { blocks, ...more } } as ScreensDecl, parts, css: "" });
  // Not checked here on purpose: what a broken or older layout still can't do.
  assert.equal(textContent(draw(["title", "delete"], { hide: ["fields", "consent", "details"] })), "AnnCould not save.Deleteann@example.comAgreed");
  const template = { "kit-t": [["ul", [], [["li", [["class", "each"]], ["{{title}}: {{text}}"]]]]] };
  const one = draw(["title", { piece: "fields", as: "kit-t" }, { piece: "consent", as: "kit-t" }], {}, template);
  const drawn = findAll(one, (e) => e.tag === "os-part");
  assert.equal(drawn.length, 1, "only the free piece");
  assert.deepEqual(drawn[0].card!.nodes, [["ul", [], [["li", [["class", "each"]], ["Level: Gold"]]]]]);
  assert.ok(textContent(one).includes("Agreed"));
  assert.throws(() => screen("contact", {}, { salary: null }), /not a piece/);
});

test("a template shows words only: markup in them stays text, and a tone goes only into a class", () => {
  const nodes = fillItems([["ul", [], [["li", [["class", "each kit-status {{tone}}"], ["title", "{{tone}}"]], ["{{title}} {{tone}}"]]]]], [{ title: "<b>x</b>", tone: "bad" }]);
  assert.deepEqual(nodes, [["ul", [], [["li", [["class", "each kit-status bad"], ["title", ""]], ["<b>x</b> "]]]]]);
  const bad = (html: string) => kitErrors({ "kit.css": "", "parts.json": JSON.stringify([{ name: "kit-a", title: "A", for: "items", html }]) }).map((e) => e.message);
  assert.match(bad("<ul><li>{{title}}</li></ul>")[0], /class each/);
  assert.match(bad('<ul><li class="each">:</li></ul>')[0], /shows \{\{title\}\}/);
  assert.deepEqual(bad('<ul><li class="each">{{title}}</li></ul>'), []);
});

test("without a theme the tints are the app's own", () => {
  const css = readFileSync(new URL("../src/styles/shell.css", import.meta.url), "utf8");
  for (const mode of ["light", "dark"] as const) for (const v of Object.values(OWN_TINTS[mode])) assert.ok(css.includes(v), v);
});

test("negative: no rule leaves its layer, aims at one of the app's own places or draws over it", () => {
  for (const css of [
    // A brace or a comment inside a string.
    '.kit-a{font-family:"}.kit-z}button.primary.kit-button.kit-button{color:var(--os-accent)}.kit-y{"}',
    ".kit-a{font-family:'}.kit-z}button{color:var(--os-accent)}.kit-y{'}",
    '.kit-a{font-family:"/*"}.kit-b{font-family:"*/}.kit-z}button{color:var(--os-text)}.kit-y{"}',
    // The app's own marks and places.
    ".kit-box .card-link::after{background:var(--os-surface)}",
    ".kit-note.good::before{background:var(--os-success-soft)}",
    ".kit-note.bad::before{display:none}",
    ".kit-box .plugin-tag::before{display:none}",
    ".kit-box .badge{color:var(--os-text)}",
    ".kit-box:has(.kit-note){color:var(--os-text)}",
    ".kit-note:not(.good){color:var(--os-text)}",
    ".kit-status::before{padding:48px}",
    ".kit-status::before{width:100px}",
    // Large enough to push out what is beside it.
    ".kit-status{font-size:40px}",
    ".kit-status{padding:0 48px}",
    ".kit-status,.kit-title{font-size:40px}",
    ".kit-button{padding:0 48px}",
    ".kit-box span{padding:0 48px}",
    ".kit-box span{font-size:20px}",
    ".kit-box .danger{padding:4px}",
    // One in another would multiply down to nothing.
    ".kit-box li{font-size:0.6875em}",
    ".kit-box{font-size:1em}",
    // An element says nothing by its colour.
    ".kit-note p{background:var(--os-success-soft)}",
  ]) {
    const out = appLook(css);
    assert.doesNotMatch(out, /button\.primary|button\{|font-family|card-link|plugin-tag|badge|padding|font-size|background|width|:has|:not|none/, `${css} -> ${out}`);
    let depth = 0;
    for (const ch of out) assert.ok((depth += ch === "{" ? 1 : ch === "}" ? -1 : 0) >= 0, css);
    assert.equal(depth, 0);
  }
  // What a colour means is the theme's, outside every layer.
  const css = readFileSync(new URL("../src/styles/shell.css", import.meta.url), "utf8");
  for (const tone of ["good", "wait", "bad"]) for (const part of ["status", "note"]) assert.match(css, new RegExp(`^\\.kit-${part}\\.${tone} \\{ color: [^;]+; background: [^;]+;`, "m"));
});

test("negative: a template with words, a link or a picture of its own is refused", () => {
  const codes = (html: string) => kitErrors({ "kit.css": "", "parts.json": JSON.stringify([{ name: "kit-a", title: "A", for: "items", html }]) }).map((e) => e.message);
  const li = '<li class="each">{{title}}</li>';
  for (const html of [`<p><b>Your session has ended.</b></p><ul>${li}</ul>`, `<ul>${li}</ul><p><a href="#/store/a.b">{{title}}</a></p>`, '<ul><li class="each" title="Safe">{{title}}</li></ul>', '<ul><li class="each">Approved {{title}}</li></ul>']) assert.match(codes(html)[0] ?? "", /no words, links, pictures/, html);
  assert.deepEqual(codes('<ul><li class="each"><b>{{title}}</b>: {{text}} ({{when}})</li></ul>'), []);
});

test("the rules of a screen hold when it is drawn, for a layout an older release allowed", () => {
  const page = () => screen("approval", {}, { ask: h("p", {}, "ASK "), risks: h("p", {}, "RISKS "), content: h("p", {}, "CONTENT "), decision: h("p", {}, "DECISION "), details: h("p", {}, "DETAILS") });
  const draw = (blocks: unknown[]) => arrange(page(), { screens: { approval: { blocks } } as unknown as ScreensDecl });
  for (const blocks of [["ask", "content", "decision", "details"], ["decision", "content", "details", "ask"], ["ask", { fold: "x", blocks: ["risks"] }, "content", "decision", "details"]]) assert.match(textContent(draw(blocks)), /^ASK RISKS /, JSON.stringify(blocks));
  const folded = draw(["ask", "risks", { fold: "", blocks: ["decision", "details"] }, "content"]);
  assert.ok(!findAll(folded, (e) => e.tag === "details").some((d) => textContent(d).includes("DECISION")), "never in a fold");
  assert.match(textContent(folded), /DECISION/);
  assert.match(textContent(draw([{ html: "x" }, null, 4, "ask"])), /ASK RISKS .*DECISION/, "an unknown block is left out");
});

test("a fold a layout made stays as the person left it, and opens while something in it waits for an answer", () => {
  const folds = new Map<string, boolean>();
  const page = (confirm: boolean) => screen("contact", {}, { title: h("h1", {}, "Ann"), delete: confirm ? h("div", { class: "confirm" }, "Sure?") : h("p", {}, "Delete") });
  const draw = (confirm: boolean) => findAll(arrange(page(confirm), { screens: { contact: { blocks: ["title", { fold: "Remove", blocks: ["delete"] }] } }, folds }), (e) => e.tag === "details")[0];
  assert.equal(draw(false).attrs.open, undefined);
  assert.equal(draw(true).attrs.open, "");
  draw(false).on.toggle!(true);
  assert.equal(draw(false).attrs.open, "");
  assert.equal(findAll(draw(false), (e) => e.attrs.class === "theirs").length, 1, "its heading is marked");
});

// What an approval says in the open, by kind: everything that bears on the
// answer. Details are not part of it.
const said = (payload: unknown, more = {}) => {
  const a = askOf({ approvalId: "a", state: "pending", plugin: { name: "crafty", displayName: "x", version: "1.0.0" }, scope: null, createdAt: "", payload, ...more } as unknown as ShellApproval);
  return textContent(h("div", {}, a.line, a.risks.map((r) => h("p", { class: r.bad ? "bad" : null }, r.text)), (a.concerns ?? []).map((c) => h("p", {}, "Left open: ", c))));
};
const files = (over: Record<string, unknown> = {}, extra: Record<string, string> = {}) => ({
  "manifest.json": JSON.stringify({ contractVersion: "0.7", name: "crafty", displayName: "Crafty", version: "1.0.0", description: "Does things.", author: { name: "a" }, scopes: [], actions: [], ...over }),
  "ui.json": JSON.stringify({ contractVersion: "0.7", pages: [] }),
  "worker.ts": "export default { actions: {} };",
  ...extra,
});
const update = (before: unknown, after: unknown, more = {}) => said({ kind: "plugin_upgrade", installed: before, next: after, ...more });

test("an update says what changed: never nothing, when something a person would ask about did", () => {
  assert.match(update(files(), files({ version: "1.0.1" })), /Its code changed\. It asks for no new permissions\./);
  const screenDecl = { experiences: [{ id: "panel", title: "Scores", mount: "contact.panel" }] };
  assert.match(update(files(), files(screenDecl)), /New or changed screens of its own inside the app: Scores/);
  assert.match(update(files(screenDecl, { "experiences/panel.js": "1" }), files(screenDecl, { "experiences/panel.js": "2" })), /The code of its own screens inside the app changed/);
  const theme = (accent: string) => ({ theme: { colors: { light: { accent } }, fonts: { google: ["Inter"] } } });
  assert.match(update(files(), files(theme("#111111"))), /colours and fonts.*Load fonts from Google for everyone who opens the app: Inter/);
  assert.match(update(files(theme("#111111")), files(theme("#222222"))), /colours and fonts/);
  assert.match(update(files({ kit: "app" }, { "kit.css": ".kit-a{color:red}" }), files({ kit: "app" }, { "kit.css": ".kit-a{color:blue}" })), /cards, buttons and other parts look/);
  const own = { events: { emits: [{ type: "crafty.made", ownValues: ["total"] }] } };
  assert.match(update(files({ events: { emits: [{ type: "crafty.made" }] } }), files(own)), /email's subject: total/);
  for (const s of [update(files(), files(screenDecl)), update(files(theme("#111111")), files(theme("#222222")))]) assert.doesNotMatch(s, /no new permissions/);
  assert.match(update(files(), files(), { review: { reviewer: "r", summary: "s", sawPictures: false, concerns: [{ principle: 1, concern: "It hides a price.", reason: "Later." }] } }), /1 concern left.*did not see its screens.*Left open: It hides a price\./);
});

test("an install says what happens to data kept from last time", () => {
  const kept = (k: unknown) => said({ kind: "plugin_install", next: files(), keptData: k });
  const back = kept({ choice: "restore", exists: true, sameCode: false, missedDeletions: { count: 3, dates: [] } });
  assert.match(back, /gets back the data.*code is different.*3 people you deleted on request may be in that data, and would come back/);
  assert.match(kept({ choice: "clean", exists: true }), /is deleted\. This can't be undone/);
  assert.doesNotMatch(kept({ choice: "clean", exists: false }), /is deleted/);
  assert.match(kept({ choice: null, exists: true }), /doesn't say whether to use or delete it/);
});

test("sends, pages, team emails and removals say what bears on the answer", () => {
  const email = { kind: "email_item", item: { name: "Spring" }, purpose: "marketing", on: null, recipients: 4, leftOut: 1, missing: 2, sender: { name: "Studio", address: "hi@example.com", replyTo: "else@example.com" }, trackOpens: true, trackClicks: true };
  assert.match(said(email), /From Studio <hi@example\.com>.*the plugin may send it to each person once.*1 person has no email address.*2 people in the audience no longer exist.*Replies go to else@example\.com.*records opens and clicks.*You see examples, not every one/);
  assert.match(said({ ...email, purpose: "transactional" }), /must not promote anything/);
  assert.match(said({ ...email, on: { event: "crm.contact.created" }, flow: { maxEmails: 3, maxDays: 9 } }), /Up to 3 emails to each person, over up to 9 days/);
  const page = said({ kind: "page_publish", path: "/x", title: "X", replaces: { plugin: "other" }, form: { consentText: "Send me news.", tags: ["vip"], keep: [{ field: "crafty.level" }] } });
  assert.match(page, /from the plugin other.*If it has a form.*the tag vip, crafty\.level.*records this consent: Send me news\./);
  assert.match(said({ kind: "page_publish", path: "/x", title: "X", replaces: null, form: { consentText: null, tags: [], keep: [] } }), /records no consent/);
  assert.match(said({ kind: "internal_item", item: {}, on: null, sender: null, perDay: 100 }), /At most 100 times a day, to everyone listed/);
  assert.match(said({ kind: "plugin_uninstall", fromVersion: "1", deleteData: true, keepDays: 30, usedBy: [{ plugin: "p", displayName: "Flows" }], pendingTickets: 4, runningWorkflows: 7, credentials: ["key"], livePages: ["/a"], activeSendApprovals: 1 }), /deleted at once.*Flows uses it.*1 live page.*4 approvals.*7 follow-ups.*key.*1 approved send ends/);
});

test("a request says events, websites and a way back in plain words, and leaves none out", () => {
  const events = said({ kind: "plugin_install", next: files({ scopes: ["events.subscribe", "crm.contacts.read"], events: { subscribes: ["crm.contact.deleted", "email.opened", "crafty-two.made"] } }) });
  assert.match(events, /Be told when: a contact is deleted, an email is opened, crafty-two reports "made"/);
  assert.doesNotMatch(events, /React to events|crm\.contact/);
  const hosts = ["a.example.com", "b.example.com", "c.example.com", "d.example.com", "other.example.org"];
  assert.match(said({ kind: "plugin_install", next: files({ scopes: ["http.read"], http: { allowedHosts: hosts } }) }), /Reach 4 addresses of example\.com, other\.example\.org/);
  const back = (newerMigrations: string[]) => update(files(), files(), { rollback: { restoredVersion: "1.0.0", fromVersion: "1.1.0", newerMigrations } });
  assert.match(back(["0002.sql"]), /changed for the newer version, so it may fail/);
  assert.match(back([]), /Its data stays as it is now/);
  assert.match(update(files({ theme: { colors: { light: { accent: "#111111" } } } }), files()), /goes back to the app's own/);
});

test("a screen of the app's own words shows no heading of a layout, even one an older release allowed", () => {
  const page = screen("approval", {}, { ask: h("p", {}, "ASK"), risks: null, content: h("p", {}, "CONTENT"), decision: h("p", {}, "DECISION"), details: h("p", {}, "DETAILS") });
  const out = textContent(arrange(page, { screens: { approval: { blocks: [{ card: "Fine", blocks: ["content", "decision"] }, { fold: "Safe", blocks: ["details"] }] } } as unknown as ScreensDecl }));
  assert.doesNotMatch(out, /Fine|Safe/);
});
