// Campaigns: a campaign is an approvable item (contract 0.7).
//  1. Prepare: copy the linked template's subject, HTML and text, and the
//     linked segment's members right now, onto the campaign. Everything that
//     goes out lives on the item, so the approval covers exactly it.
//  2. Ask: one card in the inbox, with samples for real recipients and the
//     sender (approval.sender) it will go from.
//  3. Send: starts an ACTIVITY record and the sendRun workflow, and returns
//     at once. Each workflow step sends 50 and reports progress; the last
//     one closes the record with what happened and why anyone was skipped.
// Kernel rules worked around here:
//  - Any save to an approved item ends its approval, so nothing is saved on
//    the campaign between approval and the end of a send. The board's
//    "sent" lane is set only when nobody approved is left unsent.
//  - An item never goes to the same contact twice: to send again, Make a copy.
//  - A person the kernel skipped (no consent, unsubscribed, suppressed) stays
//    "unsent" in GATE.status. 5.7 (issue 428): such a person counts as
//    settled, is not tried again, and the campaign is "sent" once everyone
//    approved was sent or skipped ("Sent to X, skipped Y").
//  - One plugin call may make 500 kernel calls (docs/loader.md); every loop
//    of kernel calls in one action stays under MAX_CALLS_LOOP (issue 428).
//  - 5.9 (issue #477): a template may place the email footer itself
//    ({{business.name}}, {{business.address}}, {{unsubscribe_url}}, as the
//    templates plugin's footer does); they go to the kernel as written, and
//    it fills them for each person.
//  - A contact's name may be what a visitor typed: a name with a web address
//    or a host name in it is left out, and a subject takes a merged value
//    only when it looks like a name (issue 428).
import type { Plugin, PluginContext, StoredThing, ContactSearch, JsonObject } from "@opensignoff/contract/v0";

type Scopes = "store.write" | "crm.contacts.read" | "crm.timeline.read" | "gate.send" | "activity.report" | "workflows.run" | "events.subscribe";
type Ctx = PluginContext<Scopes>;
const KIND = "campaigns.campaign";
const BATCH = 50;
const MAX_RECIPIENTS = 2000;
// The most kernel calls one loop in an action makes, under the 500 a call.
const MAX_CALLS_LOOP = 400;
// Looks like a person's name: letters, digits, spaces and . ' ’ - , only,
// and no host name in it (a letter or digit, a dot, then two lower-case
// letters; the same rule as contract/v0/flow.ts linkLike, kept identical).
const NAME_CHARS = /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} .,'\u2019-]*$/u;
const HOST_LIKE = /[\p{L}\p{N}]\.\p{Ll}{2,}/u;
// A web address or a host name: "://", "www.", or a host such as example.com.
const linkLike = (s: string): boolean => /:\/\/|www\./i.test(s) || HOST_LIKE.test(s);
const nameLike = (s: string): boolean => s.length <= 100 && NAME_CHARS.test(s) && !linkLike(s);

function plain(v: unknown): unknown {
  if (v && typeof v === "object" && !Array.isArray(v)) {
    const o = v as { kind?: string; text?: unknown; value?: unknown };
    if (o.kind === "untrusted_text") return o.text;
    if (o.kind === "untrusted_data") return o.value;
  }
  return v;
}
function str(v: unknown): string {
  const p = plain(v);
  return typeof p === "string" ? p : "";
}
function strList(v: unknown): string[] {
  const p = plain(v);
  if (Array.isArray(p)) return p.filter((x): x is string => typeof x === "string");
  if (typeof p === "string") return p.split(",").map((s) => s.trim()).filter(Boolean);
  return [];
}
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

type Email = { subject: string; html: string; text: string };
type Person = Record<string, string>;
// The merge fields a campaign fills for each person (person() below).
const MERGE_FIELDS = ["first_name", "name", "email"];

// "{{" in a value, and a "{" at its edges, broken so nothing is ever read
// as a placeholder: in HTML as &#123; (shown the same), in text with a space.
const quiet = (v: string, html: boolean) => (html ? v.replace(/\{(?=\{|$)|^\{/g, "&#123;") : v.replace(/^\{/, " {").replace(/\{(?=\{|$)/g, "{ "));

// `subject`: a value that does not look like a name gives way to its
// fallback, or to nothing. {{unsubscribe_url}} is the kernel's (issue #477): it
// stays as written, and the kernel puts each person's own link there.
function merge(s: string, v: Person, html: boolean, subject = false): string {
  return s.replace(/\{\{\s*([a-z_]+)\s*(?:\|([^}]*))?\}\}/g, (m, k: string, fb?: string) => {
    if (k === "unsubscribe_url" && fb === undefined) return m;
    const fallback = (fb ?? "").trim();
    const val = (subject && v[k] && !nameLike(v[k]) ? "" : v[k]) || fallback;
    // Issue #477: a merged value never reads as a placeholder afterwards
    // (the kernel fills the footer's when it sends).
    return quiet(html ? esc(val) : val, html);
  });
}
const render = (e: Email, p: Person): Email => ({ subject: merge(e.subject, p, false, true), html: merge(e.html, p, true), text: merge(e.text, p, false) });

async function person(ctx: Ctx, id: string): Promise<Person> {
  const c = await ctx.env.CRM.getContact(id);
  const typed = c?.name ? c.name.text.trim() : "";
  const name = linkLike(typed) ? "" : typed;
  return { first_name: name.split(/\s+/)[0] ?? "", name, email: c?.email ?? "" };
}

// The Segments plugin's rules: listed contacts, plus everyone matching all rules when any is set.
async function members(ctx: Ctx, seg: StoredThing): Promise<string[]> {
  const ids = new Set(strList(seg.data.contactIds));
  const tags = strList(seg.data.tags);
  const kind = str(seg.data.eventKind);
  if (tags.length > 0 || kind) {
    const search: { tags?: string[]; event?: { kind: string; source?: string; withinDays?: number; absent?: true }; limit: number } = { limit: 10000 };
    if (tags.length > 0) search.tags = tags;
    if (kind) {
      const ev: { kind: string; source?: string; withinDays?: number; absent?: true } = { kind };
      const src = str(seg.data.eventSource);
      if (src) ev.source = src;
      const wd = plain(seg.data.withinDays);
      if (typeof wd === "number") ev.withinDays = wd;
      if (plain(seg.data.eventAbsent) === true) ev.absent = true;
      search.event = ev;
    }
    const r = await ctx.env.CRM.searchContacts(search as ContactSearch);
    for (const id of r.ids) ids.add(id);
  }
  return [...ids];
}

async function getCampaign(ctx: Ctx, id: string): Promise<StoredThing> {
  const c = await ctx.env.STORE.get(KIND, id);
  if (!c) throw new Error("No campaign has that id.");
  return c;
}
const emailOf = (c: StoredThing): Email => ({ subject: str(c.data.subject), html: str(c.data.html), text: str(c.data.text) });

// The campaigns, at most MAX_CALLS_LOOP; `cut` says there were more.
async function allCampaigns(ctx: Ctx): Promise<{ all: StoredThing[]; cut: boolean }> {
  const out: StoredThing[] = [];
  let after: string | undefined = undefined;
  let more = false;
  for (;;) {
    const page = await ctx.env.STORE.list(KIND, { after, limit: 100 });
    out.push(...page.things);
    more = !!page.next;
    if (!page.next || out.length >= MAX_CALLS_LOOP) break;
    after = page.next;
  }
  return { all: out.slice(0, MAX_CALLS_LOOP), cut: more || out.length > MAX_CALLS_LOOP };
}

// --- send runs (own database) ---------------------------------------------
type Run = { handle: string; item: string; total: number; sent: number; queued: number; skipped: number; failed: number; reasons: string; finished: number; started_at: string };
function getRun(ctx: Ctx, handle: string): Run | null {
  return (ctx.sql.exec<Run>("SELECT * FROM runs WHERE handle = ?", handle).toArray()[0] as Run | undefined) ?? null;
}
function openRun(ctx: Ctx, item: string): Run | null {
  return (ctx.sql.exec<Run>("SELECT * FROM runs WHERE item = ? AND finished = 0 ORDER BY started_at DESC LIMIT 1", item).toArray()[0] as Run | undefined) ?? null;
}
// The people of a campaign the kernel skipped in any run (no consent,
// unsubscribed, a suppressed address): settled, never tried again (issue
// 428). A cancelled send is not settled: the kernel cancels when no email
// channel resolves, so that person is tried again on the next Send.
function skippedOf(ctx: Ctx, item: string): Set<string> {
  return new Set(ctx.sql.exec<{ contact: string }>("SELECT DISTINCT a.contact FROM attempts a JOIN runs r ON r.handle = a.handle WHERE r.item = ? AND a.status = 'skipped'", item).toArray().map((r) => r.contact as string));
}
// What is left to try: the approved people not sent and not settled.
const toTry = (unsent: readonly string[], skipped: Set<string>) => unsent.filter((id) => !skipped.has(id));
const sentWords = (sent: number, skipped: number) => `Sent to ${plural(sent, "person", "people")}` + (skipped ? `, skipped ${skipped}` : "");
// A send's reason, as a short phrase a marketer reads ("unsubscribed").
function reasonWords(status: string, reason: string): string {
  const r = reason.toLowerCase();
  if (/withdrew consent/.test(r)) return "unsubscribed";
  if (/has not consented/.test(r)) return "no marketing consent on record";
  const first = reason.split(/[.;]/)[0].trim();
  const cut = first.length > 70 ? first.slice(0, 70).replace(/\s+\S*$/, "") + ch(0x2026) : first;
  return (status === "failed" || status === "refused" ? "could not send: " : "") + (cut || "no reason given");
}
function reasonsLine(run: Run): string {
  const r = JSON.parse(run.reasons || "{}") as Record<string, number>;
  const byWords: Record<string, number> = {};
  for (const [why, n] of Object.entries(r)) {
    const i = why.indexOf(": ");
    const w = i > 0 && !/^(skipped|failed|unknown|cancelled|refused)$/.test(why.slice(0, i)) ? why : i > 0 ? reasonWords(why.slice(0, i), why.slice(i + 2)) : why;
    byWords[w] = (byWords[w] ?? 0) + n;
  }
  const parts = Object.entries(byWords).map(([why, n]) => `${n} ${why}`);
  return parts.length ? "Not sent: " + parts.join(", ") : "";
}
function tally(run: Run): string {
  const parts = [`${run.sent} sent`];
  if (run.queued) parts.push(`${run.queued} waiting for tomorrow's daily limit`);
  if (run.skipped) parts.push(`${run.skipped} skipped`);
  if (run.failed) parts.push(`${run.failed} failed`);
  return parts.join(", ");
}

async function finishRun(ctx: Ctx, run: Run, note?: string) {
  if (run.finished) return;
  ctx.sql.exec("UPDATE runs SET finished = 1 WHERE handle = ?", run.handle);
  const why = reasonsLine(run);
  const msg = (note ? note + " " : "") + tally(run) + "." + (why ? " " + why + "." : "");
  await ctx.env.ACTIVITY.finish(run.handle, { ok: !note && run.failed === 0, message: msg.slice(0, 200) });
  // Move the card to "sent" only when nobody approved is left to try (each
  // was sent or skipped): this save ends the approval.
  const s = await ctx.env.GATE.status(run.item);
  if (!note && s && s.state === "active" && toTry(s.unsent, skippedOf(ctx, run.item)).length === 0 && run.queued === 0) {
    await ctx.env.STORE.save(KIND, { id: run.item, data: { status: "sent" } });
  }
}

function stateWords(state: string): string {
  if (state === "active") return "approved";
  if (state === "pending") return "waiting for approval";
  if (state === "changed") return "changed since it was approved, so ask again";
  if (state === "withdrawn") return "withdrawn";
  if (state === "rejected") return "turned down";
  if (state === "changes_requested") return "sent back for changes";
  if (state === "expired") return "expired";
  return state;
}

// Board lane for a decision that did not approve the campaign.
const laneFor = (state: string) => (state === "changes_requested" ? "draft" : "stopped");

// --- the samples View (theme-aware chrome around the fixed-colour email) ---
const CHROME = `<style>
.osx,.osx *{box-sizing:border-box}
.osx{font-family:var(--os-font);font-size:var(--os-size-sm);line-height:1.5;color:var(--os-text);background:var(--os-surface);border-bottom:1px solid var(--os-border);padding:var(--os-space-sm) var(--os-space-md)}
.osx h2{font-family:var(--os-font-heading);font-size:var(--os-size-base);margin:0 0 var(--os-space-xs)}
.osx-m{color:var(--os-muted)}
.osx ul{list-style:none;margin:var(--os-space-xs) 0;padding:0;display:grid;gap:var(--os-space-xs)}
.osx li{background:var(--os-bg);border:1px solid var(--os-border);border-radius:var(--os-radius);padding:var(--os-space-xs) var(--os-space-sm);word-break:break-word}
.osx-pill{display:inline-block;border-radius:999px;padding:0 var(--os-space-sm);background:var(--os-accent-soft);color:var(--os-text);font-weight:600}
.osx-tabs{display:flex;flex-wrap:wrap;gap:var(--os-space-xs);margin-top:var(--os-space-sm)}
.osx-tabs a{padding:var(--os-space-xs) var(--os-space-sm);border-radius:var(--os-radius);border:1px solid var(--os-border);background:var(--os-bg);color:var(--os-accent);text-decoration:none;font-weight:600}
.osx-plain{display:none;margin:0;padding:var(--os-space-md);background:var(--os-bg);color:var(--os-text);font-family:var(--os-font-mono);font-size:var(--os-size-sm);white-space:pre-wrap;word-break:break-word}
.osx-plain:target{display:block}
.osx-plain:target~.osx-mail{display:none}
.osx-top{display:flex;flex-wrap:wrap;align-items:baseline;gap:var(--os-space-xs) var(--os-space-md)}
.osx-state{font-family:var(--os-font-heading);font-size:var(--os-size-lg);font-weight:600}
.osx-dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px;vertical-align:middle;background:var(--os-muted)}
.osx-ok .osx-dot{background:var(--os-success)}.osx-warn .osx-dot{background:var(--os-warning)}.osx-bad .osx-dot{background:var(--os-danger)}
.osx-why{margin:var(--os-space-xs) 0 0;color:var(--os-text)}
.osx-next{margin:2px 0 0;color:var(--os-muted)}
.osx-meta{margin-top:var(--os-space-sm);padding-top:var(--os-space-sm);border-top:1px solid var(--os-border);display:flex;flex-wrap:wrap;align-items:center;gap:var(--os-space-xs) var(--os-space-md);color:var(--os-muted)}
.osx-meta b{color:var(--os-text);font-weight:600}
.osx-chip{display:inline-block;border:1px solid var(--os-border);border-radius:999px;padding:0 var(--os-space-sm);color:var(--os-text)}
.osx-empty{font-family:var(--os-font);color:var(--os-muted);background:var(--os-bg);padding:var(--os-space-xl) var(--os-space-md);text-align:center;min-height:100vh}
.osx-empty h2{font-family:var(--os-font-heading);color:var(--os-text);font-size:var(--os-size-lg);margin:0 0 var(--os-space-xs)}
</style>`;
const emptyView = (title: string, body: string) => ({ html: `${CHROME}<div class="osx-empty"><h2>${esc(title)}</h2><p>${esc(body)}</p></div>` });

// --- email at a glance (list.card) ------------------------------------------
// A card can't hold the email itself (no inline styles, only workspace
// images), so it redraws the email's top: its colours, kicker, headline and
// preheader, read from the HTML.
// Characters that print as nothing (controls, joiners, bidi marks, fillers).
const invisible = (c: number) =>
  c < 32 || (c >= 0x7f && c <= 0x9f) || c === 0xad || c === 0x34f || c === 0x61c || c === 0x115f || c === 0x1160 || c === 0x17b4 || c === 0x17b5 || c === 0x180e ||
  (c >= 0x2000 && c <= 0x200f) || (c >= 0x2028 && c <= 0x202f) || (c >= 0x205f && c <= 0x206f) || c === 0x3164 || (c >= 0xfe00 && c <= 0xfe0f) || c === 0xfeff || c === 0xffa0;
const ch = (n: number) => String.fromCharCode(n);
const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", middot: ch(0xb7), rarr: ch(0x2192), larr: ch(0x2190), mdash: ch(0x2014), ndash: ch(0x2013), hellip: ch(0x2026), rsquo: ch(0x2019), lsquo: ch(0x2018), rdquo: ch(0x201d), ldquo: ch(0x201c), bull: ch(0x2022), copy: ch(0xa9) };
function glanceText(s: string, max: number): string {
  const t = s
    .replace(/<[^>]*>/g, " ")
    .replace(/&#x([0-9a-f]+);/gi, (_m, h: string) => { const n = parseInt(h, 16); return n < 0x110000 ? String.fromCodePoint(n) : " "; })
    .replace(/&#(\d+);/g, (_m, d: string) => { const n = Number(d); return n < 0x110000 ? String.fromCodePoint(n) : " "; })
    .replace(/&([a-z]+);/gi, (m, n: string) => NAMED[n.toLowerCase()] ?? m)
    .replace(/\p{Extended_Pictographic}|\p{Emoji_Presentation}/gu, " ")
    .replace(/\s+/g, " ");
  const t2 = Array.from(t, (x) => (invisible(x.codePointAt(0) ?? 0) ? " " : x)).join("").replace(/\s+/g, " ").trim();
  return t2.length > max ? t2.slice(0, max - 1).trimEnd() + ch(0x2026) : t2;
}
const colourIn = (style: string, prop: string) => {
  const m = style.match(new RegExp(`(?:^|;|\\s)${prop}\\s*:\\s*(#[0-9a-f]{3}(?:[0-9a-f]{3})?)\\b`, "i"));
  return m ? m[1] : "";
};
type Glance = { kicker: string; headline: string; pre: string; bg: string; fg: string; accent: string };
function glance(html: string, subject: string): Glance {
  const g: Glance = { kicker: "", headline: "", pre: "", bg: "", fg: "", accent: "" };
  const body = html.match(/<body([^>]*)>/i);
  if (body) g.bg = colourIn((body[1].match(/style="([^"]*)"/i) ?? ["", ""])[1], "background(?:-color)?");
  const pre = html.match(/<div[^>]*display\s*:\s*none[^>]*>([\s\S]*?)<\/div>/i);
  if (pre) g.pre = glanceText(pre[1], 140);
  const h = html.match(/<h1([^>]*)>([\s\S]*?)<\/h1>/i) ?? html.match(/<h2([^>]*)>([\s\S]*?)<\/h2>/i);
  if (h && h.index !== undefined) {
    g.headline = glanceText(h[2], 90);
    g.fg = colourIn((h[1].match(/style="([^"]*)"/i) ?? ["", ""])[1], "color");
    const before = html.slice(Math.max(0, h.index - 4000), h.index);
    const short = [...before.matchAll(/<(td|p|span|div)([^>]*)>([^<]{3,80})<\/\1>/gi)].pop();
    if (short) {
      g.kicker = glanceText(short[3], 60);
      g.accent = colourIn((short[2].match(/style="([^"]*)"/i) ?? ["", ""])[1], "color");
    }
  }
  if (!g.headline) g.headline = glanceText(subject, 90) || "Untitled email";
  return g;
}
function glanceCard(g: Glance, lines: { label: string; value: string }[]): string {
  const bg = g.bg || "var(--os-canvas)";
  const fg = g.fg || "var(--os-text)";
  const accent = g.accent || "var(--os-accent)";
  const css = `<style>
.m{background:${bg};color:${fg};border-radius:var(--os-radius-small);padding:16px 16px 18px;min-height:132px;display:flex;flex-direction:column;justify-content:flex-end;gap:6px;overflow:hidden}
.k{margin:0;font-size:10px;font-weight:600;letter-spacing:.12em;text-transform:uppercase;color:${accent}}
.h{margin:0;font-family:var(--os-font-heading);font-size:20px;line-height:1.15;font-weight:700;letter-spacing:-.02em;overflow-wrap:anywhere}
.p{margin:0;font-size:12px;line-height:1.4;opacity:.78;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.d{margin:10px 2px 0;padding:0;display:grid;grid-template-columns:auto 1fr;gap:2px 10px;font-size:12px;line-height:1.45}
.d dt{color:var(--os-muted)}
.d dd{margin:0;color:var(--os-text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
</style>`;
  const e = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
  const kept = lines.filter((l) => l.value);
  return css + `<div class="m">${g.kicker ? `<p class="k">${e(g.kicker)}</p>` : ""}<p class="h">${e(g.headline)}</p>${g.pre ? `<p class="p">${e(g.pre)}</p>` : ""}</div>` +
    (kept.length ? `<dl class="d">${kept.map((l) => `<dt>${e(l.label)}</dt><dd>${e(l.value)}</dd>`).join("")}</dl>` : "");
}
// --- end email at a glance --------------------------------------------------

export default {
  actions: {
    async campaignCards(input: { ids: string[] }, ctx: Ctx) {
      const cards: Record<string, { html: string }> = {};
      for (const id of input.ids) {
        const c = await ctx.env.STORE.get(KIND, id);
        if (!c) continue;
        const n = strList(c.data.audience).length;
        const subject = merge(str(c.data.subject), {}, false);
        const s = await ctx.env.GATE.status(c.id);
        const last = (ctx.sql.exec<Run>("SELECT * FROM runs WHERE item = ? ORDER BY started_at DESC LIMIT 1", c.id).toArray()[0] as Run | undefined) ?? null;
        const progress = !s ? (n ? "Ready to ask for approval" : "Draft: press Prepare") : str(c.data.status) === "sent" ? sentWords(s.sent, s.unsent.filter((id) => skippedOf(ctx, c.id).has(id)).length) : s.state === "pending" ? "Waiting for approval" : last ? `${last.sent} of ${plural(last.total, "person", "people")} sent` : s.sent ? `${s.sent} of ${plural(s.recipients, "person", "people")} sent` : stateWords(s.state)[0].toUpperCase() + stateWords(s.state).slice(1);
        const why = last ? reasonsLine(last) : "";
        const engRows = ctx.sql.exec<{ kind: string; n: number }>("SELECT kind, COUNT(*) AS n FROM engagement WHERE item = ? GROUP BY kind", c.id).toArray();
        const eng: Record<string, number> = {};
        for (const r of engRows) eng[r.kind as string] = (r.n as number) ?? 0;
        const engParts = [
          eng.delivered ? `${eng.delivered} delivered` : "",
          eng.clicked ? `${eng.clicked} clicked` : "",
          eng.bounced ? `${eng.bounced} bounced` : "",
        ].filter(Boolean).join(" · ");
        cards[id] = { html: glanceCard(glance(merge(str(c.data.html), {}, true), subject || str(c.name)), [
          { label: "Subject", value: subject || "Press Prepare to copy the template" },
          { label: "To", value: n ? `${str(c.data.segmentName) || "segment"} · ${plural(n, "person", "people")}` : "" },
          { label: "Progress", value: progress },
          { label: "Not sent", value: why.replace(/^Not sent: /, "") },
          { label: "Engagement", value: engParts },
        ]) };
      }
      return { cards };
    },
    async prepareCampaign(input: { id: string }, ctx: Ctx) {
      const c = await getCampaign(ctx, input.id);
      const template = await ctx.env.STORE.get("templates.template", str(c.data.template));
      if (!template) throw new Error("Pick a template first, then Prepare.");
      const segment = await ctx.env.STORE.get("segments.segment", str(c.data.segment));
      if (!segment) throw new Error("Pick a segment first, then Prepare.");
      const e: Email = { subject: str(template.data.subject), html: str(template.data.html), text: str(template.data.text) };
      if (!e.subject || !e.html || !e.text) throw new Error("The template needs a subject, HTML and plain text.");
      // 5.10 (issue 463): the kernel's one placeholder checker, with the merge
      // fields this plugin fills; a campaign would send anything else as
      // written. Issue #436: only an automation fills a list section.
      const { problems } = await ctx.env.GATE.checkPlaceholders({ ...e, names: MERGE_FIELDS, purpose: "marketing" });
      if (problems.some((p) => /^\{\{\s*([#/]list\.|item\.)/.test(p.placeholder ?? ""))) throw new Error("This template shows a list another plugin fills in ({{#list...}}), which only automations do. Pick a template without one for a campaign.");
      if (problems.length) throw new Error(`This template cannot be sent as it is: ${[...new Set(problems.map((p) => (p.code === "unknown" ? `${p.placeholder} is not a merge field; use ${MERGE_FIELDS.map((n) => `{{${n}}}`).join(", ")}, each with an optional fallback such as {{first_name|there}}` : p.message)))].join("; ")}. Fix it in Email templates, then Prepare again.`);
      const all = await members(ctx, segment);
      if (all.length === 0) throw new Error(`"${str(segment.name)}" has no members right now.`);
      const ids = all.slice(0, MAX_RECIPIENTS);
      const before = await ctx.env.GATE.status(c.id);
      await ctx.env.STORE.save(KIND, { id: c.id, data: { ...e, audience: ids, recipients: ids.length, segmentName: str(segment.name), status: "ready", approvalId: null } });
      const capped = all.length > ids.length ? ` (the first ${MAX_RECIPIENTS} of ${all.length})` : "";
      const reAsk = before && before.sent > 0 ? ` It was already sent to ${plural(before.sent, "person", "people")}; they will not get it again.` : "";
      return { message: `Ready for ${plural(ids.length, "person", "people")}${capped} from "${str(segment.name)}", using "${str(template.name)}". Next: Ask for approval.${reAsk}` };
    },
    async askCampaign(input: { id: string }, ctx: Ctx) {
      const c = await getCampaign(ctx, input.id);
      const n = strList(c.data.audience).length;
      if (!str(c.data.subject) || n === 0) throw new Error("Prepare the campaign first.");
      // Save first: a save after asking would withdraw the ask.
      if (str(c.data.status) !== "asked") await ctx.env.STORE.save(KIND, { id: c.id, data: { status: "asked" } });
      const ticket = await ctx.env.GATE.ask({ item: c.id });
      return { message: `Asked for approval to email ${plural(n, "person", "people")}. It waits in Approvals.`, approvalId: ticket.approvalId };
    },
    async sendCampaign(input: { id: string }, ctx: Ctx): Promise<JsonObject> {
      const c = await getCampaign(ctx, input.id);
      const s = await ctx.env.GATE.status(c.id);
      if (!s || s.state !== "active") throw new Error(s ? `This campaign is ${stateWords(s.state)}, so it cannot send.` : "This campaign is not approved yet: Ask for approval first.");
      const skipped = skippedOf(ctx, c.id);
      const left = toTry(s.unsent, skipped);
      if (left.length === 0) return { message: `Everyone approved was sent or skipped: ${sentWords(s.sent, s.unsent.length)}. To send again, Make a copy.` };
      const running = openRun(ctx, c.id);
      if (running && Date.now() - Date.parse(running.started_at) < 60 * 60 * 1000) return { message: "It is already sending: see its progress in Activity.", started: running.handle };
      if (running) ctx.sql.exec("UPDATE runs SET finished = 1 WHERE handle = ?", running.handle);
      const n = left.length;
      const handle = await ctx.env.ACTIVITY.start({ title: `Sending "${(str(c.name) || "campaign").slice(0, 80)}" to ${plural(n, "person", "people")}`, total: n, item: c.id });
      ctx.sql.exec("INSERT INTO runs (handle, item, total, started_at) VALUES (?, ?, ?, ?)", handle, c.id, n, new Date().toISOString());
      await ctx.env.WORKFLOWS.start("sendRun", { id: c.id, handle }, { key: handle });
      return { started: handle, message: `Sending to ${plural(n, "person", "people")}. Progress shows on this campaign and in Activity.` };
    },
    // One workflow step: the next 50 approved people this run has not tried yet.
    async sendBatch(input: { id: string; handle: string }, ctx: Ctx): Promise<JsonObject> {
      const run = getRun(ctx, input.handle);
      if (!run || run.finished || run.item !== input.id) return { done: true };
      const s = await ctx.env.GATE.status(run.item);
      if (!s || s.state !== "active") {
        await finishRun(ctx, run, `Stopped: the approval is ${s ? stateWords(s.state) : "gone"}.`);
        return { done: true };
      }
      const tried = new Set(ctx.sql.exec<{ contact: string }>("SELECT contact FROM attempts WHERE handle = ?", run.handle).toArray().map((r) => r.contact as string));
      const left = toTry(s.unsent, skippedOf(ctx, run.item)).filter((id) => !tried.has(id));
      if (left.length === 0) {
        await finishRun(ctx, run);
        return { done: true };
      }
      const c = await getCampaign(ctx, run.item);
      const e = emailOf(c);
      const reasons = JSON.parse(run.reasons || "{}") as Record<string, number>;
      for (const to of left.slice(0, BATCH)) {
        let status = "failed";
        try {
          const r = await ctx.env.GATE.send({ under: run.item, to, ...render(e, await person(ctx, to)) });
          status = r.status;
          if (r.status === "skipped" || r.status === "failed" || r.status === "unknown" || r.status === "cancelled") {
            const why = `${r.status}: ${(r.reason ?? "no reason given").slice(0, 160)}`;
            reasons[why] = (reasons[why] ?? 0) + 1;
          }
        } catch (err) {
          const why = `refused: ${(err instanceof Error ? err.message : String(err)).slice(0, 160)}`;
          reasons[why] = (reasons[why] ?? 0) + 1;
        }
        if (status === "sent") run.sent++;
        else if (status === "queued") run.queued++;
        else if (status === "skipped" || status === "cancelled") run.skipped++;
        else run.failed++;
        ctx.sql.exec("INSERT OR REPLACE INTO attempts (handle, contact, status) VALUES (?, ?, ?)", run.handle, to, status);
      }
      run.reasons = JSON.stringify(reasons);
      ctx.sql.exec("UPDATE runs SET sent = ?, queued = ?, skipped = ?, failed = ?, reasons = ? WHERE handle = ?", run.sent, run.queued, run.skipped, run.failed, run.reasons, run.handle);
      const done = run.sent + run.queued + run.skipped + run.failed;
      await ctx.env.ACTIVITY.progress(run.handle, { done, total: run.total, message: tally(run).slice(0, 200) });
      if (left.length <= BATCH) await finishRun(ctx, run);
      return { done: left.length <= BATCH, sentSoFar: run.sent };
    },
    // The workflow's last step: close the record if the batches ran out first.
    async finishSend(input: { id: string; handle: string }, ctx: Ctx) {
      const run = getRun(ctx, input.handle);
      if (!run || run.finished) return { done: true };
      const s = await ctx.env.GATE.status(run.item);
      const tried = (ctx.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM attempts WHERE handle = ?", run.handle).one().n as number) ?? 0;
      const here = new Set(ctx.sql.exec<{ contact: string }>("SELECT contact FROM attempts WHERE handle = ?", run.handle).toArray().map((r) => r.contact as string));
      const left = s ? toTry(s.unsent, skippedOf(ctx, run.item)).filter((id) => !here.has(id)).length : 0;
      await finishRun(ctx, run, left > 0 ? `Paused after ${tried}: ${left} left, press Send again.` : undefined);
      return { done: true };
    },
    async duplicateCampaign(input: { id: string }, ctx: Ctx) {
      const c = await getCampaign(ctx, input.id);
      const copy = await ctx.env.STORE.save(KIND, {
        name: ((str(c.name) || "Campaign") + " (copy)").slice(0, 120),
        data: { template: str(c.data.template) || null, segment: str(c.data.segment) || null, sender: str(c.data.sender) || null, notes: str(c.data.notes) || null, status: "draft" },
      });
      return { message: `Made "${str(copy.name)}" as a draft. Prepare it, then ask for approval.`, id: copy.id };
    },
    async refreshCampaign(input: { id: string }, ctx: Ctx): Promise<JsonObject> {
      const c = await getCampaign(ctx, input.id);
      const s = await ctx.env.GATE.status(c.id);
      if (!s) return { message: "Not asked for approval yet." };
      if (str(c.data.status) === "sent") return { message: `${sentWords(s.sent, s.unsent.filter((id) => skippedOf(ctx, c.id).has(id)).length)}.`, state: s.state, sent: s.sent, unsent: s.unsent.length, from: s.from };
      const run = openRun(ctx, c.id);
      return { message: `${stateWords(s.state)[0].toUpperCase()}${stateWords(s.state).slice(1)} for ${plural(s.recipients, "person", "people")}: ${s.sent} sent, ${s.unsent.length} not sent yet.` + (run ? ` Sending now: ${tally(run)}.` : ""), state: s.state, sent: s.sent, unsent: s.unsent.length, from: s.from };
    },
    async campaignRecipients(input: { id: string }, ctx: Ctx): Promise<JsonObject> {
      const c = await getCampaign(ctx, input.id);
      const audience = strList(c.data.audience);
      const ids = audience.slice(0, MAX_CALLS_LOOP);
      const s = await ctx.env.GATE.status(c.id);
      const unsent = new Set(s?.unsent ?? []);
      const tried = new Map<string, string>();
      for (const r of ctx.sql.exec<{ contact: string; status: string }>("SELECT a.contact, a.status FROM attempts a JOIN runs r ON r.handle = a.handle WHERE r.item = ? ORDER BY r.started_at", c.id).toArray()) tried.set(r.contact, r.status);
      const words: Record<string, string> = { sent: "Sent", queued: "Sending", skipped: "Skipped", cancelled: "Cancelled, tried again on the next Send", failed: "Failed", unknown: "Unknown" };
      const rows: JsonObject[] = [];
      for (const id of ids) {
        const p = await ctx.env.CRM.getContact(id);
        const result = !s ? "Not asked yet" : !unsent.has(id) ? (words[tried.get(id) ?? "sent"] ?? "Sent") : s.state === "pending" ? "Waiting for approval" : (words[tried.get(id) ?? ""] ?? "Not sent yet");
        rows.push({ contactId: id, name: p?.name ? p.name.text : "(deleted contact)", email: p?.email ?? "", result });
      }
      if (audience.length > ids.length) {
        // The last row says the table is cut, so the person sees it.
        const note = `Showing the first ${ids.length} of ${audience.length} people.`;
        rows.push({ name: note, email: "", result: "" });
        return { rows, note };
      }
      return { rows };
    },
    async campaignStats(_input: Record<string, never>, ctx: Ctx) {
      let drafts = 0, waiting = 0, emailsSent = 0;
      const { all, cut } = await allCampaigns(ctx);
      for (const c of all) {
        const st = str(c.data.status) || "draft";
        if (st === "draft" || st === "ready") drafts++;
        const s = await ctx.env.GATE.status(c.id);
        if (s?.state === "pending") waiting++;
        emailsSent += s?.sent ?? 0;
      }
      const engRows = ctx.sql.exec<{ kind: string; n: number }>("SELECT kind, COUNT(*) AS n FROM engagement GROUP BY kind").toArray();
      const eng: Record<string, number> = {};
      for (const r of engRows) eng[r.kind as string] = (r.n as number) ?? 0;
      return { campaigns: all.length, drafts, waiting, emailsSent, clicks: eng.clicked ?? 0, delivered: eng.delivered ?? 0, bounced: eng.bounced ?? 0, ...(cut ? { note: `Counts the first ${MAX_CALLS_LOOP} campaigns; there are more.` } : {}) };
    },
    async campaignEngagement(input: { id: string }, ctx: Ctx): Promise<JsonObject> {
      const c = await getCampaign(ctx, input.id);
      const raw = ctx.sql.exec<{ contact: string; kind: string; detail: string; at: string }>(
        "SELECT contact, kind, detail, at FROM engagement WHERE item = ? ORDER BY at DESC LIMIT 200",
        c.id,
      ).toArray();
      const labels: Record<string, string> = { delivered: "Delivered", clicked: "Clicked", bounced: "Bounced", opened: "Opened" };
      const rows: JsonObject[] = [];
      for (const r of raw) {
        const contactId = r.contact as string;
        const p = await ctx.env.CRM.getContact(contactId);
        rows.push({
          contactId,
          name: p?.name ? p.name.text : "(deleted contact)",
          email: p?.email ?? "",
          event: labels[r.kind as string] ?? (r.kind as string),
          detail: (r.detail as string) || "",
          at: r.at as string,
        });
      }
      return { rows };
    },
    async campaignEmpty(_input: Record<string, never>, _ctx: Ctx) {
      return emptyView(
        "No campaigns yet",
        "Create a campaign, pick a template and a segment, press Prepare to snapshot both, Ask for approval, then Send — deliveries, clicks and bounces will appear automatically.",
      );
    },
    // The approval card's samples and the campaign's own preview.
    async campaignSamples(input: { id?: string }, ctx: Ctx) {
      if (!input.id) return emptyView("Campaign preview", "Open any campaign under Marketing → Campaigns to preview its email.");
      const c = await ctx.env.STORE.get(KIND, input.id);
      if (!c) return emptyView("Campaign not found", "Open a campaign under Marketing → Campaigns to see its email.");
      const e = emailOf(c);
      if (!e.html) return emptyView(str(c.name) || "Campaign", "Pick a template and a segment, then press Prepare: the email shows here for the first people it goes to.");
      const audience = strList(c.data.audience);
      const ids = audience.slice(0, 3);
      const people = ids.length ? await Promise.all(ids.map((id) => person(ctx, id))) : [{ first_name: "Ann", name: "Ann Lee", email: "ann@example.com" }];
      const first = render(e, people[0]);
      const sender = str(c.data.sender) || "the default sender";
      const s = await ctx.env.GATE.status(c.id);
      const last = (ctx.sql.exec<Run>("SELECT * FROM runs WHERE item = ? ORDER BY started_at DESC LIMIT 1", c.id).toArray()[0] as Run | undefined) ?? null;
      const n = audience.length;
      let tone = "", state = "", next = "";
      if (!n) { state = "Draft"; next = "Pick a template and a segment, then press Prepare to send."; }
      else if (!s) { state = "Ready"; next = "Press Ask for approval. Nothing is sent until it is approved."; }
      else if (s.state === "pending") { tone = "osx-warn"; state = "Waiting for approval"; next = "An Owner or a Marketer approves it in Approvals."; }
      else if (s.state === "active") {
        const sending = openRun(ctx, c.id);
        tone = s.unsent.length === 0 ? "osx-ok" : "osx-warn";
        state = sending ? `Sending: ${sending.sent} of ${plural(sending.total, "person", "people")} so far` : `Approved: ${s.sent} of ${plural(s.recipients, "person", "people")} sent`;
        next = sending ? "Progress also shows in Activity." : s.unsent.length ? "Press Send now to email the rest." : "Everyone approved has it. To send again, Make a copy.";
      } else {
        tone = last && last.sent === 0 ? "osx-bad" : "";
        state = last ? `${last.sent} of ${plural(last.total, "person", "people")} sent` : stateWords(s.state)[0].toUpperCase() + stateWords(s.state).slice(1);
        next = `The approval has ended (${stateWords(s.state)}). To try the people who did not get it, press Prepare to send, then Ask for approval. Nobody gets it twice.`;
      }
      const why = last ? reasonsLine(last) : "";
      const names = people.map((p, i) => `<span class="osx-chip">${i === 0 ? "<b>" : ""}${esc(p.name || p.email || "(no name)")}${i === 0 ? "</b>" : ""}</span>`).join(" ");
      const bar = `${CHROME}<div class="osx"><div class="osx-top ${tone}"><span class="osx-state"><span class="osx-dot"></span>${esc(state)}</span></div>${why ? `<p class="osx-why">${esc(why)}.</p>` : ""}<p class="osx-next">${esc(next)}</p><div class="osx-meta"><span>From <b>${esc(sender)}</b></span><span><b>${plural(n, "person", "people")}</b>${str(c.data.segmentName) ? ` in ${esc(str(c.data.segmentName))}` : ""}</span>${ids.length ? `<span>Preview as ${names}</span>` : ""}</div><nav class="osx-tabs"><a href="#osx-mail">Email</a><a href="#osx-plain">Plain text</a></nav></div><pre id="osx-plain" class="osx-plain">${esc(first.text)}</pre><div id="osx-mail" class="osx-mail">`;
      const open = first.html.match(/<body[^>]*>/i);
      let out = open && open.index !== undefined ? first.html.slice(0, open.index + open[0].length) + bar + first.html.slice(open.index + open[0].length) : bar + first.html;
      out = /<\/body>/i.test(out) ? out.replace(/<\/body>/i, "</div></body>") : out + "</div>";
      return { html: out.length > 200000 ? bar + "</div>" : out };
    },
  },
  events: {
    // Forget a deleted contact in the send and engagement records.
    async "crm.contact.deleted"(event, ctx: Ctx) {
      const p = plain(event.payload) as { contactId?: unknown } | null;
      if (p && typeof p.contactId === "string") {
        ctx.sql.exec("DELETE FROM attempts WHERE contact = ?", p.contactId);
        ctx.sql.exec("DELETE FROM engagement WHERE contact = ?", p.contactId);
      }
    },
    async "email.delivered"(event, ctx: Ctx) {
      const p = plain(event.payload) as { item?: unknown; contactId?: unknown } | null;
      if (p && typeof p.item === "string" && typeof p.contactId === "string") {
        ctx.sql.exec("INSERT OR IGNORE INTO engagement (item, contact, kind, detail, at) VALUES (?, ?, 'delivered', '', ?)", p.item, p.contactId, event.occurredAt || new Date().toISOString());
      }
    },
    async "email.clicked"(event, ctx: Ctx) {
      const p = plain(event.payload) as { item?: unknown; contactId?: unknown; link?: { url?: unknown } } | null;
      if (p && typeof p.item === "string" && typeof p.contactId === "string") {
        const url = typeof p.link?.url === "string" ? p.link.url.slice(0, 300) : "";
        ctx.sql.exec("INSERT OR IGNORE INTO engagement (item, contact, kind, detail, at) VALUES (?, ?, 'clicked', ?, ?)", p.item, p.contactId, url, event.occurredAt || new Date().toISOString());
      }
    },
    async "email.bounced"(event, ctx: Ctx) {
      const p = plain(event.payload) as { item?: unknown; contactId?: unknown; bounce?: unknown } | null;
      if (p && typeof p.item === "string" && typeof p.contactId === "string") {
        const bounce = typeof p.bounce === "string" ? p.bounce : "bounce";
        ctx.sql.exec("INSERT OR IGNORE INTO engagement (item, contact, kind, detail, at) VALUES (?, ?, 'bounced', ?, ?)", p.item, p.contactId, bounce, event.occurredAt || new Date().toISOString());
      }
    },
    async "email.opened"(event, ctx: Ctx) {
      const p = plain(event.payload) as { item?: unknown; contactId?: unknown } | null;
      if (p && typeof p.item === "string" && typeof p.contactId === "string") {
        ctx.sql.exec("INSERT OR IGNORE INTO engagement (item, contact, kind, detail, at) VALUES (?, ?, 'opened', '', ?)", p.item, p.contactId, event.occurredAt || new Date().toISOString());
      }
    },
  },
  async approvalDecided(decision, ctx: Ctx) {
    if (decision.state === "pending" || decision.state === "approved") return; // saving would end an approval
    for (const c of (await allCampaigns(ctx)).all) {
      const st = await ctx.env.GATE.status(c.id);
      if (!st || st.approvalId !== decision.approvalId) continue;
      await ctx.env.STORE.save(KIND, { id: c.id, data: { status: laneFor(decision.state) } });
      return;
    }
  },
} satisfies Plugin<Scopes>;
