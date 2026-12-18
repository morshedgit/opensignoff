// Transactional Email: each person gets their own message (contract 0.7).
// Two approvable kinds, both `purpose: "transactional"`:
//  - message ("Triggered email"): `on` a trigger of the catalogue. The
//    plugin subscribes to each event its kind lists; the handler sends every
//    approved item whose frozen trigger is that event to the event's person.
//  - listMessage ("Email to a list"): an `audience` of contact ids or a
//    search; Send now mails the next 50 approved people not yet sent it.
// Each email is filled in from the person's own contact: name, email, phone,
// and the details this plugin keeps on contacts (link, code, details). A
// person whose email needs a detail they lack, with no fallback, is held,
// not sent a blank. Once per person per item: the kernel guarantees it for a
// list; for a trigger it guarantees once per event, so the plugin's own
// `deliveries` table keeps it to once per person.
// Nothing is saved on an item after it is asked for: a save ends its approval.
import type { Plugin, PluginContext, PluginEvent, StoredThing, JsonObject, ContactSearch, FrozenTrigger } from "@opensignoff/contract/v0";

type Scopes = "store.write" | "gate.send" | "crm.contacts.read" | "crm.fields.write" | "forms.read" | "events.subscribe";
type Ctx = PluginContext<Scopes>;
const TRIGGERED = "transactional-email.message";
const LISTED = "transactional-email.listMessage";
const BATCH = 50;
// The statuses that mean the person has the email, or it is on its way.
const HAS = new Set(["sent", "queued", "sending", "unknown"]);
const MERGE = /\{\{\s*([a-zA-Z_]+)\s*(?:\|([^}]*))?\}\}/g;
const FIELDS = ["first_name", "name", "email", "phone", "link", "code", "details"];
const OWN_FIELDS = ["link", "code", "details"];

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
  return typeof p === "string" ? p : "";
};
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

type Email = { subject: string; html: string; text: string };
type Person = Record<string, string>;

// --- merge fields ------------------------------------------------------------
// The merge fields an email uses that no person can have.
function unknownFields(e: Email): string[] {
  const out = new Set<string>();
  for (const s of [e.subject, e.html, e.text]) for (const m of s.matchAll(MERGE)) if (!FIELDS.includes(m[1])) out.add(m[1]);
  return [...out];
}
// Fills in one text; `missing` collects fields used with no value and no fallback.
function merge(s: string, p: Person, html: boolean, missing: Set<string>): string {
  return s.replace(MERGE, (_m, k: string, fb?: string) => {
    const val = (p[k] ?? "").trim() || (fb ?? "").trim();
    if (!val) missing.add(k);
    return html ? esc(val) : val;
  });
}
// Simple HTML made from the plain text: paragraphs, line breaks, links.
function htmlFromText(text: string): string {
  const paras = text.split(/\n\s*\n/).map((para) => {
    // Links are found in the raw text, then every piece is escaped.
    const raw = para.trim();
    let body = "";
    let last = 0;
    for (const m of raw.matchAll(/https?:\/\/[^\s<>"']+/g)) {
      const tail = (m[0].match(/[.,;:!?)]+$/) ?? [""])[0];
      const href = m[0].slice(0, m[0].length - tail.length);
      body += esc(raw.slice(last, m.index)) + `<a href="${esc(href)}">${esc(href)}</a>`;
      last = m.index! + href.length;
    }
    body = (body + esc(raw.slice(last))).replace(/\n/g, "<br>");
    return `<p style="margin:0 0 16px">${body}</p>`;
  });
  return `<!DOCTYPE html><html><body style="margin:0;padding:24px;background:#ffffff;color:#1f2937;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5">${paras.join("")}</body></html>`;
}
function render(e: Email, p: Person): { email: Email; missing: string[] } {
  const missing = new Set<string>();
  const subject = merge(e.subject, p, false, missing).replace(/\s+/g, " ").trim();
  const text = merge(e.text, p, false, missing);
  const html = e.html.trim() ? merge(e.html, p, true, missing) : htmlFromText(text);
  return { email: { subject, html, text }, missing: [...missing] };
}
const emailOf = (t: StoredThing): Email => ({ subject: str(t.data.subject), html: str(t.data.html), text: str(t.data.text) });

// A contact's merge values, or null when the contact is gone.
async function person(ctx: Ctx, id: string): Promise<Person | null> {
  const c = await ctx.env.CRM.getContact(id);
  if (!c) return null;
  const name = c.name ? c.name.text.trim() : "";
  const own = (await ctx.env.CRM.getContactFields(id)) ?? {};
  const p: Person = { first_name: name.split(/\s+/)[0] ?? "", name, email: c.email ?? "", phone: c.phone ?? "" };
  for (const f of OWN_FIELDS) p[f] = own[f] === undefined ? "" : String(own[f]);
  return p;
}

// --- items -------------------------------------------------------------------
async function allOf(ctx: Ctx, kind: string): Promise<StoredThing[]> {
  const out: StoredThing[] = [];
  let after: string | undefined = undefined;
  for (;;) {
    const page = await ctx.env.STORE.list(kind, { after, limit: 100 });
    out.push(...page.things);
    if (!page.next || out.length >= 500) break;
    after = page.next;
  }
  return out;
}
async function itemOf(ctx: Ctx, id: string): Promise<StoredThing | null> {
  return (await ctx.env.STORE.get(TRIGGERED, id)) ?? (await ctx.env.STORE.get(LISTED, id));
}
function checkEmail(t: StoredThing) {
  const e = emailOf(t);
  if (!e.subject.trim() || !e.text.trim()) throw new Error("Write a subject and a message first.");
  const bad = unknownFields(e);
  if (bad.length) throw new Error(`${bad.map((f) => `{{${f}}}`).join(", ")} ${bad.length === 1 ? "is not a merge field" : "are not merge fields"}. Use ${FIELDS.map((f) => `{{${f}}}`).join(", ")}.`);
}
function stateWords(state: string): string {
  const w: Record<string, string> = { active: "approved", pending: "waiting for approval", changed: "changed since it was approved, so ask again", withdrawn: "withdrawn", rejected: "turned down", expired: "expired", replaced: "replaced by a newer approval" };
  return w[state] ?? state;
}

// --- one delivery ------------------------------------------------------------
type Row = { status: string; why: string; at: string };
const rowOf = (ctx: Ctx, item: string, contact: string): Row | null =>
  (ctx.sql.exec<Row>("SELECT status, why, at FROM deliveries WHERE item = ? AND contact = ?", item, contact).toArray()[0] as Row | undefined) ?? null;
// sendId: the kernel's id of the send, kept for a later read of how it ended.
function record(ctx: Ctx, item: string, contact: string, status: string, why = "", sendId = "") {
  ctx.sql.exec("INSERT OR REPLACE INTO deliveries (item, contact, status, why, send_id, at) VALUES (?, ?, ?, ?, ?, ?)", item, contact, status, why.slice(0, 300), sendId, new Date().toISOString());
}

// Sends item `t` to contact `to` once. Returns what happened, in one word.
// For a trigger the kernel keeps one email per event, so the plugin's row
// keeps it to one per person. For a list the kernel keeps one per person and
// its `unsent` is the truth (a queued email it later skipped or cancelled
// is unsent again), so the plugin's row is only a record there.
async function deliver(ctx: Ctx, t: StoredThing, to: string, triggered: boolean): Promise<string> {
  if (triggered && HAS.has(rowOf(ctx, t.id, to)?.status ?? "")) return "already";
  const p = await person(ctx, to);
  if (!p) return "gone";
  const { email, missing } = render(emailOf(t), p);
  if (missing.length) {
    record(ctx, t.id, to, "held", `needs ${missing.map((f) => `{{${f}}}`).join(", ")}, which this person does not have`);
    return "held";
  }
  // Read again after the awaits, then claim: no await between the two, so
  // two events for one person cannot both send.
  const before = rowOf(ctx, t.id, to);
  if (triggered && HAS.has(before?.status ?? "")) return "already";
  record(ctx, t.id, to, "sending");
  try {
    const r = await ctx.env.GATE.send({ under: t.id, to, purpose: "transactional", ...email });
    record(ctx, t.id, to, r.status, r.reason ?? "", r.sendId);
    return r.status;
  } catch (err) {
    const msg = errText(err);
    // A trigger event this item's filter does not take (another tag, another
    // page) is not an attempt: put back what was there.
    if (triggered && /does not match the item's trigger|already sent for this/.test(msg)) {
      if (before) ctx.sql.exec("UPDATE deliveries SET status = ?, why = ?, at = ? WHERE item = ? AND contact = ?", before.status, before.why, before.at, t.id, to);
      else ctx.sql.exec("DELETE FROM deliveries WHERE item = ? AND contact = ?", t.id, to);
      return "not-matched";
    }
    // A list: the kernel says this person has it already (its once-per-person key).
    if (!triggered && /already sent to this contact/.test(msg)) {
      record(ctx, t.id, to, HAS.has(before?.status ?? "") ? before!.status : "sent", before?.why ?? "");
      return "already";
    }
    record(ctx, t.id, to, "refused", msg);
    return "refused";
  }
}

// Whether an event's payload matches a frozen trigger's filter, as the
// kernel checks it at the send (which stays the authority): "*", a form's
// pages, or for each filter field one of its values (a list field: any).
function matches(on: FrozenTrigger, payload: Record<string, unknown>): boolean {
  const f = on.filter as unknown;
  if (f === "*") return true;
  if (Array.isArray(f)) return f.some((x) => x && typeof x === "object" && (x as { path?: unknown }).path === payload.path);
  if (!f || typeof f !== "object") return false;
  return Object.entries(f as Record<string, unknown>).every(([k, want]) => {
    const wanted = Array.isArray(want) ? want : [want];
    const got = Array.isArray(payload[k]) ? (payload[k] as unknown[]) : [payload[k]];
    return got.some((g) => wanted.includes(g));
  });
}

// Every approved triggered email whose frozen trigger is this event, to its person.
async function onTrigger(event: PluginEvent, ctx: Ctx) {
  const p = plain(event.payload) as Record<string, unknown> | null;
  const to = p && typeof p.contactId === "string" ? p.contactId : "";
  if (!p || !to) return;
  for (const t of await allOf(ctx, TRIGGERED)) {
    const trig = plain(t.data.trigger) as { event?: unknown } | null;
    if (!trig || typeof trig !== "object" || trig.event !== event.type) continue;
    const s = await ctx.env.GATE.status(t.id);
    if (s?.state !== "active" || s.on?.event !== event.type || !matches(s.on, p)) continue;
    await deliver(ctx, t, to, true);
  }
}

// --- the samples View ----------------------------------------------------------
const CHROME = `<style>
.tx,.tx *{box-sizing:border-box}
.tx{font-family:var(--os-font);font-size:var(--os-size-sm);line-height:1.5;color:var(--os-text);background:var(--os-surface);padding:var(--os-space-sm) var(--os-space-md);border-bottom:1px solid var(--os-border)}
.tx h2{font-family:var(--os-font-heading);font-size:var(--os-size-base);margin:0 0 var(--os-space-xs)}
.tx-note{margin:0 0 var(--os-space-sm);padding:var(--os-space-xs) var(--os-space-sm);border-radius:var(--os-radius);background:var(--os-accent-soft);color:var(--os-text)}
.tx-m{color:var(--os-muted)}
.tx-p{margin:var(--os-space-sm) 0 0;padding:var(--os-space-sm);border:1px solid var(--os-border);border-radius:var(--os-radius);background:var(--os-bg)}
.tx-p h3{margin:0;font-size:var(--os-size-sm)}
.tx-p pre{margin:var(--os-space-xs) 0 0;font-family:var(--os-font-mono);white-space:pre-wrap;word-break:break-word}
.tx-held{color:var(--os-danger);margin:var(--os-space-xs) 0 0}
</style>`;
const NOTE =
  "Transactional email: each person gets their own message about their own matter (a booking, a link, an account), once. It is sent without checking marketing consent, so it must not carry promotions. An address that hard-bounced is still never emailed, and the per-person daily limit still applies.";
const EXAMPLE: Person = { first_name: "Ann", name: "Ann Lee", email: "ann@example.com", phone: "", link: "https://example.com/your-booking", code: "A1B2C3", details: "Tuesday at 10:00" };

async function samplePeople(ctx: Ctx, t: StoredThing): Promise<string[]> {
  const ids = new Set<string>();
  // Real people first: the ones it went to.
  for (const r of ctx.sql.exec<{ contact: string }>("SELECT contact FROM deliveries WHERE item = ? ORDER BY at DESC LIMIT 3", t.id).toArray()) ids.add(r.contact as string);
  if (ids.size < 3 && t.kind === LISTED) {
    const s = await ctx.env.GATE.status(t.id);
    const aud = plain(t.data.audience);
    const listed = s ? [...s.unsent] : Array.isArray(aud) ? aud.filter((x): x is string => typeof x === "string") : [];
    for (const id of listed.slice(0, 3)) ids.add(id);
    if (!s && aud && typeof aud === "object" && !Array.isArray(aud)) {
      try {
        for (const id of (await ctx.env.CRM.searchContacts({ ...(aud as ContactSearch), limit: 3 })).ids) ids.add(id);
      } catch {
        // A search the kernel refuses shows the example person; the ask says why.
      }
    }
  }
  if (ids.size < 3 && t.kind === TRIGGERED) {
    const trig = plain(t.data.trigger) as { event?: unknown; filter?: unknown } | null;
    const f = trig?.filter;
    const tag = trig?.event === "crm.contact.tagged" ? (typeof f === "string" && f !== "*" ? f : Array.isArray(f) && typeof f[0] === "string" ? f[0] : "") : "";
    // People who have the tag already, then people with a personal link set.
    const searches: ContactSearch[] = [...(tag ? [{ tags: [tag], hasEmail: true, limit: 3 }] : []), { fields: [{ field: "transactional-email.link" }], hasEmail: true, limit: 3 }];
    for (const search of searches) {
      if (ids.size >= 3) break;
      try {
        for (const id of (await ctx.env.CRM.searchContacts(search)).ids) ids.add(id);
      } catch {
        // No sample people from this search: the example person may show.
      }
    }
  }
  return [...ids].slice(0, 3);
}

function view(body: string) {
  return { html: `${CHROME}<div class="tx">${body}</div>` };
}

export default {
  actions: {
    async setDetails(input: { contactId: string; link?: string; code?: string; details?: string }, ctx: Ctx) {
      const values: Record<string, string> = {};
      for (const f of OWN_FIELDS) {
        const v = (input as Record<string, string | undefined>)[f]?.trim();
        if (v) values[f] = v;
      }
      if (Object.keys(values).length === 0) throw new Error("Give a personal link, a code or details.");
      if (values.link && !/^https?:\/\/[^\s<>"]+$/i.test(values.link)) throw new Error("The personal link must be a web address starting with https:// (or http://), with no spaces.");
      const c = await ctx.env.CRM.getContact(input.contactId);
      if (!c) throw new Error("No contact has that id.");
      await ctx.env.CRM.setContactFields(input.contactId, values);
      const words: Record<string, string> = { link: "personal link", code: "personal code", details: "details" };
      return { message: `Saved ${c.name ? c.name.text.trim() + "'s" : "this contact's"} ${Object.keys(values).map((k) => words[k]).join(", ")}.` };
    },
    async askMessage(input: { id: string }, ctx: Ctx) {
      const t = await ctx.env.STORE.get(TRIGGERED, input.id);
      if (!t) throw new Error("No triggered email has that id.");
      checkEmail(t);
      const trig = plain(t.data.trigger) as { event?: unknown } | null;
      if (!trig || typeof trig !== "object" || typeof trig.event !== "string") throw new Error('Say when it goes first, for example {"event": "crm.contact.tagged", "filter": "booked"}.');
      const ticket = await ctx.env.GATE.ask({ item: t.id });
      return { message: "Asked for approval. Once an Owner or a Marketer approves it, each person it fires for gets it once.", approvalId: ticket.approvalId };
    },
    async askList(input: { id: string }, ctx: Ctx) {
      const t = await ctx.env.STORE.get(LISTED, input.id);
      if (!t) throw new Error("No email to a list has that id.");
      checkEmail(t);
      const aud = plain(t.data.audience);
      if (!aud || (Array.isArray(aud) && aud.length === 0)) throw new Error('Say who gets it first: a list of contact ids, or a search such as {"tags": ["booked"]}.');
      const ticket = await ctx.env.GATE.ask({ item: t.id });
      return { message: "Asked for approval. Nothing is sent until an Owner or a Marketer approves it; then press Send now.", approvalId: ticket.approvalId };
    },
    async sendList(input: { id: string }, ctx: Ctx): Promise<JsonObject> {
      const t = await ctx.env.STORE.get(LISTED, input.id);
      if (!t) throw new Error("No email to a list has that id.");
      const s = await ctx.env.GATE.status(t.id);
      if (!s || s.state !== "active") throw new Error(s ? `This email is ${stateWords(s.state)}, so it cannot send.` : "This email is not approved yet: Ask for approval first.");
      if (s.unsent.length === 0) return { message: `Everyone it was approved for has it (${s.sent} sent).`, sent: 0, left: 0 };
      // People not tried yet go first, so a few held ones do not block the rest.
      const tried = new Set(ctx.sql.exec<{ contact: string }>("SELECT contact FROM deliveries WHERE item = ?", t.id).toArray().map((r) => r.contact as string));
      const order = [...s.unsent.filter((id) => !tried.has(id)), ...s.unsent.filter((id) => tried.has(id))];
      const counts: Record<string, number> = {};
      for (const to of order.slice(0, BATCH)) {
        const r = await deliver(ctx, t, to, false);
        counts[r] = (counts[r] ?? 0) + 1;
      }
      const left = Math.max(0, order.length - BATCH);
      const parts = [`${counts.sent ?? 0} sent`];
      if (counts.queued) parts.push(`${counts.queued} waiting for tomorrow's daily limit`);
      if (counts.held) parts.push(`${counts.held} held for a missing detail`);
      const other = (counts.skipped ?? 0) + (counts.failed ?? 0) + (counts.refused ?? 0) + (counts.cancelled ?? 0) + (counts.unknown ?? 0);
      if (other) parts.push(`${other} not sent (see People)`);
      return { message: parts.join(", ") + "." + (left ? ` ${plural(left, "person is", "people are")} left: press Send now again.` : ""), sent: counts.sent ?? 0, left };
    },
    async messagePeople(input: { id: string }, ctx: Ctx): Promise<JsonObject> {
      const words: Record<string, string> = { sent: "Sent", queued: "Waiting", sending: "Sending", unknown: "Unknown", held: "Held", skipped: "Skipped", failed: "Failed", cancelled: "Cancelled", refused: "Refused" };
      const rows: JsonObject[] = [];
      for (const r of ctx.sql.exec<{ contact: string; status: string; why: string; at: string }>("SELECT contact, status, why, at FROM deliveries WHERE item = ? ORDER BY at DESC LIMIT 200", input.id).toArray()) {
        const c = await ctx.env.CRM.getContact(r.contact as string);
        rows.push({ contactId: r.contact as string, name: c?.name ? c.name.text : "(deleted contact)", email: c?.email ?? "", result: words[r.status as string] ?? (r.status as string), why: r.why as string, at: r.at as string });
      }
      return { rows };
    },
    async stats(_input: Record<string, never>, ctx: Ctx) {
      const n = (q: string) => (ctx.sql.exec<{ n: number }>(q).one().n as number) ?? 0;
      return { sent: n("SELECT COUNT(*) AS n FROM deliveries WHERE status = 'sent'"), held: n("SELECT COUNT(*) AS n FROM deliveries WHERE status IN ('held', 'skipped', 'failed', 'refused')") };
    },
    // The approval card's samples and each item's own screen.
    async samples(input: { id?: string }, ctx: Ctx) {
      if (!input.id) return view(`<h2>Transactional email</h2><p class="tx-note">${esc(NOTE)}</p><p class="tx-m">Open a triggered email or an email to a list to see it as its people get it.</p>`);
      const t = await itemOf(ctx, input.id);
      if (!t) return view(`<h2>Not found</h2><p class="tx-m">No transactional email has that id.</p>`);
      const e = emailOf(t);
      const ids = await samplePeople(ctx, t);
      const people: { label: string; p: Person }[] = [];
      for (const id of ids) {
        const p = await person(ctx, id);
        if (p) people.push({ label: p.name || p.email || "(no name)", p });
      }
      if (people.length === 0) people.push({ label: `${EXAMPLE.name} (an example person)`, p: EXAMPLE });
      const s = await ctx.env.GATE.status(t.id);
      const state = s ? stateWords(s.state) : "not asked for approval yet";
      const blocks = people.map(({ label, p }) => {
        const r = render(e, p);
        return `<section class="tx-p"><h3>To ${esc(label)}${p.email ? ` &lt;${esc(p.email)}&gt;` : ""}</h3><p class="tx-m">Subject: ${esc(r.email.subject)}</p>${
          r.missing.length ? `<p class="tx-held">Held for this person: it ${esc(`needs ${r.missing.map((f) => `{{${f}}}`).join(", ")}`)}, which they do not have.</p>` : ""
        }<pre>${esc(r.email.text)}</pre></section>`;
      });
      const first = render(e, people[0].p).email;
      const bad = unknownFields(e);
      const head = `<h2>${esc(t.name || "Transactional email")}</h2><p class="tx-note">${esc(NOTE)}</p><p class="tx-m">${esc(state[0].toUpperCase() + state.slice(1))}. From ${esc(str(t.data.sender) || "the default sender")}.</p>${
        bad.length ? `<p class="tx-held">${esc(bad.map((f) => `{{${f}}}`).join(", "))} ${bad.length === 1 ? "is not a merge field" : "are not merge fields"}.</p>` : ""
      }`;
      // The chrome goes just inside the email's own body, as the campaigns plugin does.
      const bar = view(head + blocks.join("") + `<section class="tx-p"><h3>The email as ${esc(people[0].label)} sees it</h3></section>`).html;
      const open = first.html.match(/<body[^>]*>/i);
      const out = open && open.index !== undefined ? first.html.slice(0, open.index + open[0].length) + bar + first.html.slice(open.index + open[0].length) : bar + first.html;
      return { html: out.length > 200000 ? view(head + blocks.join("")).html : out };
    },
  },
  events: {
    "crm.contact.tagged": onTrigger,
    "crm.contact.created": onTrigger,
    "crm.contact.field_changed": onTrigger,
    "form.sent": onTrigger,
    "site-hooks.received": onTrigger,
    async "crm.contact.deleted"(event, ctx: Ctx) {
      const p = plain(event.payload) as { contactId?: unknown } | null;
      if (p && typeof p.contactId === "string") ctx.sql.exec("DELETE FROM deliveries WHERE contact = ?", p.contactId);
    },
  },
} satisfies Plugin<Scopes>;
