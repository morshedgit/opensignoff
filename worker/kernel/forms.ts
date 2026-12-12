// The public form endpoint (issue #78, docs/public.md sections 5 and 7).
//
// Rendering. A page places a form with <os-form ref="<id>">. When the page is
// checked for publishing (pages.ts preparePage) the kernel renders the form
// from the plugin's installed declaration into the page's document, so the
// stored document, which the approver sees in the sign-off preview and which
// the publish digest covers, is the document visitors get. Each placed form
// is recorded as a snapshot (its declaration, the declaration's hash, the
// consent text and identity line shown). Only two things are added per
// request, inside the kernel's own <form> element: the render token and the
// UTM fields (section 6 leaves exactly those out of the digest). If the
// plugin's declaration later changes (an upgrade) or the plugin loses
// forms.collect, the form is served as the fixed line "This form is no
// longer available." and posts to it are 404: approved bytes are never
// re-rendered. An identity edit after publishing does not change a live
// page; the line shown stays the one approved, and the consent record stores
// what was shown.
//
// The path. Posts go to /_os/f/<plugin>/<formId>. Form ids are unique only
// inside one manifest, and generated plugins will all pick ids such as
// "contact" or "signup", so the plugin name is in the path instead of a
// refusal at install (issue #78 decision; see docs/public.md section 7).
//
// The endpoint runs the checks of section 7 in order, cheap first, D1 last:
//   1. public origin configured, Origin, content-type, content-length and the
//      body read with a hard 16 KiB cap (no I/O);
//   2. the body parsed: at most 30 names, none repeated, each value at most
//      5,000 characters (no I/O);
//   3. the render token (HMAC, form, age 3 s to 24 h) and the honeypot (no
//      I/O); a filled honeypot or a too-fast post gets the normal thank-you;
//   4. the Workers Rate Limiting bindings, a coarse front gate (no D1);
//   5. D1: one read (the page version is live, places the form, and the form
//      is still declared as rendered), then one batch for the fixed-window
//      counters, all keys or none, the deploy-wide daily cap among them
//      (issue #101);
//   6. the values against the declaration the page was rendered with, then
//      the writes: contact (public mode, crm.ts), timeline entry, consent
//      record, event; then the thank-you.
// No plugin code runs on a public request.
import { coreManifest } from "./things.ts";
import type { PublicForm, PublicFormField } from "../../contract/v0/types.ts";
import { DEFAULT_CONFIRM_TEXT, effectiveScopes, type Manifest } from "../../contract/v0/validate.ts";
import { appendHistory, normalizePhone, publicFormContact } from "./crm.ts";
import { claimConfirmSend, confirmConsent, CONFIRM_PATH, consentFor, formConsentStatement, pendingConsent, signConfirm, verifyConfirm } from "./consent.ts";
import { listedAt } from "./do-not-contact.ts";
import { outboundChannel } from "./outbound.ts";
import { errorMessage, testMode, type KernelEnv } from "./env.ts";
import { emitEvent } from "./events.ts";
import { normalizeEmail, unb64 } from "./identity.ts";
import { escAttr, escText } from "./page-sanitizer.ts";
import { database } from "./schema.ts";
import { notifyTeam } from "./team.ts";

export const FORM_PATH = "/_os/f/";
export const BODY_MAX_BYTES = 16 * 1024;
export const MAX_NAMES = 30;
export const VALUE_MAX_CHARS = 5000;
export const UTM_MAX_CHARS = 200;
export const MIN_AGE_MS = 3000;
export const MAX_AGE_MS = 24 * 3600_000;
const ENTRY_MAX_CHARS = 16_384;
export const UTM_NAMES = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"] as const;
const KERNEL_NAMES = new Set(["_os_t", "_os_hp", "_os_consent", ...UTM_NAMES]);
export const GONE_LINE = "This form is no longer available.";
export const COLLECT_SCOPE = "forms.collect";

// ---------------------------------------------------------------------------
// Declarations and snapshots
// ---------------------------------------------------------------------------

export function formsOf(m: unknown): PublicForm[] {
  return ((m as { public?: { forms?: PublicForm[] } } | null)?.public?.forms ?? []) as PublicForm[];
}

// Key order does not count (as validateUpgrade's changedForms).
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v !== null && typeof v === "object")
    return `{${Object.keys(v as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(v);
}

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
export const sha256Hex = async (text: string) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
export const declarationHash = (f: PublicForm) => sha256Hex(canonicalJson(f));

// The line the kernel appends under every consent checkbox (CASL).
export const identityLine = (i: { name: string; address: string }) => `${i.name}, ${i.address}. You can unsubscribe at any time.`;

export type FormSnapshot = {
  id: string;
  hash: string;
  declaration: PublicForm;
  // The consent text and identity line exactly as rendered, or null.
  consentText: string | null;
  identityLine: string | null;
};

// The texts a form renders, with where each comes from, for the sign-off's
// hidden-character list (pages.ts hiddenCharacters).
export function snapshotTexts(s: FormSnapshot): [string, string][] {
  const d = s.declaration;
  const out: [string, string][] = [
    [`form ${s.id} title`, d.title],
    [`form ${s.id} submitLabel`, d.submitLabel],
  ];
  for (const f of d.fields) {
    out.push([`form ${s.id} field ${f.name} label`, f.label]);
    for (const o of f.options ?? []) out.push([`form ${s.id} field ${f.name} option`, o]);
  }
  if (s.consentText !== null) out.push([`form ${s.id} consent`, s.consentText]);
  if (s.identityLine !== null) out.push([`form ${s.id} business identity`, s.identityLine]);
  return out;
}

const maxLengthOf = (f: PublicFormField) => f.maxLength ?? (f.contactField === "phone" ? 40 : 200);

const AUTOCOMPLETE: Record<string, string> = { name: "name", email: "email", phone: "tel" };

// The kernel's form markup. Only form elements (form, fieldset, legend,
// label, input, select, option, textarea, button), which plugin CSS cannot
// name, and no element a plugin may use (div, span, p, small, a, ...), so no
// plugin rule reaches it by position (PR #87 review). `n` numbers the
// placements on one page, so element ids stay unique.
export function renderForm(o: { origin: string; plugin: string; n: number; snapshot: FormSnapshot }): string {
  const d = o.snapshot.declaration;
  const id = (name: string) => `os-${o.n}-${name}`;
  let out = `<form class="os-form" method="post" action="${escAttr(`${o.origin}${FORM_PATH}${o.plugin}/${d.id}`)}" accept-charset="utf-8">`;
  out += `<fieldset class="os-fieldset"><legend class="os-legend">${escText(d.title)}</legend>`;
  for (const f of d.fields) {
    const req = f.required ? " required" : "";
    const label = escText(f.label) + (f.required ? " (required)" : "");
    if (f.type === "checkbox") {
      out += `<label class="os-check" for="${id(f.name)}"><input class="os-check-box" id="${id(f.name)}" name="${f.name}" type="checkbox" value="yes"${req}> ${label}</label>`;
      continue;
    }
    out += `<label class="os-label" for="${id(f.name)}">${label}</label>`;
    const ac = f.contactField ? ` autocomplete="${AUTOCOMPLETE[f.contactField]}"` : "";
    if (f.type === "textarea") out += `<textarea class="os-input" id="${id(f.name)}" name="${f.name}" maxlength="${maxLengthOf(f)}" rows="4"${req}></textarea>`;
    else if (f.type === "select") {
      out += `<select class="os-input" id="${id(f.name)}" name="${f.name}"${req}><option value="">Choose one</option>`;
      for (const opt of f.options ?? []) out += `<option value="${escAttr(opt)}">${escText(opt)}</option>`;
      out += "</select>";
    } else out += `<input class="os-input" id="${id(f.name)}" name="${f.name}" type="${f.type}" maxlength="${maxLengthOf(f)}"${ac}${req}>`;
  }
  out += `<label class="os-hp" for="${id("_os_hp")}">Leave this field empty</label><input class="os-hp" id="${id("_os_hp")}" name="_os_hp" type="text" tabindex="-1" autocomplete="off">`;
  if (o.snapshot.consentText !== null) {
    out += `<label class="os-consent" for="${id("_os_consent")}"><input class="os-consent-box" id="${id("_os_consent")}" name="_os_consent" type="checkbox" value="yes"> ${escText(o.snapshot.consentText)}</label>`;
    out += `<label class="os-identity" for="${id("_os_consent")}">${escText(o.snapshot.identityLine ?? "")}</label>`;
  }
  out += `<button class="os-submit" type="submit">${escText(d.submitLabel)}</button></fieldset></form>`;
  return out;
}

const placeholder = (id: string) => `<os-form ref="${id}"></os-form>`;

// Renders every placed form into the document (publish time). `declared` is
// the plugin's installed declarations; `identity` the business identity
// (required by the caller's checks for a consent form). Returns the new
// document and one snapshot per placed form.
export async function renderPageForms(o: {
  document: string;
  forms: readonly string[];
  plugin: string;
  origin: string;
  declared: Map<string, PublicForm>;
  identity: { name: string; address: string } | null;
}): Promise<{ document: string; snapshots: FormSnapshot[] }> {
  const snapshots: FormSnapshot[] = [];
  for (const id of o.forms) {
    const declaration = o.declared.get(id);
    if (!declaration) throw new Error(`form ${id} is not declared`);
    snapshots.push({
      id,
      hash: await declarationHash(declaration),
      declaration,
      consentText: declaration.consent ? declaration.consent.text : null,
      identityLine: declaration.consent && o.identity ? identityLine(o.identity) : null,
    });
  }
  const bySnap = new Map(snapshots.map((s) => [s.id, s]));
  // The body only: plugin CSS (in <style>) may hold any text in a string,
  // but the body is the kernel's serialization, where a plugin's "<" is
  // always written "&lt;", so "<os-form" there is always a placeholder.
  const { head, body } = splitDocument(o.document);
  let n = 0;
  const rendered = body.replace(/<os-form ref="([a-z][a-z0-9-]{0,39})"><\/os-form>/g, (_m, id: string) => {
    const s = bySnap.get(id);
    return s ? renderForm({ origin: o.origin, plugin: o.plugin, n: ++n, snapshot: s }) : placeholder(id);
  });
  return { document: head + rendered, snapshots };
}

// The document's head (through the end of the kernel's one <style>) and
// body. Plugin CSS cannot contain "</", so the first "</style>" is the end
// of the kernel's style element.
function splitDocument(doc: string): { head: string; body: string } {
  const end = doc.indexOf("</style>");
  const at = end < 0 ? 0 : end + "</style>".length;
  return { head: doc.slice(0, at), body: doc.slice(at) };
}

// Whether a live page's form may still be served and posted to: the plugin
// still holds forms.collect and declares the form exactly as rendered.
export async function formStillValid(snapshot: FormSnapshot, manifest: Manifest | null): Promise<boolean> {
  if (!manifest || !effectiveScopes(manifest.scopes ?? []).includes(COLLECT_SCOPE)) return false;
  const current = formsOf(manifest).find((f) => f.id === snapshot.id);
  return current !== undefined && (await declarationHash(current)) === snapshot.hash;
}

const FORM_TAG = /<form class="os-form" method="post" action="[^"]*\/_os\/f\/[a-z0-9-]+\/([a-z0-9-]+)" accept-charset="utf-8">([\s\S]*?)<\/form>/g;

// Serve time: the stored document with, inside each kernel <form>, the
// render token and the UTM fields from the page URL; a form that is no
// longer valid becomes the fixed kernel line. Nothing else changes.
export async function serveForms(
  env: Pick<KernelEnv, "VAULT_KEY">,
  o: { document: string; plugin: string; versionId: string; snapshots: FormSnapshot[]; manifest: Manifest | null; utm: URLSearchParams; now?: number },
): Promise<string> {
  if (o.snapshots.length === 0) return o.document;
  const now = o.now ?? Date.now();
  const valid = new Map<string, boolean>();
  const manifest = o.plugin === "core" ? await coreManifest(env as KernelEnv) : o.manifest;
  for (const s of o.snapshots) valid.set(s.id, await formStillValid(s, manifest));
  const tokens = new Map<string, string>();
  for (const s of o.snapshots) if (valid.get(s.id)) tokens.set(s.id, await signToken(env, { plugin: o.plugin, formId: s.id, versionId: o.versionId, at: now, thanks: s.declaration.thanksPath ?? "" }));
  let hidden = "";
  for (const name of UTM_NAMES) {
    const v = cleanUtm(o.utm.get(name));
    if (v) hidden += `<input type="hidden" name="${name}" value="${escAttr(v)}">`;
  }
  const { head, body } = splitDocument(o.document);
  return (
    head +
    body.replace(FORM_TAG, (whole, id: string) => {
      if (!valid.get(id)) return `<p class="os-form-gone">${GONE_LINE}</p>`;
      const open = whole.indexOf(">") + 1;
      return whole.slice(0, open) + `<input type="hidden" name="_os_t" value="${escAttr(tokens.get(id)!)}">` + hidden + whole.slice(open);
    })
  );
}

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
function cleanUtm(v: string | null): string | null {
  if (v === null) return null;
  const s = v.replace(new RegExp(CONTROL.source, "g"), "").slice(0, UTM_MAX_CHARS);
  return s === "" ? null : s;
}

// ---------------------------------------------------------------------------
// Keys derived from VAULT_KEY (HKDF, one label each)
// ---------------------------------------------------------------------------

const TOKEN_LABEL = "opensignoff-form-token-v1";
const CLIENT_LABEL = "opensignoff-form-client-v1";
const keyCache = new Map<string, Promise<CryptoKey>>();

export function derivedKey(env: Pick<KernelEnv, "VAULT_KEY">, label: string): Promise<CryptoKey> {
  const secret = env.VAULT_KEY?.trim();
  if (!secret) return Promise.reject(new Error("the vault key (VAULT_KEY) is not configured; form tokens cannot be signed"));
  const cacheKey = `${label}\n${secret}`;
  let p = keyCache.get(cacheKey);
  if (!p) {
    p = (async () => {
      const base = await crypto.subtle.importKey("raw", unb64(secret), "HKDF", false, ["deriveKey"]);
      return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: new TextEncoder().encode(label) }, base, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign", "verify"]);
    })();
    p.catch(() => keyCache.delete(cacheKey));
    keyCache.set(cacheKey, p);
  }
  return p;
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

// v1.<pageVersionId>.<renderedAt ms>.<thanksPath or empty>.<HMAC>, the HMAC
// over the plugin, form id, version, time and thanks path. The page version
// binds the token to the exact document (and so the consent text) the
// visitor saw; the thanks path lets a honeypot or too-fast post get the
// normal thank-you with no I/O.
export type TokenClaims = { plugin: string; formId: string; versionId: string; at: number; thanks: string };
const tokenMessage = (c: TokenClaims) => new TextEncoder().encode(`v1\n${c.plugin}\n${c.formId}\n${c.versionId}\n${c.at}\n${c.thanks}`);
const TOKEN_RE = /^v1\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(\d{13})\.((?:\/[a-z0-9-]+)*)\.([A-Za-z0-9_-]{43})$/;

export async function signToken(env: Pick<KernelEnv, "VAULT_KEY">, c: TokenClaims): Promise<string> {
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await derivedKey(env, TOKEN_LABEL), tokenMessage(c)));
  return `v1.${c.versionId}.${c.at}.${c.thanks}.${b64url(sig)}`;
}

export async function verifyToken(env: Pick<KernelEnv, "VAULT_KEY">, plugin: string, formId: string, token: string | undefined): Promise<TokenClaims | null> {
  if (token === undefined || token.length > 300) return null;
  const m = TOKEN_RE.exec(token);
  if (!m) return null;
  const sig = unb64url(m[4]);
  if (!sig) return null;
  const claims: TokenClaims = { plugin, formId, versionId: m[1], at: Number(m[2]), thanks: m[3] };
  return (await crypto.subtle.verify("HMAC", await derivedKey(env, TOKEN_LABEL), sig, tokenMessage(claims))) ? claims : null;
}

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
export async function gateKeys(env: Pick<KernelEnv, "VAULT_KEY">, plugin: string, formId: string, address: string | null): Promise<{ client: string; form: string | null }> {
  const form = await clientHash(env, `form:${plugin}/${formId}`);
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

// The two statements of the counter batch (docs/public.md section 7): every
// row exists, then one guarded UPDATE that moves every key or none. The guard
// reads every key and the update writes every key in the same statement, so
// two posts at once cannot both take the last slot. `placed`, when given,
// adds to the guard that the page version is live and places the form, so a
// post for a form no longer on a live page increments nothing.
export function counterStatements(db: D1Database, keys: CounterKey[], placed: { versionId: string; plugin: string; formId: string } | null): D1PreparedStatement[] {
  const pairs = keys.map(() => "(?, ?)").join(", ");
  const pairArgs = keys.flatMap((k) => [k.key, k.windowStart]);
  const insert = db
    .prepare(`INSERT OR IGNORE INTO form_counters (key, window_start, lim, n, ends_at) VALUES ${keys.map(() => "(?, ?, ?, 0, ?)").join(", ")}`)
    .bind(...keys.flatMap((k) => [k.key, k.windowStart, k.lim, k.endsAt]));
  const placedSql = placed
    ? " AND EXISTS (SELECT 1 FROM pages p JOIN page_versions v ON v.id = p.version_id WHERE p.version_id = ? AND v.plugin = ? AND EXISTS (SELECT 1 FROM json_each(v.forms) WHERE value = ?))"
    : "";
  const update = db
    .prepare(
      `UPDATE form_counters SET n = n + 1 WHERE (key, window_start) IN (VALUES ${pairs}) AND NOT EXISTS (SELECT 1 FROM form_counters WHERE (key, window_start) IN (VALUES ${pairs}) AND n >= lim)${placedSql} RETURNING key`,
    )
    .bind(...pairArgs, ...pairArgs, ...(placed ? [placed.versionId, placed.plugin, placed.formId] : []));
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
  const res = await db.batch(counterStatements(db, keys, null));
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
  "form.unknown": { status: 404, text: `${GONE_LINE}\n` },
  "form.invalid": { status: 400, text: "Some answers need another look:\n" },
  "form.entry-too-large": { status: 413, text: "Your answers are too long to save. Please shorten them and try again.\n" },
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

const thanks = (path: string) => (path ? new Response(null, { status: 303, headers: { location: path, "cache-control": "no-store" } }) : new Response(THANKS_HTML, { headers: THANKS_HEADERS }));

// ---------------------------------------------------------------------------
// The endpoint
// ---------------------------------------------------------------------------

export interface FormEnv extends Pick<KernelEnv, "DB" | "VAULT_KEY" | "SPIKE_ROUTES" | "TEST_FORM_LIMITS"> {
  PUBLIC_ORIGIN?: string;
  FORM_CLIENT_GATE?: RateLimit;
  FORM_GATE?: RateLimit;
}

let lastNoIpLog = 0;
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

export async function handleFormPost(request: Request, env: FormEnv, plugin: string, formId: string, origin: string, opts: { now?: () => number } = {}): Promise<Response> {
  const now = opts.now ?? Date.now;
  // 1. Origin, content-type, length, body with a hard cap. No I/O.
  const o = request.headers.get("origin");
  if (o !== null && o !== "null" && o !== origin) return refuse("form.origin");
  const type = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (type !== "application/x-www-form-urlencoded") return refuse("form.content-type");
  const declared = request.headers.get("content-length");
  if (declared !== null && !(Number(declared) <= BODY_MAX_BYTES)) return refuse("form.too-large");
  const bytes = await readCapped(request);
  if (bytes === null) return refuse("form.too-large");

  // 2. Parse. No I/O.
  const text = new TextDecoder().decode(bytes);
  const params = new URLSearchParams(text);
  const values = new Map<string, string>();
  for (const [k, v] of params) {
    if (values.has(k) || values.size >= MAX_NAMES || v.length > VALUE_MAX_CHARS || k.length > 64) return refuse("form.malformed");
    values.set(k, v);
  }

  // 3. Token and honeypot. No I/O (the key is cached per isolate).
  const claims = await verifyToken(env, plugin, formId, values.get("_os_t"));
  if (!claims) return refuse("form.token");
  const age = now() - claims.at;
  if (age > MAX_AGE_MS || age < -60_000) return refuse("form.expired");
  if ((values.get("_os_hp") ?? "") !== "" || age < MIN_AGE_MS) return thanks(claims.thanks);

  // 4. The front gate: the Workers Rate Limiting bindings. No D1. The client
  // key first, the form key only when it passes, so a client over its own
  // gate does not use up the form's. IP-less posts have their own key.
  const address = clientAddress(request.headers.get("cf-connecting-ip"));
  const formKey = `${plugin}/${formId}`;
  const client = address === null ? null : await clientHash(env, address);
  if (address === null && now() - lastNoIpLog > 3600_000) {
    lastNoIpLog = now();
    console.log("form endpoint: a post arrived without a client IP (cf-connecting-ip); it counts in the form's no-IP bucket");
  }
  if (env.FORM_CLIENT_GATE && env.FORM_GATE) {
    const g = await gateKeys(env, plugin, formId, address);
    if (!(await env.FORM_CLIENT_GATE.limit({ key: g.client })).success) return refuse("form.rate", "", { "retry-after": "60" });
    if (g.form !== null && !(await env.FORM_GATE.limit({ key: g.form })).success) return refuse("form.rate", "", { "retry-after": "60" });
  } else if (!warnedNoGate) {
    warnedNoGate = true;
    console.error("form endpoint: the rate limiting bindings FORM_CLIENT_GATE and FORM_GATE are missing; only the D1 counters limit posts");
  }

  // 5. D1: first one read, the page version the token names (live, placing
  // this form, rendered as the plugin still declares it, the plugin still
  // holding forms.collect), so a post for a form that is gone moves no
  // counter; then one batch for the counters, every key or none. The batch's
  // guard checks again that the version is live and places the form, for a
  // page taken down in between.
  const db = await database(env);
  const page = await db
    .prepare(
      "SELECT v.path AS path, v.forms AS forms, v.form_snapshots AS snapshots, pl.manifest AS manifest, (SELECT 1 FROM pages WHERE path = ?) AS thanks_live FROM pages p JOIN page_versions v ON v.id = p.version_id LEFT JOIN plugins pl ON pl.name = v.plugin WHERE p.version_id = ? AND v.plugin = ?",
    )
    .bind(claims.thanks, claims.versionId, plugin)
    .first<{ path: string; forms: string; snapshots: string; manifest: string | null; thanks_live: number | null }>();
  if (!page || !(JSON.parse(page.forms) as string[]).includes(formId)) return refuse("form.unknown");
  const snapshot = (JSON.parse(page.snapshots) as FormSnapshot[]).find((s) => s.id === formId);
  if (!snapshot || !(await formStillValid(snapshot, plugin === "core" ? await coreManifest(env as KernelEnv) : page.manifest ? (JSON.parse(page.manifest) as Manifest) : null))) return refuse("form.unknown");
  const t = now();
  const keys = counterKeys(formLimits(env), formKey, client, t);
  const [, updRes] = await db.batch(counterStatements(db, keys, { versionId: claims.versionId, plugin, formId }));
  const moved = (updRes.results as { key: string }[]).length;
  if (moved !== keys.length) {
    if (moved !== 0) console.error(`form endpoint: ${moved} of ${keys.length} counters moved for ${formKey}; refused`);
    // None moved and the version is gone now: taken down in between.
    if (moved === 0 && !(await db.prepare("SELECT 1 FROM pages WHERE version_id = ?").bind(claims.versionId).first())) return refuse("form.unknown");
    return overLimit(env, db, keys, plugin, formId, t);
  }

  // 6. The values against the declaration this page was rendered with (the
  // installed one, checked just above), then the writes.
  const decl = snapshot.declaration;
  const known = new Set([...decl.fields.map((f) => f.name), ...KERNEL_NAMES]);
  const problems: string[] = [];
  for (const k of values.keys()) if (!known.has(k)) return refuse("form.malformed");
  const consent = values.get("_os_consent");
  if (consent !== undefined && (consent !== "yes" || snapshot.consentText === null)) return refuse("form.malformed");
  const answers: Record<string, string | boolean> = {};
  const contact: { name?: string; email?: string; phone?: string } = {};
  for (const f of decl.fields) {
    const raw = values.get(f.name);
    if (f.type === "checkbox") {
      if (raw !== undefined && raw !== "yes") problems.push(`${f.label}: tick the box or leave it empty.`);
      else if (f.required && raw === undefined) problems.push(`${f.label}: this box must be ticked.`);
      else answers[f.name] = raw === "yes";
      continue;
    }
    const v = (raw ?? "").trim();
    if (v === "") {
      if (f.required) problems.push(`${f.label}: this is required.`);
      continue;
    }
    if (v.length > maxLengthOf(f)) problems.push(`${f.label}: at most ${maxLengthOf(f)} characters.`);
    else if (CONTROL.test(v) || (f.type !== "textarea" && /[\r\n\t]/.test(v))) problems.push(`${f.label}: holds characters that are not allowed.`);
    else if (f.type === "email" && !normalizeEmail(v)) problems.push(`${f.label}: this is not an email address.`);
    else if (f.type === "tel" && !normalizePhone(v)) problems.push(`${f.label}: a phone number has 7 to 15 digits.`);
    else if (f.type === "select" && !(f.options ?? []).includes(v)) problems.push(`${f.label}: choose one of the options.`);
    else {
      answers[f.name] = v;
      if (f.contactField) contact[f.contactField] = v;
    }
  }
  const utm: Record<string, string> = {};
  for (const n of UTM_NAMES) {
    const v = values.get(n);
    if (v === undefined || v === "") continue;
    if (v.length > UTM_MAX_CHARS || CONTROL.test(v)) return refuse("form.malformed");
    utm[n] = v;
  }
  if (problems.length === 0 && contact.email === undefined && contact.phone === undefined) {
    const ways = decl.fields.filter((f) => f.contactField === "email" || f.contactField === "phone").map((f) => f.label);
    problems.push(`${ways.join(" or ")}: fill in at least one, so the business can reach you.`);
  }
  if (problems.length) return refuse("form.invalid", problems.map((p) => `- ${p}\n`).join(""));

  const consented = consent === "yes";
  const consentShown = consented ? `${snapshot.consentText}\n${snapshot.identityLine ?? ""}` : null;
  const entryFor = (differences: string[]) => ({
    formId,
    pagePath: page.path,
    pageVersionId: claims.versionId,
    values: answers,
    utm,
    consent: consented,
    ...(differences.length ? { differences } : {}),
  });
  // The entry must fit the timeline's 16 KiB before anything is written. The
  // differences are not known yet (they need the contact), so the check uses
  // their largest possible size: the submitted values against a stored name
  // of 200 characters that JSON escapes to six each, and a stored email and
  // phone at their longest.
  const worst = [
    `submitted name ${contact.name ?? ""}, stored name ${"\u0001".repeat(200)}`,
    `submitted email ${contact.email ?? ""}, stored email ${'"'.repeat(254)}`,
    `submitted phone ${contact.phone ?? ""} (it belongs to another contact), stored phone ${"0".repeat(16)}`,
  ];
  if (JSON.stringify(entryFor(worst)).length > ENTRY_MAX_CHARS) return refuse("form.entry-too-large");

  const who = await publicFormContact(env as KernelEnv, plugin, { ...contact, tags: decl.tags ?? [] });
  const data = entryFor(who.differences.map((d) => d.note));
  await appendHistory(env as KernelEnv, plugin, who.contactId, { kind: "form.submitted", summary: `Form ${decl.title} sent from the page ${page.path}`.slice(0, 1000), data }, null, "form");
  if (consentShown !== null) {
    // Issue #157: a form's consent covers email, so it is recorded only when
    // the contact's email is the one typed (a contact matched by phone keeps
    // its own email, crm.ts publicFormContact). With double opt-in (the
    // default) it stays pending until the person confirms it.
    const typed = contact.email !== undefined ? normalizeEmail(contact.email) : null;
    const stored = typed === null ? null : ((await db.prepare("SELECT email FROM contacts WHERE id = ?").bind(who.contactId).first<{ email: string | null }>())?.email ?? null);
    if (typed !== null && stored === typed) {
      // A contact who withdrew is always asked to confirm: a ticked box on a
      // form without double opt-in must not undo a withdrawal (PR #175).
      const pending = decl.consent!.doubleOptIn !== false || (await withdrawn(env as KernelEnv, who.contactId));
      const id = crypto.randomUUID();
      const at = new Date(t).toISOString();
      await db.batch([
        db
          .prepare("INSERT INTO consents (id, contact_id, purpose, text, text_sha256, method, plugin, form_id, page_path, page_version_id, given_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
          .bind(id, who.contactId, decl.consent!.purpose, consentShown, await sha256Hex(consentShown), pending ? "given through a public form, not confirmed yet (double opt-in)" : "given through a public form, not confirmed", plugin, formId, page.path, claims.versionId, at),
        formConsentStatement(db, { id, contactId: who.contactId, plugin, pending, at }),
      ]);
      if (pending) await sendConfirmation(env as KernelEnv, { consentId: id, contactId: who.contactId, to: typed, plugin, origin, snapshot, now: t });
    }
  }
  if (decl.event) {
    try {
      await emitEvent(env as KernelEnv, plugin, decl.event, { contactId: who.contactId, formId, pagePath: page.path, values: { kind: "untrusted_data", value: answers, source: "form" }, utm: { kind: "untrusted_data", value: utm, source: "form" }, consent: consented }, plugin, null);
    } catch (err) {
      // The submission is saved; only the event is lost.
      console.error(`form endpoint: the event ${decl.event} of ${formKey} was not emitted: ${errorMessage(err)}`);
    }
  }
  return thanks(page.thanks_live ? claims.thanks : "");
}

// ---------------------------------------------------------------------------
// Double opt-in (issue #157; owner 2026-12-11 Q5)
// ---------------------------------------------------------------------------

// The confirmation email. No ticket: its wording was approved once, with the
// form (the declaration's confirmText, or the kernel's line below, and the
// identity line shown on the form). The kernel adds the link and the closing
// lines. Sent at most once a day per contact (claimConfirmSend), and only
// through an email OutboundChannel: none is connected yet (Cloudflare Email
// is issue #156), so outside the test harness the consent stays pending and
// nothing is sent.
// DEFAULT_CONFIRM_TEXT (contract validate.ts) when the form declares none.
export function confirmationMessage(o: { contactId: string; confirmText: string | undefined; identityLine: string | null; link: string }) {
  const body = [
    o.confirmText ?? DEFAULT_CONFIRM_TEXT,
    "",
    "To confirm, open this link and press Confirm:",
    o.link,
    "",
    "If you did not ask for this, ignore this email. Nothing more is sent to you unless you confirm.",
    ...(o.identityLine ? ["", o.identityLine] : []),
  ].join("\n");
  return { contactId: o.contactId, channel: "email" as const, subject: "Please confirm your sign-up", body };
}

async function sendConfirmation(env: KernelEnv, o: { consentId: string; contactId: string; to: string; plugin: string; origin: string; snapshot: FormSnapshot; now: number }): Promise<void> {
  try {
    const ch = await outboundChannel(env, "email");
    if (!ch) {
      console.log("form endpoint: no email channel is connected, so the double opt-in confirmation was not sent; the consent stays pending");
      return;
    }
    // An address deleted on request (issue #163) gets no confirmation: its
    // sign-up could never count, so asking would only message it again.
    if ((await listedAt(env, "email", o.to)) !== null) {
      console.log("form endpoint: the address is on the do-not-contact list, so no double opt-in confirmation was sent");
      return;
    }
    if (!(await claimConfirmSend(env, o.consentId, o.contactId, o.now))) return;
    const link = `${o.origin}${CONFIRM_PATH}${await signConfirm(env, o.consentId, o.now)}`;
    const message = confirmationMessage({ contactId: o.contactId, confirmText: o.snapshot.declaration.consent?.confirmText, identityLine: o.snapshot.identityLine, link });
    // A sign-up confirmation counts as transactional for the suppression
    // list (issue #162): only a hard bounce stops it.
    const sent = await ch.send(o.to, message, { approvalId: null, plugin: o.plugin, purpose: "transactional" });
    if (!sent.ok) console.error(`form endpoint: the confirmation email was refused by ${ch.name}; the consent stays pending`);
  } catch (err) {
    // The submission is saved; only the confirmation is lost.
    console.error(`form endpoint: the confirmation email was not sent: ${errorMessage(err)}`);
  }
}

// GET /_os/c/<token> shows a page with a Confirm button and changes nothing,
// because mail scanners open links; POST /_os/c/<token> confirms, once.
const CONFIRM_PAGE = (title: string, body: string) =>
  `<!DOCTYPE html>\n<html>\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>${title}</title>\n</head>\n<body>\n<h1>${title}</h1>\n${body}\n</body>\n</html>\n`;

export function confirmHeaders(origin: string): Record<string, string> {
  return {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": `default-src 'none'; form-action ${origin}${CONFIRM_PATH}; base-uri 'none'; frame-ancestors 'none'; sandbox allow-forms`,
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cache-control": "no-store",
  };
}

export async function handleConfirm(request: Request, env: FormEnv, token: string, origin: string, now = Date.now()): Promise<Response> {
  const page = (status: number, title: string, body: string) => new Response(CONFIRM_PAGE(title, body), { status, headers: confirmHeaders(origin) });
  const gone = () => page(404, "Link not valid", "<p>This confirmation link is not valid or has expired.</p>");
  const consentId = await verifyConfirm(env, token, now);
  if (!consentId) return gone();
  const found = await pendingConsent(env, consentId);
  if (!found) return gone();
  if (request.method === "POST") {
    const o = request.headers.get("origin");
    if (o !== null && o !== "null" && o !== origin) return refuse("form.origin");
    if (await confirmConsent(env, consentId, now)) {
      await appendHistory(env as KernelEnv, "core", found.contactId, { kind: "consent.confirmed", summary: "Confirmed the sign-up for marketing email (double opt-in)", data: { consentId } });
    }
    return page(200, "Thank you", "<p>Your sign-up is confirmed.</p>");
  }
  if (found.state === "active") return page(200, "Already confirmed", "<p>Your sign-up is already confirmed.</p>");
  return page(200, "Confirm your sign-up", `<form method="post" action="${escAttr(`${origin}${CONFIRM_PATH}${token}`)}"><button type="submit">Confirm</button></form>`);
}

// A post refused by the counters: say when to retry, tell the Owners once
// per form per day when the form itself hit its hourly or daily cap, and
// once per UTC day when the deploy-wide daily cap was reached (issue #101).
// Each notice is claimed with an INSERT OR IGNORE marker row keyed by the
// day, so posts refused at the same moment send it once.
async function overLimit(env: FormEnv, db: D1Database, keys: CounterKey[], plugin: string, formId: string, now: number): Promise<Response> {
  const rows = await counterRows(db, keys);
  const hit = rows.filter((r) => r.n >= r.lim);
  const retry = Math.max(1, ...hit.map((r) => Math.ceil((r.ends_at - now) / 1000)));
  if (hit.some((r) => r.key.startsWith("fh:") || r.key.startsWith("fd:"))) {
    try {
      const day = Math.floor(now / 86400_000) * 86400_000;
      const r = await db
        .prepare("INSERT OR IGNORE INTO form_counters (key, window_start, lim, n, ends_at) VALUES (?, ?, 1, 1, ?)")
        .bind(`notice:${plugin}/${formId}`, day, day + 86400_000)
        .run();
      if (r.meta.changes > 0) {
        const which = hit.some((r) => r.key.startsWith("fd:")) ? "daily" : "hourly";
        await notifyTeam(env as KernelEnv, "core", {
          title: `The form ${formId} reached its ${which} limit`,
          body: `The form ${formId} of plugin ${plugin} received as many submissions as its ${which} limit allows, so further submissions are refused until the limit resets. This can be a flood of automated posts. You get this notice at most once a day per form.`,
        });
      }
    } catch (err) {
      console.error(`form endpoint: could not send the limit notice for ${plugin}/${formId}: ${errorMessage(err)}`);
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

async function withdrawn(env: KernelEnv, contactId: string): Promise<boolean> {
  const c = await consentFor(env, contactId, "email");
  return !c.valid && c.status === "withdrawn";
}
