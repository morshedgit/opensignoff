// A design: the kit, its parts and a layout of the app's screens. The app
// draws what they say; it refuses only what loads from elsewhere or what it
// can't draw. How a design should be is docs/playbooks/change-the-design.md.
import assert from "node:assert/strict";
import { test } from "node:test";
import { KIT_BYTES, kitCssProblems } from "../worker/kernel/card-sanitizer.ts";
import { readdirSync, readFileSync } from "node:fs";
import { readCatalog } from "./catalog.ts";
import { appStylesheet, kitErrors, readParts } from "../worker/kernel/appearance.ts";
import { reviewSchema } from "../worker/kernel/plugin-review.ts";
import { partClass } from "../src/shell/parts.ts";
import { appParts } from "./app-parts.ts";
import { validateBundle } from "../contract/v0/validate.ts";
import { fillItems, SCREENS, screenProblems, type ScreensDecl } from "../contract/v0/screens.ts";
import { arrange, lines, screen } from "../src/shell/arrange.ts";
import { findAll, h, hOn, textContent } from "../src/shell/vdom.ts";
import { askOf } from "../src/shell/ask.ts";
import type { ShellApproval } from "../src/shell/client.ts";
import { OWN_TINTS } from "../contract/v0/theme.ts";

test("the catalog's kit is allowed as it is", () => {
  const css = readCatalog().find((c) => c.name === "design-kit")!.bundle["kit.css"];
  assert.deepEqual(kitCssProblems(css), []);
  assert.deepEqual(kitCssProblems(css.replace(/\n/g, "\r\n")), [], "with another system's line ends");
});

test("a kit is free to style anything", () => {
  for (const css of ["p,a{display:none}", "*{color:red}", "body .kit-a[title]{position:fixed}", ':root{--os-text:red}', '.kit-note::before{content:"New"}', "@keyframes x{from{opacity:0}to{opacity:1}} .kit-a{animation:x 1s}", ".approval-line{color:#fff !important}", ".kit-a{background:url(/api/files/11111111-1111-4111-8111-111111111111)}"]) assert.deepEqual(kitCssProblems(css), [], css);
});

test("negative: a kit that loads from elsewhere, ends its element or is broken is refused", () => {
  for (const css of ["@import url(https://example.com/x.css);", '@import "https://example.com/x.css";', ".kit-a{background:url(https://example.com/x.png)}", '.kit-a{background:url("//example.com/x.png")}', '.kit-a{background:image-set("https://example.com/x.png" 1x)}', '.kit-a{background:-webkit-image-set("https://example.com/x.png" 1x)}', "@font-face{font-family:x;src:url(https://example.com/x.woff2)}", ".kit-a{background:u\\72l(https://example.com/x.png)}", ".a{color:red}</style><script>", ".a{color:red}} .b{color:red}", ...["\r", "\f"].map((c) => `.kit-a{--a:"x${c}}}body{background:url(https://example.com/x)}@layer z{a{--b:${c}"}`), ".a{color:red", `.a{color:red}${" ".repeat(KIT_BYTES)}`])
    assert.notEqual(kitCssProblems(css).length, 0, css.slice(0, 70));
});

const kit = readCatalog().find((c) => c.name === "design-kit")!.bundle;

test("the app's own parts are written from the catalog's kit", () => {
  assert.equal(readFileSync(new URL("../src/styles/parts.css", import.meta.url), "utf8"), appParts());
});

test("a kit reaches the app's stylesheet as it is written, in its own layer, after a theme's fonts", () => {
  assert.equal(appStylesheet(null, ".kit-box{padding:8px;display:none}"), "@layer base, parts, kit;\n@layer kit {\n.kit-box{padding:8px;display:none}\n}\n");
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

const why = (screens: unknown) => screenProblems(screens).map((p) => p.message);
const contact = (blocks: unknown[], more = {}) => ({ contact: { blocks, ...more } });

test("a layout may move, fold, group and leave out anything, on every screen", () => {
  assert.deepEqual(why(contact(["title", { columns: [["consent", { fold: "Remove", blocks: ["delete"] }], ["details", { piece: "fields", as: "kit-timeline" }]], wide: 0 }, "actions"], { width: "wide" })), []);
  assert.deepEqual(why(contact(["title"], { hide: ["consent", "delete"] })), []);
  assert.deepEqual(why({ approval: { blocks: ["decision", { fold: "More", blocks: ["risks"] }, { card: "Approvals", blocks: ["ask"] }] } }), []);
  for (const [id, s] of Object.entries(SCREENS)) assert.deepEqual(why({ [id]: { blocks: Object.keys(s.pieces) } }), [], id);
});

test("negative: a layout the app can't draw is refused", () => {
  for (const [screens, said] of [
    [contact(["title", "title"]), /placed twice/],
    [contact(["salary"]), /not a piece/],
    [contact([{ piece: "delete", as: "kit-timeline" }]), /not a list of lines/],
    [contact([{ html: "<b>x</b>" }]), /a block is/],
    [contact(["title"], { hide: ["title"] }), /both placed and hidden/],
    [{ payroll: { blocks: ["title"] } }, /not a screen/],
    [contact([Array.from({ length: 5000 }).reduce<unknown>((b) => ({ card: "", blocks: [b] }), "title")]), /at most 20 deep/],
  ] as const) assert.match(why(screens).join("; "), said);
});

test("the app draws an arrangement: messages always, a piece it forgets at the end, a list from a template", () => {
  let clicks = 0;
  const page = () =>
    screen("contact", { id: "contact" }, { title: h("h1", {}, "Ann"), _status: h("p", {}, "Could not save."), details: h("p", {}, "ann@example.com"), fields: h("div", {}, "From plugins ", lines("contact", "fields", [{ title: "Level", text: "Gold", href: "#/x", id: "row-1", tone: "good", picture: h("span", {}, "P"), actions: hOn("button", { type: "button" }, { click: () => void clicks++ }, "Go") }], h("p", {}, "own drawing"))), consent: h("p", {}, "Agreed"), delete: h("p", {}, "Delete"), actions: null });
  // Without a layout, exactly the app's own page.
  assert.equal(textContent(arrange(page(), null)), "AnnCould not save.ann@example.comFrom plugins own drawingAgreedDelete");
  const draw = (blocks: unknown[], more = {}, parts = {}) => arrange(page(), { screens: { contact: { blocks, ...more } } as ScreensDecl, parts });
  assert.equal(textContent(draw(["title", "delete"], { hide: ["fields", "consent", "details"] })), "AnnCould not save.Delete");
  const template = { "kit-t": [["ul", [], [["li", [["class", "each"]], ["{{title}}: {{text}}"]]]]] };
  const one = draw(["title", { piece: "fields", as: "kit-t" }, { piece: "consent", as: "kit-t" }], {}, template);
  const row = findAll(one, (e) => e.attrs.id === "row-1");
  assert.equal(row.length, 1, "only a list of lines");
  // The title opens it, its buttons stand at the end, the heading stays.
  assert.equal(textContent(row[0]), "Level: GoldGo");
  assert.match(textContent(one), /From plugins Level: Gold/);
  assert.deepEqual(findAll(row[0], (e) => e.tag === "a").map((a) => [a.attrs.href, textContent(a)]), [["#/x", "Level"]]);
  void findAll(row[0], (e) => e.tag === "button")[0].on.click!("" as never);
  assert.equal(clicks, 1);
  // A template may say where the link, the picture and the buttons go.
  const tile = { "kit-t": [["div", [["class", "each {{tone}}"], ["id", "x"]], [["a", [["class", "open"]], [["span", [["class", "picture"]], []], "{{title}}"]], ["p", [["class", "actions"]], []]]]] };
  const t = findAll(draw([{ piece: "fields", as: "kit-t" }], {}, tile), (e) => e.attrs.id === "row-1")[0];
  assert.equal(t.attrs.class, "each good");
  assert.deepEqual(findAll(t, (e) => e.tag === "a").map((a) => [a.attrs.href, textContent(a)]), [["#/x", "PLevel"]]);
  assert.equal(findAll(t, (e) => e.tag === "p" && textContent(e) === "Go").length, 1);
  // Whatever the template says, a line keeps its link and its buttons, once,
  // and neither stands in a link.
  type T = string | [string, [string, string][], T[]];
  const cls = (c: string): [string, string][] => [["class", c]];
  for (const nodes of [
    [["div", [], [["div", cls("actions"), []], ["a", [], ["More"]], ["div", cls("each"), ["{{title}}"]]]]],
    [["a", cls("each"), ["{{title}}", ["span", cls("actions"), []]]]],
    [["div", cls("each"), [["a", [], ["{{title}}", ["span", cls("actions"), []]]]]]],
    [["div", cls("each"), ["{{title}}", ["p", cls("actions"), []], ["p", cls("actions"), []]]]],
    [["table", [], [["tr", cls("each"), [["td", [], ["{{title}}"]]]]]]],
    [["div", cls("each"), ["{{title}}", ["br", cls("actions"), []]]]],
  ] as T[][]) {
    const out = draw([{ piece: "fields", as: "kit-t" }], {}, { "kit-t": nodes });
    const label = JSON.stringify(nodes);
    const links = findAll(out, (e) => e.tag === "a" && e.attrs.href === "#/x");
    assert.equal(findAll(out, (e) => e.tag === "button").length, 1, label);
    assert.equal(links.length, 1, label);
    assert.equal(findAll(links[0], (e) => e.tag === "button" || (e.tag === "a" && e !== links[0])).length, 0, label);
    for (const tr of findAll(out, (e) => e.tag === "tr")) assert.ok(tr.children.every((c) => c.kind === "el" && c.tag === "td"), label);
  }
  assert.ok(textContent(one).includes("Agreed"));
  assert.throws(() => screen("contact", {}, { salary: null }), /not a piece/);
});

test("a template shows words only: markup in them stays text, and a tone goes only into a class", () => {
  const nodes = fillItems([["ul", [], [["li", [["class", "each kit-status {{tone}}"], ["title", "{{tone}}"]], ["{{title}} {{tone}}"]]]]], [{ title: "<b>x</b>", tone: "bad" }]);
  assert.deepEqual(nodes, [["ul", [], [["li", [["class", "each kit-status bad"], ["title", ""]], ["<b>x</b> "]]]]]);
  const bad = (html: string) => kitErrors({ "kit.css": "", "parts.json": JSON.stringify([{ name: "kit-a", title: "A", for: "items", html }]) }).map((e) => e.message);
  assert.match(bad("<ul><li>{{title}}</li></ul>")[0], /class each/);
  assert.deepEqual(bad('<ul><li class="each">{{title}}</li></ul>'), []);
});

test("without a theme the tints are the app's own", () => {
  const css = readFileSync(new URL("../src/styles/shell.css", import.meta.url), "utf8");
  for (const mode of ["light", "dark"] as const) for (const v of Object.values(OWN_TINTS[mode])) assert.ok(css.includes(v), v);
});

test("a fold a layout made stays as the person left it, and opens while something in it waits for an answer", () => {
  const folds = new Map<string, boolean>();
  const page = (confirm: boolean) => screen("contact", {}, { title: h("h1", {}, "Ann"), delete: confirm ? h("div", { class: "confirm" }, "Sure?") : h("p", {}, "Delete") });
  const draw = (confirm: boolean) => findAll(arrange(page(confirm), { screens: { contact: { blocks: ["title", { fold: "Remove", blocks: ["delete"] }] } }, folds }), (e) => e.tag === "details")[0];
  assert.equal(draw(false).attrs.open, undefined);
  assert.equal(draw(true).attrs.open, "");
  draw(false).on.toggle!(true);
  assert.equal(draw(false).attrs.open, "");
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
  assert.match(update(files(screenDecl, { "experiences/panel.js": "1" }), files(screenDecl, { "experiences/panel.js": "2" })), /Run new code on its own screens inside the app: Scores/);
  const two = { experiences: [...screenDecl.experiences, { id: "more", title: "More", mount: "contact.panel" }] };
  assert.match(update(files(screenDecl, { "experiences/panel.js": "1" }), files(two, { "experiences/panel.js": "2", "experiences/more.js": "1" })), /New or changed screens of its own inside the app: More.*Run new code on its own screens inside the app: Scores/);
  const theme = (accent: string) => ({ theme: { colors: { light: { accent } }, fonts: { google: ["Inter"] } } });
  assert.match(update(files(), files(theme("#111111"))), /colours and fonts.*Load fonts from Google for everyone who opens the app: Inter/);
  assert.match(update(files(theme("#111111")), files(theme("#222222"))), /colours and fonts/);
  assert.match(update(files({ kit: "app" }, { "kit.css": ".kit-a{color:red}" }), files({ kit: "app" }, { "kit.css": ".kit-a{color:blue}" })), /every screen looks, approvals and sign-in included/);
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


test("a screen is drawn as its layout says; what it forgets stands at the end, what it hides is gone", () => {
  const page = () => screen("approval", {}, { ask: h("p", {}, "ASK "), risks: h("p", {}, "RISKS "), content: h("p", {}, "CONTENT "), decision: h("p", {}, "DECISION "), details: h("p", {}, "DETAILS") });
  const draw = (blocks: unknown[], more = {}) => textContent(arrange(page(), { screens: { approval: { blocks, ...more } } as unknown as ScreensDecl }));
  assert.equal(draw(["decision", { card: "Mine ", blocks: ["ask"] }]), "DECISION Mine ASK RISKS CONTENT DETAILS");
  assert.equal(draw(["ask"], { hide: ["risks", "details"] }), "ASK CONTENT DECISION ");
  assert.match(draw([{ html: "x" }, null, 4, "ask"]), /^ASK /, "an unknown block is left out");
});

test("the approval of a design says what it covers and what it leaves out", () => {
  const next = files({ kit: "app", layout: { screens: { approval: { blocks: ["ask"], hide: ["risks"] } } } }, { "kit.css": "" });
  const text = said({ kind: "plugin_install", next });
  assert.match(text, /every screen looks, approvals and sign-in included/);
  assert.match(said({ kind: "plugin_install", next: files({ layout: { screens: { approval: { blocks: [{ fold: "More", blocks: ["risks"] }] } } } }) }), /It folds away: What is new or risky on One approval/);
  assert.match(text, /Rearrange these screens: One approval\. It leaves out: What is new or risky on One approval/);
});

test("each list of a screen is marked by its view, so a component can draw it", () => {
  const dir = new URL("../src/shell/", import.meta.url);
  const src = readdirSync(dir).map((f) => readFileSync(new URL(f, dir), "utf8")).join("\n");
  for (const [id, s] of Object.entries(SCREENS))
    for (const [name, piece] of Object.entries(s.pieces)) assert.equal(src.includes(`lines("${id}", "${name}"`), piece.items === true, `${id}.${name}`);
});

test("a component may colour a line by its state, and a review may name any guideline", () => {
  const part = { name: "kit-a", title: "A", for: "items", html: '<ul><li class="each row {{tone}}">{{title}}</li></ul>' };
  const { parts, problems } = readParts(JSON.stringify([part]));
  assert.deepEqual(problems, []);
  assert.match(parts[0].html, /class="each row \{\{tone\}\}"/);
  assert.equal(readParts(JSON.stringify([{ ...part, html: '<ul><li class="each {{x}}">a</li></ul>' }])).parts.length, 0);
  // The guidelines are a document: a new one needs no change here.
  assert.doesNotMatch(JSON.stringify(reviewSchema), /"maximum"/);
});

test("the catalog's own kit says it changes what plugins draw; an edited one, every screen", () => {
  const next = files({ name: "design-kit", kit: "app" }, { "kit.css": ".kit-a{color:red}" });
  assert.match(said({ kind: "plugin_install", next, catalog: { name: "design-kit" } }), /what plugins draw/);
  assert.match(said({ kind: "plugin_install", next }), /every screen looks/);
});

test("a fold a layout makes is one approval's own", () => {
  const folds = new Map<string, boolean>();
  const look = { screens: { approval: { blocks: ["ask", { fold: "More", blocks: ["details"] }] } } as ScreensDecl, folds };
  const draw = (of: string) => findAll(arrange(screen("approval", {}, { ask: h("p", {}, "ASK"), details: h("p", {}, "D") }, { of }), look), (e) => e.tag === "details")[0];
  assert.notEqual(draw("a").attrs.id, draw("b").attrs.id);
  void draw("a").on.toggle!(true as never);
  assert.deepEqual([draw("a").attrs.open, draw("b").attrs.open], ["", undefined]);
});
