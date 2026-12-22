// Email Templates: reusable emails. Campaigns and automations copy a
// template onto themselves before approval and fill in the merge fields
// ({{first_name}}, {{name}}, {{email}}, any with a fallback such as
// {{first_name|there}}) for each person when they send.
// - The preview frame's own chrome uses the theme's --os-* variables; the
//   email inside keeps its fixed colours, because mail apps need them.
// - The designer places images in the HTML; the app shows the email first
//   and keeps the HTML and plain text under Code.
// - 4.8 (issue #477): one email footer the user edits (Marketing, Email
//   footer), first made with the kernel's own wording through its
//   placeholders {{business.name}}, {{business.address}} and
//   {{unsubscribe_url}}. "Use the footer" puts it at the end of a template's
//   HTML (between two comments) and text (after a "-- " line), so
//   campaigns and automations send it as part of the template; "Update
//   every template" puts the edited footer on each template that uses it
//   (at most 400 a press). Both use the one footer recorded in the plugin's
//   database; a template whose footer markers or plain-text footer were
//   changed by hand is left as it is, and the message says so.
//   The kernel fills the placeholders when each email goes and adds only
//   what an email does not place.
import type { Plugin, PluginContext, StoredThing } from "@opensignoff/contract/v0";

type Scopes = "store.write";
type Ctx = PluginContext<Scopes>;
const KIND = "templates.template";
const FOOTER_KIND = "templates.footer";

// Store values come back wrapped as untrusted text or data.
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
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

// "{{" in a value, and a "{" at its edges, broken so nothing is ever read
// as a placeholder: in HTML as &#123; (shown the same), in text with a space.
const quiet = (v: string, html: boolean) => (html ? v.replace(/\{(?=\{|$)|^\{/g, "&#123;") : v.replace(/^\{/, " {").replace(/\{(?=\{|$)/g, "{ "));

// Fill {{key}} or {{key|fallback}} from the values given; unknown keys use
// the fallback. {{unsubscribe_url}} is the kernel's and stays as written.
function merge(s: string, v: Record<string, string>, html: boolean): string {
  return s.replace(/\{\{\s*([a-z_]+)\s*(?:\|([^}]*))?\}\}/g, (m, k: string, fb?: string) => {
    if (k === "unsubscribe_url" && fb === undefined) return m;
    const val = v[k] || (fb ?? "").trim();
    // Issue #477: a merged value never reads as a placeholder afterwards.
    return quiet(html ? esc(val) : val, html);
  });
}

// The frame's chrome follows the app theme (light and dark) through --os-*.
const CHROME = `<style>
.osx,.osx *{box-sizing:border-box}
.osx{font-family:var(--os-font);font-size:var(--os-size-sm);line-height:1.5;color:var(--os-text);background:var(--os-surface);border-bottom:1px solid var(--os-border);padding:var(--os-space-sm) var(--os-space-md)}
.osx-name{font-family:var(--os-font-heading);font-size:var(--os-size-base);font-weight:600;margin:0}
.osx-muted{color:var(--os-muted)}
.osx-subj{margin:var(--os-space-xs) 0 var(--os-space-sm);word-break:break-word}
.osx-tabs{display:flex;flex-wrap:wrap;gap:var(--os-space-xs)}
.osx-tabs a{display:inline-block;padding:var(--os-space-xs) var(--os-space-sm);border-radius:var(--os-radius);border:1px solid var(--os-border);background:var(--os-bg);color:var(--os-accent);text-decoration:none;font-weight:600}
.osx-plain{display:none;margin:0;padding:var(--os-space-md);background:var(--os-bg);color:var(--os-text);font-family:var(--os-font-mono);font-size:var(--os-size-sm);white-space:pre-wrap;word-break:break-word}
.osx-plain:target{display:block}
.osx-plain:target~.osx-mail{display:none}
.osx-empty{font-family:var(--os-font);color:var(--os-muted);background:var(--os-bg);padding:var(--os-space-xl) var(--os-space-md);text-align:center;min-height:100vh}
.osx-empty h2{font-family:var(--os-font-heading);color:var(--os-text);margin:0 0 var(--os-space-xs);font-size:var(--os-size-lg)}
</style>`;

function message(title: string, body: string): { html: string } {
  return { html: `${CHROME}<div class="osx-empty"><h2>${esc(title)}</h2><p>${esc(body)}</p></div>` };
}

// A made-up reader for the preview. Other merge fields show their fallback.
const SAMPLE = { first_name: "Ann", name: "Ann Lee", email: "ann@example.com" };

// The email for a sample reader, under a bar with its subject and a tab to
// the plain text (no script in the frame: :target switches).
function render(t: StoredThing): { html: string } {
  const subject = merge(str(t.data.subject), SAMPLE, false);
  const html = merge(str(t.data.html), SAMPLE, true);
  const text = merge(str(t.data.text), SAMPLE, false);
  const name = str(t.name) || "Untitled";
  if (!html) return message(name, "This template has no HTML yet. Add it and save, and the email shows here.");
  const bar = `${CHROME}<div class="osx"><p class="osx-name">${esc(name)}</p><p class="osx-subj"><span class="osx-muted">Subject:</span> ${esc(subject)}<br><span class="osx-muted">Shown for a sample reader, Ann Lee.</span></p><nav class="osx-tabs"><a href="#osx-mail">Email</a><a href="#osx-plain">Plain text</a></nav></div><pre id="osx-plain" class="osx-plain">${esc(text || "(no plain text yet)")}</pre><div id="osx-mail" class="osx-mail">`;
  const open = html.match(/<body[^>]*>/i);
  let out = open && open.index !== undefined ? html.slice(0, open.index + open[0].length) + bar + html.slice(open.index + open[0].length) : bar + html;
  out = /<\/body>/i.test(out) ? out.replace(/<\/body>/i, "</div></body>") : out + "</div>";
  return out.length > 200000 ? message("Too large to preview", "This template is over 200 KB.") : { html: out };
}



// --- the footer -------------------------------------------------------------
// The kernel's own footer wording, through its placeholders: the footer a
// new workspace starts with.
const DEFAULT_FOOTER = {
  html: `<div style="margin-top:24px;padding-top:12px;border-top:1px solid #ccc;font:13px/1.4 sans-serif;color:#555"><p>{{business.name}}<br>{{business.address}}</p><p>You are getting this email because you agreed to hear from {{business.name}}. To stop, <a href="{{unsubscribe_url}}">unsubscribe</a>.</p></div>`,
  text: "{{business.name}}\n{{business.address}}\n\nYou are getting this email because you agreed to hear from {{business.name}}. To stop, open {{unsubscribe_url}}",
};
const OPEN = "<!-- templates:footer -->";
const CLOSE = "<!-- /templates:footer -->";
// The text footer starts on the usual signature line.
const SIG = "\n-- \n";

type Footer = { id: string; name: string; html: string; text: string };

const asFooter = (t: StoredThing): Footer => ({ id: t.id, name: str(t.name) || "Email footer", html: str(t.data.html), text: str(t.data.text) });

// The one footer templates use: the one recorded, else the first saved
// (recorded now), else the default saved now. "Use the footer" and "Update
// every template" both use it.
async function footer(ctx: Ctx): Promise<{ footer: Footer; made: boolean }> {
  const row = ctx.sql.exec<{ footer: string }>("SELECT footer FROM footer_in_use WHERE id = 1").toArray()[0] as { footer: string } | undefined;
  const kept = row ? await ctx.env.STORE.get(FOOTER_KIND, row.footer) : null;
  if (kept) return { footer: asFooter(kept), made: false };
  const first = (await ctx.env.STORE.list(FOOTER_KIND, { limit: 1 })).things[0];
  const t = first ?? (await ctx.env.STORE.save(FOOTER_KIND, { name: "Email footer", data: { ...DEFAULT_FOOTER } }));
  ctx.sql.exec("INSERT INTO footer_in_use (id, footer) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET footer = excluded.footer", t.id);
  return { footer: asFooter(t), made: !first };
}

const usesFooter = (html: string) => html.includes(OPEN);

// The template's HTML and text with the footer at the end, in place of the
// one it had; or why it is left as it is: the HTML's footer has lost its
// closing marker, or the plain text no longer ends with the footer put
// there (`block`: the one recorded for it).
function withFooter(t: { html: string; text: string }, f: Footer, block: string | null): { html: string; text: string; block: string } | string {
  let html = t.html;
  let text = t.text;
  const a = html.indexOf(OPEN);
  if (a >= 0) {
    const b = html.indexOf(CLOSE, a);
    if (b < 0) return "its HTML has the start of the footer but not its end (<!-- /templates:footer -->), so it was left as it is";
    if (block === null || !text.endsWith(block)) return "its plain text no longer ends with the footer that was put there, so it was left as it is";
    html = html.slice(0, a) + html.slice(b + CLOSE.length);
    text = text.slice(0, text.length - block.length);
  }
  const at = html.toLowerCase().lastIndexOf("</body>");
  const part = `${OPEN}${f.html}${CLOSE}`;
  html = at === -1 ? html + part : html.slice(0, at) + part + html.slice(at);
  const next = textBlock(f);
  return { html, text: `${text.trimEnd()}${next}`, block: next };
}

// The end of a template's plain text with the footer: a blank line, the
// "-- " line and the footer's text.
function textBlock(f: Footer): string {
  return `\n${SIG}${f.text.replace(/^-- \r?\n/, "").trim()}`;
}

// Puts the footer on one template: null when done, else why not.
async function putFooter(ctx: Ctx, t: StoredThing, f: Footer): Promise<string | null> {
  const row = ctx.sql.exec<{ block: string }>("SELECT block FROM text_footers WHERE template = ?", t.id).toArray()[0] as { block: string } | undefined;
  const next = withFooter({ html: str(t.data.html), text: str(t.data.text) }, f, row?.block ?? null);
  if (typeof next === "string") return next;
  await ctx.env.STORE.save(KIND, { id: t.id, data: { html: next.html, text: next.text } });
  ctx.sql.exec("INSERT INTO text_footers (template, block) VALUES (?, ?) ON CONFLICT (template) DO UPDATE SET block = excluded.block", t.id, next.block);
  return null;
}

// The most templates one "Update every template" changes: one plugin call
// makes at most 500 kernel calls.
const APPLY_MAX = 400;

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
    async templateCards(input: { ids: string[] }, ctx: Ctx) {
      const cards: Record<string, { html: string }> = {};
      for (const id of input.ids) {
        const t = await ctx.env.STORE.get(KIND, id);
        if (!t) continue;
        const subject = str(t.data.subject);
        cards[id] = { html: glanceCard(glance(str(t.data.html), subject), [{ label: "Subject", value: subject }]) };
      }
      return { cards };
    },
    async templateStats(_input: Record<string, never>, ctx: Ctx) {
      const list = await ctx.env.STORE.list(KIND, { limit: 100 });
      return { total: list.things.length };
    },
    async templatePreview(input: { id?: string }, ctx: Ctx) {
      if (!input.id) return message("Template preview", "Open any template under Marketing → Email Templates to preview it.");
      const t = await ctx.env.STORE.get(KIND, input.id);
      if (!t) return message("Template not found", "Open a template under Marketing → Email Templates to preview it.");
      return render(t);
    },
    async duplicateTemplate(input: { id: string }, ctx: Ctx) {
      const t = await ctx.env.STORE.get(KIND, input.id);
      if (!t) throw new Error("No template has that id.");
      const copy = await ctx.env.STORE.save(KIND, {
        name: ((str(t.name) || "Untitled") + " (copy)").slice(0, 120),
        data: { subject: str(t.data.subject), html: str(t.data.html), text: str(t.data.text), notes: str(t.data.notes) || null },
      });
      // Issue #477: the copy ends with the same footer as the original.
      ctx.sql.exec("INSERT OR REPLACE INTO text_footers (template, block) SELECT ?, block FROM text_footers WHERE template = ?", copy.id, t.id);
      return { message: `Made "${str(copy.name)}". Open it to edit.`, id: copy.id };
    },
    // Issue #477: the footer at the end of this template.
    async useFooter(input: { id: string }, ctx: Ctx) {
      const t = await ctx.env.STORE.get(KIND, input.id);
      if (!t) throw new Error("No template has that id.");
      const { footer: f, made } = await footer(ctx);
      const why = await putFooter(ctx, t, f);
      if (why) throw new Error(`The footer was not added to "${str(t.name) || "Untitled"}": ${why}. Fix the template, then press Use the footer again.`);
      return { message: `Added the email footer "${f.name}" to "${str(t.name) || "Untitled"}".${made ? " Change its wording or look under Marketing, Email footer, then press Update every template there." : ""}` };
    },
    // Issue #477: the footer as edited now, on every template that uses it.
    async applyFooter(input: { id?: string }, ctx: Ctx) {
      const { footer: f } = await footer(ctx);
      if (input.id && input.id !== f.id) throw new Error(`Templates use one email footer, "${f.name}". Edit that one, then press Update every template on it.`);
      let n = 0;
      let same = 0;
      let stopped = false;
      const left: string[] = [];
      let after: string | undefined;
      do {
        const page = await ctx.env.STORE.list(KIND, { limit: 100, ...(after ? { after } : {}) });
        for (const t of page.things) {
          if (!usesFooter(str(t.data.html))) continue;
          // Already carrying this footer: nothing to change.
          if (str(t.data.html).includes(`${OPEN}${f.html}${CLOSE}`) && str(t.data.text).endsWith(textBlock(f))) {
            same++;
            continue;
          }
          if (n >= APPLY_MAX) {
            stopped = true;
            break;
          }
          const why = await putFooter(ctx, t, f);
          if (why) left.push(`"${str(t.name) || "Untitled"}": ${why}`);
          else n++;
        }
        after = page.next ?? undefined;
      } while (after && !stopped);
      const parts = [n ? `Updated the footer on ${n} template${n === 1 ? "" : "s"}.` : "No template was updated."];
      if (stopped) parts.push(`It stopped after ${APPLY_MAX}; press Update every template again for the rest.`);
      if (left.length) parts.push(`Not changed: ${left.slice(0, 5).join("; ")}${left.length > 5 ? `; and ${left.length - 5} more` : ""}.`);
      if (same) parts.push(`${same} already had it.`);
      if (!n && !stopped && !left.length && !same) parts.push("No template uses the footer yet. Open a template and press Use the footer.");
      else parts.push("A campaign or automation already approved keeps the footer it was approved with.");
      return { message: parts.join(" ") };
    },
    async getTemplate(input: { templateId: string }, ctx: Ctx) {
      const t = await ctx.env.STORE.get(KIND, input.templateId);
      if (!t) throw new Error("No template has that id.");
      return { name: str(t.name), subject: str(t.data.subject), html: str(t.data.html), text: str(t.data.text) };
    },
    async templateEmpty(_input: Record<string, never>, _ctx: Ctx) {
      return {
        html: `<style>body{margin:0;font-family:var(--os-font-body);color:var(--os-text);background:transparent}.box{padding:36px 24px;text-align:center;border:1px dashed var(--os-border);border-radius:var(--os-radius);background:var(--os-surface)}h2{margin:0 0 8px;font-family:var(--os-font-heading);font-size:18px}p{margin:0 auto;max-width:460px;font-size:13px;line-height:1.5;color:var(--os-muted)}</style><div class="box"><h2>No email templates yet</h2><p>Create a reusable HTML and plain-text email with merge fields like {{first_name|there}}, then copy it into any campaign or automation.</p></div>`,
      };
    },
  },
} satisfies Plugin<Scopes>;
