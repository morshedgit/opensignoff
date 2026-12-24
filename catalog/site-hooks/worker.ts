// Site hooks 1.0: a website's own forms keep doing what they do, and also
// send opensignoff what it needs.
// - A hook is a store kind: one place the site sends to (a contact form, a
//   download request). It says which incoming names are the email, name,
//   phone and consent box, the consent wording, tags to add and the name
//   automations listen for. An AI client sets it up over MCP; the screens are
//   for reading.
// - Each call reaches the inbound action at /_os/h/site-hooks/<address>. The
//   kernel has already checked the key, or the website for a call without a
//   key, the limits and the size. The hook then: is it live, and does it take
//   this kind of call; save or update the contact with its tags; record
//   consent only when the box was ticked; keep the other answers on the
//   contact's timeline; emit site-hooks.received for approved automations.
// - A call with a key gets a receipt (receiptId, contactId, consent); a call
//   without a key only { ok } or an error code, never whether the person was
//   already known. GET /receipts/<id>, with a key, gives a receipt's status.
// - 1.2 (issue #361): a call in-process, without a key, reaches the hook as
//   a key call (auth.kind "key"), so it gets the receipt; the hook needs no
//   change, only its screen and README name the three callers.
// - 1.3 (issue #368): a call from a browser, without a key, reaches the hook
//   only with the core's one-time token and an empty honeypot; the kernel
//   checks both and takes them out first. Only the screen and the README
//   change: they say what the site's form must carry.
// - 1.10 (issue #388): the unmapped answers also go on the event, as answers,
//   capped: at most 50 scalar values, each text cut to 1,000 characters.
// - 1.9 (issue #462): a hook with a file makes the visitor's download link
//   before it emits its event, for as long as its approval says (the
//   hook's linkMinutes, frozen at the ask as approval.shareMinutes, issue
//   #461), and passes it on as data.link with the hook's title for the
//   file (downloadTitle), or else the file's name, as data.details. The manifest declares both as values the plugin makes
//   itself (events.emits[].ownValues, issue #460), so an automation's email
//   may put them in its subject; a site's own link or details therefore
//   cannot be passed on by a hook with a file (it is not ready). The site
//   still gets the link in the answer as download.
// - The plugin sends nothing itself. Its own table keeps one row per call,
//   counts only: what the person typed goes on the timeline.
// - 1.1 (issue #350): a hook can answer the visitor at once: a message, a
//   page to go to (a path, or an address on one of the hook's websites), and
//   a file to download. The file goes out only as a core-signed link
//   (GATE.shareLink, 15 minutes) to the version an Owner or a Marketer
//   approved for this hook (Ask for approval); until then, or after any
//   change to the hook, a call to it is refused with download_not_approved.
// - 1.5 (issue #385): that caller is a site Worker through the Hooks
//   binding; the screen and README no longer show opensignoff/worker.
// - 1.6 (issue #416): a hook may pass posted values on with its event, in
//   the event's data (contract 0.7, events.emits[].data): a personal link
//   (url), a code and details (text), each under the name the hook says the
//   site sends it as. The kernel checks them again at the emit. Only a hook
//   called with a key (or through the binding) passes values on: from a
//   browser anyone could put their own link in an email sent because of the
//   event. A bad link is refused before anything is saved.
import type { Plugin, PluginContext, StoredThing, JsonObject, JsonValue, InboundRequest, InboundAnswer } from "@opensignoff/contract/v0";

type Scopes = "store.write" | "gate.share" | "inbound.receive" | "crm.consent.write" | "crm.timeline.write" | "events.emit" | "events.subscribe";
type Ctx = PluginContext<Scopes>;
const KIND = "site-hooks.hook";
const EVENT = "site-hooks.received";
const BASE = "/_os/h/site-hooks/";
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?$/;
const RESERVED = new Set(["receipts"]);
const WEEK = 7 * 86400e3;
const ACCESS_PUBLIC = "Without a key, from the browser";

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
  return typeof p === "string" ? p.trim() : typeof p === "number" && Number.isFinite(p) ? String(p) : "";
};
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const list = (s: string, max: number) => s.split(",").map((x) => x.trim()).filter(Boolean).slice(0, max);
// One line, no control or hidden characters, at most n characters.
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;
const oneLine = (s: string, n: number) => s.replace(HIDDEN, " ").replace(/\s+/g, " ").trim().slice(0, n);

// --- a hook, read -----------------------------------------------------------
type Hook = {
  id: string;
  name: string;
  purpose: string;
  live: boolean;
  slug: string;
  publicCalls: boolean;
  origins: string[];
  map: { email: string; name: string; phone: string; consent: string };
  // 1.6: the posted names passed on with the event, by value name; an empty
  // name passes nothing on.
  pass: Record<PassName, string>;
  consentText: string;
  tags: string[];
  trigger: string;
  // What the visitor gets back (1.1): each optional.
  message: string;
  redirect: string;
  download: string;
  // 1.9: how long each download link works, in minutes, and the title an
  // email gives the file (empty: the file's name).
  minutes: number;
  downloadTitle: string;
};
// 1.6: the values a hook can pass on with its event, as the manifest
// declares them in events.emits[].data.
type PassName = "link" | "code" | "details";
const PASS: { name: PassName; field: string; words: string; url: boolean }[] = [
  { name: "link", field: "linkField", words: "Personal link", url: true },
  { name: "code", field: "codeField", words: "Code", url: false },
  { name: "details", field: "detailsField", words: "Details", url: false },
];
const TEXT_MAX = 1000;
// 1.10: the answers carried on the event (the timeline keeps them all). Each
// text is cut to the kernel's per-value cut for notices (VALUE_MAX, 1,000
// characters), and at most this many keys go, so one large post does not
// bloat every subscriber's delivery. Keep both in step with the manifest's
// payloadSchema for answers.
const EVENT_ANSWERS_MAX_KEYS = 50;
const EVENT_ANSWER_VALUE_MAX = 1000;
const URL_MAX = 2000;
// Hidden or control characters other than line breaks and tabs: the
// characters the kernel refuses in a text value.
const HIDDEN_TEXT = /(?![\n\r\t])[\p{Cc}\p{Cf}\u{2028}\u{2029}\u{FE00}-\u{FE0F}\u{E0100}-\u{E01EF}]/u;
function webAddress(v: string): boolean {
  if (v.length > URL_MAX || !/^https?:\/\/[^\s<>"'`\\]+$/i.test(v)) return false;
  try {
    const u = new URL(v);
    return (u.protocol === "https:" || u.protocol === "http:") && u.hostname !== "";
  } catch {
    return false;
  }
}

// A page on the business's own site: a path, or an https address on one of
// the hook's websites.
const PATH = /^\/(?!\/)[A-Za-z0-9._~!$&'()*+,;=:@%\/?#-]*$/;
function redirectOk(r: string, origins: string[]): boolean {
  if (PATH.test(r)) return true;
  try {
    const u = new URL(r);
    return u.protocol === "https:" && !u.username && !u.password && origins.includes(u.origin.toLowerCase());
  } catch {
    return false;
  }
}
function hookOf(t: StoredThing): Hook {
  const d = t.data;
  const name = oneLine(str(t.name), 120) || "Untitled hook";
  return {
    id: t.id,
    name,
    purpose: str(d.purpose),
    live: str(d.status) === "Live",
    slug: str(d.slug),
    publicCalls: str(d.access) === ACCESS_PUBLIC,
    origins: list(str(d.origins), 20).map((o) => o.replace(/\/+$/, "").toLowerCase()),
    map: { email: str(d.emailField) || "email", name: str(d.nameField) || "name", phone: str(d.phoneField) || "phone", consent: str(d.consentField) || "consent" },
    pass: Object.fromEntries(PASS.map((x) => [x.name, oneLine(str(d[x.field]), 50)])) as Record<PassName, string>,
    consentText: str(d.consentText),
    tags: list(str(d.tags), 10).map((x) => x.toLowerCase().slice(0, 40)),
    trigger: oneLine(str(d.trigger), 60) || name.slice(0, 60),
    message: str(d.answerMessage).replace(HIDDEN, " ").slice(0, 500),
    redirect: str(d.answerRedirect),
    download: str(d.download),
    minutes: typeof plain(d.linkMinutes) === "number" ? (plain(d.linkMinutes) as number) : 15,
    downloadTitle: oneLine(str(d.downloadTitle), 200),
  };
}
// 1.9: a link's lifetime in plain words.
const lifetime = (m: number) => (m % 1440 === 0 ? plural(m / 1440, "day", "days") : m % 60 === 0 ? plural(m / 60, "hour", "hours") : plural(m, "minute", "minutes"));
// 1.9: the values a hook with a file passes on itself.
const OWN_PASS: PassName[] = ["link", "details"];

// What needs fixing before the hook can take calls; nothing about wording.
// `others`: the other live hooks, so two hooks never share a trigger name or a
// name (one automation would start for both).
function problems(h: Hook, others: Hook[] = []): string[] {
  const p: string[] = [];
  const sameTrigger = others.find((o) => o.id !== h.id && o.trigger.toLowerCase() === h.trigger.toLowerCase());
  if (sameTrigger) p.push(`The hook ${sameTrigger.name} has the same trigger name, ${h.trigger}, so an automation would start for both. Give one of them another trigger name.`);
  const sameName = others.find((o) => o.id !== h.id && o.name.toLowerCase() === h.name.toLowerCase());
  if (sameName && sameName !== sameTrigger) p.push(`Another hook is also named ${h.name}. Give one of them another name.`);
  if (!SLUG.test(h.slug) || RESERVED.has(h.slug)) p.push("The address may use only lowercase letters, digits and dashes, for example download-request (receipts is kept for receipts).");
  const names = [h.map.email, h.map.name, h.map.phone, h.map.consent];
  if (new Set(names).size !== names.length) p.push("Two of the email, name, phone and consent box come in under the same name.");
  const passed = PASS.map((x) => h.pass[x.name]).filter(Boolean);
  if (new Set(passed).size !== passed.length || passed.some((n) => names.includes(n))) p.push("A value passed on with the event comes in under the same name as another field. Give each its own name.");
  if (h.download && OWN_PASS.some((n) => h.pass[n])) p.push("A hook with a file passes its own download link and the file's title with the event, as link and details. Clear Personal link and Details passed on, or send them as answers instead.");
  if (passed.length && h.publicCalls) p.push("Values passed on with the event need calls with a key or from your site's Worker: from a browser anyone could put their own link or words in an email sent because of the event. Set How it is called to With a key, or clear the values passed on.");
  for (const o of h.origins) if (!/^https?:\/\/[a-z0-9.-]+(:\d+)?$/.test(o)) p.push(`${o} is not a website address (such as https://www.example.com).`);
  if (h.redirect && !redirectOk(h.redirect, h.origins)) p.push("The page to send visitors to must be a path on your site, such as /thanks, or a full https address on one of the hook's websites.");
  return p;
}

const liveHooks = async (ctx: Ctx): Promise<Hook[]> => (await allHooks(ctx)).map(hookOf).filter((h) => h.live);
async function allHooks(ctx: Ctx): Promise<StoredThing[]> {
  const out: StoredThing[] = [];
  let after: string | undefined = undefined;
  for (;;) {
    const page = await ctx.env.STORE.list(KIND, { after, limit: 100 });
    out.push(...page.things);
    if (!page.next || out.length >= 1000) break;
    after = page.next;
  }
  return out;
}

// --- counts (own table) -------------------------------------------------------
const since = () => new Date(Date.now() - WEEK).toISOString();
type Week = { calls: number; newContacts: number; consents: number; last: string };
function weekOf(ctx: Ctx, hookId?: string): Week {
  const where = hookId ? "hook_id = ? AND at >= ?" : "at >= ?";
  const args = hookId ? [hookId, since()] : [since()];
  const r = ctx.sql.exec<{ calls: number; fresh: number | null; consents: number | null }>(`SELECT COUNT(*) AS calls, SUM(new_contact) AS fresh, SUM(consent = 'recorded') AS consents FROM calls WHERE ${where}`, ...args).toArray()[0];
  const last = hookId ? ((ctx.sql.exec<{ at: string | null }>("SELECT MAX(at) AS at FROM calls WHERE hook_id = ?", hookId).toArray()[0]?.at as string | null) ?? "") : "";
  return { calls: (r?.calls as number) ?? 0, newContacts: (r?.fresh as number) ?? 0, consents: (r?.consents as number) ?? 0, last };
}
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const when = (iso: string) => (iso ? `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC` : "never");

// --- the call ------------------------------------------------------------------
const answer = (status: number, body: JsonValue): InboundAnswer => ({ status, body });
const refuse = (status: number, error: string) => answer(status, { error });
const TICKED = new Set(["true", "on", "yes", "1"]);
const EMAIL = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
// A phone as people type it: digits with spaces, dots, dashes, brackets and
// an optional leading +, 7 to 15 digits.
const phoneShape = (p: string) => /^\+?[0-9 ().-]{7,24}$/.test(p) && (p.match(/[0-9]/g) ?? []).length >= 7 && (p.match(/[0-9]/g) ?? []).length <= 15;
const ticked =(v: unknown) => v === true || v === 1 || (typeof v === "string" && TICKED.has(v.trim().toLowerCase()));
const newId = () => "rcpt_" + [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, "0")).join("");

async function receipt(req: InboundRequest, ctx: Ctx, id: string): Promise<InboundAnswer> {
  if (req.auth.kind !== "key") return refuse(401, "key_required");
  if (req.method !== "GET") return refuse(405, "method_not_allowed");
  const r = ctx.sql.exec<{ id: string; hook_id: string; at: string; contact_id: string | null; consent: string; event_id: string | null }>("SELECT id, hook_id, at, contact_id, consent, event_id FROM calls WHERE id = ? AND keyed = 1", id).toArray()[0];
  if (!r) return refuse(404, "not_found");
  const t = await ctx.env.STORE.get(KIND, r.hook_id as string);
  return answer(200, {
    ok: true,
    receiptId: r.id as string,
    status: "done",
    at: r.at as string,
    hook: t ? hookOf(t).name : null,
    contactId: (r.contact_id as string | null) ?? null,
    consent: r.consent as string,
    eventSent: !!r.event_id,
  });
}

async function receive(req: InboundRequest, ctx: Ctx): Promise<InboundAnswer> {
  const path = req.path.replace(/\/+$/, "");
  const rm = path.match(/^\/receipts\/(rcpt_[0-9a-f]{24})$/);
  if (rm) return receipt(req, ctx, rm[1]);
  const slug = path.slice(1);
  if (!SLUG.test(slug) || RESERVED.has(slug)) return refuse(404, "not_found");
  const found = (await ctx.env.STORE.list(KIND, { where: { slug }, limit: 10 })).things.map(hookOf);
  if (!found.length) return refuse(404, "not_found");
  const live = found.filter((h) => h.live);
  if (!live.length) return refuse(403, "hook_off");
  if (live.length > 1) return refuse(409, "hook_ambiguous");
  const h = live[0];
  if (req.method !== "POST") return refuse(405, "method_not_allowed");
  if (problems(h, await liveHooks(ctx)).length) return refuse(409, "hook_not_ready");

  // Who may call: a key always; without a key only a hook that says so, and
  // only from its own websites when it lists any.
  const keyed = req.auth.kind === "key";
  if (req.auth.kind === "public") {
    if (!h.publicCalls) return refuse(401, "key_required");
    if (h.origins.length && !h.origins.includes(req.auth.origin.toLowerCase())) return refuse(403, "origin_not_allowed");
  }
  // A file answer only once the hook is approved as it is now: refused
  // before anything is saved, so the visitor can try again later.
  if (h.download) {
    const s = await ctx.env.GATE.status(h.id);
    if (!s || s.state !== "active") return refuse(409, "download_not_approved");
  }

  const body = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) return refuse(400, "invalid_body");
  const b = body as JsonObject;
  const email = str(b[h.map.email]).toLowerCase();
  const name = oneLine(str(b[h.map.name]), 200);
  const phone = str(b[h.map.phone]);
  // Shapes first, before any lookup, so the answer is the same whether or
  // not the person is known.
  if (!email && !phone) return refuse(400, "email_or_phone_required");
  if (email && (email.length > 254 || !EMAIL.test(email))) return refuse(400, "invalid_email");
  if (phone && !phoneShape(phone)) return refuse(400, "invalid_phone");
  const emailTyped = email !== "";
  // 1.6: the values passed on with the event, checked before anything is
  // saved, as the kernel checks them again at the emit.
  const data: JsonObject = {};
  for (const x of PASS) {
    const posted = h.pass[x.name];
    if (!posted) continue;
    const v = str(b[posted]);
    if (!v) continue;
    if (x.url ? !webAddress(v) : v.length > TEXT_MAX || HIDDEN_TEXT.test(v)) return refuse(400, `invalid_${x.name}`);
    data[x.name] = v;
  }

  // Save or update the contact. A call never changes a stored email or name:
  // for a typed email only, it adds tags, and a call with the hook's key also
  // fills a name or phone that is empty. A call without the key (from a
  // public page, so anyone could make it with any address) never fills a
  // detail of a contact that is already there (1.7, issue 428). A phone that
  // already belongs to another person is left out, so a typed email never
  // takes over someone else's contact through their phone.
  // Tags only for a typed email (the contact found or made by it): a tag
  // can start an automation that emails, and a phone-only call must not.
  const tags = emailTyped ? h.tags : [];
  let contactId: string;
  let created = false;
  try {
    const byEmail = email ? (await ctx.env.CRM.findContacts({ email, limit: 1 }))[0] : undefined;
    const byPhone = phone ? (await ctx.env.CRM.findContacts({ phone, limit: 1 }))[0] : undefined;
    const known = email ? byEmail : byPhone;
    const phoneFree = !!phone && (!byPhone || (known !== undefined && byPhone.id === known.id));
    const save = async (withPhone: boolean) => {
      if (known) {
        // Found by phone only: nothing about the stored contact changes (no
        // tag, no name, no detail), as for tags.
        if (!emailTyped) return { contact: known, created: false };
        const up: { id: string; tags?: string[]; name?: string; phone?: string } = { id: known.id };
        if (tags.length) up.tags = tags;
        if (keyed && name && !known.name) up.name = name;
        if (keyed && withPhone && !known.phone) up.phone = phone;
        return ctx.env.CRM.upsertContact(up);
      }
      return ctx.env.CRM.upsertContact({ ...(email ? { email } : { phone }), ...(email && withPhone ? { phone } : {}), ...(name ? { name } : {}), ...(tags.length ? { tags } : {}) });
    };
    let r;
    try {
      r = await save(phoneFree);
    } catch (e) {
      // A phone the core does not take: keep the person without it.
      if (!email || !phoneFree) throw e;
      r = await save(false);
    }
    contactId = r.contact.id;
    created = r.created;
  } catch {
    return refuse(400, "invalid_contact");
  }

  // Consent, only for a ticked box, with the hook's wording, and only for an
  // email address the person typed (the contact was found or made by it).
  let consent: "recorded" | "not-given" | "not-recorded" = "not-given";
  if (ticked(plain(b[h.map.consent]))) {
    consent = "not-recorded";
    if (h.consentText && emailTyped) {
      try {
        const r = await ctx.env.CRM.recordConsent({ contactId, channel: "email", purpose: "marketing", text: h.consentText, source: oneLine(h.name, 60) });
        if (r.state === "recorded") consent = "recorded";
      } catch {
        consent = "not-recorded";
      }
    }
  }

  // The rest of what the site sent, on the timeline as the person's answers.
  const mapped = new Set([h.map.email, h.map.name, h.map.phone, h.map.consent]);
  const answers: JsonObject = {};
  for (const [k, v] of Object.entries(b)) if (!mapped.has(k)) answers[k] = v;
  // The same answers for the event, scalars only and cut (1.10).
  const eventAnswers: JsonObject = {};
  for (const [k, v] of Object.entries(answers)) {
    if (Object.keys(eventAnswers).length >= EVENT_ANSWERS_MAX_KEYS) break;
    if (typeof v === "string") eventAnswers[k] = v.slice(0, EVENT_ANSWER_VALUE_MAX);
    else if (typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) eventAnswers[k] = v;
  }
  const id = newId();
  await ctx.env.CRM.appendHistory(contactId, { kind: EVENT, summary: `Sent from the website through the hook ${h.name}`, data: { hook: h.name, receipt: id, answers } });

  // 1.9: the download link first, so the event carries it (and the file's
  // name) for an automation's email; these are the hook's own values.
  let link: { url: string; expiresAt: string; name: string } | null = null;
  if (h.download) {
    try {
      link = await ctx.env.GATE.shareLink(h.id, h.download);
      data.link = link.url;
      data.details = h.downloadTitle || oneLine(link.name, 200);
    } catch {
      // The approval ended between the check above and now.
      link = null;
    }
  }

  const ev = await ctx.env.EVENTS.emit(EVENT, { contactId, hook: h.name, trigger: h.trigger, emailTyped, receipt: id, ...(Object.keys(eventAnswers).length ? { answers: eventAnswers } : {}), ...(Object.keys(data).length ? { data } : {}) });
  ctx.sql.exec("INSERT INTO calls (id, hook_id, at, keyed, contact_id, new_contact, consent, event_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", id, h.id, new Date().toISOString(), keyed ? 1 : 0, contactId, created ? 1 : 0, consent, ev.eventId);

  // What the visitor gets back. A call without a key learns nothing about
  // the person: only the hook's own answer.
  const back: JsonObject = { ok: true };
  if (h.message) back.message = h.message;
  if (h.redirect) back.redirect = h.redirect;
  if (h.download) {
    if (link) back.download = { url: link.url, expiresAt: link.expiresAt, name: link.name };
    else back.downloadError = "download_not_approved";
  }
  if (!keyed) return answer(200, back);
  return answer(200, { ...back, receiptId: id, contactId, consent });
}

// The answer in plain words, for the hook's screen.
function answerWords(h: Hook, file: string): string {
  const parts: string[] = [];
  if (h.message) parts.push(`shows the message <em>${esc(h.message)}</em>`);
  if (h.redirect) parts.push(`sends them to <em>${esc(h.redirect)}</em>`);
  if (h.download) parts.push(`gives them a download link to <em>${esc(file || "the chosen file")}</em> that works for ${lifetime(h.minutes)}, and passes the link and ${h.downloadTitle ? `the title <em>${esc(h.downloadTitle)}</em>` : "the file's name"} on with the event`);
  if (!parts.length) return "Then your site answers the visitor as it always has.";
  const last = parts.pop()!;
  return `Then it answers the visitor at once: it ${parts.length ? `${parts.join(", ")} and ${last}` : last}.`;
}
// Where the file answer stands, in plain words; "" when there is none.
async function downloadState(h: Hook, ctx: Ctx): Promise<{ file: string; words: string; ok: boolean; links: number }> {
  if (!h.download) return { file: "", words: "", ok: true, links: 0 };
  const s = await ctx.env.GATE.status(h.id);
  const f = s && "share" in s ? s.files.find((x) => x.id === h.download) : undefined;
  const file = f?.name ?? "";
  const links = s && "share" in s ? s.files.reduce((n, x) => n + x.links, 0) : 0;
  if (s?.state === "active") return { file, ok: true, links, words: `The file is approved: each visitor gets their own link to exactly the version approved. ${plural(links, "link", "links")} given out so far.` };
  if (s?.state === "pending") return { file, ok: false, links, words: "The file waits for approval in Approvals. Until an Owner or a Marketer approves it, calls to this hook are refused." };
  return { file, ok: false, links, words: "The file needs approval before the hook hands it out: press Ask for approval. Until then calls to this hook are refused. Any change to the hook needs a new approval." };
}

// --- screens ---------------------------------------------------------------------
function sentence(h: Hook): string {
  const parts = ["saves the person as a contact"];
  if (h.consentText) parts.push("records their consent to marketing email when they type their email and tick the box");
  if (h.tags.length) parts.push(`tags them ${h.tags.map((t) => `<em>${esc(t)}</em>`).join(", ")}`);
  const last = parts.pop()!;
  const s = parts.length ? `${parts.join(", ")} and ${last}` : last;
  return s.charAt(0).toUpperCase() + s.slice(1) + ".";
}

// Who can send to this hook, in plain words: three kinds of caller.
function callers(h: Hook): string {
  const browsers = h.publicCalls
    ? h.origins.length
      ? "visitors' browsers, without a key, only on the websites listed for this hook"
      : "visitors' browsers, without a key, only on the websites an Owner listed for Site hooks"
    : null;
  return (
    "Who can send to it: your site's own Worker, through a binding in the same Cloudflare account, with no key; another server, with a key an Owner makes" +
    (browsers
      ? `; and ${browsers}. Each form on your site must carry a one-time pass that opensignoff gives the page, and a hidden field left empty, so automated sign-ups are turned away before the hook runs.`
      : ". Visitors' browsers cannot: this hook takes calls from servers only.")
  );
}

// Issue #368: what a page's form must carry for a call without a key: the
// core's one-time token (_os_t) and the empty honeypot (_os_hp). The page
// fetches the token from the core when the visitor first uses the form.
function browserCall(h: Hook, extra: string, origin: string): string {
  const path = `/${h.slug || "your-address"}`;
  const url = `${origin}${BASE}${h.slug || "your-address"}`;
  const answer = `// Answers {"ok":true${extra}}, or {"error":"..."} with a 4xx status:\n// token.missing, token.too_fast (sent within 3 seconds), token.used (send again\n// with a new token), token.expired (after 2 hours), token.honeypot.${h.message ? "\n// Show message as text (element.textContent = answer.message), never as HTML." : ""}`;
  return (
    `// Every call from a browser carries a one-time token from opensignoff in the\n// field _os_t, and the hidden field _os_hp left empty (bots fill it in).\n\n` +
    `// In the form:\n// <input name="_os_hp" style="display:none" tabindex="-1" autocomplete="off">\n\n` +
    `// Get a token when the visitor first focuses the form, not on every page load.\nlet token;\nform.addEventListener("focusin", () => {\n  token = fetch("${origin}/_os/h/_token/site-hooks${path}").then((r) => r.json()).then((j) => j.token);\n}, { once: true });\n\n` +
    `// Then, when the visitor sends the form:\nconst body = new FormData(form); // holds _os_hp\nbody.set("_os_t", await token);\nconst answer = await (await fetch("${url}", { method: "POST", body })).json();\n${answer}`
  );
}

// How an automation starts from this hook, in plain words.
function automations(h: Hook): string {
  const tags = h.tags.map((t) => `<em>${esc(t)}</em>`).join(" or ");
  const each = `Automations in the Automations plugin can start each time someone sends <em>${esc(h.trigger)}</em>.`;
  return h.tags.length ? `${each} Or start them when the tag ${tags} is added, only the first time.` : each;
}

// Issue #374: `origin` is the public host's (ctx.publicUrl), where hooks are
// served; a placeholder until the workspace has one.
const PLACEHOLDER_ORIGIN = "https://go.example.com";
function originOf(ctx: Ctx): string | null {
  const u = ctx.publicUrl("/");
  return u ? u.slice(0, -1) : null;
}

function exampleCall(h: Hook, origin: string): string {
  const sample: JsonObject = { [h.map.email]: "person@example.com", [h.map.name]: "Sam Example" };
  if (h.consentText) sample[h.map.consent] = true;
  sample.message = "Hello";
  const url = `${origin}${BASE}${h.slug || "your-address"}`;
  const extra = [h.message ? `"message":"..."` : "", h.redirect ? `"redirect":"${h.redirect}"` : "", h.download ? `"download":{"url":"${origin}/_os/s/...","expiresAt":"...","name":"..."}` : ""].filter(Boolean).map((s) => `,${s}`).join("");
  if (h.publicCalls) return browserCall(h, extra, origin);
  return `curl -X POST ${url} \\\n  -H "Authorization: Bearer YOUR_KEY" \\\n  -H "Content-Type: application/json" \\\n  -H "Idempotency-Key: post-1" \\\n  -d '${JSON.stringify(sample)}'\n# Answers {"ok":true${extra},"receiptId":"rcpt_...","contactId":"...","consent":"recorded"}${h.message ? "\n# Show message as text, never as HTML." : ""}\n# consent is recorded, not-given or not-recorded.\n# GET ${BASE}receipts/<receiptId> with the key gives its status.`;
}

// Issue #374: a site with its own Worker in the same Cloudflare account
// calls the hook through a service binding to opensignoff's Hooks
// entrypoint, without a key; the site declares the binding.
function bindingCall(h: Hook): string {
  const sample: JsonObject = { [h.map.email]: "person@example.com", [h.map.name]: "Sam Example" };
  if (h.consentText) sample[h.map.consent] = true;
  return `// In the site Worker's wrangler.jsonc:\n// "services": [{ "binding": "HOOKS", "service": "<opensignoff Worker>", "entrypoint": "Hooks" }]\n// <opensignoff Worker>: the name this workspace was deployed as, "opensignoff"\n// unless deploy.local.json names another instance. Another name binds another workspace.\n\nconst r = await env.HOOKS.call("site-hooks", "/${h.slug || "your-address"}", ${JSON.stringify(sample)}, { idempotencyKey: "post-1", request });\n// request: the visitor's request your Worker is answering, so each visitor has their own limit.\n// r.status 200, r.body {"ok":true,"receiptId":"rcpt_...","contactId":"...","consent":"recorded"}`;
}

const VIEW_CSS = `<style>
*{box-sizing:border-box}
body{margin:0;background:var(--os-bg);color:var(--os-text);font-family:var(--os-font);font-size:var(--os-size-sm);line-height:1.5}
.wrap{display:flex;flex-direction:column;gap:var(--os-space-sm);padding:var(--os-space-md);max-width:860px;margin:0 auto}
h2{margin:0;font-family:var(--os-font-heading);font-size:var(--os-size-lg)}
.does{margin:0;font-size:var(--os-size-base)}
.does em{font-style:normal;font-weight:600}
.state{display:inline-flex;align-items:center;gap:6px;font-weight:600}
.state i{width:8px;height:8px;border-radius:50%;background:var(--os-muted)}
.state.live i{background:var(--os-success)}
.warn{margin:0;padding:var(--os-space-sm) var(--os-space-md);border:1px solid var(--os-warning);background:var(--os-warning-soft);border-radius:var(--os-radius)}
.week{display:grid;grid-template-columns:repeat(3,1fr);gap:var(--os-space-sm)}
.week div{border:1px solid var(--os-border);background:var(--os-surface);border-radius:var(--os-radius);padding:var(--os-space-sm) var(--os-space-md)}
.week b{display:block;font-size:var(--os-size-xl);font-family:var(--os-font-heading)}
.week span{color:var(--os-muted);font-size:var(--os-size-xs)}
.muted{color:var(--os-muted);margin:0}
details{border:1px solid var(--os-border);background:var(--os-surface);border-radius:var(--os-radius)}
summary{cursor:pointer;padding:var(--os-space-sm) var(--os-space-md);font-weight:600}
.in{padding:0 var(--os-space-md) var(--os-space-md)}
.in p{margin:0 0 var(--os-space-xs);color:var(--os-muted)}
dl{margin:0;display:grid;grid-template-columns:auto 1fr;gap:2px var(--os-space-sm)}
dt{color:var(--os-muted)}dd{margin:0}
code,pre{font-family:var(--os-font-mono);font-size:var(--os-size-xs)}
pre{margin:0;white-space:pre-wrap;word-break:break-all;background:var(--os-canvas);border:1px solid var(--os-border);border-radius:var(--os-radius-small, 4px);padding:var(--os-space-sm)}
</style>`;

const fold = (title: string, inner: string) => `<details><summary>${esc(title)}</summary><div class="in">${inner}</div></details>`;
const pairs = (rows: [string, string][]) => `<dl>${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join("")}</dl>`;
const emptyView = (title: string, body: string) => ({ html: `${VIEW_CSS}<div class="wrap"><h2>${esc(title)}</h2><p class="muted">${esc(body)}</p></div>` });

export default {
  actions: {
    // The kernel calls it with an InboundRequest (contract section 7b).
    async receive(input: JsonObject, ctx: Ctx): Promise<JsonObject> {
      return (await receive(input as unknown as InboundRequest, ctx)) as JsonObject;
    },

    // Issue #350: the sign-off for the file a hook hands out.
    async askDownload(input: { id: string }, ctx: Ctx): Promise<JsonObject> {
      const t = await ctx.env.STORE.get(KIND, input.id);
      if (!t) throw new Error("This hook was deleted.");
      const h = hookOf(t);
      if (!h.download) throw new Error("This hook gives no file: choose one under Answer first.");
      const s = await ctx.env.GATE.status(h.id);
      if (s?.state === "active") return { message: "The file is already approved for this hook." };
      if (s?.state === "pending") return { message: "Already waiting for approval in Approvals.", approvalId: s.approvalId };
      const ticket = await ctx.env.GATE.ask({ item: h.id });
      return { message: "Asked for approval of the file. It waits in Approvals; no link is given until an Owner or a Marketer approves it.", approvalId: ticket.approvalId };
    },

    async hookView(input: { id?: string }, ctx: Ctx) {
      if (!input.id) return emptyView("Site hooks", "Open a hook under Marketing, Site hooks to see what it does.");
      const t = await ctx.env.STORE.get(KIND, input.id);
      if (!t) return emptyView("Nothing to show", "This hook was deleted.");
      const h = hookOf(t);
      const w = weekOf(ctx, h.id);
      const bad = problems(h, await liveHooks(ctx));
      const origin = originOf(ctx);
      const path = `${BASE}${h.slug || "your-address"}`;
      const address = ctx.publicUrl(path) ?? `${PLACEHOLDER_ORIGIN}${path}`;
      const dl = await downloadState(h, ctx);

      const head =
        `<h2>${esc(h.name)}</h2>` +
        (h.purpose ? `<p class="muted">${esc(h.purpose)}</p>` : "") +
        `<p class="does">${sentence(h)}</p>` +
        `<p class="does" id="answer">${answerWords(h, dl.file)}</p>` +
        (dl.words ? `<p class="${dl.ok ? "muted" : "warn"}" id="download-state">${esc(dl.words)}</p>` : "") +
        `<p class="muted" id="callers">${esc(callers(h))}</p>` +
        `<p class="muted">${automations(h)}</p>` +
        `<p><span class="state${h.live ? " live" : ""}"><i></i>${h.live ? "Live" : "Off"}</span> <span class="muted">· last call ${esc(when(w.last))}</span></p>` +
        (bad.length ? `<p class="warn">Not ready to take calls: ${bad.map(esc).join(" ")}</p>` : "");
      const week =
        `<p class="muted">Last 7 days</p><div class="week">` +
        `<div><b>${w.calls}</b><span>${w.calls === 1 ? "call" : "calls"}</span></div>` +
        `<div><b>${w.newContacts}</b><span>new ${w.newContacts === 1 ? "contact" : "contacts"}</span></div>` +
        `<div><b>${w.consents}</b><span>${w.consents === 1 ? "consent" : "consents"}</span></div></div>`;

      const technical = [
        fold("Endpoint address", `<p>The hook's full address on your public host.${origin ? "" : ` Replace ${PLACEHOLDER_ORIGIN} with this workspace's public address once it has one.`}</p><pre>${esc(address)}</pre>`),
        fold(
          "Field mapping",
          `<p>What your site sends under each name. Everything else is kept on the contact's timeline as their answers.</p>` +
            pairs([
              ["Email", `<code>${esc(h.map.email)}</code>`],
              ["Name", `<code>${esc(h.map.name)}</code>`],
              ["Phone", `<code>${esc(h.map.phone)}</code>`],
              ["Consent box", `<code>${esc(h.map.consent)}</code>`],
              ["Consent wording", h.consentText ? esc(h.consentText) : "None set: consent is not recorded"],
              ...PASS.map((x): [string, string] => [`${x.words}, passed on with the event`, h.pass[x.name] ? `<code>${esc(h.pass[x.name])}</code>` : "Not passed on"]),
            ]),
        ),
        fold(
          "Keys and allowed websites",
          pairs([
            ["Site Worker", "Your site's own Worker in the same Cloudflare account calls through a service binding to opensignoff's <code>Hooks</code> entrypoint (see Example call). No key: only a Worker in the account can declare the binding, and nothing a request sends can take this path. It gets the receipt, as a call with a key does."],
            ["Calls", esc(h.publicCalls ? "With a key, or without one from the browser" : "With a key only, from another server")],
            ["Keys", "Made and revoked by an Owner under Plugins, Site hooks, Calls from outside. Each key is shown once."],
            ["Websites", h.publicCalls ? (h.origins.length ? h.origins.map((o) => `<code>${esc(o)}</code>`).join(", ") : "Any website an Owner listed under Calls from outside") : "None: calls without a key are refused"],
            ...(h.publicCalls
              ? ([["Bot check", "Before the hook runs, opensignoff checks every call from a browser as it checks its own forms: a one-time token it gave the page (<code>_os_t</code>), sent at least 3 seconds and at most 2 hours after, and the hidden field <code>_os_hp</code> left empty. The token is for this hook's address only. Example call shows both ways to get one."]] as [string, string][])
              : []),
          ]),
        ),
        fold(
          "Event for automations",
          `<p>Each call emits this event. The Automations plugin starts on it by trigger name or by hook name. When the person gave only a phone number, emailTyped is false and the kernel sends no email because of it; the automation's other steps still run. Such a call adds none of the hook's tags, so no tag starts an automation either, and changes nothing on a contact it matches by phone (not even an empty name): it still saves a new contact by phone, puts the answers on the timeline and emits this event. Any other plugin that listens for it can tell hooks apart by trigger.</p>` +
            `<p>The event can also carry values the site sends for the person, such as a personal link, for an email sent because of it (a triggered email's <code>{{event.link}}</code>). The site sends them under the names below; a call whose link is not a web address starting with https:// (or http://) is refused (<code>invalid_link</code>, 400) and nothing is saved. Only calls with a key or from your site's Worker can pass values on.</p>` +
            pairs([
              ["Event", `<code>${EVENT}</code>`],
              ["trigger", `<code>${esc(h.trigger)}</code>`],
              ["hook", `<code>${esc(h.name)}</code>`],
              ["emailTyped", "true when the person typed an email address, false for a phone only"],
              ...PASS.map((x): [string, string] => [
                `data.${x.name}`,
                h.download && OWN_PASS.includes(x.name)
                  ? x.url
                    ? `the download link this hook makes for the call, working for ${esc(lifetime(h.minutes))}; made by the hook, so an email's subject may use it`
                    : `${h.downloadTitle ? `the title <code>${esc(h.downloadTitle)}</code>` : "the name of the file"} the hook gives; made by the hook, so an email's subject may use it`
                  : h.pass[x.name]
                    ? `${x.url ? "a web address" : "text"}, sent as <code>${esc(h.pass[x.name])}</code>`
                    : "Not passed on",
              ]),
            ]),
        ),
        fold(
          "Answer to the call",
          `<p>What a call that worked answers, for your site to show or follow. A call with a key also gets the receipt. Each download link is made for that one call by opensignoff, works for ${esc(lifetime(h.minutes))} and gives exactly the approved version of the file; the file itself does not become public.</p>` +
            pairs([
              ["message", h.message ? `<code>${esc(h.message)}</code>` : "None"],
              ["redirect", h.redirect ? `<code>${esc(h.redirect)}</code>` : "None"],
              ["download", h.download ? `<code>{ url, expiresAt, name }</code>${dl.file ? ` for ${esc(dl.file)}` : ""}` : "None"],
              ["Refused", h.download ? "<code>download_not_approved</code> (409) while the file is not approved; nothing is saved" : "Never for the answer"],
            ]),
        ),
        fold(
          "Example call",
          `<p>For a site developer.${origin ? "" : ` Replace ${PLACEHOLDER_ORIGIN} with this workspace's public address once it has one.`}</p><pre>${esc(exampleCall(h, origin ?? PLACEHOLDER_ORIGIN))}</pre>` +
            `<p>From your site's own Worker in the same Cloudflare account, through a service binding: no key, and the same answer as a call with a key.</p><pre>${esc(bindingCall(h))}</pre>`,
        ),
      ].join("");

      return { html: `${VIEW_CSS}<div class="wrap">${head}${week}${technical}</div>` };
    },

    async hookCards(input: { ids: string[] }, ctx: Ctx) {
      const cards: Record<string, { html: string }> = {};
      for (const id of input.ids) {
        const t = await ctx.env.STORE.get(KIND, id);
        if (!t) continue;
        const h = hookOf(t);
        const w = weekOf(ctx, h.id);
        const dot = h.live ? "var(--os-success)" : "var(--os-muted)";
        cards[id] = {
          html:
            `<style>.h{margin:0 0 4px;font-family:var(--os-font-heading);font-size:var(--os-size-base);font-weight:700;color:var(--os-text)}.s{display:flex;align-items:center;gap:6px;margin:0 0 var(--os-space-sm);font-size:var(--os-size-xs);color:var(--os-muted)}.s i{width:8px;height:8px;border-radius:50%;background:${dot}}.d{margin:0;display:grid;grid-template-columns:auto 1fr;gap:2px 10px;font-size:var(--os-size-xs)}.d dt{color:var(--os-muted)}.d dd{margin:0;color:var(--os-text)}</style>` +
            `<p class="h">${esc(h.name)}</p><p class="s"><i></i>${h.live ? "Live" : "Off"}</p>` +
            `<dl class="d"><dt>Last call</dt><dd>${esc(when(w.last))}</dd><dt>This week</dt><dd>${esc(plural(w.calls, "call", "calls"))}</dd></dl>`,
        };
      }
      return { cards };
    },

    async hookStats(_input: Record<string, never>, ctx: Ctx): Promise<JsonObject> {
      const w = weekOf(ctx);
      return { week: `${plural(w.calls, "call", "calls")}, ${plural(w.newContacts, "new contact", "new contacts")}`, calls: w.calls, newContacts: w.newContacts };
    },

    async hookEmpty(_input: Record<string, never>, _ctx: Ctx) {
      return {
        html: `<style>body{margin:0;font-family:var(--os-font);color:var(--os-text);background:transparent}.box{padding:var(--os-space-xl) var(--os-space-lg);text-align:center;border:1px dashed var(--os-border);border-radius:var(--os-radius);background:var(--os-surface)}h2{margin:0 0 var(--os-space-xs);font-family:var(--os-font-heading);font-size:var(--os-size-lg)}p{margin:0 auto;max-width:460px;font-size:var(--os-size-sm);line-height:1.5;color:var(--os-muted)}</style><div class="box"><h2>No site hooks yet</h2><p>Ask Claude for a hook: say which form on your website it is for, what the form sends and whether it has a consent box. When opensignoff is installed in your site, its own code needs no key; another server needs a key an Owner makes under Plugins, Site hooks, Calls from outside.</p></div>`,
      };
    },
  },
  events: {
    // A contact deleted on request: forget which calls were theirs.
    async "crm.contact.deleted"(event, ctx: Ctx) {
      const p = plain(event.payload) as { contactId?: unknown } | null;
      const id = p && typeof p.contactId === "string" ? p.contactId : "";
      if (id) ctx.sql.exec("UPDATE calls SET contact_id = NULL WHERE contact_id = ?", id);
    },
  },
} satisfies Plugin<Scopes>;
