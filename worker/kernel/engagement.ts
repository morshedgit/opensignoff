// Email engagement (issue #309, docs/kernel.md section 31): tracked link
// clicks, and the deliveries, bounces and opens an email provider reports.
//
// Click tracking. When the Owner's setting "track link clicks" is on (the
// default) and was on when the item's approval was asked (the card says
// "links are tracked"), each http(s) link in a marketing email is replaced,
// just before the email goes, by a short signed redirect on the business
// site: `<PUBLIC_ORIGIN>/_os/c/<token>`.
//
// - The token names the send and the link's index in it, and when it stops
//   working, signed with a key derived from VAULT_KEY under its own label.
//   The target is never in the token: it is the link that was sent, kept in
//   `send_links` (the email's own HTML and text are cleared once it is
//   settled). So the redirect cannot be pointed anywhere else: a forged,
//   edited or expired token, or one naming a link that was never sent, gets
//   the router's plain 404.
// - Never rewritten: the kernel's unsubscribe link and its List-Unsubscribe
//   headers (added after this, by the channel), any other link to one of
//   the kernel's control routes on the business site (public-routes.ts:
//   /_os/u/, /_os/c/, /_os/o/, /_os/f/, /_os/p/, /_os/s/), any link whose address mentions
//   "unsubscribe", and anything that is not an http: or https: address
//   (mailto:, tel:, anchors, relative links). A link to a file the
//   workspace serves (/_os/m/<id>/v<n>/<name>) is tracked like any other
//   (issue #335): the redirect opens that version, query included. The plain-text part gets the
//   short redirect address in place of each link, so it stays readable.
// - A click: the token is checked first (no I/O), then one D1 read. The
//   counter is written at most once per link every CLICK_WRITE_GAP_MS, and
//   `email.clicked` is emitted once per link of a send: a reader clicking
//   again, or a scanner opening every link, is redirected without more
//   writes or events. HEAD redirects and records nothing.
//
// Transactional email (issue #336). Tracked the same way, clicks under
// "track link clicks" and opens under "track opens", only while the Owner's
// "track clicks and opens on transactional email" setting is on (off by
// default) and was on when the item's approval was asked. Turning it off
// stops it at once, for approvals already given too.
//
// Provider events (suppression.ts handleProviderEvents, only signed ones):
// a `delivered`, `soft_bounce`, `hard_bounce` or `opened` event that names
// the provider's message id of a send, and that send's address, becomes
// `email.delivered`, `email.bounced` or `email.opened`, once per send.
//
// Open tracking (issue #335). When the Owner's setting "track opens" is on
// (the default) and was on when the item's approval was asked (the card
// says "opens are tracked"), the HTML part of a marketing email gets one
// 1x1 image just before the email goes: `<PUBLIC_ORIGIN>/_os/o/<token>`,
// the token naming the send and its last day, signed under its own label.
// The text part gets nothing. Loading the image records `email.opened`
// once per send, the same event a provider's report becomes (whichever
// comes first; send_engagement keeps one). The route always answers the
// same transparent image with no-cache headers, whatever the token; a bad
// or expired one records nothing, and HEAD records nothing. "Opened" is a
// rough signal: some mail apps load images ahead of time (so everything
// looks opened) and others block them (so nothing does). "Clicked" is the
// signal to branch on.
//
// Each event is a core event caused by the plugin that sent the email, so
// that plugin receives it with gate.send alone (the `own` scope); any other
// subscriber needs crm.contacts.read. The payload names ids, not text:
// { contactId, item, step, sendId, approvalId } and for a click the link
// { index, url }, the url without its query or fragment. `step` is the flow step the email was sent at
// (sends.step, issue #307), or null outside a flow. Each is also recorded
// against the contact (contact-events.ts), for flow conditions.
import { recordContactEvent } from "./contact-events.ts";
import { appendHistory } from "./crm.ts";
import { errorMessage, publicOrigin, publicUrl, type KernelEnv } from "./env.ts";
import { emitCoreEvent, parseLineage } from "./events.ts";
import { isControlPath } from "./public-routes.ts";
import { b64url, derivedKey, unb64url } from "./forms.ts";
import { underAnyKey } from "./key-ring.ts";
import { database } from "./schema.ts";

export const CLICK_PATH = "/_os/c/";
const LABEL = "opensignoff-click-v1";
// The most links one email has tracked; any after these are left as written.
export const MAX_TRACKED_LINKS = 50;
// A link longer than this is left as written.
export const MAX_LINK_CHARS = 2000;
// How long a tracked link keeps working: a generous window, because an
// email is read long after it is sent. After it the link is 404 and its
// stored target is deleted (pruneLinks).
export const CLICK_TTL_DAYS = 400;
// A click on one link is written at most this often; more clicks still
// redirect.
export const CLICK_WRITE_GAP_MS = 10_000;

export const ENGAGEMENT_EVENTS = ["email.clicked", "email.delivered", "email.bounced", "email.opened"] as const;
export type EngagementEvent = (typeof ENGAGEMENT_EVENTS)[number];

const DAY_MS = 86_400_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// ---------------------------------------------------------------------------
// The token: <send id, 22>.<link index>.<last UTC day it works>.<HMAC, 22>
// ---------------------------------------------------------------------------

const TOKEN_RE = /^([A-Za-z0-9_-]{22})\.(0|[1-9][0-9]?)\.([1-9][0-9]{0,5})\.([A-Za-z0-9_-]{22})$/;
const message = (sendId: string, index: number, lastDay: number) => new TextEncoder().encode(`v1\n${sendId}\n${index}\n${lastDay}`);
const uuidBytes = (id: string) => new Uint8Array(id.replace(/-/g, "").match(/../g)!.map((x) => parseInt(x, 16)));
const bytesUuid = (b: Uint8Array) => {
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};
// 16 bytes from exactly the base64url text that encodes them (so no second
// spelling of a token checks out), or null.
const canonical16 = (s: string): Uint8Array | null => {
  const b = unb64url(s);
  return b && b.length === 16 && b64url(b) === s ? b : null;
};

async function sign16(env: Pick<KernelEnv, "VAULT_KEY">, label: string, msg: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.sign("HMAC", await derivedKey(env, label), msg)).slice(0, 16);
}
const mac = (env: Pick<KernelEnv, "VAULT_KEY">, sendId: string, index: number, lastDay: number) => sign16(env, LABEL, message(sendId, index, lastDay));
// Constant time over the 16 bytes.
const same16 = (a: Uint8Array, b: Uint8Array) => {
  let diff = 0;
  for (let i = 0; i < 16; i++) diff |= a[i] ^ b[i];
  return diff === 0;
};

export async function signClick(env: Pick<KernelEnv, "VAULT_KEY">, sendId: string, index: number, lastDay: number): Promise<string> {
  if (!UUID.test(sendId)) throw new Error("a send id is a UUID");
  return `${b64url(uuidBytes(sendId))}.${index}.${lastDay}.${b64url(await mac(env, sendId, index, lastDay))}`;
}

// The send and link a token names, or null: not in the token's shape, a
// signature that does not check out, or past its last day.
export async function verifyClick(env: Pick<KernelEnv, "VAULT_KEY"> & { DB?: D1Database }, token: string, now = Date.now()): Promise<{ sendId: string; index: number } | null> {
  const m = token.length <= 80 ? TOKEN_RE.exec(token) : null;
  if (!m) return null;
  const id = canonical16(m[1]);
  const sig = canonical16(m[4]);
  if (!id || !sig) return null;
  const sendId = bytesUuid(id);
  const index = Number(m[2]);
  const lastDay = Number(m[3]);
  if (!(await underAnyKey(env, async (e) => same16(await mac(e, sendId, index, lastDay), sig)))) return null;
  if (Math.floor(now / DAY_MS) > lastDay) return null;
  return { sendId, index };
}

// ---------------------------------------------------------------------------
// The open token (issue #335): <send id, 22>.<last UTC day it works>.<HMAC, 22>,
// signed under its own label, so a click token never passes for one.
// ---------------------------------------------------------------------------

export const OPEN_PATH = "/_os/o/";
const OPEN_LABEL = "opensignoff-open-v1";
const OPEN_RE = /^([A-Za-z0-9_-]{22})\.([1-9][0-9]{0,5})\.([A-Za-z0-9_-]{22})$/;
const openMessage = (sendId: string, lastDay: number) => new TextEncoder().encode(`v1\nopen\n${sendId}\n${lastDay}`);

export async function signOpen(env: Pick<KernelEnv, "VAULT_KEY">, sendId: string, lastDay: number): Promise<string> {
  if (!UUID.test(sendId)) throw new Error("a send id is a UUID");
  return `${b64url(uuidBytes(sendId))}.${lastDay}.${b64url(await sign16(env, OPEN_LABEL, openMessage(sendId, lastDay)))}`;
}

// The send an open token names, or null: not in the token's shape, a
// signature that does not check out, or past its last day.
export async function verifyOpen(env: Pick<KernelEnv, "VAULT_KEY"> & { DB?: D1Database }, token: string, now = Date.now()): Promise<string | null> {
  const m = token.length <= 80 ? OPEN_RE.exec(token) : null;
  if (!m) return null;
  const id = canonical16(m[1]);
  const sig = canonical16(m[3]);
  if (!id || !sig) return null;
  const sendId = bytesUuid(id);
  const lastDay = Number(m[2]);
  if (!(await underAnyKey(env, async (e) => same16(await sign16(e, OPEN_LABEL, openMessage(sendId, lastDay)), sig)))) return null;
  if (Math.floor(now / DAY_MS) > lastDay) return null;
  return sendId;
}

// The open image's tag, for the end of an email's HTML. `link` makes the
// full address of a public path (publicUrl, issue #374).
export const openImage = (link: (path: string) => string, token: string) =>
  `<img src="${link(`${OPEN_PATH}${token}`)}" width="1" height="1" alt="" style="display:block;width:1px;height:1px;border:0;margin:0;padding:0">`;

// The HTML with the open image just before its last </body>, or at its end.
export function withOpenImage(html: string, img: string): string {
  // Found in the HTML as written: lowercasing can change its length.
  const at = [...html.matchAll(/<\/body/gi)].pop()?.index ?? -1;
  return at < 0 ? html + img : html.slice(0, at) + img + html.slice(at);
}

// ---------------------------------------------------------------------------
// Rewriting an email's links
// ---------------------------------------------------------------------------

const ENTITIES: Record<string, string> = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" };
// An href value as the browser reads it: the common character references.
function decodeHref(v: string): string {
  return v.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]+);/gi, (all, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : all;
    }
    return ENTITIES[e.toLowerCase()] ?? all;
  });
}

// The address a link goes to, when it is one the kernel tracks; null to
// leave it as written.
export function trackable(raw: string, origin: string): string | null {
  const v = raw.trim();
  if (v.length === 0 || v.length > MAX_LINK_CHARS || !/^https?:\/\//i.test(v)) return null;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  // The kernel's control links on the business site (the unsubscribe link,
  // a click link, a form post, provider events: public-routes.ts). A file
  // under /_os/m/ is content, so it is tracked (issue #335).
  if (u.origin === origin && isControlPath(u.pathname)) return null;
  let decoded = v;
  try {
    decoded = decodeURIComponent(v);
  } catch {
    // Not percent-encoded text: the address as written.
  }
  if (/unsubscribe/i.test(v) || /unsubscribe/i.test(decoded)) return null;
  return u.href;
}

export type TrackedLinks = { html: string; text: string; links: { index: number; url: string }[] };

// The email's HTML (<a href> values only) and text (bare http(s) addresses)
// with each trackable link replaced by its redirect. The same address gets
// the same index in both parts. Writes nothing; storeLinks keeps the
// targets.
export async function rewriteLinks(env: Pick<KernelEnv, "VAULT_KEY">, o: { sendId: string; origin: string; link: (path: string) => string; html: string; text: string; now?: number }): Promise<TrackedLinks> {
  const lastDay = Math.floor((o.now ?? Date.now()) / DAY_MS) + CLICK_TTL_DAYS;
  const byUrl = new Map<string, number>();
  const tokens = new Map<number, string>();
  const redirect = async (target: string | null): Promise<string | null> => {
    if (target === null) return null;
    let index = byUrl.get(target);
    if (index === undefined) {
      if (byUrl.size >= MAX_TRACKED_LINKS) return null;
      index = byUrl.size;
      byUrl.set(target, index);
      tokens.set(index, await signClick(env, o.sendId, index, lastDay));
    }
    return o.link(`${CLICK_PATH}${tokens.get(index)}`);
  };
  // Replacements are computed first (signing is async), then applied.
  const replaceAsync = async (s: string, re: RegExp, f: (m: RegExpExecArray) => Promise<string>): Promise<string> => {
    let out = "";
    let at = 0;
    for (const m of s.matchAll(re)) {
      out += s.slice(at, m.index) + (await f(m as RegExpExecArray));
      at = m.index! + m[0].length;
    }
    return out + s.slice(at);
  };
  const html = await replaceAsync(o.html, /<a\b[^>]*>/gi, async (tag) => {
    const h = /(\shref\s*=\s*)("([^"]*)"|'([^']*)')/i.exec(tag[0]);
    if (!h) return tag[0];
    const r = await redirect(trackable(decodeHref(h[3] ?? h[4] ?? ""), o.origin));
    if (r === null) return tag[0];
    return tag[0].slice(0, h.index) + `${h[1]}"${r}"` + tag[0].slice(h.index + h[0].length);
  });
  const text = await replaceAsync(o.text, /https?:\/\/[^\s<>"']+/gi, async (m) => {
    // Punctuation that ends a sentence is not part of the link.
    const tail = /[.,;:!?)\]]+$/.exec(m[0])?.[0] ?? "";
    const link = m[0].slice(0, m[0].length - tail.length);
    const r = await redirect(trackable(link, o.origin));
    return (r ?? link) + tail;
  });
  return { html, text, links: [...byUrl].map(([url, index]) => ({ index, url })) };
}

// Keeps the targets of one email's tracked links, before it is handed to
// the channel.
export async function storeLinks(env: Pick<KernelEnv, "DB">, sendId: string, links: TrackedLinks["links"], now = Date.now()): Promise<void> {
  if (links.length === 0) return;
  const db = await database(env);
  await db
    .prepare("INSERT OR IGNORE INTO send_links (send_id, idx, url, created_at) SELECT ?, json_extract(value, '$[0]'), json_extract(value, '$[1]'), ? FROM json_each(?)")
    .bind(sendId, new Date(now).toISOString(), JSON.stringify(links.map((l) => [l.index, l.url])))
    .run();
}

// Whether this email's links are tracked, and whether its HTML gets the
// open image: a marketing email, or a transactional one while the Owner's
// `trackTransactional` setting is on (`transactional`, issue #336), `clicks`
// or `opens` (an approval asked with that setting on, and the setting still
// on), and a working route
// (PUBLIC_ORIGIN, https: or a localhost http:, and VAULT_KEY). Then the
// HTML and text to send. A failure here sends the email as written, never a
// broken one.
export async function trackedEmail(
  env: KernelEnv,
  o: { sendId: string; purpose: "marketing" | "transactional"; transactional: boolean; clicks: boolean; opens: boolean; html: string; text: string; now?: number },
): Promise<{ html: string; text: string }> {
  const origin = publicOrigin(env);
  if ((o.purpose !== "marketing" && !o.transactional) || !origin || !env.VAULT_KEY?.trim()) return { html: o.html, text: o.text };
  // origin is set (checked above), so publicUrl always makes the link.
  const link = (path: string) => publicUrl(env, path)!;
  let out = { html: o.html, text: o.text };
  if (o.clicks) {
    try {
      const r = await rewriteLinks(env, { sendId: o.sendId, origin, link, html: o.html, text: o.text, now: o.now });
      await storeLinks(env, o.sendId, r.links);
      out = { html: r.html, text: r.text };
    } catch (err) {
      console.error(`send ${o.sendId}: the links could not be tracked, so they go as written: ${errorMessage(err)}`);
    }
  }
  // The text part never gets one; neither does an email with no HTML.
  if (o.opens && out.html.trim() !== "") {
    try {
      const lastDay = Math.floor((o.now ?? Date.now()) / DAY_MS) + CLICK_TTL_DAYS;
      out = { ...out, html: withOpenImage(out.html, openImage(link, await signOpen(env, o.sendId, lastDay))) };
    } catch (err) {
      console.error(`send ${o.sendId}: the open image could not be added, so it goes without: ${errorMessage(err)}`);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// A click: GET /_os/c/<token>
// ---------------------------------------------------------------------------

export const CLICK_TARGET = /^\/_os\/c\/([A-Za-z0-9._-]{1,80})$/;

export function redirectHeaders(location: string): Record<string, string> {
  return { location, "referrer-policy": "no-referrer", "cache-control": "no-store", "x-content-type-options": "nosniff" };
}

type ClickRow = { url: string; first_clicked_at: string | null; last_clicked_at: string | null; plugin: string; item_id: string; contact_id: string; approval_id: string; step: string | null; status: string; subject: string; lineage: string };

// The redirect, or null for the router's 404. `record` is false for HEAD.
export async function handleClick(env: KernelEnv, token: string, o: { record: boolean; now?: number }): Promise<Response | null> {
  const now = o.now ?? Date.now();
  const who = await verifyClick(env, token, now);
  if (!who) return null;
  const db = await database(env);
  const row = await db
    .prepare(
      "SELECT l.url, l.first_clicked_at, l.last_clicked_at, s.plugin, s.item_id, s.contact_id, s.approval_id, s.step, s.status, s.subject, s.lineage FROM send_links l JOIN sends s ON s.id = l.send_id WHERE l.send_id = ? AND l.idx = ?",
    )
    .bind(who.sendId, who.index)
    .first<ClickRow>();
  if (!row) return null;
  const res = new Response(null, { status: 302, headers: redirectHeaders(row.url) });
  if (!o.record || (row.last_clicked_at !== null && Date.parse(row.last_clicked_at) > now - CLICK_WRITE_GAP_MS)) return res;
  try {
    const at = new Date(now).toISOString();
    const r = await db
      .prepare("UPDATE send_links SET clicks = clicks + 1, last_clicked_at = ?, first_clicked_at = COALESCE(first_clicked_at, ?) WHERE send_id = ? AND idx = ? AND (last_clicked_at IS NULL OR last_clicked_at <= ?)")
      .bind(at, at, who.sendId, who.index, new Date(now - CLICK_WRITE_GAP_MS).toISOString())
      .run();
    // The first click on this link of this send, and the email went out.
    if (r.meta.changes > 0 && row.first_clicked_at === null && (row.status === "sent" || row.status === "unknown")) {
      // One timeline entry per email: the first click claims it, so two
      // first clicks on different links at once still make one.
      const claim = await db.prepare("INSERT OR IGNORE INTO send_engagement (send_id, type, at) VALUES (?, 'clicked', ?)").bind(who.sendId, at).run();
      if (claim.meta.changes > 0) {
        await appendHistory(
          env,
          "core",
          row.contact_id,
          {
            kind: "email.clicked",
            summary: `Clicked a link in the email "${row.subject}"`.slice(0, 1000),
            data: { sendId: who.sendId, item: row.item_id, approvalId: row.approval_id, link: who.index },
          },
          null,
          { lineage: parseLineage(row.lineage) },
        );
      }
      // The link's address without its query or fragment: enough to say
      // which link, without handing a token the sending plugin put in a
      // person's link to every other subscriber. Caused by the send, so it
      // keeps the send's lineage (issue #322).
      const ev = await emitCoreEvent(env, "email.clicked", { ...base(who.sendId, row), link: { index: who.index, url: linkWithoutQuery(row.url) } }, row.plugin, null, undefined, parseLineage(row.lineage));
      await recordAgainst(env, "email.clicked", row, ev?.eventId ?? null, at);
    }
  } catch (err) {
    // The reader still gets the link.
    console.error(`click on send ${who.sendId}: not recorded: ${errorMessage(err)}`);
  }
  return res;
}

// ---------------------------------------------------------------------------
// An open: GET /_os/o/<token>
// ---------------------------------------------------------------------------

export const OPEN_TARGET = /^\/_os\/o\/([A-Za-z0-9._-]{1,80})$/;
// A 1x1 transparent GIF.
export const OPEN_GIF = Uint8Array.from(atob("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"), (c) => c.charCodeAt(0));

export function openImageHeaders(): Record<string, string> {
  return {
    "content-type": "image/gif",
    "cache-control": "no-store, no-cache, must-revalidate, max-age=0",
    pragma: "no-cache",
    expires: "0",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  };
}
export const openImageResponse = () => new Response(OPEN_GIF, { headers: openImageHeaders() });

// Records an open of the send a token names, once per send. A bad or
// expired token, a send that did not go, or an open already recorded (by
// this image or by the provider) records nothing. Never throws: the route
// answers the same image whatever happens.
export async function handleOpen(env: KernelEnv, token: string, now = Date.now()): Promise<void> {
  try {
    const sendId = await verifyOpen(env, token, now);
    if (!sendId) return;
    const db = await database(env);
    const s = await db
      .prepare("SELECT id, plugin, item_id, contact_id, approval_id, step, lineage FROM sends WHERE id = ? AND status IN ('sent', 'unknown')")
      .bind(sendId)
      .first<SendFacts & { id: string; plugin: string; lineage: string }>();
    if (!s) return;
    const at = new Date(now).toISOString();
    const r = await db.prepare("INSERT OR IGNORE INTO send_engagement (send_id, type, at) VALUES (?, 'opened', ?)").bind(s.id, at).run();
    if (r.meta.changes === 0) return;
    const ev = await emitCoreEvent(env, "email.opened", base(s.id, s), s.plugin, null, undefined, parseLineage(s.lineage));
    await recordAgainst(env, "email.opened", s, ev?.eventId ?? null, at);
  } catch (err) {
    console.error(`open: not recorded: ${errorMessage(err)}`);
  }
}

export function linkWithoutQuery(url: string): string {
  const u = new URL(url);
  return `${u.origin}${u.pathname}`;
}

type SendFacts = { contact_id: string; item_id: string; approval_id: string; step: string | null };
const base = (sendId: string, s: SendFacts) => ({ contactId: s.contact_id, item: s.item_id, step: s.step, sendId, approvalId: s.approval_id });

// Issue #307: the per-contact event record, which a flow's conditions and
// exits read ("clicked a link in an email of this flow since step S"). It
// is written whether or not the event itself went (a cut event is still a
// click), once per link for a click and once per kind for a report.
const recordAgainst = (env: KernelEnv, type: string, s: SendFacts, eventId: string | null, at: string) =>
  recordContactEvent(env, { contactId: s.contact_id, type, itemId: s.item_id, step: s.step, eventId, at });

// ---------------------------------------------------------------------------
// Provider-reported delivery, bounce and open
// ---------------------------------------------------------------------------

export type ProviderEngagement = { type: "delivered" | "bounced" | "opened"; bounce?: "hard" | "soft" };
export const MESSAGE_ID_MAX = 300;

// One signed provider event about one email: the send that provider sent
// (sends.provider) whose provider message id and address both match, once
// per send and type (a bounce once per kind, so a hard bounce after a soft
// one is still reported): "new" when
// the event was emitted, "repeat" when it was already recorded (a provider
// retry, or a replayed request), "unknown" when no send matches.
export async function recordProviderEngagement(env: KernelEnv, o: { provider: string; messageId: string; address: string; what: ProviderEngagement }, now = Date.now()): Promise<"new" | "repeat" | "unknown"> {
  const db = await database(env);
  const s = await db
    .prepare("SELECT id, plugin, item_id, contact_id, approval_id, step, address, lineage FROM sends WHERE provider = ? AND provider_ref = ? AND status IN ('sent', 'unknown') ORDER BY created_at DESC LIMIT 1")
    .bind(o.provider, o.messageId)
    .first<SendFacts & { id: string; plugin: string; address: string; lineage: string }>();
  if (!s || s.address.toLowerCase() !== o.address) return "unknown";
  const key = o.what.type === "bounced" ? `bounced_${o.what.bounce ?? "soft"}` : o.what.type;
  const r = await db.prepare("INSERT OR IGNORE INTO send_engagement (send_id, type, at) VALUES (?, ?, ?)").bind(s.id, key, new Date(now).toISOString()).run();
  if (r.meta.changes === 0) return "repeat";
  const ev = await emitCoreEvent(env, `email.${o.what.type}`, { ...base(s.id, s), ...(o.what.bounce ? { bounce: o.what.bounce } : {}) }, s.plugin, null, undefined, parseLineage(s.lineage));
  await recordAgainst(env, `email.${o.what.type}`, s, ev?.eventId ?? null, new Date(now).toISOString());
  return "new";
}

// The cron: tracked links past their last day are deleted, with what was
// recorded about their clicks; and engagement records as old.
export async function pruneLinks(env: Pick<KernelEnv, "DB">, now = Date.now()): Promise<number> {
  const db = await database(env);
  const before = new Date(now - (CLICK_TTL_DAYS + 1) * DAY_MS).toISOString();
  const [links] = await db.batch([
    db.prepare("DELETE FROM send_links WHERE send_id IN (SELECT send_id FROM send_links WHERE created_at < ? LIMIT 500)").bind(before),
    db.prepare("DELETE FROM send_engagement WHERE rowid IN (SELECT rowid FROM send_engagement WHERE at < ? LIMIT 500)").bind(before),
  ]);
  return links.meta.changes;
}
