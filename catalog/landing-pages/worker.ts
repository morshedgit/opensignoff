// Landing Pages: pages for the public site, and nothing else.
// Automations on their forms live in the Automations plugin (contract
// 0.11, issue 276: form.sent reaches any plugin with forms.read), so either
// can be replaced without the other.
// - Publish a stored page (gate.publish, Owner sign-off) with its form.
// - On a post to its own pages (form.sent, which the publisher gets with
//   gate.publish alone): count it. The form keeps the visit's utm_source
//   (first) and utm_campaign (latest) on the contact through form.keep.
// The followups table from 3.0 stays (applied migrations never change); it
// is only emptied now.
// 4.6 (issue 428): the address a page went live at is kept from the
// kernel's answer (publishedPath), and a take-down uses it, not the editable
// path; the status changes only after the kernel's answer; and while a page
// is live, a publish at another address is refused (take it down first),
// since the store's editor cannot lock the field.
import type { Plugin, PluginContext, StoredThing, JsonObject } from "@opensignoff/contract/v0";

type Scopes = "store.write" | "gate.publish" | "crm.contacts.read" | "events.subscribe" | "crm.fields.write";
type Ctx = PluginContext<Scopes>;
const KIND = "landing-pages.page";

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
  return Array.isArray(p) ? p.filter((x): x is string => typeof x === "string") : [];
}
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

async function allPages(ctx: Ctx): Promise<StoredThing[]> {
  const out: StoredThing[] = [];
  let after: string | undefined = undefined;
  for (;;) {
    const page = await ctx.env.STORE.list(KIND, { after, limit: 100 });
    out.push(...page.things);
    if (!page.next || out.length >= 500) break;
    after = page.next;
  }
  return out;
}
async function getPage(ctx: Ctx, id: string): Promise<StoredThing> {
  const p = await ctx.env.STORE.get(KIND, id);
  if (!p) throw new Error("No page has that id.");
  return p;
}
const emptyView = (title: string, body: string) => ({
  html: `<div class="kit-page"><div class="kit-empty"><h2>${esc(title)}</h2><p>${esc(body)}</p></div></div>`,
});

// --- page at a glance (list.card) -------------------------------------------
// A card can't hold the page itself (no inline styles, only workspace
// images), so it redraws the page's top: its colours, kicker, headline and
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
  if (!g.headline) g.headline = glanceText(subject, 90) || "Untitled page";
  return g;
}
// The card, in the design kit's parts. Only the page's own colours are set
// here: they are a sample of the page, so no theme may change them.
function glanceCard(g: Glance, status: { tone: "" | "good" | "wait" | "bad"; words: string } | null, lines: { label: string; value: string }[]): string {
  // A page that sets a text colour and no background is read on white.
  if (!g.bg && (g.fg || g.accent)) g = { ...g, bg: "#fff", fg: g.fg || "#1a1a1a" };
  const paint = g.bg || g.fg ? `<style>.paint{${g.bg ? `background:${g.bg};` : ""}${g.fg ? `color:${g.fg}` : ""}}${g.accent ? `.paint .kit-glance-top{color:${g.accent}}` : ""}</style>` : "";
  const kept = lines.filter((l) => l.value);
  return `${paint}<div class="kit-card"><div class="kit-glance paint">${g.kicker ? `<p class="kit-glance-top">${esc(g.kicker)}</p>` : ""}<p class="kit-glance-title">${esc(g.headline)}</p>${g.pre ? `<p class="kit-glance-text">${esc(g.pre)}</p>` : ""}</div>` +
    (status ? `<p><span class="kit-status ${status.tone}">${esc(status.words)}</span></p>` : "") +
    (kept.length ? `<dl class="kit-facts">${kept.map((l) => `<dt>${esc(l.label)}</dt><dd>${esc(l.value)}</dd>`).join("")}</dl>` : "") + "</div>";
}
// --- end page at a glance ---------------------------------------------------

export default {
  actions: {
    async pageCards(input: { ids: string[] }, ctx: Ctx) {
      const cards: Record<string, { html: string }> = {};
      const week = new Date(Date.now() - 7 * 86400e3).toISOString();
      const tones: Record<string, "" | "good" | "wait" | "bad"> = { pending_approval: "wait", live: "good", rejected: "bad" };
      const words: Record<string, string> = { draft: "Draft", pending_approval: "Waiting for approval", live: "Live", rejected: "Not approved", taken_down: "Taken down" };
      for (const id of input.ids) {
        const p = await ctx.env.STORE.get(KIND, id);
        if (!p) continue;
        const path = str(p.data.path);
        const n = (ctx.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM posts WHERE path = ? AND at >= ?", path, week).one().n as number) ?? 0;
        const live = str(p.data.publishedPath);
        cards[id] = { html: glanceCard(glance(str(p.data.html), str(p.data.title) || str(p.name)), { tone: tones[str(p.data.status)] ?? "", words: words[str(p.data.status)] ?? "Draft" }, [
          { label: "Address", value: live && live !== path ? `${live} (live; path changed to ${path})` : path },
          { label: "Sign-ups", value: plain(p.data.hasForm) === true ? `${n} this week` : "" },
        ]) };
      }
      return { cards };
    },
    async pagePreview(input: { id?: string }, ctx: Ctx) {
      if (!input.id) return emptyView("Page preview", "Open any page under Website, Landing pages to preview it.");
      const p = await ctx.env.STORE.get(KIND, input.id);
      const html = p ? str(p.data.html) : "";
      if (!html) return emptyView("Nothing to preview yet", "Save the page with its HTML and it shows here.");
      return html.length > 200000 ? emptyView("Too large to preview", "This page is over 200 KB.") : { html };
    },

    async pageSignups(input: { id: string }, ctx: Ctx): Promise<JsonObject> {
      const p = await getPage(ctx, input.id);
      const since = new Date(Date.now() - 30 * 86400e3).toISOString();
      const rows = ctx.sql.exec<{ day: string; signups: number }>("SELECT substr(at, 1, 10) AS day, COUNT(*) AS signups FROM posts WHERE path = ? AND at >= ? GROUP BY day ORDER BY day DESC", str(p.data.path), since).toArray().map((r) => ({ day: r.day as string, signups: r.signups as number }));
      return { rows };
    },
    async pageStats(_input: Record<string, never>, ctx: Ctx): Promise<JsonObject> {
      const week = new Date(Date.now() - 7 * 86400e3).toISOString();
      const signups7d = (ctx.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM posts WHERE at >= ?", week).one().n as number) ?? 0;
      const signupsTotal = (ctx.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM posts").one().n as number) ?? 0;
      const livePages = (await allPages(ctx)).filter((p) => str(p.data.status) === "live").length;
      return { signups7d, signupsTotal, livePages };
    },
    async publishPage(input: { id: string }, ctx: Ctx) {
      const p = await getPage(ctx, input.id);
      if (str(p.data.status) === "pending_approval") throw new Error("This page is already waiting for approval.");
      const path = str(p.data.path);
      const title = str(p.data.title);
      const html = str(p.data.html);
      if (!path || !title || !html) throw new Error("The page needs a path, a title and its HTML.");
      const live = str(p.data.publishedPath);
      if (live && live !== path) throw new Error(`This page is live at ${live}. Take it down before you publish it at ${path}, or set its path back to ${live}.`);
      const req: { path: string; title: string; html: string; form?: { consentText?: string; tags?: string[]; thanksPath?: string; keep?: { param: string; field: string; keep: "first" | "latest" }[] } } = { path, title, html };
      if (plain(p.data.hasForm) === true) {
        const form: NonNullable<typeof req.form> = {
          keep: [
            { param: "utm_source", field: "firstSource", keep: "first" },
            { param: "utm_campaign", field: "latestCampaign", keep: "latest" },
          ],
        };
        const consentText = str(p.data.consentText);
        if (consentText) form.consentText = consentText;
        const tags = strList(p.data.tags).slice(0, 10);
        if (tags.length > 0) form.tags = tags;
        const thanksPath = str(p.data.thanksPath);
        if (thanksPath) form.thanksPath = thanksPath;
        req.form = form;
      }
      const ticket = await ctx.env.GATE.publish(req);
      await ctx.env.STORE.save(KIND, { id: p.id, data: { status: "pending_approval", approvalId: ticket.approvalId } });
      return { message: `Asked to publish ${path}. It waits in Approvals.`, approvalId: ticket.approvalId };
    },
    async unpublishPage(input: { id: string }, ctx: Ctx) {
      const p = await getPage(ctx, input.id);
      // The address it went live at, whatever the path field says now.
      const live = str(p.data.publishedPath);
      if (!live) return { message: "It was not live." };
      const removed = await ctx.env.GATE.unpublish(live);
      // Not there any more either way (removed now, or taken down elsewhere,
      // such as on the Pages screen): the page is no longer live.
      await ctx.env.STORE.save(KIND, { id: p.id, data: { status: "taken_down", publishedPath: null } });
      return { message: removed ? `Took ${live} down.` : `${live} was not live any more.` };
    },
    async pageEmpty(_input: Record<string, never>, _ctx: Ctx) {
      return emptyView("No landing pages yet", "A page for one offer, with a form that adds people to your contacts. Ask your AI app to build one. It goes live when you approve it.");
    },
  },
  events: {
    // A post on one of its own pages: count it (path and time only, no contact).
    async "form.sent"(event, ctx: Ctx) {
      const p = plain(event.payload) as { contactId?: unknown; path?: unknown } | null;
      if (!p || typeof p.contactId !== "string") return;
      const path = typeof p.path === "string" ? p.path : "";
      ctx.sql.exec("INSERT INTO posts (path, at) VALUES (?, ?)", path, new Date().toISOString());
    },
    // Nothing about contacts is kept any more besides the old followups table: empty it for them.
    async "crm.contact.deleted"(event, ctx: Ctx) {
      const p = plain(event.payload) as { contactId?: unknown } | null;
      if (p && typeof p.contactId === "string") ctx.sql.exec("DELETE FROM followups WHERE contact = ?", p.contactId);
    },
  },
  async approvalDecided(decision, ctx: Ctx) {
    if (decision.state === "pending") return;
    for (const p of await allPages(ctx)) {
      if (str(p.data.approvalId) !== decision.approvalId) continue;
      let status = "draft";
      let publishedPath: string | null = null;
      if (decision.state === "approved") {
        // The kernel's answer names the address that went live.
        const v = plain(decision.result) as { ok?: boolean; path?: unknown } | undefined;
        if (v && v.ok === true && typeof v.path === "string") {
          status = "live";
          publishedPath = v.path;
        }
      } else if (decision.state === "rejected") status = "rejected";
      // A page that was live and was not published again stays live where it was.
      const was = str(p.data.publishedPath);
      if (!publishedPath && was) {
        status = "live";
        publishedPath = was;
      }
      await ctx.env.STORE.save(KIND, { id: p.id, data: { status, publishedPath } });
      return;
    }
  },
} satisfies Plugin<Scopes>;
