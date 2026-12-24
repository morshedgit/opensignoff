// The gate's receive verb (docs/public.md): a visitor's post on a published
// page. A form on the page posts to /_os/f<path of the page>. The kernel
// adds one hidden field to each such form when it serves the page, the
// render token (the time the page was served, signed), and nothing else.
//
// The endpoint, cheap checks first, D1 last:
//   1. Origin, content-type, content-length, the body with a hard 16 KiB cap;
//   2. the body parsed: at most 30 names, none repeated, each value at most
//      5,000 characters;
//   3. the render token (signed, 3 s to 24 h old) and the honeypot field
//      `_os_hp`; a filled honeypot or a too-fast post gets the normal
//      thank-you and nothing is recorded;
//   4. the Workers Rate Limiting bindings, a coarse front gate;
//   5. the page is live; the fixed-window counters (per client, per page,
//      and for the whole deploy per day), every key or none;
//   6. the contact is found or created from `email` and `phone` (one of
//      the two) and `name`, with the page's tags; the consent the page
//      declares is recorded when the box `consent` is ticked, never for a
//      contact who asked to stop; a timeline entry; then
//      `form.sent` goes to the page's plugin with every answer as untrusted
//      data, and `emailTyped`: whether the contact's email address is the
//      one typed in this post (issue #323). An email caused by the post goes
//      only to that address (typedAddress below).
// No plugin code runs on a public request.
import { formValues } from "../../contract/v0/event-data.ts";
import type { KeepRule, VisitContext } from "../../contract/v0/types.ts";
import { linkLike } from "../../contract/v0/flow.ts";
import { contactFieldProblem } from "../../contract/v0/validate.ts";
import { insertTickedBox } from "./consent.ts";
import { getOwnFields, setOwnFields } from "./contact-fields.ts";
import { keyFor } from "./key-ring.ts";
import { appendHistory, publicFormContact } from "./crm.ts";
import { recordContactEvent } from "./contact-events.ts";
import { emitEvent, releasingHeld, type Cause } from "./events.ts";
import { errorMessage, plugins, siteOrigins, testMode, type KernelEnv } from "./env.ts";
import { normalizeEmail, unb64 } from "./identity.ts";
import type { LivePage } from "./pages.ts";
import { database } from "./schema.ts";
import { notifyTeam } from "./team.ts";

export const FORM_PATH = "/_os/f";
export const BODY_MAX_BYTES = 16 * 1024;
export const MAX_NAMES = 30;
export const VALUE_MAX_CHARS = 5000;
export const MIN_AGE_MS = 3000;
export const MAX_AGE_MS = 24 * 3600_000;
export const FORM_SENT_EVENT = "form.sent";
// The token field and the honeypot, the same names on a page's form and on
// a call without a key to a plugin (inbound.ts).
export const TOKEN_FIELD = "_os_t";
export const HONEYPOT_FIELD = "_os_hp";
const KERNEL_NAMES = new Set([TOKEN_FIELD, HONEYPOT_FIELD, "_os_u", "_os_r", "_os_s"]);
// The query parameter the kernel adds to links to the business site in the
// marketing email it sends, naming the send (markHtml and markText below).
export const SEND_MARKER = "os_s";
const CONTEXT_MAX = 2000;
const cut = (v: string | null | undefined) => (v ? v.slice(0, CONTEXT_MAX) : null);
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

// ---------------------------------------------------------------------------
// Keys derived from VAULT_KEY (HKDF, one label each)
// ---------------------------------------------------------------------------

const TOKEN_LABEL = "opensignoff-form-token-v1";
const CLIENT_LABEL = "opensignoff-form-client-v1";
// Under this deploy's own key. A link that outlives a move (unsubscribe,
// click, open) is checked through underAnyKey (key-ring.ts), so it also
// passes under a key taken over from a backup (issue #392); a form token
// (24 hours) is checked under this deploy's key only, before any D1 read.
export function derivedKey(env: Pick<KernelEnv, "VAULT_KEY">, label: string): Promise<CryptoKey> {
  const secret = env.VAULT_KEY?.trim();
  if (!secret) return Promise.reject(new Error("the vault key (VAULT_KEY) is not configured; nothing can be signed"));
  return keyFor(secret, label);
}

export const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export function unb64url(s: string): Uint8Array | null {
  try {
    return unb64(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// The render token
// ---------------------------------------------------------------------------

// v1.<served at, ms>.<HMAC over the path and the time>.
const tokenMessage = (path: string, at: number) => new TextEncoder().encode(`v2\n${path}\n${at}`);

export async function signToken(env: Pick<KernelEnv, "VAULT_KEY">, path: string, at: number): Promise<string> {
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await derivedKey(env, TOKEN_LABEL), tokenMessage(path, at)));
  return `v1.${at}.${b64url(sig)}`;
}

export async function verifyToken(env: Pick<KernelEnv, "VAULT_KEY">, path: string, token: string | undefined): Promise<number | null> {
  const m = token === undefined ? null : /^v1\.(\d{13})\.([A-Za-z0-9_-]{43})$/.exec(token);
  if (!m) return null;
  const sig = unb64url(m[2]);
  if (!sig) return null;
  const at = Number(m[1]);
  return (await crypto.subtle.verify("HMAC", await derivedKey(env, TOKEN_LABEL), sig, tokenMessage(path, at))) ? at : null;
}

// Issue #368: the token for a call without a key to a plugin's inbound
// endpoint (inbound.ts). The same key and signing as the render token, over a
// scope no page path can equal (a page path starts with "/"): the plugin, the
// path after /_os/h/<plugin> and a random nonce, so every token is its own
// and can be spent once. <nonce>.v1.<issued at, ms>.<HMAC>.
const callScope = (plugin: string, path: string, nonce: string) => `h\n${plugin}\n${path}\n${nonce}`;

export async function signCallToken(env: Pick<KernelEnv, "VAULT_KEY">, plugin: string, path: string, at: number): Promise<string> {
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(16)));
  return `${nonce}.${await signToken(env, callScope(plugin, path, nonce), at)}`;
}

export async function verifyCallToken(env: Pick<KernelEnv, "VAULT_KEY">, plugin: string, path: string, token: string): Promise<{ nonce: string; at: number } | null> {
  const m = /^([A-Za-z0-9_-]{22})\.(v1\..+)$/.exec(token);
  if (!m) return null;
  const at = await verifyToken(env, callScope(plugin, path, m[1]), m[2]);
  return at === null ? null : { nonce: m[1], at };
}

// The served page: the approved document with the render token added as a
// hidden field right after the opening tag of each form that posts to this
// page's endpoint. Nothing else changes.
// The token and the visit (the page address as requested and the referrer)
// go into each form that posts to this page as hidden inputs, so the post
// carries them: a page sends no referrer of its own (pageHeaders).
export async function withTokens(env: Pick<KernelEnv, "VAULT_KEY" | "SITE_ORIGINS">, path: string, document: string, visit: { url: string; referrer: string | null } = { url: "", referrer: null }, now = Date.now()): Promise<string> {
  const action = `${FORM_PATH}${path}`;
  const re = /<form\b[^>]*>/gi;
  if (!document.includes(action)) return document;
  const token = await signToken(env, path, now);
  const hidden = `<input type="hidden" name="_os_t" value="${token}"><input type="hidden" name="_os_u" value="${attr(cut(visit.url) ?? "")}"><input type="hidden" name="_os_r" value="${attr(cut(visit.referrer) ?? "")}"><input type="hidden" name="_os_s" value="">`;
  // Issue #380: the main site's origins, so a framed form takes the send
  // marker (SEND_MARKER) only from a parent page on one of them.
  const sites = siteOrigins(env).join(" ");
  const withSites = (tag: string) => (sites ? tag.replace(/\s*\/?>$/, (end) => ` data-os-sites="${attr(sites)}"${end}`) : tag);
  return document.replace(re, (tag) => (tag.includes(`"${action}"`) || tag.includes(`'${action}'`) || tag.includes(`=${action}`) ? `${withSites(tag)}${hidden}` : tag));
}
const attr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// ---------------------------------------------------------------------------
// Who counts as one client
// ---------------------------------------------------------------------------

// The client IP from cf-connecting-ip, as a key: IPv4 in full, IPv6 by its
// /64 (one client usually holds a whole /64), IPv4-mapped IPv6 as IPv4. Null
// when the header is missing or not an IP address (the no-IP bucket).
export function clientAddress(raw: string | null): string | null {
  if (raw === null) return null;
  const s = raw.trim();
  const v4 = (x: string) => {
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(x);
    return m && m.slice(1).every((p) => Number(p) <= 255) ? m.slice(1).map(Number).join(".") : null;
  };
  const four = v4(s);
  if (four) return four;
  if (!s.includes(":") || !/^[0-9a-fA-F:.]+$/.test(s) || s.length > 45) return null;
  let host: string;
  try {
    host = new URL(`http://[${s}]/`).hostname.slice(1, -1);
  } catch {
    return null;
  }
  const groups = expandV6(host);
  if (!groups) return null;
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) return `${groups[6] >> 8}.${groups[6] & 255}.${groups[7] >> 8}.${groups[7] & 255}`;
  return `${groups.slice(0, 4).map((g) => g.toString(16)).join(":")}::/64`;
}

function expandV6(h: string): number[] | null {
  const [a, b] = h.split("::");
  const part = (x: string | undefined) => (x ? x.split(":").map((g) => parseInt(g, 16)) : []);
  const left = part(a);
  const right = b === undefined ? [] : part(b);
  const fill = 8 - left.length - right.length;
  if (b === undefined ? left.length !== 8 : fill < 0) return null;
  const out = [...left, ...new Array(b === undefined ? 0 : fill).fill(0), ...right];
  return out.length === 8 && out.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? out : null;
}

// The front gate's keys. Rate Limiting counters are shared by every Worker in
// the Cloudflare account that uses the same namespace_id, and each business
// runs its own opensignoff Worker, so every key is an HMAC under this deploy's
// VAULT_KEY-derived key: one business's flood on its `pages/contact` form
// never uses up another business's gate for a form of the same name.
export async function gateKeys(env: Pick<KernelEnv, "VAULT_KEY">, formId: string, address: string | null): Promise<{ client: string; form: string | null }> {
  const form = await clientHash(env, `form:${formId}`);
  return address === null ? { client: `n:${form}`, form: null } : { client: `c:${await clientHash(env, address)}`, form: `f:${form}` };
}

async function clientHash(env: Pick<KernelEnv, "VAULT_KEY">, address: string): Promise<string> {
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await derivedKey(env, CLIENT_LABEL), new TextEncoder().encode(address)));
  return hex(sig.buffer).slice(0, 32);
}

// ---------------------------------------------------------------------------
// Limits and the fixed-window counters
// ---------------------------------------------------------------------------

// Working assumptions for the owner to change (docs/public.md section 7),
// and the deploy-wide daily cap on accepted posts over every form (owner
// answer a24, issue #101). Day windows are UTC days (window starts are
// multiples of the window length from the epoch).
export const FORM_LIMITS = {
  clientForm: { lim: 5, windowSec: 600 },
  clientAll: { lim: 20, windowSec: 3600 },
  noIp: { lim: 30, windowSec: 3600 },
  formHour: { lim: 300, windowSec: 3600 },
  formDay: { lim: 2000, windowSec: 86400 },
  deployDay: { lim: 5000, windowSec: 86400 },
} as const;
export const DEPLOY_DAY_KEY = "dd:all";
const DEPLOY_NOTICE_KEY = "notice:deploy-day";
export type LimitName = keyof typeof FORM_LIMITS;

// Test-only (SPIKE_ROUTES "1"): TEST_FORM_LIMITS, a JSON map of limit name
// to a number, can only lower a limit.
export function formLimits(env: Pick<KernelEnv, "SPIKE_ROUTES" | "TEST_FORM_LIMITS">): Record<LimitName, { lim: number; windowSec: number }> {
  const out = { ...FORM_LIMITS } as Record<LimitName, { lim: number; windowSec: number }>;
  if (!testMode(env) || !env.TEST_FORM_LIMITS) return out;
  const o = JSON.parse(env.TEST_FORM_LIMITS) as Record<string, number>;
  for (const k of Object.keys(out) as LimitName[]) if (typeof o[k] === "number") out[k] = { ...out[k], lim: Math.min(out[k].lim, o[k]) };
  return out;
}

export type CounterKey = { key: string; windowStart: number; lim: number; endsAt: number };

const windowOf = (now: number, windowSec: number) => {
  const ms = windowSec * 1000;
  const start = Math.floor(now / ms) * ms;
  return { windowStart: start, endsAt: start + ms };
};

// The keys one post counts against. A post with a client IP: its client per
// form, its client over all forms, the form per hour and per day. A post
// without: the form's no-IP bucket, the form per hour and per day. Every
// post, last, also counts against the deploy-wide daily cap. Every post
// counts against all its keys or none (countPost), so the no-IP bucket caps
// what IP-less posts can take of the form's hourly cap.
export function counterKeys(limits: Record<LimitName, { lim: number; windowSec: number }>, form: string, clientHashHex: string | null, now: number): CounterKey[] {
  const k = (name: LimitName, key: string): CounterKey => ({ key, lim: limits[name].lim, ...windowOf(now, limits[name].windowSec) });
  const client = clientHashHex === null ? [k("noIp", `nf:${form}`)] : [k("clientForm", `cf:${clientHashHex}:${form}`), k("clientAll", `ca:${clientHashHex}`)];
  return [...client, k("formHour", `fh:${form}`), k("formDay", `fd:${form}`), k("deployDay", DEPLOY_DAY_KEY)];
}

// The two statements of the counter batch: every row exists, then one
// guarded UPDATE that moves every key or none. The guard reads every key and
// the update writes every key in the same statement, so two posts at once
// cannot both take the last slot.
export function counterStatements(db: D1Database, keys: CounterKey[]): D1PreparedStatement[] {
  const pairs = keys.map(() => "(?, ?)").join(", ");
  const pairArgs = keys.flatMap((k) => [k.key, k.windowStart]);
  const insert = db
    .prepare(`INSERT OR IGNORE INTO form_counters (key, window_start, lim, n, ends_at) VALUES ${keys.map(() => "(?, ?, ?, 0, ?)").join(", ")}`)
    .bind(...keys.flatMap((k) => [k.key, k.windowStart, k.lim, k.endsAt]));
  const update = db
    .prepare(`UPDATE form_counters SET n = n + 1 WHERE (key, window_start) IN (VALUES ${pairs}) AND NOT EXISTS (SELECT 1 FROM form_counters WHERE (key, window_start) IN (VALUES ${pairs}) AND n >= lim) RETURNING key`)
    .bind(...pairArgs, ...pairArgs);
  return [insert, update];
}

export type CounterRow = { key: string; window_start: number; lim: number; n: number; ends_at: number };

export async function counterRows(db: D1Database, keys: CounterKey[]): Promise<CounterRow[]> {
  const pairs = keys.map(() => "(?, ?)").join(", ");
  return (await db.prepare(`SELECT key, window_start, lim, n, ends_at FROM form_counters WHERE (key, window_start) IN (VALUES ${pairs})`).bind(...keys.flatMap((k) => [k.key, k.windowStart])).all<CounterRow>()).results;
}

// Counts one post against every key or none, for a test route and the
// unit tests; the endpoint runs the same statements inside its own batch.
export async function countPost(env: Pick<KernelEnv, "DB">, keys: CounterKey[]): Promise<boolean> {
  const db = await database(env);
  const res = await db.batch(counterStatements(db, keys));
  return (res[1].results as { key: string }[]).length === keys.length;
}

// The cron: windows that have ended are deleted.
export async function purgeFormCounters(env: Pick<KernelEnv, "DB">, now = Date.now()): Promise<number> {
  const db = await database(env);
  return (await db.prepare("DELETE FROM form_counters WHERE ends_at <= ?").bind(now).run()).meta.changes;
}

// ---------------------------------------------------------------------------
// Answers
// ---------------------------------------------------------------------------

const PLAIN = { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "no-store" };

export const REFUSALS = {
  "form.origin": { status: 403, text: "This form can only be sent from its own page.\n" },
  "form.content-type": { status: 415, text: "This form must be sent as an ordinary web form.\n" },
  "form.too-large": { status: 413, text: "The form is too large to send. Please shorten your answers and try again.\n" },
  "form.malformed": { status: 400, text: "The form could not be read. Please reload the page and try again.\n" },
  "form.token": { status: 400, text: "This form was not sent from its page. Please reload the page and try again.\n" },
  "form.expired": { status: 400, text: "This form has expired. Reload the page and try again.\n" },
  "form.rate": { status: 429, text: "Too many forms were sent. Please wait a little and try again.\n" },
  "form.unknown": { status: 404, text: "This form is no longer available.\n" },
  "form.invalid": { status: 400, text: "Some answers need another look:\n" },
} as const;
export type RefusalCode = keyof typeof REFUSALS;

function refuse(code: RefusalCode, extra = "", headers: Record<string, string> = {}): Response {
  const r = REFUSALS[code];
  return new Response(r.text + extra, { status: r.status, headers: { ...PLAIN, ...headers } });
}

export const THANKS_HTML = '<!DOCTYPE html>\n<html>\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>Thank you</title>\n</head>\n<body>\n<h1>Thank you</h1>\n<p>Your form was sent.</p>\n</body>\n</html>\n';
export const THANKS_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

const thanks = (path: string | null) => (path ? new Response(null, { status: 303, headers: { location: path, "cache-control": "no-store" } }) : new Response(THANKS_HTML, { headers: THANKS_HEADERS }));


// ---------------------------------------------------------------------------
// The endpoint
// ---------------------------------------------------------------------------

export interface FormEnv extends Pick<KernelEnv, "DB" | "VAULT_KEY" | "SPIKE_ROUTES" | "TEST_FORM_LIMITS"> {
  PUBLIC_ORIGIN?: string;
  FORM_CLIENT_GATE?: RateLimit;
  FORM_GATE?: RateLimit;
}

let warnedNoGate = false;

// The body, or null once it passes `max` bytes (the read stops there).
export async function readCapped(request: Request, max = BODY_MAX_BYTES): Promise<Uint8Array | null> {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) out.set(c, at), (at += c.byteLength);
  return out;
}

export async function handleFormPost(request: Request, env: FormEnv, path: string, origin: string, opts: { now?: () => number } = {}): Promise<Response> {
  const now = opts.now ?? Date.now;
  // 1. Origin, content-type, length, body with a hard cap. No I/O.
  const o = request.headers.get("origin");
  if (o !== null && o !== "null" && o !== origin) return refuse("form.origin");
  const type = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (type !== "application/x-www-form-urlencoded" && type !== "multipart/form-data" && type !== "application/json") return refuse("form.content-type");
  const wantsJson = type === "application/json" || (request.headers.get("accept") ?? "").toLowerCase().includes("application/json");
  const declared = request.headers.get("content-length");
  if (declared !== null && !(Number(declared) <= BODY_MAX_BYTES)) return refuse("form.too-large");
  const bytes = await readCapped(request);
  if (bytes === null) return refuse("form.too-large");

  // 2. Parse. No I/O.
  const values = new Map<string, string>();
  let params: Iterable<[string, unknown]>;
  try {
    if (type === "application/json") {
      const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return refuse("form.malformed");
      params = Object.entries(parsed as Record<string, unknown>);
    } else {
      params = type === "multipart/form-data" ? await new Response(bytes, { headers: { "content-type": request.headers.get("content-type")! } }).formData() : new URLSearchParams(new TextDecoder().decode(bytes));
    }
  } catch {
    return refuse("form.malformed");
  }
  for (const [k, v] of params) {
    if (typeof v !== "string" || values.has(k) || values.size >= MAX_NAMES || v.length > VALUE_MAX_CHARS || k.length > 64 || CONTROL.test(k)) return refuse("form.malformed");
    values.set(k, v);
  }

  // 3. Token and honeypot. No I/O (the key is cached per isolate).
  const at = await verifyToken(env, path, values.get("_os_t"));
  if (at === null) return refuse("form.token");
  const age = now() - at;
  if (age > MAX_AGE_MS || age < -60_000) return refuse("form.expired");
  const page = await livePage(env as KernelEnv, path);
  if (!page) return refuse("form.unknown");
  if ((values.get("_os_hp") ?? "") !== "" || age < MIN_AGE_MS) return thanks(page.form.thanksPath);

  // 4. The front gate: the Workers Rate Limiting bindings. No D1.
  const address = clientAddress(request.headers.get("cf-connecting-ip"));
  const client = address === null ? null : await clientHash(env, address);
  if (env.FORM_CLIENT_GATE && env.FORM_GATE) {
    const g = await gateKeys(env, path, address);
    if (!(await env.FORM_CLIENT_GATE.limit({ key: g.client })).success) return refuse("form.rate", "", { "retry-after": "60" });
    if (g.form !== null && !(await env.FORM_GATE.limit({ key: g.form })).success) return refuse("form.rate", "", { "retry-after": "60" });
  } else if (!warnedNoGate) {
    warnedNoGate = true;
    console.error("form endpoint: the rate limiting bindings FORM_CLIENT_GATE and FORM_GATE are missing; only the D1 counters limit posts");
  }

  // 5. The counters, every key or none.
  const db = await database(env);
  const t = now();
  const keys = counterKeys(formLimits(env), path, client, t);
  const [, updRes] = await db.batch(counterStatements(db, keys));
  if ((updRes.results as { key: string }[]).length !== keys.length) return overLimit(env, db, keys, path, t);

  // 6. The answers, the contact, the consent, the event.
  const answers: Record<string, string> = {};
  for (const [k, v] of values) if (!KERNEL_NAMES.has(k)) answers[k] = v;
  const problems: string[] = [];
  const email = (answers.email ?? "").trim();
  const phone = (answers.phone ?? "").trim();
  if (email === "" && phone === "") problems.push("Email: fill in a valid email address.");
  else if (email !== "" && !normalizeEmail(email)) problems.push("Email: fill in a valid email address.");
  const name = (answers.name ?? "").trim();
  if (name.length > 200 || /[\r\n\t]/.test(name)) problems.push("Name: one line of at most 200 characters.");
  // Issue #428 (F-03): the typed name goes into emails a business sends (a
  // thank-you to the typed address), so a name with a web address or a host
  // name in it is refused (contract/v0/flow.ts linkLike, the rule the
  // emails use).
  else if (linkLike(name)) problems.push("Name: write your name without a web address.");
  if (problems.length) return refuse("form.invalid", problems.map((p) => `- ${p}\n`).join(""));
  // Issue #323: the post is the root of its own writes. Its form.sent id is
  // minted now, and every event its contact write, timeline entry and keep
  // rules raise carries a cause rooted there, at depth 0 like any write
  // outside a chain (so the budgets are as before). An email those events
  // cause is checked against the post (sends.ts postRefuses).
  const postId = crypto.randomUUID();
  // Their deliveries are held until form.sent is written (below), so a
  // handler or a flow they start always finds the post.
  const postCause: Cause = { rootId: postId, depth: -1, chain: [], eventId: postId, lineage: [], hold: [] };
  // Every held delivery starts once this is done, also when it throws or
  // refuses (events.ts releasingHeld).
  return releasingHeld(env as KernelEnv, postCause, async () => {
    let who;
    try {
      who = await publicFormContact(env as KernelEnv, "core", { ...(email ? { email } : {}), ...(name ? { name } : {}), ...(phone ? { phone } : {}), tags: page.form.tags }, postCause);
    } catch (err) {
      return refuse("form.invalid", `- ${errorMessage(err)}\n`);
    }
    // The visit as it came: never read for meaning, only kept.
    const pageUrl = cut(values.get("_os_u"));
    let query: URLSearchParams | null = null;
    try {
      query = pageUrl ? new URL(pageUrl).searchParams : null;
    } catch {}
    const context: VisitContext = { url: pageUrl, referrer: cut(values.get("_os_r") || request.headers.get("referer")), path, at: new Date(t).toISOString(), emailSend: cut(sendMarker(values.get("_os_s")) ?? query?.get(SEND_MARKER)) };
    const consented = page.form.consentText !== null && answers.consent !== undefined && answers.consent !== "";
    // Issue #323: whether the contact's address is the one typed in this post.
    // A phone-only post, or one whose email is not the contact's (it matched
    // by phone), is not: nothing it causes emails the stored address.
    const stored = (await db.prepare("SELECT email FROM contacts WHERE id = ?").bind(who.contactId).first<{ email: string | null }>())?.email ?? null;
    const emailTyped = stored !== null && stored === normalizeEmail(email);
    await appendHistory(env as KernelEnv, "core", who.contactId, { kind: FORM_SENT_EVENT, summary: `Form sent from the page ${path}`, data: { path, answers, context, consent: consented, emailTyped, ...(who.differences.length ? { differences: who.differences.map((d) => d.note) } : {}) } }, postCause, { origin: "form" });
    if (consented) {
      // Express consent to marketing email, with the exact statement shown,
      // when the contact's email is the one typed. A ticked box never lifts a
      // stop: anyone can post a form with someone else's address, so a contact
      // who asked to stop stays stopped (the post is still on the timeline;
      // consent.ts insertTickedBox writes nothing then).
      if (emailTyped) {
        await insertTickedBox(db, who.contactId, "email", stored!, { via: "form", plugin: page.plugin, pagePath: path, pageVersionId: page.approvalId, text: page.form.consentText!, at: new Date(t).toISOString() });
      }
    }
    await keepValues(env as KernelEnv, page.plugin, page.form.keep ?? [], who.contactId, answers, query, postCause);
    // To every subscriber holding forms.read and crm.contacts.read, and to the
    // page's plugin with gate.publish alone (events.ts: caused_by names it).
    const sent = await emitEvent(env as KernelEnv, "core", FORM_SENT_EVENT, { contactId: who.contactId, path, answers, context, emailTyped, data: formValues(answers) }, page.plugin, null, undefined, undefined, postId);
    // The per-contact event record (issue #307): a flow's conditions read it.
    await recordContactEvent(env as KernelEnv, { contactId: who.contactId, type: FORM_SENT_EVENT, eventId: sent.eventId });
    if (wantsJson) {
      return new Response(JSON.stringify({ ok: true, thanksPath: page.form.thanksPath ?? null }), {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" },
      });
    }
    return thanks(page.form.thanksPath);
  });
}

// Issue #323: the address a form.sent event allows email to, or null. An
// email caused by a post (an item triggered by it, a flow it started) goes
// only to the address typed in it, and only while that is the contact's
// address: a phone-only post, or one that matched a contact with another
// address, sends no email. Anything else it triggers (tags, SMS) is not
// limited by this.
export function typedAddress(payload: Record<string, unknown>): string | null {
  if (payload.emailTyped !== true) return null;
  const answers = payload.answers as Record<string, unknown> | undefined;
  return normalizeEmail(answers?.email) ?? null;
}

// A post refused by the counters: say when to retry, tell the Owners once
// per form per day when the form itself hit its hourly or daily cap, and
// once per UTC day when the deploy-wide daily cap was reached (issue #101).
// Each notice is claimed with an INSERT OR IGNORE marker row keyed by the
// day, so posts refused at the same moment send it once.
async function overLimit(env: FormEnv, db: D1Database, keys: CounterKey[], path: string, now: number): Promise<Response> {
  const rows = await counterRows(db, keys);
  const hit = rows.filter((r) => r.n >= r.lim);
  const retry = Math.max(1, ...hit.map((r) => Math.ceil((r.ends_at - now) / 1000)));
  if (hit.some((r) => r.key.startsWith("fh:") || r.key.startsWith("fd:"))) {
    try {
      const day = Math.floor(now / 86400_000) * 86400_000;
      const r = await db
        .prepare("INSERT OR IGNORE INTO form_counters (key, window_start, lim, n, ends_at) VALUES (?, ?, 1, 1, ?)")
        .bind(`notice:${path}`, day, day + 86400_000)
        .run();
      if (r.meta.changes > 0) {
        const which = hit.some((r) => r.key.startsWith("fd:")) ? "daily" : "hourly";
        await notifyTeam(env as KernelEnv, "core", {
          title: `The form ${path} reached its ${which} limit`,
          body: `The form ${path} received as many submissions as its ${which} limit allows, so further submissions are refused until the limit resets. This can be a flood of automated posts. You get this notice at most once a day per form.`,
        });
      }
    } catch (err) {
      console.error(`form endpoint: could not send the limit notice for ${path}: ${errorMessage(err)}`);
    }
  }
  if (hit.some((r) => r.key === DEPLOY_DAY_KEY)) {
    try {
      const day = Math.floor(now / 86400_000) * 86400_000;
      const r = await db
        .prepare("INSERT OR IGNORE INTO form_counters (key, window_start, lim, n, ends_at) VALUES (?, ?, 1, 1, ?)")
        .bind(DEPLOY_NOTICE_KEY, day, day + 86400_000)
        .run();
      if (r.meta.changes > 0) {
        const lim = hit.find((r) => r.key === DEPLOY_DAY_KEY)!.lim;
        await notifyTeam(env as KernelEnv, "core", {
          title: "Public forms reached the daily limit",
          body: `Your public forms together received ${lim.toLocaleString("en-US")} submissions today (UTC), the most this workspace accepts in a day, so every form refuses further submissions until midnight UTC. This can be a flood of automated posts. You get this notice at most once a day.`,
        });
      }
    } catch (err) {
      console.error(`form endpoint: could not send the daily limit notice: ${errorMessage(err)}`);
    }
  }
  return refuse("form.rate", "", { "retry-after": String(retry) });
}

// The page's keep rules: each named input or query parameter goes into the
// plugin's contact field, the first value ever kept or the latest. A value
// the field's type refuses is left on the timeline entry only.
async function keepValues(env: KernelEnv, plugin: string, rules: readonly KeepRule[], contactId: string, answers: Record<string, string>, params: URLSearchParams | null, cause: Cause): Promise<void> {
  if (rules.length === 0) return;
  try {
    const manifest = await plugins(env, plugin).manifest();
    if (!manifest) return;
    const have = (await getOwnFields(env, manifest, contactId)) ?? {};
    const out: Record<string, string | number | boolean> = {};
    for (const r of rules) {
      const raw = (r.input !== undefined ? answers[r.input] : params?.get(r.param!))?.trim();
      if (!raw) continue;
      if (r.keep === "first" && (r.field in have || r.field in out)) continue;
      const decl = (manifest.contactFields ?? []).find((d) => d.name === r.field);
      if (!decl) continue;
      const v = decl.type === "number" ? Number(raw) : decl.type === "boolean" ? raw === "true" || raw === "on" || raw === "yes" : raw;
      if (contactFieldProblem(decl, v) === null) out[r.field] = v;
    }
    if (Object.keys(out).length) await setOwnFields(env, manifest, contactId, out, cause);
  } catch (err) {
    console.error(`form keep rules of ${plugin}: ${errorMessage(err)}`);
  }
}

// The live page a form posts to (pages.ts livePage, read here so this module
// stays free of the approval queue's runtime imports).
export async function livePage(env: KernelEnv, path: string): Promise<LivePage | null> {
  const r = await (await database(env)).prepare("SELECT path, plugin, title, document, form, approval_id, published_at FROM published_pages WHERE path = ?").bind(path).first<{ path: string; plugin: string; title: string; document: string; form: string; approval_id: string; published_at: string }>();
  return r ? { path: r.path, plugin: r.plugin, title: r.title, document: r.document, form: JSON.parse(r.form), approvalId: r.approval_id, publishedAt: r.published_at } : null;
}

// The marker a framed form got from its parent page (the _os_s field): a
// send id's shape (a UUID) or nothing.
export function sendMarker(raw: string | null | undefined): string | null {
  return raw && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw) ? raw : null;
}

// Marketing email only: each link to the business site's own address gets
// one query parameter naming the send (SEND_MARKER above), so a form post
// from a visitor who came from the email says which send brought them. In
// the HTML part only <a href> values are marked; in the text part, bare
// addresses. A link counts only when the origin is followed by /, ?, # or
// its end, so https://example.com@other.example/ and another port are left
// as written, and so is everything else (styles, images).
export function markUrl(url: string, origin: string, sendId: string): string {
  if (url !== origin && !["/", "?", "#"].includes(url.charAt(origin.length)) || !url.startsWith(origin)) return url;
  const at = url.indexOf("#");
  const [rest, hash] = at < 0 ? [url, ""] : [url.slice(0, at), url.slice(at)];
  const sep = rest.includes("?") ? (rest.endsWith("?") || rest.endsWith("&") ? "" : "&") : "?";
  return `${rest}${sep}${SEND_MARKER}=${encodeURIComponent(sendId)}${hash}`;
}
// Issue #380: the origins are the public host's and the main site's
// (SITE_ORIGINS), each matched exactly.
const markWith = (url: string, origins: readonly string[], sendId: string) => origins.reduce((u, o) => (u === url ? markUrl(url, o, sendId) : u), url);
export function markHtml(html: string, origins: readonly string[], sendId: string): string {
  if (!origins.length) return html;
  return html.replace(/<a\b[^>]*>/gi, (tag) => tag.replace(/(\shref\s*=\s*)("([^"]*)"|'([^']*)')/i, (_m, pre: string, _q: string, d?: string, s1?: string) => {
    const v = d ?? s1 ?? "";
    const q = d !== undefined ? '"' : "'";
    return `${pre}${q}${markWith(v, origins, sendId)}${q}`;
  }));
}
export function markText(text: string, origins: readonly string[], sendId: string): string {
  if (!origins.length) return text;
  return text.replace(/https?:\/\/[^\s<>"']+/g, (link) => {
    // Punctuation that ends a sentence is not part of the link.
    const tail = /[.,;:!?)\]]+$/.exec(link)?.[0] ?? "";
    return markWith(link.slice(0, link.length - tail.length), origins, sendId) + tail;
  });
}
