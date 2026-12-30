// The test copy: a throwaway copy of the app for building or reviewing a
// plugin (docs/playbooks/build-a-plugin.md). Everything in it is made up.
//
//   node scripts/sandbox.ts <plugin folder> [--port 4100] [--shots <folder>]
//   node scripts/sandbox.ts --all [--shots <folder>]     every catalog plugin
//
// For a theme, a layout or a design kit it is the whole app that changes, so
// the catalog is installed too and the pictures are the app's own screens,
// one contact, an email waiting for approval, the sign-in page and a few plugins'.
//
// --shots takes a picture of each of the plugin's screens at a computer's and
// a phone's width, and one in dark, after every save. It needs Playwright
// (PLAYWRIGHT names its module when it is not installed here).
//
// The real core runs in memory on this machine. In front of it sits a small
// proxy that signs every request in as a made-up person, so there is no
// sign-in to get through. The fake sign-in is only in this file: the core has
// no switch for it, so a deployed app can't have it by accident.
//
// Saving a file installs the plugin again and takes new pictures.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { validateBundle, type Bundle } from "../contract/v0/validate.ts";
import { httpClient } from "../src/shell/client.ts";
import { payloadDigest } from "../src/shell/digest.ts";
import { storeHref } from "../src/shell/store-view.ts";
import { startKernel } from "./harness.ts";
import { api, setBusiness, type Session } from "./kit.ts";
import { readPluginBundle } from "./plugin-bundle.ts";

const args = process.argv.slice(2);
const fail = (s: string): never => {
  console.error(s);
  process.exit(1);
};
const opt = (n: string) => {
  if (!args.includes(n)) return undefined;
  const v = args[args.indexOf(n) + 1];
  return v === undefined || v.startsWith("--") ? fail(`${n} needs a value.`) : v;
};
const all = args.includes("--all");
const catalog = join(import.meta.dirname, "..", "catalog");
const folder = all ? join(catalog, "campaigns") : resolve(args[0]?.startsWith("--") ? "." : (args[0] ?? "."));
const port = Number(opt("--port") ?? 4100);
if (!Number.isInteger(port) || port < 1 || port > 65535) fail("--port is a number from 1 to 65535.");
const here = `http://127.0.0.1:${port}`;
const shots = opt("--shots") ? resolve(opt("--shots")!) : null;
if (!existsSync(join(folder, "manifest.json"))) fail(`${folder} is not a plugin's folder: it has no manifest.json.`);
const t0 = Date.now();
const say = (s: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${s}`);
const read = (dir: string): Bundle => {
  const b = readPluginBundle(pathToFileURL(`${dir}/`));
  delete b["README.md"];
  return b;
};
const manifest = (b: Bundle) => JSON.parse(b["manifest.json"]);

// ---- the core, with three made-up people
const k = await startKernel({ fakeCore: false });
let browser: any = null;
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  await Promise.allSettled([browser?.close(), k.stop()]);
  process.exit(0);
}
process.on("SIGINT", close);
process.on("SIGTERM", close);
const A = api(k);
const people: Record<string, Session> = {};
people.owner = await A.setup("owner@example.test");
people.marketer = await A.addUser(people.owner, "marketer", "marketer@example.test");
people.staff = await A.addUser(people.owner, "staff", "staff@example.test");
await setBusiness(A, people.owner);
const NAMES = ["Ann Lee", "Ben Okafor", "Carla Mendes", "Dev Patel", "Ella Novak", "Finn Larsen", "Grace Kim", "Hugo Martin"];

async function approve(id: string) {
  const one = await A.get(`/approvals/${id}`, people.owner);
  const r = await A.post(`/approvals/${id}/decision`, { decision: "approve", shownDigest: await payloadDigest(one.body.approval.payload) }, people.owner);
  if (r.status !== 200 || r.body.approval?.state !== "approved") throw new Error(JSON.stringify(r.body));
}

// ---- the plugin, and the catalog plugins it can't work without
let installed: Bundle | null = null;
let build = 0;
const name = manifest(read(folder)).name as string;
const asClient = httpClient(new URL("/api", k.url).href, (input, init) => {
  const h = new Headers(init?.headers);
  h.set("cookie", people.owner.cookie);
  if ((init?.method ?? "GET") !== "GET") h.set("origin", k.url.origin);
  return fetch(input, { ...init, headers: h });
});

// Saved as an AI app saves them, tags included.
{
  const me = await A.get("/me", people.owner);
  const tok = await A.post("/mcp/tokens", { userId: me.body.user.id, label: "test copy" }, people.owner);
  const mcp = new Client({ name: "opensignoff-test-copy", version: "1.0.0" });
  await mcp.connect(new StreamableHTTPClientTransport(new URL("/mcp", k.url), { requestInit: { headers: { authorization: `Bearer ${tok.body.token}` } } }));
  for (const [i, n] of NAMES.entries()) {
    const r = await mcp.callTool({ name: "save_contact", arguments: { name: n, email: `${n.split(" ")[0].toLowerCase()}@example.com`, tags: [["newsletter"], ["newsletter", "vip"], ["booked"], []][i % 4], ...(i % 4 === 3 ? {} : { consent: { email: "agreed" } }) } });
    if (r.isError) throw new Error(JSON.stringify(r.content));
  }
  await mcp.close();
}
say(`core running, signed in, ${NAMES.length} made-up contacts`);

// A plugin that changes the app itself: shown on the whole app.
const looks = ((m) => Boolean(m.theme || m.layout || m.kit))(manifest(read(folder)));
const whole = all || looks;

async function put(b: Bundle, upgrade: boolean) {
  const r = await k.post(upgrade ? `/test/plugins/${manifest(b).name}/upgrade` : "/test/plugins/install", { bundle: b });
  if (r.status !== 202) throw new Error(JSON.stringify(r.body));
  await approve(r.body.ticket.approvalId);
}
async function add(dir: string) {
  await put(read(dir), false);
  await examples(dir);
}
async function needs(b: Bundle, seen = new Set<string>([name])) {
  for (const u of manifest(b).uses ?? []) {
    const dir = join(catalog, u.plugin);
    if (!u.required || seen.has(u.plugin) || !existsSync(dir)) continue;
    seen.add(u.plugin);
    const dep = read(dir);
    await needs(dep, seen);
    await add(dir);
    say(`installed ${u.plugin}, which it needs`);
  }
}

// Example items: tests/examples.json, { "<plugin>.<kind>": [{ name, ...fields }] }.
// tests/ is never part of a plugin, so they can't ship with it.
async function examples(dir: string) {
  const f = join(dir, "tests", "examples.json");
  if (!existsSync(f)) return;
  // "@<plugin>.<kind>" stands for the id of the first example of that kind.
  const first = async (kind: string) => (await asClient.listThings(kind as never) as unknown as { things: { id: string; createdAt?: string }[] }).things.at(-1)?.id ?? "";
  const link = async (v: unknown): Promise<unknown> => {
    if (typeof v === "string" && /^@[a-z0-9-]+\.[a-zA-Z0-9]+$/.test(v)) return first(v.slice(1));
    if (Array.isArray(v)) return Promise.all(v.map(link));
    if (v && typeof v === "object") return Object.fromEntries(await Promise.all(Object.entries(v).map(async ([k, x]) => [k, await link(x)] as const)));
    return v;
  };
  for (const [kind, items] of Object.entries(JSON.parse(readFileSync(f, "utf8")) as Record<string, Record<string, unknown>[]>)) {
    for (const { name: title, ...data } of items) await asClient.saveThing(kind, { name: String(title), data: (await link(data)) as typeof data });
  }
}

let state: { ok: boolean; build: number; errors: unknown[]; screens: string[]; pictures: string[] } = { ok: false, build: 0, errors: [], screens: [], pictures: [] };

// Every screen a plugin adds: each kind's list, an item, a new one, its pages
// in the menu, and its own page.
async function screensOf(plugin: string): Promise<string[]> {
  const b = plugin === name ? read(folder) : read(join(catalog, plugin));
  const m = manifest(b);
  const out: string[] = [];
  for (const kd of (m.store?.kinds ?? []) as { name: string }[]) {
    const full = `${plugin}.${kd.name}`;
    out.push(storeHref(full));
    const one = ((await asClient.listThings(full as never)) as unknown as { things: { id: string }[] }).things.at(-1);
    if (one) out.push(storeHref(full, one.id as never));
    if (!all) out.push(storeHref(full, "new" as never));
  }
  for (const p of (JSON.parse(b["ui.json"]).pages ?? []) as { id: string; menu?: unknown }[]) if (p.menu) out.push(`#/page/${plugin}/${p.id}`);
  for (const x of (m.experiences ?? []) as { id: string; mount: string }[]) if (x.mount === "page") out.push(`#/page/${plugin}/${x.id}`);
  out.push(`#/plugins/${plugin}`);
  return out;
}

// One contact, and one email that waits for approval.
async function examplesOf(): Promise<string[]> {
  const out: string[] = [];
  const got = await A.get("/contacts?limit=1", people.owner);
  const id = got.body.contacts?.[0]?.id;
  if (id) out.push(`#/contacts/${id}`);
  if (!asked) {
    const c = ((await asClient.listThings("campaigns.campaign" as never)) as unknown as { things: { id: string }[] }).things.at(-1);
    if (c) {
      await A.post("/plugins/campaigns/actions/prepareCampaign", { input: { id: c.id } }, people.owner);
      const r = await A.post("/plugins/campaigns/actions/askCampaign", { input: { id: c.id } }, people.owner);
      asked = r.body.result?.approvalId ?? null;
    }
  }
  if (asked) out.push(`#/approvals/t/${asked}`);
  return out;
}
let asked: string | null = null;

async function load() {
  const b = read(folder);
  const report = validateBundle(b);
  if (!report.ok) {
    state = { ...state, ok: false, errors: report.errors };
    say(`not installed, ${report.errors.length} problem(s): ${report.errors.slice(0, 3).map((e: { message: string }) => e.message).join(" | ")}`);
    return;
  }
  // Each save is a newer version of the same plugin; the files keep theirs.
  const m = manifest(b);
  m.version = `${m.version.split(".")[0]}.${m.version.split(".")[1]}.${1000 + ++build}`;
  b["manifest.json"] = JSON.stringify(m);
  if (!installed) {
    // What plugins draw is styled by the design kit, so it is always here.
    if (m.name !== "design-kit" && existsSync(join(catalog, "design-kit"))) await put(read(join(catalog, "design-kit")), false);
    await needs(b, new Set([name, "design-kit"]));
  }
  await put(b, installed !== null);
  if (!installed) {
    await examples(folder);
    if (looks) {
      // Campaigns first, with what it needs; most others need the same.
      await needs(read(join(catalog, "campaigns")), new Set([name, "campaigns", "design-kit"]));
      await add(join(catalog, "campaigns"));
    }
    if (whole) for (const d of readdirSync(catalog).sort()) if (existsSync(join(catalog, d, "manifest.json")) && !(await asClient.listPlugins()).some((p) => p.name === d) && d !== "dark-look") await add(join(catalog, d));
  }
  installed = b;
  const screens: string[] = whole ? ["#/", "#/activity", "#/approvals", "#/contacts", "#/contacts/suppressed", "#/media", "#/plugins", "#/settings/appearance", "#/settings/appearance/components", "#/settings/business", "#/settings/signin", "#/team", "#/sign-in", ...(await examplesOf())] : [];
  for (const p of all ? (await asClient.listPlugins()).map((x) => x.name) : looks ? ["campaigns", "automations", "templates", m.name as string] : [m.name as string]) screens.push(...(await screensOf(p)));
  state = { ok: true, build, errors: [], screens, pictures: [] };
  say(`build ${build} installed`);
  // The plugin is installed whatever becomes of its pictures.
  await pictures().catch((e) => closing || say(`no pictures: ${e}`));
}

// ---- pictures, when asked for and a browser is here
const PICTURE = /^\d{2,}-.+-(computer|phone|dark)\.png$/;
async function pictures() {
  if (!shots) return;
  if (!browser) {
    const { chromium } = await import(process.env.PLAYWRIGHT ?? "playwright");
    browser = await chromium.launch();
  }
  mkdirSync(shots, { recursive: true });
  // Only pictures an earlier run took: the folder may hold other things.
  for (const f of readdirSync(shots)) if (PICTURE.test(f)) rmSync(join(shots, f));
  const problems: { screen: string; look: string; wrong: string[] }[] = [];
  const looks = [["computer", 1280, "light"], ["phone", 390, "light"], ["dark", 1280, "dark"]] as const;
  const jobs = state.screens.flatMap((s, i) => looks.map(([look, width, scheme]) => async () => {
    const page = await browser.newPage({ viewport: { width, height: 800 }, colorScheme: scheme });
    const wrong: string[] = [];
    let file = "";
    try {
      // The sign-in page is for someone who is not signed in.
      if (s === "#/sign-in") await page.setExtraHTTPHeaders({ "x-test-copy-as": "nobody" });
      page.on("pageerror", (e: Error) => wrong.push(e.message));
      await page.goto(`${here}/${s}`);
      await page.waitForLoadState("networkidle");
      if (s.startsWith("#/approvals/t/")) {
        await page.click(".approval-line:not([open]) > summary").catch(() => undefined);
        await page.mouse.move(0, 0);
        // The email's frame starts loading once the line is open.
        await page.waitForTimeout(800);
      }
      // Too wide for the window: the page itself scrolls sideways.
      const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      if (over > 1) wrong.push(`${over}px wider than the window`);
      file = join(shots, `${String(i + 1).padStart(2, "0")}-${s.replace(/^#\//, "").replace(/[^a-z0-9.]+/gi, "-").replace(/-[0-9a-f-]{30,}$/, "-one") || "home"}-${look}.png`);
      // The page scrolls inside its column: make the window as tall as that.
      const more = await page.evaluate(() => Math.max(0, ...[...document.querySelectorAll("body *")].filter((e) => e.clientHeight > 300 && e.querySelector("h1") && /auto|scroll/.test(getComputedStyle(e).overflowY)).map((e) => e.scrollHeight - e.clientHeight)));
      if (more > 0) await page.setViewportSize({ width, height: 800 + Math.min(more, 6000) });
      await page.screenshot({ path: file, fullPage: true });
    } finally {
      await page.close().catch(() => undefined);
    }
    if (wrong.length) problems.push({ screen: s, look, wrong });
    return file;
  }));
  const files: string[] = [];
  await Promise.all(Array.from({ length: 6 }, async () => { for (let j = jobs.shift(); j; j = jobs.shift()) files.push(await j()); }));
  state.pictures = files.sort();
  for (const p of problems) say(`look at ${p.screen} (${p.look}): ${p.wrong.join("; ")}`);
  say(`${state.pictures.length} pictures in ${shots}`);
}

// ---- the proxy: signs every request in. ?as=marketer or ?as=staff changes who;
// ?as=nobody signs out.
let who = "owner";
createServer((req, res) => {
  // An aborted request, or a core that is stopping, ends only that request.
  answer(req, res).catch((e) => {
    if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
    res.end(`The test copy could not answer: ${e instanceof Error ? e.message : String(e)}`);
  });
})
  .on("error", (e) => {
    say(`cannot listen on port ${port}: ${e.message}`);
    void close();
  })
  .listen(port, "127.0.0.1");
async function answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", here);
  if (url.pathname === "/sandbox") return void res.end(JSON.stringify({ ...state, as: who }, null, 1));
  if (url.pathname.startsWith("/test")) return void res.writeHead(404).end();
  const as = url.searchParams.get("as");
  if (as && (as === "nobody" || Object.hasOwn(people, as))) who = as;
  const me = req.headers["x-test-copy-as"] === "nobody" ? "nobody" : who;
  const body: Buffer[] = [];
  for await (const c of req) body.push(c as Buffer);
  const h = new Headers();
  for (const [n, v] of Object.entries(req.headers)) if (typeof v === "string" && !["host", "connection", "cookie", "origin", "content-length", "accept-encoding", "referer"].includes(n)) h.set(n, v);
  const cookies = [...(me !== "nobody" ? [people[me].cookie] : []), ...(/(?:^|;\s*)os_plain=1/.test(String(req.headers.cookie)) ? ["os_plain=1"] : [])];
  if (cookies.length) h.set("cookie", cookies.join("; "));
  if (req.method !== "GET") h.set("origin", k.url.origin);
  const r = await fetch(new URL(url.pathname + url.search, k.url), { method: req.method, headers: h, body: body.length ? new Uint8Array(Buffer.concat(body)) : undefined, redirect: "manual" });
  // Another way to sign in, so its button is in the picture. It leads nowhere.
  if (me === "nobody" && url.pathname === "/api/signin/providers" && r.ok) {
    res.writeHead(200, { "content-type": "application/json" });
    return void res.end(JSON.stringify({ ...(await r.json()), providers: [{ id: "example", label: "GitHub" }] }));
  }
  const out: Record<string, string> = {};
  r.headers.forEach((v, n) => { if (!["content-encoding", "content-length", "transfer-encoding", "set-cookie", "strict-transport-security"].includes(n)) out[n] = v; });
  res.writeHead(r.status, out);
  res.end(Buffer.from(await r.arrayBuffer()));
}

await load().catch((e) => { state = { ...state, ok: false, errors: [String(e)] }; say(`failed: ${e}`); });
say(`open ${here}  (state: ${here}/sandbox)`);

// Looks for changes itself: editors often replace a file, which a file
// watcher then loses.
const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.name.startsWith(".") || e.name === "node_modules" || join(dir, e.name) === shots ? [] : e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));
const stamp = () => JSON.stringify(files(folder).map((f) => { const s = statSync(f, { throwIfNoEntry: false }); return [f, s?.mtimeMs, s?.size]; }));
let last = stamp();
while (!closing) {
  await new Promise((r) => setTimeout(r, 300));
  const next = stamp();
  if (next === last) continue;
  last = next;
  const s = Date.now();
  await load().catch((e) => { state = { ...state, ok: false, errors: [String(e)] }; say(`failed: ${e}`); });
  say(`that change took ${((Date.now() - s) / 1000).toFixed(1)}s`);
}
