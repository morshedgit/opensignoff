// The test copy: a throwaway copy of the app for building or reviewing a
// plugin (docs/playbooks/build-a-plugin.md). Everything in it is made up.
//
//   node scripts/sandbox.ts <plugin folder> [--port 4100] [--shots <folder>]
//   node scripts/sandbox.ts --all [--shots <folder>]     every catalog plugin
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
import { createServer } from "node:http";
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
const opt = (n: string) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);
const all = args.includes("--all");
const catalog = join(import.meta.dirname, "..", "catalog");
const folder = all ? join(catalog, "campaigns") : resolve(args[0]?.startsWith("--") ? "." : (args[0] ?? "."));
const port = Number(opt("--port") ?? 4100);
const shots = opt("--shots") ? resolve(opt("--shots")!) : null;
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
    if (typeof v === "string" && /^@[a-z-]+\.[a-zA-Z]+$/.test(v)) return first(v.slice(1));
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
    if (all) for (const d of readdirSync(catalog).sort()) if (!(await asClient.listPlugins()).some((p) => p.name === d) && d !== "dark-look") await add(join(catalog, d));
  }
  installed = b;
  const screens: string[] = all ? ["#/", "#/activity", "#/approvals", "#/contacts", "#/contacts/suppressed", "#/media", "#/plugins", "#/settings/appearance", "#/settings/signin"] : [];
  for (const p of all ? (await asClient.listPlugins()).map((x) => x.name) : [m.name as string]) screens.push(...(await screensOf(p)));
  state = { ok: true, build, errors: [], screens, pictures: [] };
  say(`build ${build} installed`);
  await pictures();
}

// ---- pictures, when asked for and a browser is here
let browser: any = null;
async function pictures() {
  if (!shots) return;
  if (!browser) {
    const { chromium } = await import(process.env.PLAYWRIGHT ?? "playwright");
    browser = await chromium.launch();
  }
  rmSync(shots, { recursive: true, force: true });
  mkdirSync(shots, { recursive: true });
  const problems: { screen: string; look: string; wrong: string[] }[] = [];
  const looks = [["computer", 1280, "light"], ["phone", 390, "light"], ["dark", 1280, "dark"]] as const;
  const jobs = state.screens.flatMap((s, i) => looks.map(([look, width, scheme]) => async () => {
    const page = await browser.newPage({ viewport: { width, height: 800 }, colorScheme: scheme });
    const wrong: string[] = [];
    page.on("pageerror", (e: Error) => wrong.push(e.message));
    await page.goto(`http://localhost:${port}/${s}`);
    await page.waitForLoadState("networkidle");
    // Too wide for the window: the page itself scrolls sideways.
    const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    if (over > 1) wrong.push(`${over}px wider than the window`);
    const file = join(shots, `${String(i + 1).padStart(2, "0")}-${s.replace(/^#\//, "").replace(/[^a-z0-9.]+/gi, "-").replace(/-[0-9a-f-]{30,}$/, "-one") || "home"}-${look}.png`);
    await page.screenshot({ path: file, fullPage: true });
    await page.close();
    if (wrong.length) problems.push({ screen: s, look, wrong });
    return file;
  }));
  const files: string[] = [];
  await Promise.all(Array.from({ length: 6 }, async () => { for (let j = jobs.shift(); j; j = jobs.shift()) files.push(await j()); }));
  state.pictures = files.sort();
  for (const p of problems) say(`look at ${p.screen} (${p.look}): ${p.wrong.join("; ")}`);
  say(`${state.pictures.length} pictures in ${shots}`);
}

// ---- the proxy: signs every request in. ?as=marketer or ?as=staff changes who.
let who = "owner";
createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://localhost:${port}`);
  if (url.pathname === "/sandbox") return void res.end(JSON.stringify({ ...state, as: who }, null, 1));
  if (url.pathname.startsWith("/test")) return void res.writeHead(404).end();
  const as = url.searchParams.get("as");
  if (as && people[as]) who = as;
  const body: Buffer[] = [];
  for await (const c of req) body.push(c as Buffer);
  const h = new Headers();
  for (const [n, v] of Object.entries(req.headers)) if (typeof v === "string" && !["host", "connection", "cookie", "origin", "content-length", "accept-encoding", "referer"].includes(n)) h.set(n, v);
  h.set("cookie", people[who].cookie);
  if (req.method !== "GET") h.set("origin", k.url.origin);
  const r = await fetch(new URL(url.pathname + url.search, k.url), { method: req.method, headers: h, body: body.length ? new Uint8Array(Buffer.concat(body)) : undefined, redirect: "manual" });
  const out: Record<string, string> = {};
  r.headers.forEach((v, n) => { if (!["content-encoding", "content-length", "transfer-encoding", "set-cookie", "strict-transport-security"].includes(n)) out[n] = v; });
  res.writeHead(r.status, out);
  res.end(Buffer.from(await r.arrayBuffer()));
}).listen(port, "127.0.0.1");

await load().catch((e) => { state = { ...state, ok: false, errors: [String(e)] }; say(`failed: ${e}`); });
say(`open http://localhost:${port}  (state: http://localhost:${port}/sandbox)`);

// Looks for changes itself: editors often replace a file, which a file
// watcher then loses.
const stamp = () => JSON.stringify([...readdirSync(folder, { recursive: true, withFileTypes: true })].filter((e) => e.isFile() && !e.name.startsWith(".")).map((e) => { const s = statSync(join(e.parentPath, e.name), { throwIfNoEntry: false }); return [e.parentPath, e.name, s?.mtimeMs, s?.size]; }));
let last = stamp();
for (;;) {
  await new Promise((r) => setTimeout(r, 300));
  const next = stamp();
  if (next === last) continue;
  last = next;
  const s = Date.now();
  await load().catch((e) => { state = { ...state, ok: false, errors: [String(e)] }; say(`failed: ${e}`); });
  say(`that change took ${((Date.now() - s) / 1000).toFixed(1)}s`);
}
