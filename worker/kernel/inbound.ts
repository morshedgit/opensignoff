// Issue #341: calls from outside to a plugin (docs/public.md section 8,
// docs/kernel.md section 32). GET and POST at /_os/h/<plugin>/<rest> on the
// public router reach the plugin's manifest `inbound.action`, which needs the
// scope inbound.receive. The core owns who gets in, the limits and the keys;
// the plugin owns what a call means. Nothing here knows about forms.
//
// One call, cheap checks first, the plugin last:
//   1. the path (a plugin name, then the rest) and the method; OPTIONS is a
//      CORS preflight, answered without the plugin;
//   2. who it is: `Authorization: Bearer <key>` is checked against the
//      plugin's keys (the secret in the vault, compared in constant time).
//      A call with an Authorization header is a key call, whatever else it
//      carries: a wrong key is 401, never a public call. A call without one
//      is a public call, allowed only when an Owner turned public calls on
//      for the plugin and its Origin is one they listed (and the manifest
//      says `public: true`, checked by the supervisor);
//   3. for a public call, the token (issue #368, below), then the limits
//      (fixed-window counters in form_counters, every key or none): a key 60 a minute and 5,000 a day; public calls 10 a minute per
//      client and 1,000 a day per plugin; every call 20,000 a day over the
//      deploy. A refused call is 429 with Retry-After; Owners get one notice
//      a day per plugin, and one for the deploy;
//   4. the body: 16 KiB at most, JSON or form fields, parsed and bounded;
//      the query string the same;
//   5. for a key call with Idempotency-Key, the stored answer when there is
//      one (24 hours), without running the action;
//   6. the action, as the system principal `inbound` with only the plugin's
//      scopes, at most 10 seconds (supervisor.ts callInbound), and its answer
//      checked (inbound-answer.ts).
// Every refusal and failure is a fixed JSON answer with no detail; the plugin
// log has the detail of each call that got in (method, path, status, time and
// key label, never the body). Calls refused at step 2 or 3 are not logged, so
// nobody outside can fill the log.
//
// Issue #368: bot protection for public calls, the built-in forms' check.
// Every call without a key carries a token the core issued (`_os_t`, in the
// body's fields or the query) and an empty honeypot (`_os_hp`). The token is
// bound to the plugin and the path, at least 3 seconds and at most 2 hours
// old, and spent once (a marker row in form_counters, kept until it expires).
// It is checked after the origin and before the limits are counted or the
// plugin runs: the signature, its age and the honeypot with no I/O, then the
// spend. Both fields are taken out before the plugin sees the request. A
// refusal is a plain code: token.missing, token.invalid, token.expired,
// token.too_fast, token.honeypot (400) or token.used (409). Getting one:
// a page in the same deploy calls inboundFormToken (exported next to
// callInbound); a static page fetches GET /_os/h/_token/<plugin>/<path> (no
// plugin is named "_token"), which answers only the plugin's listed origins,
// with limits of its own. Key and same-deploy calls need no token.
//
// Issue #361: a call from code in the same deploy (callInbound below, which
// embedded mode exports as `callInbound` from opensignoff/worker). The site's
// own server code runs in the same Worker, so it calls the inbound action
// in-process, without a key. Trust comes only from holding the deploy's own
// `env` (its D1 and Durable Object bindings), which nothing outside the
// Worker can reach. Nothing a request carries (headers, Origin, Host,
// cookies) selects this path: handleInbound, the only way in from HTTP,
// never makes that caller. Step 2 is the only step it skips. It counts in
// its own buckets (300 a minute and 20,000 a day per plugin; 10 a minute
// per visitor when the site passes the visitor's request, whose
// cf-connecting-ip also gives the plugin `client`; and the deploy's 20,000),
// may send an idempotency key, and reaches the action as a key call
// (`auth: { kind: "key", label: "same-deploy" }`), so it gets the same
// answer, receipt included. Its stubs carry via "same-deploy", and so does
// its log line.
import type { InboundRequest, JsonValue } from "../../contract/v0/types.ts";
import { hasHidden } from "../../contract/v0/hidden.ts";
import { errorMessage, plugins, testMode, type KernelEnv } from "./env.ts";
import { b64url, clientAddress, counterRows, counterStatements, derivedKey, HONEYPOT_FIELD, MIN_AGE_MS, readCapped, signCallToken, TOKEN_FIELD, verifyCallToken, type CounterKey } from "./forms.ts";
import { pluginLog } from "./events.ts";
import type { InboundOutcome } from "./inbound-answer.ts";
import { database } from "./schema.ts";
import { notifyTeam } from "./team.ts";
import { deleteSecret, putSecret, readSecret } from "./vault.ts";

export const INBOUND_PATH = "/_os/h/";
export const BODY_MAX_BYTES = 16 * 1024;
export const MAX_NAMES = 50;
export const VALUE_MAX_CHARS = 5000;
const NAME_MAX_CHARS = 200;
const MAX_DEPTH = 8;
const PATH_MAX_CHARS = 500;
export const IDEMPOTENCY_MAX_CHARS = 100;
export const ANSWER_KEEP_MS = 24 * 3600_000;
export const INBOUND_TIMEOUT_MS = 10_000;
export const MAX_KEYS = 20;
export const MAX_ORIGINS = 10;
export const LABEL_MAX_CHARS = 60;
// Issue #368: a public call's token, at least MIN_AGE_MS (3 s, as a page's
// form) and at most this old.
export const CALL_TOKEN_MAX_AGE_MS = 2 * 3600_000;
export const TOKEN_PATH = "/_os/h/_token/";

// The plugin name, then the rest of the address as sent, on the raw path.
const TARGET = new RegExp(`^/_os/h/([a-z][a-z0-9-]{1,39})(/[A-Za-z0-9._~!$&'()*+,;=:@%/-]{0,${PATH_MAX_CHARS}})?$`);
export function inboundTarget(rawPath: string): { plugin: string; path: string } | null {
  const m = TARGET.exec(rawPath);
  return m ? { plugin: m[1], path: m[2] ?? "/" } : null;
}

// ---------------------------------------------------------------------------
// Answers
// ---------------------------------------------------------------------------

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" };

export const REFUSALS = {
  not_found: 404,
  method_not_allowed: 405,
  unauthorized: 401,
  too_large: 413,
  unsupported_media_type: 415,
  bad_request: 400,
  rate_limited: 429,
  in_progress: 409,
  bad_gateway: 502,
  gateway_timeout: 504,
  unavailable: 503,
  // Issue #368: a public call's token and honeypot.
  "token.missing": 400,
  "token.invalid": 400,
  "token.expired": 400,
  "token.too_fast": 400,
  "token.honeypot": 400,
  "token.used": 409,
} as const;
export type InboundRefusal = keyof typeof REFUSALS;

function refuse(code: InboundRefusal, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: code }), { status: REFUSALS[code], headers: { ...JSON_HEADERS, ...headers } });
}

// 204, 205 and 304 carry no body.
const NO_BODY = new Set([204, 205, 304]);
function answer(status: number, body: string, headers: Record<string, string>): Response {
  return new Response(NO_BODY.has(status) ? null : body, { status, headers: { ...JSON_HEADERS, ...headers } });
}

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

export const INBOUND_LIMITS = {
  keyMinute: { lim: 60, windowSec: 60 },
  keyDay: { lim: 5000, windowSec: 86400 },
  publicClientMinute: { lim: 10, windowSec: 60 },
  // Public calls without a client address share one bucket per plugin.
  publicNoIpMinute: { lim: 10, windowSec: 60 },
  publicDay: { lim: 1000, windowSec: 86400 },
  // Issue #361: calls from code in the same deploy, per plugin.
  // Per plugin, every visitor together; per visitor when the site passes
  // the visitor's request (the same limit as a call without a key).
  sameDeployMinute: { lim: 300, windowSec: 60 },
  sameDeployDay: { lim: 20000, windowSec: 86400 },
  sameDeployVisitorMinute: { lim: 10, windowSec: 60 },
  deployDay: { lim: 20000, windowSec: 86400 },
  // Issue #368: tokens for public calls (GET /_os/h/_token/...), per
  // client (or the no-IP bucket) and per plugin.
  tokenClientMinute: { lim: 30, windowSec: 60 },
  tokenNoIpMinute: { lim: 30, windowSec: 60 },
  tokenDay: { lim: 5000, windowSec: 86400 },
} as const;
export type InboundLimitName = keyof typeof INBOUND_LIMITS;
export const INBOUND_DEPLOY_KEY = "hdd:all";

// Test-only (SPIKE_ROUTES "1"): TEST_INBOUND_LIMITS, a JSON map of limit
// name to a number, and "timeoutMs", can only lower them.
export function inboundLimits(env: Pick<KernelEnv, "SPIKE_ROUTES" | "TEST_INBOUND_LIMITS">): { limits: Record<InboundLimitName, { lim: number; windowSec: number }>; timeoutMs: number; unreachable?: string } {
  const limits = { ...INBOUND_LIMITS } as Record<InboundLimitName, { lim: number; windowSec: number }>;
  let timeoutMs = INBOUND_TIMEOUT_MS;
  if (!testMode(env) || !env.TEST_INBOUND_LIMITS) return { limits, timeoutMs };
  const o = JSON.parse(env.TEST_INBOUND_LIMITS) as Record<string, number> & { unreachable?: string };
  // Test-only: the plugin whose supervisor "cannot be reached" (the call throws).
  const unreachable = typeof o.unreachable === "string" ? o.unreachable : undefined;
  for (const k of Object.keys(limits) as InboundLimitName[]) if (typeof o[k] === "number") limits[k] = { ...limits[k], lim: Math.min(limits[k].lim, o[k]) };
  if (typeof o.timeoutMs === "number") timeoutMs = Math.min(timeoutMs, o.timeoutMs);
  return { limits, timeoutMs, ...(unreachable ? { unreachable } : {}) };
}

const windowOf = (now: number, windowSec: number) => {
  const ms = windowSec * 1000;
  const start = Math.floor(now / ms) * ms;
  return { windowStart: start, endsAt: start + ms };
};

// "same-deploy" (issue #361) is made only by callInbound, never from a request.
// `from` (issue #374), for the plugin log only: "site-worker" is a site
// Worker's call through the Hooks binding, "same-deploy" code in this Worker.
type Who = { kind: "key"; keyId: string; label: string } | { kind: "public"; origin: string; client: string | null } | { kind: "same-deploy"; client: string | null; from: SameDeployFrom };
type SameDeployFrom = "same-deploy" | "site-worker";
// What the action sees of a same-deploy call: a key call with this label.
export const SAME_DEPLOY_LABEL = "same-deploy";
// Its idempotency keys are stored under this id; a real key's id is 16 hex.
const SAME_DEPLOY_KEY_ID = "same-deploy";

// The counters one call counts against, every one or none.
export function inboundCounterKeys(limits: Record<InboundLimitName, { lim: number; windowSec: number }>, plugin: string, who: Who, now: number): CounterKey[] {
  const k = (name: InboundLimitName, key: string): CounterKey => ({ key, lim: limits[name].lim, ...windowOf(now, limits[name].windowSec) });
  const own =
    who.kind === "key"
      ? [k("keyMinute", `hkm:${who.keyId}`), k("keyDay", `hkd:${who.keyId}`)]
      : who.kind === "same-deploy"
        ? [...(who.client === null ? [] : [k("sameDeployVisitorMinute", `hsv:${plugin}:${who.client}`)]), k("sameDeployMinute", `hsm:${plugin}`), k("sameDeployDay", `hsd:${plugin}`)]
        : [who.client === null ? k("publicNoIpMinute", `hpn:${plugin}`) : k("publicClientMinute", `hpc:${plugin}:${who.client}`), k("publicDay", `hpd:${plugin}`)];
  return [...own, k("deployDay", INBOUND_DEPLOY_KEY)];
}

// A refused call: when to retry, and the Owners' notice, once a UTC day per
// plugin when its daily cap was hit and once for the deploy-wide cap. Each
// notice is claimed with a marker row keyed by the day.
async function overLimit(env: KernelEnv, db: D1Database, keys: CounterKey[], plugin: string, who: Who, now: number): Promise<Response> {
  const hit = (await counterRows(db, keys)).filter((r) => r.n >= r.lim);
  const retry = Math.max(1, ...hit.map((r) => Math.ceil((r.ends_at - now) / 1000)));
  const day = Math.floor(now / 86400_000) * 86400_000;
  const once = async (marker: string) => (await db.prepare("INSERT OR IGNORE INTO form_counters (key, window_start, lim, n, ends_at) VALUES (?, ?, 1, 1, ?)").bind(marker, day, day + 86400_000).run()).meta.changes > 0;
  try {
    if (hit.some((r) => r.key.startsWith("hkd:") || r.key.startsWith("hpd:") || r.key.startsWith("hsd:")) && (await once(`notice:h:${plugin}`))) {
      const what = who.kind === "key" ? `from outside through the key "${who.label}"` : who.kind === "same-deploy" ? "from your site's own code" : "from outside without a key";
      await notifyTeam(env, "core", {
        title: `Calls to the plugin ${plugin} reached their daily limit`,
        body: `Calls to the plugin ${plugin} ${what} reached the daily limit, so further calls are refused until midnight UTC. This can be a flood of automated calls, or a caller that retries in a loop. You get this notice at most once a day per plugin.`,
      });
    }
    if (hit.some((r) => r.key === INBOUND_DEPLOY_KEY) && (await once("notice:h:all"))) {
      await notifyTeam(env, "core", {
        title: "Calls from outside reached the daily limit",
        body: `Calls from outside to your plugins together reached ${hit.find((r) => r.key === INBOUND_DEPLOY_KEY)!.lim.toLocaleString("en-US")} today (UTC), the most this workspace accepts in a day, so every plugin refuses further calls until midnight UTC. You get this notice at most once a day.`,
      });
    }
  } catch (err) {
    console.error(`inbound: could not send the limit notice for ${plugin}: ${errorMessage(err)}`);
  }
  return refuse("rate_limited", { "retry-after": String(retry) });
}

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

// The vault's owner for kernel secrets (as suppression.ts): not a plugin
// name, so no plugin credential collides, and the credential routes never
// reach these.
const VAULT_OWNER = "_kernel";
const vaultName = (plugin: string, id: string) => `inbound:${plugin}:${id}`;
// osk_<id: 16 hex>_<secret: 32 bytes, base64url>. The id finds the row; only
// the secret is compared.
export const KEY_FORMAT = /^osk_([0-9a-f]{16})_([A-Za-z0-9_-]{43})$/;
const COMPARE_LABEL = "opensignoff-inbound-key-compare-v1";
const CLIENT_LABEL = "opensignoff-inbound-client-v1";

export type InboundKeyInfo = { id: string; label: string; createdAt: string; createdBy: string; lastUsedAt: string | null };
type KeyRow = { id: string; label: string; created_at: string; created_by: string; last_used_at: string | null };
const keyInfo = (r: KeyRow): InboundKeyInfo => ({ id: r.id, label: r.label, createdAt: r.created_at, createdBy: r.created_by, lastUsedAt: r.last_used_at });

export class InboundInputError extends Error {}

export function labelProblem(label: unknown): string | null {
  if (typeof label !== "string" || label.trim() === "" || label.length > LABEL_MAX_CHARS || label.trim() !== label) return `A label is 1 to ${LABEL_MAX_CHARS} characters, with no spaces at either end.`;
  if (hasHidden(label)) return "A label cannot hold line breaks or hidden characters.";
  // Issue #361: the label a call from the site's own code carries.
  if (label.toLowerCase() === SAME_DEPLOY_LABEL) return `"${SAME_DEPLOY_LABEL}" is kept for calls from your site's own code in the same deploy. Choose another label.`;
  return null;
}

export async function listKeys(env: KernelEnv, plugin: string): Promise<InboundKeyInfo[]> {
  const db = await database(env);
  return (await db.prepare("SELECT id, label, created_at, created_by, last_used_at FROM inbound_keys WHERE plugin = ? ORDER BY created_at, id").bind(plugin).all<KeyRow>()).results.map(keyInfo);
}

// A new key for the plugin; the whole key is returned once and never again.
export async function createKey(env: KernelEnv, plugin: string, label: unknown, by: { userId: string }): Promise<{ key: InboundKeyInfo; secret: string }> {
  const problem = labelProblem(label);
  if (problem) throw new InboundInputError(problem);
  const db = await database(env);
  const n = (await db.prepare("SELECT COUNT(*) AS n FROM inbound_keys WHERE plugin = ?").bind(plugin).first<{ n: number }>())?.n ?? 0;
  if (n >= MAX_KEYS) throw new InboundInputError(`A plugin can have at most ${MAX_KEYS} keys. Revoke one it no longer needs first.`);
  const id = [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const secret = b64url(crypto.getRandomValues(new Uint8Array(32)));
  await putSecret(env, VAULT_OWNER, vaultName(plugin, id), secret, by);
  const at = new Date().toISOString();
  await db.prepare("INSERT INTO inbound_keys (id, plugin, label, created_at, created_by, last_used_at) VALUES (?, ?, ?, ?, ?, NULL)").bind(id, plugin, label, at, by.userId).run();
  return { key: { id, label: label as string, createdAt: at, createdBy: by.userId, lastUsedAt: null }, secret: `osk_${id}_${secret}` };
}

// A revoked key is gone: its row and its secret.
export async function revokeKey(env: KernelEnv, plugin: string, id: string): Promise<boolean> {
  const db = await database(env);
  const gone = (await db.prepare("DELETE FROM inbound_keys WHERE plugin = ? AND id = ?").bind(plugin, id).run()).meta.changes > 0;
  if (gone) {
    await deleteSecret(env, VAULT_OWNER, vaultName(plugin, id));
    await db.prepare("DELETE FROM inbound_answers WHERE plugin = ? AND key_id = ?").bind(plugin, id).run();
  }
  return gone;
}

// The key a call carries, checked: its row for this plugin, then its secret
// compared in constant time (an HMAC of the stored secret verified against
// the presented one). Null for anything else.
async function checkKey(env: KernelEnv, plugin: string, authorization: string): Promise<{ keyId: string; label: string } | null> {
  const m = /^Bearer[ ]+(\S+)[ ]*$/i.exec(authorization);
  const k = m ? KEY_FORMAT.exec(m[1]) : null;
  if (!k) return null;
  const db = await database(env);
  const row = await db.prepare("SELECT label FROM inbound_keys WHERE plugin = ? AND id = ?").bind(plugin, k[1]).first<{ label: string }>();
  if (!row) return null;
  const stored = await readSecret(env, VAULT_OWNER, vaultName(plugin, k[1]));
  if (stored === null) return null;
  const key = await derivedKey(env, COMPARE_LABEL);
  const enc = new TextEncoder();
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(stored));
  return (await crypto.subtle.verify("HMAC", key, mac, enc.encode(k[2]))) ? { keyId: k[1], label: row.label } : null;
}

// ---------------------------------------------------------------------------
// Public calls
// ---------------------------------------------------------------------------

export type PublicSetting = { enabled: boolean; origins: string[]; updatedAt: string | null; updatedBy: string | null };

export async function publicSetting(env: KernelEnv, plugin: string): Promise<PublicSetting> {
  const db = await database(env);
  const r = await db.prepare("SELECT enabled, origins, updated_at, updated_by FROM inbound_public WHERE plugin = ?").bind(plugin).first<{ enabled: number; origins: string; updated_at: string; updated_by: string }>();
  return r ? { enabled: r.enabled === 1, origins: JSON.parse(r.origins) as string[], updatedAt: r.updated_at, updatedBy: r.updated_by } : { enabled: false, origins: [], updatedAt: null, updatedBy: null };
}

// An allowed origin: an https: origin exactly as a browser sends it (no
// path, no trailing slash), or http: on localhost.
export function originProblem(o: unknown): string | null {
  if (typeof o !== "string" || o.length > 200) return "An origin is the address of a website, such as https://www.example.com.";
  try {
    const u = new URL(o);
    const local = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname.endsWith(".localhost");
    if (u.origin !== o || !(u.protocol === "https:" || (u.protocol === "http:" && local))) return `${o} is not an origin: write https:// and the host only, with no path and no slash at the end, such as https://www.example.com.`;
  } catch {
    return `${o} is not an origin: write https:// and the host only, such as https://www.example.com.`;
  }
  return null;
}

// An Owner turns public calls on (the manifest must allow them; api.ts
// checks) with the origins allowed, or off. Off keeps the list.
export async function setPublic(env: KernelEnv, plugin: string, enabled: boolean, origins: unknown, by: { userId: string }): Promise<PublicSetting> {
  if (!Array.isArray(origins) || origins.length > MAX_ORIGINS) throw new InboundInputError(`List at most ${MAX_ORIGINS} origins.`);
  for (const o of origins) {
    const p = originProblem(o);
    if (p) throw new InboundInputError(p);
  }
  const list = [...new Set(origins as string[])];
  if (enabled && list.length === 0) throw new InboundInputError("List at least one origin whose pages may call this plugin without a key.");
  const db = await database(env);
  const at = new Date().toISOString();
  await db
    .prepare("INSERT INTO inbound_public (plugin, enabled, origins, updated_at, updated_by) VALUES (?, ?, ?, ?, ?) ON CONFLICT (plugin) DO UPDATE SET enabled = excluded.enabled, origins = excluded.origins, updated_at = excluded.updated_at, updated_by = excluded.updated_by")
    .bind(plugin, enabled ? 1 : 0, JSON.stringify(list), at, by.userId)
    .run();
  return { enabled, origins: list, updatedAt: at, updatedBy: by.userId };
}

// Uninstall: the plugin's keys, its public setting and its stored answers.
export async function forgetInbound(env: KernelEnv, plugin: string): Promise<number> {
  const db = await database(env);
  const keys = (await db.prepare("SELECT id FROM inbound_keys WHERE plugin = ?").bind(plugin).all<{ id: string }>()).results;
  for (const k of keys) await deleteSecret(env, VAULT_OWNER, vaultName(plugin, k.id));
  await db.batch([
    db.prepare("DELETE FROM inbound_keys WHERE plugin = ?").bind(plugin),
    db.prepare("DELETE FROM inbound_public WHERE plugin = ?").bind(plugin),
    db.prepare("DELETE FROM inbound_answers WHERE plugin = ?").bind(plugin),
  ]);
  return keys.length;
}

// The cron: stored answers past their 24 hours.
export async function purgeInboundAnswers(env: Pick<KernelEnv, "DB">, now = Date.now()): Promise<number> {
  const db = await database(env);
  return (await db.prepare("DELETE FROM inbound_answers WHERE expires_at <= ?").bind(now).run()).meta.changes;
}

// ---------------------------------------------------------------------------
// The request the action gets
// ---------------------------------------------------------------------------

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

// Form fields and query strings: at most MAX_NAMES names, none repeated,
// names and values bounded, text only.
function fields(entries: Iterable<[string, unknown]>): Record<string, string> | null {
  const out: Record<string, string> = {};
  let n = 0;
  for (const [k, v] of entries) {
    if (typeof v !== "string" || Object.hasOwn(out, k) || ++n > MAX_NAMES || k.length > NAME_MAX_CHARS || v.length > VALUE_MAX_CHARS || CONTROL.test(k)) return null;
    out[k] = v;
  }
  return out;
}

// A JSON body within the bounds: objects of at most MAX_NAMES names, texts
// (names included) bounded, nested at most MAX_DEPTH deep.
export function jsonWithin(v: unknown, depth = 0): boolean {
  if (depth > MAX_DEPTH) return false;
  if (typeof v === "string") return v.length <= VALUE_MAX_CHARS;
  if (v === null || typeof v === "number" || typeof v === "boolean") return true;
  if (Array.isArray(v)) return v.every((x) => jsonWithin(x, depth + 1));
  const keys = Object.keys(v as object);
  return keys.length <= MAX_NAMES && keys.every((k) => k.length <= NAME_MAX_CHARS && jsonWithin((v as Record<string, unknown>)[k], depth + 1));
}

type Parsed = { ok: true; contentType: string | null; body: JsonValue } | { ok: false; code: InboundRefusal };

export async function parseBody(request: Request): Promise<Parsed> {
  const declared = request.headers.get("content-length");
  if (declared !== null && !(Number(declared) <= BODY_MAX_BYTES)) return { ok: false, code: "too_large" };
  if (request.method !== "POST") return { ok: true, contentType: null, body: null };
  const bytes = await readCapped(request, BODY_MAX_BYTES);
  if (bytes === null) return { ok: false, code: "too_large" };
  if (bytes.byteLength === 0) return { ok: true, contentType: null, body: null };
  const raw = request.headers.get("content-type") ?? "";
  const type = raw.split(";")[0].trim().toLowerCase();
  try {
    if (type === "application/json") {
      const v = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes)) as JsonValue;
      return jsonWithin(v) ? { ok: true, contentType: type, body: v } : { ok: false, code: "bad_request" };
    }
    if (type === "application/x-www-form-urlencoded") {
      const f = fields(new URLSearchParams(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes)));
      return f ? { ok: true, contentType: type, body: f } : { ok: false, code: "bad_request" };
    }
    if (type === "multipart/form-data") {
      const f = fields(await new Response(bytes, { headers: { "content-type": raw } }).formData());
      return f ? { ok: true, contentType: type, body: f } : { ok: false, code: "bad_request" };
    }
  } catch {
    return { ok: false, code: "bad_request" };
  }
  return { ok: false, code: "unsupported_media_type" };
}

export function parseQuery(search: string): Record<string, string> | null {
  return fields(new URLSearchParams(search));
}

async function clientOf(env: KernelEnv, request: Request): Promise<string | null> {
  const address = clientAddress(request.headers.get("cf-connecting-ip"));
  if (address === null) return null;
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await derivedKey(env, CLIENT_LABEL), new TextEncoder().encode(address)));
  return [...sig.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------------------------------------------------------------------------
// The endpoint
// ---------------------------------------------------------------------------

// Said once per isolate when the front gate binding is missing.
let warnedNoGate = false;

// The CORS headers for a public call from an allowed origin.
const corsFor = (origin: string) => ({ "access-control-allow-origin": origin, vary: "Origin" });

// `authorization`: the call's Authorization header, lifted out by the
// public router before it drops the header (public-site.ts); null when the
// call carried none.
export async function handleInbound(request: Request, env: KernelEnv, authorization: string | null, opts: { now?: () => number } = {}): Promise<Response> {
  const now = opts.now ?? Date.now;
  const url = new URL(request.url);
  // Issue #368: a token for a call without a key.
  if (url.pathname.startsWith(TOKEN_PATH)) return await tokenEndpoint(request, env, url, now);
  const target = inboundTarget(url.pathname);
  if (!target) return refuse("not_found");
  const { plugin, path } = target;
  const method = request.method;
  try {
    if (method !== "GET" && method !== "POST" && method !== "OPTIONS") return refuse("method_not_allowed", { allow: "GET, POST, OPTIONS" });
    // 1. The front gate: a Workers Rate Limiting binding, per plugin and
    // client, before any key check, vault or D1 read, so a flood of wrong
    // keys or preflights costs nothing behind it.
    if (env.INBOUND_GATE) {
      const client = await clientOf(env, request);
      if (!(await env.INBOUND_GATE.limit({ key: `${plugin}|${client ?? "n"}` })).success) return refuse("rate_limited", { "retry-after": "60" });
    } else if (!warnedNoGate) {
      warnedNoGate = true;
      console.error("inbound: the rate limiting binding INBOUND_GATE is missing; only the D1 counters limit calls");
    }
    if (method === "OPTIONS") return await preflight(env, plugin, request);

    // 2. Who it is. No plugin code has run, nothing is counted. A call over
    // HTTP is a key call or a public call, never a same-deploy call.
    let who: Who;
    let cors: Record<string, string> = {};
    if (authorization !== null) {
      const k = await checkKey(env, plugin, authorization);
      if (!k) return refuse("unauthorized", { "www-authenticate": "Bearer" });
      who = { kind: "key", ...k };
    } else {
      const origin = request.headers.get("origin");
      const setting = origin === null ? null : await publicSetting(env, plugin);
      if (origin === null || !setting?.enabled || !setting.origins.includes(origin)) return refuse("unauthorized", { "www-authenticate": "Bearer" });
      who = { kind: "public", origin, client: await clientOf(env, request) };
      cors = corsFor(origin);
    }
    return await admitted(request, env, plugin, path, who, cors, now);
  } catch (err) {
    console.error(`inbound: ${errorMessage(err)}`);
    return refuse("unavailable");
  }
}

// Steps 3 to 6, for a caller already let in. Throws are the caller's to
// turn into 503.
async function admitted(request: Request, env: KernelEnv, plugin: string, path: string, who: Who, cors: Record<string, string>, now: () => number): Promise<Response> {
  const url = new URL(request.url);
  const method = request.method;
  {
    const db = await database(env);
    // Issue #368: a public call's token and honeypot, before it is counted
    // and before the plugin runs. Its request is read first, as the token is
    // in it; a key or same-deploy call reads it after the limits, as before.
    let early: { query: Record<string, string>; parsed: Parsed & { ok: true } } | null = null;
    if (who.kind === "public") {
      const query = parseQuery(url.search);
      if (!query) return refuse("bad_request", cors);
      const parsed = await parseBody(request);
      if (!parsed.ok) return refuse(parsed.code, cors);
      const refused = await spendToken(env, db, plugin, path, query, parsed, now());
      if (refused) return refuse(refused, cors);
      early = { query, parsed };
    }

    // 3. The limits.
    const t = now();
    const { limits, timeoutMs, unreachable } = inboundLimits(env);
    const keys = inboundCounterKeys(limits, plugin, who, t);
    const [, counted] = await db.batch(counterStatements(db, keys));
    if ((counted.results as { key: string }[]).length !== keys.length) {
      const r = await overLimit(env, db, keys, plugin, who, t);
      return new Response(r.body, { status: r.status, headers: { ...Object.fromEntries(r.headers), ...cors } });
    }
    if (who.kind === "key") await db.prepare("UPDATE inbound_keys SET last_used_at = ? WHERE id = ?").bind(new Date(t).toISOString(), who.keyId).run();

    // 4. The request, bounded.
    const query = early ? early.query : parseQuery(url.search);
    if (!query) return refuse("bad_request", cors);
    const parsed = early ? early.parsed : await parseBody(request);
    if (!parsed.ok) return refuse(parsed.code, cors);
    const idem = request.headers.get("idempotency-key");
    if (idem !== null && (who.kind === "public" || idem.length === 0 || idem.length > IDEMPOTENCY_MAX_CHARS || !/^[\x21-\x7e]+$/.test(idem))) return refuse("bad_request", cors);
    const req: InboundRequest = {
      method: method as "GET" | "POST",
      path,
      query,
      contentType: parsed.contentType,
      body: parsed.body,
      auth: who.kind === "key" ? { kind: "key", label: who.label } : who.kind === "same-deploy" ? { kind: "key", label: SAME_DEPLOY_LABEL } : { kind: "public", origin: who.origin },
      ...(idem !== null ? { idempotencyKey: idem } : {}),
      client: who.kind === "key" ? await clientOf(env, request) : who.client,
    };

    // 5. A repeat of a key call (or a same-deploy call) with an
    // Idempotency-Key: the stored answer.
    const keyId = who.kind === "key" ? who.keyId : who.kind === "same-deploy" ? SAME_DEPLOY_KEY_ID : null;
    if (idem !== null && keyId !== null) {
      const claimed = (await db.prepare("INSERT OR IGNORE INTO inbound_answers (plugin, key_id, idem_key, state, status, body, expires_at) VALUES (?, ?, ?, 'running', NULL, NULL, ?)").bind(plugin, keyId, idem, t + ANSWER_KEEP_MS).run()).meta.changes > 0;
      if (!claimed) {
        const row = await db.prepare("SELECT state, status, body, expires_at FROM inbound_answers WHERE plugin = ? AND key_id = ? AND idem_key = ?").bind(plugin, keyId, idem).first<{ state: string; status: number | null; body: string | null; expires_at: number }>();
        if (row?.state === "done" && row.status !== null && row.expires_at > t) return answer(row.status, row.body ?? "null", { "idempotent-replayed": "true" });
        // Still running (or just expired, before the cron removed it).
        return refuse("in_progress", { "retry-after": "1" });
      }
    }

    // 6. The action.
    const claim = idem !== null && keyId !== null ? { keyId, idem } : null;
    const release = async () => {
      if (claim) await db.prepare("DELETE FROM inbound_answers WHERE plugin = ? AND key_id = ? AND idem_key = ?").bind(plugin, claim.keyId, claim.idem).run();
    };
    let out: InboundOutcome;
    try {
      if (unreachable === plugin) throw new Error("test: the supervisor cannot be reached");
      out = await plugins(env, plugin).callInbound(req, timeoutMs, who.kind === "same-deploy" ? "same-deploy" : undefined);
    } catch (err) {
      // The supervisor could not be reached: nothing ran, so the claim goes
      // and the caller may try again.
      await release().catch(() => {});
      throw err;
    }
    const refusal: InboundRefusal | null = out.ok ? null : out.reason === "unreachable" ? "not_found" : out.reason === "input" ? "bad_request" : out.reason === "timeout" ? "gateway_timeout" : "bad_gateway";
    if (claim) {
      // The action never ran (not reachable, or its input was refused): the
      // caller may try again. A timeout or a failure may have done part of
      // the work, and a timed-out action may still be running, so its fixed
      // 504 or 502 is kept like any answer: a retry never runs it twice.
      if (out.ok || refusal === "gateway_timeout" || refusal === "bad_gateway") {
        const status = out.ok ? out.status : REFUSALS[refusal!];
        const body = out.ok ? out.body : JSON.stringify({ error: refusal });
        try {
          await db.prepare("UPDATE inbound_answers SET state = 'done', status = ?, body = ? WHERE plugin = ? AND key_id = ? AND idem_key = ?").bind(status, body, plugin, claim.keyId, claim.idem).run();
        } catch (err) {
          // Never leave the claim running for a day.
          await release().catch(() => {});
          throw err;
        }
      } else await release();
    }
    await logCall(env, plugin, req, who, out);
    if (out.ok) return answer(out.status, out.body, cors);
    return refuse(refusal!, cors);
  }
}

// ---------------------------------------------------------------------------
// Tokens for calls without a key (issue #368)
// ---------------------------------------------------------------------------

// The token and the honeypot of a public call, taken out of its fields (a
// JSON object's or form fields, then the query, which lose them). Also used
// by preview_call_action, so a simulated public call looks like a real one.
export function takeBotFields(query: Record<string, string>, body: JsonValue): { token: JsonValue | undefined; honeypot: JsonValue | undefined } {
  const fields = body !== null && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, JsonValue>) : null;
  const take = (name: string): JsonValue | undefined => {
    let v: JsonValue | undefined;
    if (fields && Object.hasOwn(fields, name)) (v = fields[name]), delete fields[name];
    if (Object.hasOwn(query, name)) (v = v ?? query[name]), delete query[name];
    return v;
  };
  return { token: take(TOKEN_FIELD), honeypot: take(HONEYPOT_FIELD) };
}

// A public call's token and honeypot, taken out, then checked: its
// signature for this plugin and path, its age, the honeypot, and last its
// spend, one row per token in form_counters until it expires. Null when it
// passes; `query` and the body no longer hold either field.
async function spendToken(env: KernelEnv, db: D1Database, plugin: string, path: string, query: Record<string, string>, parsed: Parsed & { ok: true }, now: number): Promise<InboundRefusal | null> {
  const { token, honeypot } = takeBotFields(query, parsed.body);
  if (token === undefined || token === "" || token === null) return "token.missing";
  const signed = typeof token === "string" ? await verifyCallToken(env, plugin, path, token) : null;
  if (!signed) return "token.invalid";
  const age = now - signed.at;
  if (age < -60_000) return "token.invalid";
  if (age > CALL_TOKEN_MAX_AGE_MS) return "token.expired";
  if (age < MIN_AGE_MS) return "token.too_fast";
  if (honeypot !== undefined && honeypot !== null && honeypot !== "" && honeypot !== false) return "token.honeypot";
  const spent = await db.prepare("INSERT OR IGNORE INTO form_counters (key, window_start, lim, n, ends_at) VALUES (?, 0, 1, 1, ?)").bind(`htu:${signed.nonce}`, signed.at + CALL_TOKEN_MAX_AGE_MS + 60_000).run();
  return spent.meta.changes > 0 ? null : "token.used";
}

// Issue #368: a token for a page in the same deploy to put in its form as
// the hidden field _os_t (embedded mode exports it from opensignoff/worker).
// `path` as for callInbound, such as "/contact-form"; a query is ignored.
// No I/O: the token is spent when the call comes.
export async function inboundFormToken(env: Pick<KernelEnv, "VAULT_KEY">, plugin: string, path: string, at = Date.now()): Promise<string> {
  const target = typeof plugin === "string" && typeof path === "string" ? addressOf(plugin, path) : null;
  if (!target) throw new Error(`inboundFormToken: "${String(plugin)}" and "${String(path)}" are not a plugin's inbound address`);
  return signCallToken(env, target.plugin, target.path, at);
}

// The plugin and path a same-deploy caller names, checked as an address
// over HTTP is. "contact-form" and "/contact-form" are the same.
function addressOf(plugin: string, path: string): { plugin: string; path: string; url: URL } | null {
  let url: URL;
  try {
    url = new URL(`${INBOUND_PATH}${plugin}${path === "" || path.startsWith("/") || path.startsWith("?") ? "" : "/"}${path}`, "https://same-deploy.invalid");
  } catch {
    return null;
  }
  const target = inboundTarget(url.pathname);
  return target && target.plugin === plugin ? { ...target, url } : null;
}

// GET /_os/h/_token/<plugin>/<path>: a token for a static page's script,
// only for a plugin with public calls on and from an origin it lists. A
// same-origin GET carries no Origin header, so then the Referer's origin
// counts. Its own limits; nothing is logged. OPTIONS is the preflight.
async function tokenEndpoint(request: Request, env: KernelEnv, url: URL, now: () => number): Promise<Response> {
  const target = inboundTarget(`${INBOUND_PATH}${url.pathname.slice(TOKEN_PATH.length)}`);
  if (!target) return refuse("not_found");
  const { plugin, path } = target;
  try {
    if (request.method !== "GET" && request.method !== "OPTIONS") return refuse("method_not_allowed", { allow: "GET, OPTIONS" });
    const client = await clientOf(env, request);
    if (env.INBOUND_GATE && !(await env.INBOUND_GATE.limit({ key: `${plugin}|token|${client ?? "n"}` })).success) return refuse("rate_limited", { "retry-after": "60" });
    if (request.method === "OPTIONS") return await preflight(env, plugin, request);
    let origin = request.headers.get("origin");
    if (origin === null) {
      try {
        const ref = request.headers.get("referer");
        origin = ref ? new URL(ref).origin : null;
      } catch {}
    }
    const setting = origin === null ? null : await publicSetting(env, plugin);
    if (origin === null || !setting?.enabled || !setting.origins.includes(origin)) return refuse("unauthorized");
    const cors = corsFor(origin);
    const db = await database(env);
    const t = now();
    const { limits } = inboundLimits(env);
    const k = (name: InboundLimitName, key: string): CounterKey => ({ key, lim: limits[name].lim, ...windowOf(t, limits[name].windowSec) });
    const keys = [client === null ? k("tokenNoIpMinute", `htn:${plugin}`) : k("tokenClientMinute", `htc:${plugin}:${client}`), k("tokenDay", `htd:${plugin}`)];
    const [, counted] = await db.batch(counterStatements(db, keys));
    if ((counted.results as { key: string }[]).length !== keys.length) {
      const hit = (await counterRows(db, keys)).filter((r) => r.n >= r.lim);
      return refuse("rate_limited", { "retry-after": String(Math.max(1, ...hit.map((r) => Math.ceil((r.ends_at - t) / 1000)))), ...cors });
    }
    const token = await signCallToken(env, plugin, path, t);
    return new Response(JSON.stringify({ token, field: TOKEN_FIELD, honeypot: HONEYPOT_FIELD }), { status: 200, headers: { ...JSON_HEADERS, ...cors } });
  } catch (err) {
    console.error(`inbound: ${errorMessage(err)}`);
    return refuse("unavailable");
  }
}

// ---------------------------------------------------------------------------
// Calls from code in the same deploy (issue #361)
// ---------------------------------------------------------------------------

export type CallInboundOptions = {
  // "POST" (the default) or "GET". A GET sends no body.
  method?: "GET" | "POST";
  // As Idempotency-Key on a key call: the answer is kept 24 hours, and a
  // repeat gets it without the action running again.
  idempotencyKey?: string;
  // The visitor's request the site is answering. Pass it: the kernel reads
  // only its cf-connecting-ip, counts that visitor in a bucket of their own
  // (10 a minute, as a call without a key) and hands the plugin `client`, an
  // HMAC of the address. Without it every call shares the plugin's bucket.
  request?: Request;
};
// The answer a key call gets: its status, its JSON body (null when it has
// none) and its headers (retry-after on a 429, idempotent-replayed on a
// stored answer).
export type CallInboundAnswer = { status: number; body: JsonValue; headers: Record<string, string> };

// The plugin's inbound action, called in-process by code that holds this
// deploy's own env: no key, no HTTP. `path` is the rest of the address after
// /_os/h/<plugin>, such as "/contact-form" (it may carry "?a=b"); `body` is
// any JSON value, sent as application/json (undefined or null: no body).
// Every check after the key runs as for a key call: the gate, the limits, the
// size and shape of the request, the idempotency key, the action's own
// validation, the time limit, the check of its answer and the plugin log.
export async function callInbound(env: KernelEnv, plugin: string, path: string, body?: JsonValue, options: CallInboundOptions = {}): Promise<CallInboundAnswer> {
  return answerOf(await sameDeploy(env, plugin, path, body, options, "same-deploy"));
}

// Issue #374: the same call from a site Worker through the Hooks entrypoint
// (worker/index.ts). Everything is callInbound's; only the plugin log says
// "via site-worker", so an Owner can tell the two apart.
export async function callInboundFromSiteWorker(env: KernelEnv, plugin: string, path: string, body?: JsonValue, options: CallInboundOptions = {}): Promise<CallInboundAnswer> {
  return answerOf(await sameDeploy(env, plugin, path, body, options, "site-worker"));
}

async function answerOf(res: Response): Promise<CallInboundAnswer> {
  const text = await res.text();
  let parsed: JsonValue = null;
  try {
    if (text !== "") parsed = JSON.parse(text) as JsonValue;
  } catch {}
  return { status: res.status, body: parsed, headers: Object.fromEntries(res.headers) };
}

async function sameDeploy(env: KernelEnv, plugin: string, path: string, body: JsonValue | undefined, options: CallInboundOptions, from: SameDeployFrom): Promise<Response> {
  const method = options.method ?? "POST";
  if (method !== "GET" && method !== "POST") return refuse("method_not_allowed", { allow: "GET, POST" });
  if (typeof plugin !== "string" || typeof path !== "string") return refuse("not_found");
  // As on a key call: printable ASCII, 1 to 100 characters.
  const idem = options.idempotencyKey;
  if (idem !== undefined && (typeof idem !== "string" || idem.length === 0 || idem.length > IDEMPOTENCY_MAX_CHARS || !/^[\x21-\x7e]+$/.test(idem))) return refuse("bad_request");
  // The same address check as a call over HTTP, on a request made here from
  // only what the caller gave.
  const target = addressOf(plugin, path);
  if (!target) return refuse("not_found");
  const url = target.url;
  const headers: Record<string, string> = {};
  if (idem !== undefined) headers["idempotency-key"] = idem;
  const hasBody = method === "POST" && body !== undefined && body !== null;
  if (hasBody) headers["content-type"] = "application/json";
  try {
    const request = new Request(url, { method, headers, ...(hasBody ? { body: JSON.stringify(body) } : {}) });
    // The visitor the site is answering, from its own request's
    // cf-connecting-ip, as for a public call; null without one.
    const client = options.request instanceof Request ? await clientOf(env, options.request) : null;
    // The front gate, in buckets of their own: an outside client's is a hex
    // HMAC or "n", never one starting "same-deploy".
    if (env.INBOUND_GATE && !(await env.INBOUND_GATE.limit({ key: `${plugin}|same-deploy|${client ?? "n"}` })).success) return refuse("rate_limited", { "retry-after": "60" });
    return await admitted(request, env, plugin, target.path, { kind: "same-deploy", client, from }, {}, Date.now);
  } catch (err) {
    console.error(`inbound: ${errorMessage(err)}`);
    return refuse("unavailable");
  }
}

// A CORS preflight: allowed only for a plugin with public calls on and an
// origin it lists. Otherwise no CORS headers, so the browser stops there.
async function preflight(env: KernelEnv, plugin: string, request: Request): Promise<Response> {
  const origin = request.headers.get("origin");
  const setting = origin === null ? null : await publicSetting(env, plugin);
  if (origin === null || !setting?.enabled || !setting.origins.includes(origin)) return new Response(null, { status: 204, headers: { "cache-control": "no-store", vary: "Origin" } });
  return new Response(null, {
    status: 204,
    headers: { ...corsFor(origin), "access-control-allow-methods": "GET, POST", "access-control-allow-headers": "content-type", "access-control-max-age": "600", "cache-control": "no-store" },
  });
}

// One line per call that got in: method, path, status, time and who (the
// key's label or the origin), never the body. A failure carries the detail.
async function logCall(env: KernelEnv, plugin: string, req: InboundRequest, who: Who, out: InboundOutcome): Promise<void> {
  const by = who.kind === "key" ? `key "${who.label}"` : who.kind === "same-deploy" ? (who.from === "site-worker" ? "your site's Worker through the Hooks binding, without a key" : "your site's own code in the same deploy, without a key") : `a call without a key from ${who.origin}`;
  const ms = out.ms ?? 0;
  const data = { method: req.method, path: req.path, ms, ...(who.kind === "key" ? { key: who.label } : who.kind === "same-deploy" ? { via: who.from } : { origin: who.origin }) };
  try {
    if (out.ok) await pluginLog(env, plugin, "inbound.call", `${req.method} ${req.path} answered ${out.status} in ${ms} ms, through ${by}.`, { ...data, status: out.status });
    else {
      const status = REFUSALS[out.reason === "unreachable" ? "not_found" : out.reason === "input" ? "bad_request" : out.reason === "timeout" ? "gateway_timeout" : "bad_gateway"];
      // A request the action's inputSchema refused is the caller's, not a
      // failure of the plugin.
      await pluginLog(env, plugin, out.reason === "input" ? "inbound.refused" : "inbound.failed",`${req.method} ${req.path} through ${by} was answered ${status}: ${out.detail.slice(0, 1000)}`, { ...data, status, reason: out.reason });
    }
  } catch (err) {
    console.error(`inbound: could not write the log line for ${plugin}: ${errorMessage(err)}`);
  }
}
