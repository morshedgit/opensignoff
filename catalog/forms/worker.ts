// Forms 1.4: forms for the website, each one a small page at /forms/<address>.
// - A form is a store kind holding the form's own HTML: its fields, wording
//   and styles are whatever was written for it. The plugin adds no style and
//   no field; it only checks the parts the kernel needs: one <form>, a
//   required field named email, and, when there is consent text, a checkbox
//   named consent with those exact words on the page.
// - The form's screen shows where it stands in one line, the form as
//   visitors see it (light, dark and phone) and, folded, the snippet.
// - Where each form stands with the site (live address, approved and waiting
//   versions, the approval) is kept in this plugin's own table, not in fields
//   nobody should edit.
// - "Ask to put it live" points the form at the kernel's form address, adds
//   a small script (no styles) and asks to publish it (gate.publish, Owner
//   sign-off). The kernel adds its hidden token and spam checks when it
//   serves the page.
// - Posts on its own pages (form.sent, which the publisher gets with
//   gate.publish alone) are counted by path and time only, never by contact.
// - Addresses are shown in full on the public host (ctx.publicUrl, issue
//   #374, such as https://go.example.com/forms/<address>), and the embed
//   snippet frames the form from there.
import type { Plugin, PluginContext, StoredThing, JsonObject } from "@opensignoff/contract/v0";

type Scopes = "store.write" | "gate.publish" | "events.subscribe";
type Ctx = PluginContext<Scopes>;
const KIND = "forms.form";
const PREFIX = "/forms/";
const MAX_FIELDS = 26; // the kernel reads at most 30 names, 4 of them its own

function plain(v: unknown): unknown {
  if (v && typeof v === "object" && !Array.isArray(v)) {
    const o = v as { kind?: string; text?: unknown; value?: unknown };
    if (o.kind === "untrusted_text") return o.text;
    if (o.kind === "untrusted_data") return o.value;
  }
  return v;
}
const str = (v: unknown): string => {
  const p = plain(v);
  return typeof p === "string" ? p.trim() : "";
};
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const list = (s: string, max: number) => s.split(",").map((x) => x.trim()).filter(Boolean).slice(0, max);

const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?$/;
const pathOf = (slug: string) => PREFIX + slug;

// FNV-1a over the published request, to tell when a live form was changed.
function hash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0") + ":" + s.length;
}

// --- where a form stands (own table) --------------------------------------
type State = { path: string; liveHash: string; pendingHash: string; approvalId: string };
function getState(ctx: Ctx, id: string): State {
  const r = ctx.sql.exec<{ path: string | null; live_hash: string | null; pending_hash: string | null; approval_id: string | null }>("SELECT path, live_hash, pending_hash, approval_id FROM state WHERE form_id = ?", id).toArray()[0];
  return { path: (r?.path as string) ?? "", liveHash: (r?.live_hash as string) ?? "", pendingHash: (r?.pending_hash as string) ?? "", approvalId: (r?.approval_id as string) ?? "" };
}
function setState(ctx: Ctx, id: string, patch: Partial<State>) {
  const s = { ...getState(ctx, id), ...patch };
  ctx.sql.exec(
    "INSERT INTO state (form_id, path, live_hash, pending_hash, approval_id) VALUES (?, ?, ?, ?, ?) ON CONFLICT(form_id) DO UPDATE SET path = excluded.path, live_hash = excluded.live_hash, pending_hash = excluded.pending_hash, approval_id = excluded.approval_id",
    id, s.path || null, s.liveHash || null, s.pendingHash || null, s.approvalId || null,
  );
}

// --- reading the form's HTML ---------------------------------------------
const attr = (tag: string, name: string): string | null => {
  const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i"));
  if (m) return m[1] ?? m[2] ?? m[3] ?? "";
  return new RegExp(`\\s${name}(?=[\\s/>])`, "i").test(tag) ? "" : null;
};
const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", mdash: "—", ndash: "–", hellip: "…" };
const codePoint = (n: number) => (n > 0 && n < 0x110000 ? String.fromCodePoint(n) : " ");
const visibleText = (html: string) =>
  html
    .replace(/<(script|style|select)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&#x([0-9a-f]+);/gi, (_m, h: string) => codePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_m, d: string) => codePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (m, n: string) => NAMED[n.toLowerCase()] ?? m)
    .replace(/\s+/g, " ")
    .trim();
const consentVisible = (html: string) => visibleText(html.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " "));

type Field = { tag: string; name: string; type: string; required: boolean; label: string; options: string[] };
function fieldsIn(html: string): Field[] {
  // Labels: <label for="id"> and labels wrapping the control.
  const byFor = new Map<string, string>();
  const wrapping: { body: string; text: string }[] = [];
  for (const m of html.matchAll(/<label\b([^>]*)>([\s\S]*?)<\/label>/gi)) {
    const text = visibleText(m[2].replace(/<select\b[\s\S]*?<\/select>/gi, " ")).replace(/\s*\*$/, "");
    const f = attr(`<label${m[1]}>`, "for");
    if (f) byFor.set(f, text);
    wrapping.push({ body: m[2], text });
  }
  const out: Field[] = [];
  for (const m of html.matchAll(/<(input|select|textarea)\b[^>]*>/gi)) {
    const tag = m[0];
    const name = attr(tag, "name");
    if (!name) continue;
    const el = m[1].toLowerCase();
    const type = (el === "input" ? attr(tag, "type") ?? "text" : el).toLowerCase();
    if (["submit", "button", "reset", "image", "hidden"].includes(type)) continue;
    const id = attr(tag, "id");
    const label = (id && byFor.get(id)) || wrapping.find((w) => w.body.includes(tag))?.text || attr(tag, "aria-label") || attr(tag, "placeholder") || "";
    let options: string[] = [];
    if (el === "select") {
      const body = html.slice((m.index ?? 0) + tag.length).split(/<\/select>/i)[0];
      options = [...body.matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/gi)].filter((o) => attr(`<option${o[1]}>`, "value") !== "").map((o) => visibleText(o[2])).filter(Boolean);
    }
    out.push({ tag, name, type, required: attr(tag, "required") !== null, label, options });
  }
  return out;
}

// What the kernel needs from the form; nothing about how it looks.
function problems(f: StoredThing): string[] {
  const p: string[] = [];
  const slug = str(f.data.slug);
  const html = str(f.data.html);
  if (!SLUG.test(slug)) p.push("The address may use only lowercase letters, digits and dashes, for example newsletter.");
  if (!html) return [...p, "The form has no content yet."];
  const forms = html.match(/<form\b[^>]*>/gi) ?? [];
  if (forms.length !== 1 || !/<\/form>/i.test(html)) p.push(`The page must hold exactly one form; it has ${forms.length}.`);
  const fields = fieldsIn(html);
  const email = fields.find((x) => x.name === "email");
  if (!email) p.push("The form must ask for an email address.");
  else if (!email.required) p.push("The email address must be required.");
  const consent = str(f.data.consentText);
  if (consent) {
    if (!fields.some((x) => x.name === "consent" && x.type === "checkbox")) p.push("There is consent text, so the form needs a consent tick box.");
    if (!consentVisible(html).includes(consent.replace(/\s+/g, " "))) p.push("The consent text must appear on the form word for word, next to the tick box, so people see exactly what they agree to.");
  } else if (fields.some((x) => x.name === "consent")) {
    p.push("The form has a consent tick box but no consent text, so consent would not be recorded.");
  }
  const reserved = fields.filter((x) => x.name.startsWith("_os"));
  if (reserved.length) p.push(`Some field names are kept for spam checks: ${[...new Set(reserved.map((x) => x.name))].join(", ")}.`);
  const names = new Set(fields.map((x) => x.name));
  if (names.size > MAX_FIELDS) p.push(`The form has ${names.size} questions; at most ${MAX_FIELDS} are kept.`);
  return p;
}

// The page that goes live: the form's HTML, pointed at the kernel, with the
// behaviour script. Fallback thank-you and error elements carry no style.
const SCRIPT = `(function(){
var root=document.documentElement,q=new URLSearchParams(location.search);
function theme(t){if(t==="dark"||t==="light")root.setAttribute("data-theme",t)}
theme(q.get("theme"));
var framed=window.parent!==window;
function tell(s){if(!framed)return;var m={osForm:location.pathname,height:Math.ceil(root.scrollHeight)};if(s)m.sent=true;parent.postMessage(m,"*")}
addEventListener("message",function(e){if(e.source!==parent||!e.data)return;if(e.data.osFormTheme)theme(e.data.osFormTheme);tell()});
if(window.ResizeObserver)new ResizeObserver(function(){tell()}).observe(document.body);
addEventListener("load",function(){tell()});tell();
var form=document.querySelector('form[action^="/_os/f/"]');if(!form)return;
addEventListener("message",function(e){var v=e.data&&e.data.osFormSend,f=form.querySelector('input[name="_os_s"]');if(e.source!==parent||!f||typeof v!=="string"||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)||(form.getAttribute("data-os-sites")||"").split(" ").indexOf(e.origin)<0)return;f.value=v});
var done=document.querySelector("[data-os-thanks]"),err=document.querySelector("[data-os-error]");
form.addEventListener("submit",function(ev){
if(!window.fetch||!window.FormData||!window.URLSearchParams)return;
ev.preventDefault();var b=form.querySelectorAll("button,[type=submit]"),i;for(i=0;i<b.length;i++)b[i].disabled=true;if(err)err.hidden=true;
fetch(form.action,{method:"POST",headers:{"Accept":"application/json"},body:new URLSearchParams(new FormData(form)),credentials:"same-origin"}).then(function(r){
if(r.ok){form.hidden=true;form.style.display="none";if(done){done.hidden=false;done.style.display=""}tell(true);return}
return r.text().then(function(t){throw new Error(t)});
}).catch(function(e){var t=e&&e.message&&e.message.length<300&&!/fetch|network/i.test(e.message)?e.message.trim():"That did not go through. Please try again.";if(err){err.textContent=t;err.hidden=false}for(i=0;i<b.length;i++)b[i].disabled=false;tell()});
});
})();`;

function pageHtml(f: StoredThing, withScript = true, theme = ""): string {
  const path = pathOf(str(f.data.slug));
  let html = str(f.data.html);
  html = html.replace(/<form\b[^>]*>/i, (tag) => {
    const kept = tag.replace(/\s(?:action|method)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+)/gi, "");
    return kept.replace(/^<form/i, `<form method="post" action="/_os/f${path}"`);
  });
  const extras: string[] = [];
  if (!/\sdata-os-thanks\b/i.test(html)) extras.push(`<p data-os-thanks hidden>${"Thanks, your form was sent."}</p>`);
  if (!/\sdata-os-error\b/i.test(html)) extras.push(`<p data-os-error role="alert" hidden></p>`);
  if (extras.length) html = html.replace(/<\/form>/i, `</form>\n${extras.join("\n")}`);
  if (!/<html[\s>]/i.test(html)) {
    html = `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width,initial-scale=1">\n<meta name="robots" content="noindex">\n<title>${esc(str(f.name) || "Form")}</title>\n</head>\n<body>\n${html}\n</body>\n</html>\n`;
  }
  if (theme) html = html.replace(/<html\b/i, `<html data-theme="${theme}"`);
  if (!withScript) return html;
  const script = `<script>${SCRIPT}</script>`;
  return /<\/body>/i.test(html) ? html.replace(/<\/body>(?![\s\S]*<\/body>)/i, `${script}\n</body>`) : html + "\n" + script;
}

function request(f: StoredThing) {
  const form: { consentText?: string; tags?: string[] } = {};
  const consent = str(f.data.consentText);
  if (consent) form.consentText = consent;
  const tags = list(str(f.data.tags), 10).map((t) => t.toLowerCase().slice(0, 40));
  if (tags.length) form.tags = tags;
  const req = { path: pathOf(str(f.data.slug)), title: str(f.name) || "Form", html: pageHtml(f), form };
  return { req, digest: hash(JSON.stringify(req)) };
}

async function allForms(ctx: Ctx): Promise<StoredThing[]> {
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
async function getForm(ctx: Ctx, id: string): Promise<StoredThing> {
  const f = await ctx.env.STORE.get(KIND, id);
  if (!f) throw new Error("There is no form with that id.");
  return f;
}
// "Live" but edited since: the site still shows the approved version.
const changedSinceLive = (f: StoredThing, s: State) => str(f.data.status) === "Live" && s.liveHash !== "" && problems(f).length === 0 && request(f).digest !== s.liveHash;
const count = (ctx: Ctx, sql: string, ...args: string[]) => (ctx.sql.exec<{ n: number }>(sql, ...args).toArray()[0]?.n as number) ?? 0;

// Issue #374: the form lives on the public host and the snippet goes on
// the main site, so the frame's address is the full one (ctx.publicUrl) and
// the messages go to and come from the public host's origin only. The page
// in the frame sends only its height (any parent may read it) and takes
// a theme name and (issue #380) the os_s send marker from its parent, the
// marker only from a main-site origin the kernel names (data-os-sites).
const embedHtml = (slug: string, url: string | null) =>
  `<iframe src="${url ?? pathOf(slug)}" title="Form" loading="lazy" data-os-form style="width:100%;border:0"></iframe>\n<script>(function(){var O=${JSON.stringify(url ? new URL(url).origin : "")}||location.origin,d=document.documentElement;function t(){return d.classList.contains("dark")||d.getAttribute("data-theme")==="dark"?"dark":"light"}function m(){return{osFormTheme:t(),osFormSend:new URLSearchParams(location.search).get("os_s")||""}}function all(){return document.querySelectorAll("iframe[data-os-form]")}addEventListener("message",function(e){if(e.origin!==O||!e.data||!e.data.osForm)return;all().forEach(function(f){if(f.contentWindow===e.source&&e.data.height)f.style.height=e.data.height+"px"})});all().forEach(function(f){f.addEventListener("load",function(){f.contentWindow.postMessage(m(),O)})});new MutationObserver(function(){all().forEach(function(f){f.contentWindow&&f.contentWindow.postMessage(m(),O)})}).observe(d,{attributes:true,attributeFilter:["class","data-theme"]})})()</script>`;

const PANEL_CSS = `<style>
*{box-sizing:border-box}
html,body{height:100%}
body{margin:0;background:var(--os-bg);color:var(--os-text);font-family:var(--os-font);font-size:var(--os-size-sm);line-height:1.5}
.wrap{display:flex;flex-direction:column;gap:var(--os-space-sm);padding:var(--os-space-md);max-width:1100px;margin:0 auto;min-height:100%}
.state{display:flex;flex-wrap:wrap;gap:4px var(--os-space-sm);align-items:baseline;border:1px solid var(--os-border);background:var(--os-surface);border-radius:var(--os-radius);padding:var(--os-space-sm) var(--os-space-md)}
.state i{flex:none;align-self:center;width:8px;height:8px;border-radius:50%;background:var(--os-muted)}
.state.ok i{background:var(--os-success)}.state.warn i{background:var(--os-warning)}.state.bad i{background:var(--os-danger)}
.state.bad{border-color:var(--os-danger);background:var(--os-danger-soft)}.state.warn{border-color:var(--os-warning);background:var(--os-warning-soft)}
.state b{font-weight:600}.state span{color:var(--os-muted)}
.stage{flex:1;display:flex;flex-direction:column;border:1px solid var(--os-border);border-radius:var(--os-radius);background:var(--os-canvas);overflow:hidden;min-height:420px}
.stage.empty{align-items:center;justify-content:center;color:var(--os-muted)}
.bar{display:flex;align-items:center;gap:4px;padding:var(--os-space-xs) var(--os-space-sm);border-bottom:1px solid var(--os-border);background:var(--os-surface)}
.bar .t{margin-right:auto;color:var(--os-muted);font-size:var(--os-size-xs)}
.bar a{padding:3px 10px;border-radius:var(--os-radius-small);color:var(--os-muted);text-decoration:none;font-size:var(--os-size-xs);font-weight:600}
.bar a:hover{color:var(--os-text);background:var(--os-fill)}
.pv{display:none;flex:1}.pv:target{display:flex}
.stage:not(:has(.pv:target)) #light{display:flex}
.stage:not(:has(.pv:target)) a[href="#light"],.stage:has(#dark:target) a[href="#dark"],.stage:has(#light:target) a[href="#light"],.stage:has(#phone:target) a[href="#phone"]{color:var(--os-on-accent);background:var(--os-accent)}
.pv iframe{display:block;flex:1;width:100%;border:0;background:transparent}
#phone{justify-content:center;padding:var(--os-space-sm)}#phone iframe{flex:none;width:390px;max-width:100%;border:1px solid var(--os-border);border-radius:var(--os-radius-small)}
details{border:1px solid var(--os-border);background:var(--os-surface);border-radius:var(--os-radius)}
summary{cursor:pointer;padding:var(--os-space-sm) var(--os-space-md);font-weight:600;list-style:none;display:flex;gap:8px;align-items:center}
summary::-webkit-details-marker{display:none}
summary:before{content:"\\203A";display:inline-block;width:10px;color:var(--os-muted);transition:transform .15s}
details[open]>summary:before{transform:rotate(90deg)}
.in{padding:0 var(--os-space-md) var(--os-space-md)}.in p{margin:0 0 var(--os-space-sm);color:var(--os-muted)}
pre{margin:0;white-space:pre-wrap;word-break:break-all;background:var(--os-canvas);border:1px solid var(--os-border);border-radius:var(--os-radius-small);padding:var(--os-space-sm);font-family:var(--os-font-mono);font-size:var(--os-size-xs);line-height:1.45;user-select:all;max-height:160px;overflow:auto}
</style>`;
const emptyView = (title: string, body: string) => ({
  html: `<style>body{margin:0}.e{font-family:var(--os-font);color:var(--os-muted);background:var(--os-bg);padding:var(--os-space-xl) var(--os-space-md);text-align:center;min-height:100vh}.e h2{font-family:var(--os-font-heading);color:var(--os-text);font-size:var(--os-size-lg);margin:0 0 var(--os-space-xs)}</style><div class="e"><h2>${esc(title)}</h2><p>${esc(body)}</p></div>`,
});

export default {
  actions: {
    async formPreview(input: { id?: string }, ctx: Ctx) {
      if (!input.id) return emptyView("Form preview", "Open a form under Marketing, Forms to see it here.");
      const f = await ctx.env.STORE.get(KIND, input.id);
      if (!f) return emptyView("Nothing to preview", "This form was deleted.");
      const s = getState(ctx, f.id);
      const slug = str(f.data.slug);
      const html = str(f.data.html);
      // The form's address on the public host (issue #374); the path when
      // the workspace has no public address yet.
      const url = ctx.publicUrl(pathOf(slug || "your-address")) ?? pathOf(slug || "your-address");
      const bad = problems(f);
      const status = str(f.data.status) || "Draft";

      // Where it stands, in one line.
      const line = (cls: string, title: string, body: string) => `<div class="state ${cls}"><i></i><b>${esc(title)}</b><span>${body}</span></div>`;
      let state: string;
      if (bad.length) state = `<div class="state bad"><i></i><b>Not ready to go live</b><span>${bad.map(esc).join(" ")}</span></div>`;
      else if (changedSinceLive(f, s)) state = line("warn", "Live, with changes not yet approved", "The site still shows the approved version. Ask to put it live again.");
      else if (status === "Live") {
        const week = count(ctx, "SELECT COUNT(*) AS n FROM posts WHERE path = ? AND at >= ?", pathOf(slug), new Date(Date.now() - 7 * 86400e3).toISOString());
        state = line("ok", "Live", `${esc(url)} on your site · ${week} ${week === 1 ? "sign-up" : "sign-ups"} this week`);
      } else if (status === "Waiting for approval") state = line("warn", "Waiting for approval", s.liveHash ? "The site keeps the version approved before until then." : `Then it goes live at ${esc(url)} on your site.`);
      else if (status === "Not approved") state = line("bad", "Not approved", "Change it and ask to put it live again.");
      else state = line("", status === "Taken down" ? "Taken down" : "Not live yet", `Ask to put it live; it goes live at ${esc(url)} on your site once approved.`);

      // The form as visitors see it.
      const frame = (theme: string) => `<iframe sandbox srcdoc="${esc(pageHtml(f, false, theme))}" title="Form preview, ${theme}"></iframe>`;
      const stage = html
        ? `<div class="stage"><div class="bar"><span class="t">Sending is off in this preview.</span><a href="#light">Light</a><a href="#dark">Dark</a><a href="#phone">Phone</a></div><div class="pv" id="light">${frame("light")}</div><div class="pv" id="dark">${frame("dark")}</div><div class="pv" id="phone">${frame("light")}</div></div>`
        : `<div class="stage empty">This form has no content yet. Ask Claude to write it.</div>`;

      const embed = SLUG.test(slug)
        ? `<details><summary>Add it to your website</summary><div class="in"><p>Paste this where the form should appear, on any page of your site. Other sites, emails and posts can link to ${esc(url)}.</p><pre>${esc(embedHtml(slug, ctx.publicUrl(pathOf(slug))))}</pre></div></details>`
        : "";

      return { html: `${PANEL_CSS}<div class="wrap">${state}${stage}${embed}</div>` };
    },

    async formCards(input: { ids: string[] }, ctx: Ctx) {
      const cards: Record<string, { html: string }> = {};
      const week = new Date(Date.now() - 7 * 86400e3).toISOString();
      for (const id of input.ids) {
        const f = await ctx.env.STORE.get(KIND, id);
        if (!f) continue;
        const s = getState(ctx, f.id);
        const slug = str(f.data.slug);
        const n = count(ctx, "SELECT COUNT(*) AS n FROM posts WHERE path = ? AND at >= ?", pathOf(slug), week);
        const status = str(f.data.status) || "Draft";
        const qs = fieldsIn(str(f.data.html)).filter((x) => x.name !== "consent");
        const ready = problems(f).length === 0;
        const changed = changedSinceLive(f, s);
        const label = changed ? "Live, changed since approval" : !ready && status === "Draft" ? "Not ready" : status;
        const dot = status === "Live" ? (changed ? "var(--os-warning)" : "var(--os-success)") : status === "Not approved" || !ready ? "var(--os-danger)" : status === "Waiting for approval" ? "var(--os-warning)" : "var(--os-muted)";
        const lines = [
          ["Address", slug ? pathOf(slug) : "not set"],
          ["Asks", qs.length ? qs.slice(0, 4).map((x) => x.label || x.name).join(", ") + (qs.length > 4 ? ` and ${qs.length - 4} more` : "") : "nothing yet"],
          ["Sign-ups", status === "Live" || n ? `${n} this week` : ""],
        ].filter((l) => l[1]);
        cards[id] = {
          html: `<style>.h{margin:0 0 4px;font-family:var(--os-font-heading);font-size:var(--os-size-base);font-weight:700;color:var(--os-text)}.s{display:flex;align-items:center;gap:6px;margin:0 0 var(--os-space-sm);font-size:var(--os-size-xs);color:var(--os-muted)}.s i{width:8px;height:8px;border-radius:50%;background:${dot}}.d{margin:0;display:grid;grid-template-columns:auto 1fr;gap:2px 10px;font-size:var(--os-size-xs)}.d dt{color:var(--os-muted)}.d dd{margin:0;color:var(--os-text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}</style>` +
            `<p class="h">${esc(str(f.name) || "Untitled form")}</p><p class="s"><i></i>${esc(label)}</p>` +
            `<dl class="d">${lines.map((l) => `<dt>${esc(l[0])}</dt><dd>${esc(l[1])}</dd>`).join("")}</dl>`,
        };
      }
      return { cards };
    },

    async formStats(_input: Record<string, never>, ctx: Ctx): Promise<JsonObject> {
      const signups7d = count(ctx, "SELECT COUNT(*) AS n FROM posts WHERE at >= ?", new Date(Date.now() - 7 * 86400e3).toISOString());
      const signupsTotal = count(ctx, "SELECT COUNT(*) AS n FROM posts");
      const liveForms = (await allForms(ctx)).filter((f) => str(f.data.status) === "Live").length;
      return { signups7d, signupsTotal, liveForms };
    },

    async publishForm(input: { id: string }, ctx: Ctx): Promise<JsonObject> {
      const f = await getForm(ctx, input.id);
      const bad = problems(f);
      if (bad.length) throw new Error(bad.join(" "));
      const status = str(f.data.status);
      if (status === "Waiting for approval") throw new Error("This form is already waiting for approval.");
      const s = getState(ctx, f.id);
      const slug = str(f.data.slug);
      if (status === "Live" && s.path && s.path !== pathOf(slug)) throw new Error(`This form is live at ${s.path}. Take it down first, then ask again with the new address.`);
      const clash = (await allForms(ctx)).find((o) => o.id !== f.id && str(o.data.slug) === slug && ["Live", "Waiting for approval"].includes(str(o.data.status)));
      if (clash) throw new Error(`Another form already uses the address ${pathOf(slug)}.`);
      const { req, digest } = request(f);
      if (status === "Live" && digest === s.liveHash) return { message: "Nothing changed since it was approved; it is already live." };
      const ticket = await ctx.env.GATE.publish(req);
      setState(ctx, f.id, { path: req.path, pendingHash: digest, approvalId: ticket.approvalId });
      await ctx.env.STORE.save(KIND, { id: f.id, data: { status: "Waiting for approval" } });
      return { message: `Asked to put ${req.path} live. It waits in Approvals.`, approvalId: ticket.approvalId };
    },

    async unpublishForm(input: { id: string }, ctx: Ctx) {
      const f = await getForm(ctx, input.id);
      const path = getState(ctx, f.id).path || pathOf(str(f.data.slug));
      const removed = await ctx.env.GATE.unpublish(path);
      setState(ctx, f.id, { liveHash: "" });
      await ctx.env.STORE.save(KIND, { id: f.id, data: { status: "Taken down" } });
      return { message: removed ? `Took ${path} off the site.` : "It was not live." };
    },

    async formEmpty(_input: Record<string, never>, _ctx: Ctx) {
      return {
        html: `<style>body{margin:0;font-family:var(--os-font);color:var(--os-text);background:transparent}.box{padding:var(--os-space-xl) var(--os-space-lg);text-align:center;border:1px dashed var(--os-border);border-radius:var(--os-radius);background:var(--os-surface)}h2{margin:0 0 var(--os-space-xs);font-family:var(--os-font-heading);font-size:var(--os-size-lg)}p{margin:0 auto;max-width:460px;font-size:var(--os-size-sm);line-height:1.5;color:var(--os-muted)}</style><div class="box"><h2>No forms yet</h2><p>Ask Claude for a form: say what it is for and what it should ask. You see it here as visitors will, ask to put it live, then paste its snippet on any page of your site.</p></div>`,
      };
    },
  },
  events: {
    // A post on one of its own forms: count it by path and time only.
    async "form.sent"(event, ctx: Ctx) {
      const p = plain(event.payload) as { path?: unknown } | null;
      const path = p && typeof p.path === "string" ? p.path : "";
      if (!path.startsWith(PREFIX)) return;
      ctx.sql.exec("INSERT INTO posts (path, at) VALUES (?, ?)", path, new Date().toISOString());
    },
  },
  async approvalDecided(decision, ctx: Ctx) {
    if (decision.state === "pending") return;
    const row = ctx.sql.exec<{ form_id: string }>("SELECT form_id FROM state WHERE approval_id = ?", decision.approvalId).toArray()[0];
    if (!row) return;
    const id = row.form_id as string;
    const s = getState(ctx, id);
    // An earlier approved version stays live when a re-ask is not approved.
    const v = plain(decision.result) as { ok?: boolean } | undefined;
    if (decision.state === "approved" && !(v && v.ok === false)) {
      setState(ctx, id, { liveHash: s.pendingHash, pendingHash: "" });
      await ctx.env.STORE.save(KIND, { id, data: { status: "Live" } });
    } else {
      setState(ctx, id, { pendingHash: "" });
      await ctx.env.STORE.save(KIND, { id, data: { status: s.liveHash ? "Live" : decision.state === "rejected" ? "Not approved" : "Draft" } });
    }
  },
} satisfies Plugin<Scopes>;
