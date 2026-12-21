// Issue #436: lists a plugin provides for flow emails. A plugin declares
// `lists: [{ name, title, fields: [{ name, type: text | url | image }], max,
// action }]` in its manifest; a flow email shows one with a
// {{#list.<plugin>.<name>}} section (contract/v0/flow.ts). The kernel knows
// nothing of what a list holds (posts, events, products, slots): it calls
// the provider, checks what comes back against the declaration, and caches
// it.
//
// - The rule is frozen at the ask (sends.ts): the provider plugin, the list's
//   declaration (name, title, fields, max, action; not the plugin's
//   version) and the count. An upgrade that changes the declaration, or an
//   uninstall, ends the approval (endListApprovals, and approvalHolds before
//   every email).
// - The call: the declared action (a query), with input {} and origin
//   "list": no person, no contact, nothing about who the email is for. At
//   most LIST_CALL_MS; a refusal, a throw or a timeout is a failed call.
// - The check (checkItems): the result is { items: [...] } of at most
//   LIST_RESULT_MAX_BYTES as JSON, else the call failed. Items past the
//   declared max are left out. In each item, every declared field is a
//   string or absent ("" then); a text has its hidden characters removed,
//   its spaces folded, every web address replaced by "[link removed]" and
//   is cut to TEXT_MAX; a url or an image is "" or an
//   https address without a user name or password, at most URL_MAX. An item
//   with a value of another type, or an address that does not pass, is
//   left out whole. Fields not declared are dropped. renderFlowEmail
//   escapes every value in the html, and the ask refuses a text field
//   inside an HTML tag, so only a checked https address goes in an
//   attribute.
// - The cache (list_cache, one row per list and declaration): a call that
//   worked serves every email for LIST_TTL_MS. After that one caller claims
//   the next call (a conditional write, so emails going at once make one
//   call) and the others use the last good items; a failed call is tried
//   again after LIST_RETRY_MS at the soonest. When the provider fails, the
//   last good items are used for up to LIST_STALE_MS (7 days). A caller
//   that loses the claim with nothing kept waits about LIST_WAIT_MS for the
//   other call. With no items, the section is left out of the email (the
//   rest of it still goes), and the plugin log says why once a day per
//   approval (sends.ts): stale, another call in flight, or the provider
//   failed.
import { HIDDEN_CLASS } from "../../contract/v0/hidden.ts";
import { LIST_ITEMS_MAX, SCRIPT_ADDRESS, type ListItem } from "../../contract/v0/flow.ts";
import type { ListProviderDecl, Manifest } from "../../contract/v0/validate.ts";
import { errorMessage, plugins, sha256, type KernelEnv } from "./env.ts";
import { database } from "./schema.ts";

export const LIST_TTL_MS = 10 * 60_000;
export const LIST_RETRY_MS = 60_000;
export const LIST_STALE_MS = 7 * 24 * 60 * 60_000;
export const LIST_WAIT_MS = 1_000;
export const LIST_CALL_MS = 10_000;
export const LIST_RESULT_MAX_BYTES = 64 * 1024;
export const TEXT_MAX = 500;
export const URL_MAX = 2_000;

// A list as an approval froze it: the provider, its declaration and how
// many items the flow shows.
export type FrozenList = ListProviderDecl & { plugin: string; count: number };
export const listRef = (l: { plugin: string; name: string }) => `${l.plugin}.${l.name}`;

// The declaration as compared and frozen: the same whatever the plugin's
// version or the order of its keys.
export const declOf = (d: ListProviderDecl): ListProviderDecl => ({ name: d.name, title: d.title, fields: d.fields.map((f) => ({ name: f.name, type: f.type })), max: d.max, action: d.action });
export const sameDecl = (a: ListProviderDecl, b: ListProviderDecl): boolean => JSON.stringify(declOf(a)) === JSON.stringify(declOf(b));
export const declaredList = (m: Manifest | null, name: string): ListProviderDecl | null => (m?.lists ?? []).find((l) => l.name === name) ?? null;

// Why a frozen list no longer holds, in the kernel's words, or null.
export async function listChange(env: KernelEnv, l: FrozenList): Promise<string | null> {
  const m = await plugins(env, l.plugin).manifest();
  if (!m) return `Plugin ${l.plugin}, which provides the list ${listRef(l)} its emails show, is no longer installed, so nothing more is sent under it.`;
  const d = declaredList(m, l.name);
  if (!d) return `Plugin ${l.plugin} no longer provides the list ${listRef(l)} its emails show, so nothing more is sent under it.`;
  if (!sameDecl(d, l)) return `Plugin ${l.plugin} changed the list ${listRef(l)} its emails show (its fields, its most items or its action), so nothing more is sent under it. Ask again.`;
  return null;
}

// ---------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------

const HIDDEN = new RegExp(HIDDEN_CLASS, "gu");

// A list's text, as plain text that can never become a link: hidden
// characters out, spaces folded, and every web address in it replaced by
// "[link removed]", so neither the email nor its link tracking makes one
// of it: "scheme://..." and "http:/\..." forms (a browser reads a
// backslash in an address as "/"), "//host", "\\host", "/\host" and "\/host"
// (whatever follows, hex and decimal number hosts included), "www.",
// "name@host", an IPv4 address, and a bare host (labels joined by a full
// stop, including the ideographic and full-width ones, ending in a label
// of at least two letters): of three labels or more, with or without a
// port and a path ("a.b.example"), or of two with a port or a path
// ("evil.example/login"). Two labels alone stay (issue #442): "Node.js",
// "ASP.NET" and "Vue.js" read as names, and no list of real endings tells
// them from a host. "Version 2.0" and "Mr. Smith" stay; so does "e.g.".
const DOT = "[.\u3002\uFF0E\uFF61]";
const LABEL = "[a-z0-9](?:[a-z0-9-]*[a-z0-9])?";
const ADDRESSES = new RegExp(
  [
    "[a-z][a-z0-9+.-]*:[\\/\\\\]{2}\\S*",
    "(?:https?|ftp|wss?|file):[\\/\\\\]\\S*",
    "[\\/\\\\]{2}\\S+",
    "\\bwww" + DOT + "\\S*",
    "[^\\s@]+@[^\\s@]+" + DOT + "[^\\s@]+",
    "(?<![\\w.])\\d{1,3}(?:" + DOT + "\\d{1,3}){3}(?::\\d+)?(?:[\\/?#]\\S*)?",
    "(?<![\\w@.-])(?:" + LABEL + DOT + "){2,}[a-z]{2,}(?![\\w-])(?::\\d+)?(?:[\\/?#]\\S*)?",
    "(?<![\\w@.-])" + LABEL + DOT + "[a-z]{2,}(?![\\w-])(?::\\d+(?:[\\/?#]\\S*)?|\\/\\S*|[?#]\\S+)",
  ].join("|"),
  "giu",
);
export function cleanText(raw: string): string {
  const t = raw.replace(HIDDEN, " ").replace(/\s+/g, " ").trim().replace(ADDRESSES, "[link removed]");
  const chars = Array.from(t);
  return chars.length > TEXT_MAX ? `${chars.slice(0, TEXT_MAX - 1).join("").trimEnd()}\u2026` : t;
}

// An https address without a user name or password: its href, or null.
// Issue #460: `http` also takes an http address (an event's url value).
export function httpsAddress(raw: string, http = false): string | null {
  if (raw.length > URL_MAX || new RegExp(HIDDEN_CLASS, "u").test(raw) || raw !== raw.trim()) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if ((u.protocol !== "https:" && !(http && u.protocol === "http:")) || u.username || u.password || !u.hostname) return null;
  return u.href.length <= URL_MAX ? u.href : null;
}

// What a provider gave, checked against its declaration: the items, or null
// when it is not a list at all (the call failed).
export function checkItems(result: unknown, decl: ListProviderDecl): ListItem[] | null {
  let size: number;
  try {
    size = new TextEncoder().encode(JSON.stringify(result) ?? "").length;
  } catch {
    return null;
  }
  if (size > LIST_RESULT_MAX_BYTES) return null;
  const items = result && typeof result === "object" && !Array.isArray(result) ? (result as { items?: unknown }).items : undefined;
  if (!Array.isArray(items)) return null;
  const out: ListItem[] = [];
  for (const raw of items) {
    if (out.length >= Math.min(decl.max, LIST_ITEMS_MAX)) break;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const item: Record<string, string> = {};
    let ok = true;
    for (const f of decl.fields) {
      const v = (raw as Record<string, unknown>)[f.name];
      if (v === undefined || v === null || v === "") {
        item[f.name] = "";
        continue;
      }
      if (typeof v !== "string") {
        ok = false;
        break;
      }
      if (f.type === "text") {
        // A script or data address anywhere in a text leaves the item out
        // (SCRIPT_ADDRESS; "Big data: trends" stays).
        if (SCRIPT_ADDRESS.test(v.replace(HIDDEN, ""))) {
          ok = false;
          break;
        }
        item[f.name] = cleanText(v);
      }
      else {
        const a = httpsAddress(v);
        if (a === null) {
          ok = false;
          break;
        }
        item[f.name] = a;
      }
    }
    if (ok) out.push(item);
  }
  return out;
}

// ---------------------------------------------------------------------------
// The call and the cache
// ---------------------------------------------------------------------------

// Calls the provider's action: what it returned, or throws.
export type ListCall = (l: FrozenList) => Promise<unknown>;

export const callProvider =
  (env: KernelEnv): ListCall =>
  async (l) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<"timeout">((resolve) => (timer = setTimeout(() => resolve("timeout"), LIST_CALL_MS)));
    try {
      const r = await Promise.race([plugins(env, l.plugin).callAction(l.action, {}, { origin: "list" }), timeout]);
      if (r === "timeout") throw new Error(`the action ${l.action} did not answer within ${LIST_CALL_MS} ms`);
      if (!r.ok) throw new Error(r.error);
      return r.result;
    } finally {
      clearTimeout(timer!);
    }
  };

type Row = { items: string | null; ok_at: string | null; tried_at: string };

// The items of a frozen list for one email (see the top of this file), at
// most its count. `fresh`: call the provider now whatever the cache holds
// (the ask, for the card's preview); its items are null when that call
// failed. Never throws for a provider that fails.
export async function listItems(
  env: KernelEnv,
  l: FrozenList,
  o: { fresh?: boolean; call?: ListCall; now?: number; waitMs?: number } = {},
): Promise<{ items: ListItem[] | null; from: "call" | "cache" | "none"; why?: "failed" | "busy" | "stale"; error?: string }> {
  const db = await database(env);
  const now = o.now ?? Date.now();
  const at = new Date(now).toISOString();
  const key = `${listRef(l)}#${(await sha256(JSON.stringify(declOf(l)))).slice(0, 16)}`;
  const read = () => db.prepare("SELECT items, ok_at, tried_at FROM list_cache WHERE key = ?").bind(key).first<Row>();
  // The items kept, while they are at most LIST_STALE_MS old.
  const kept = (r: Row | null) => (r?.items && r.ok_at && now - Date.parse(r.ok_at) < LIST_STALE_MS ? (JSON.parse(r.items) as ListItem[]).slice(0, l.count) : null);
  const row = await read();
  const cached = kept(row);
  const stale = !cached && !!row?.items;
  if (!o.fresh && cached && now - Date.parse(row!.ok_at!) < LIST_TTL_MS) return { items: cached, from: "cache" };
  // One caller calls; the others use what is kept.
  const claim = await db
    .prepare("INSERT INTO list_cache (key, items, ok_at, tried_at) VALUES (?, NULL, NULL, ?) ON CONFLICT (key) DO UPDATE SET tried_at = excluded.tried_at WHERE ? OR list_cache.tried_at <= ?")
    .bind(key, at, o.fresh ? 1 : 0, new Date(now - LIST_RETRY_MS).toISOString())
    .run();
  const none = (why: "failed" | "busy", error?: string) => ({ items: o.fresh ? null : ([] as ListItem[]), from: "none" as const, why: stale && why === "failed" ? ("stale" as const) : why, ...(error ? { error } : {}) });
  if ((claim.meta.changes ?? 0) === 0) {
    if (cached) return { items: cached, from: "cache" };
    // Another email is calling and nothing is kept yet: wait for it a
    // little (about a second), then go without.
    const until = Date.now() + (o.waitMs ?? LIST_WAIT_MS);
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, 100));
      const r = await read();
      if (r?.items && r.ok_at && Date.parse(r.ok_at) >= now - LIST_RETRY_MS) return { items: (JSON.parse(r.items) as ListItem[]).slice(0, l.count), from: "cache" };
    }
    return none("busy");
  }
  let result: unknown;
  try {
    result = await (o.call ?? callProvider(env))(l);
  } catch (err) {
    return cached && !o.fresh ? { items: cached, from: "cache", why: "failed", error: errorMessage(err).slice(0, 300) } : none("failed", errorMessage(err).slice(0, 300));
  }
  const items = checkItems(result, l);
  if (items === null) {
    const error = "it did not return { items: [...] } of at most 64 KiB";
    return cached && !o.fresh ? { items: cached, from: "cache", why: "failed", error } : none("failed", error);
  }
  await db.prepare("UPDATE list_cache SET items = ?, ok_at = ? WHERE key = ?").bind(JSON.stringify(items), at, key).run();
  return { items: items.slice(0, l.count), from: "call" };
}
