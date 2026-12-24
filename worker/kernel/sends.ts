// The gate's send verb (contract gate.send, docs/kernel.md "The gate",
// docs/store.md section 9). The kernel does not know what an item is: a
// plugin's store kind declares
// `approval`; an item of that kind is what a person approves, and that one
// approval is enough for everything the plugin sends under it.
//
// - ask (askItem): freezes a digest of the item's name and fields, fixes
//   who it may go to (its audience field resolved to contacts with their
//   addresses, or for an item with a trigger the contact of each later form
//   post that fires it, the trigger frozen now), and puts one card in the inbox.
// - approve (performItemApproval): the item's approval becomes active,
//   replacing an earlier one of the same item.
// - send (sendUnder): one email the plugin rendered, to one contact, under
//   an active approval. The item must be unchanged since, the contact one it
//   was approved for, the plugin still holding gate.send, and this item not
//   already sent to this contact (an item with a trigger: for this form
//   post). Then
//   each message goes through the per-recipient checks below.
// - withdraw (withdrawItemApproval): an Owner or a Marketer stops it; what
//   is still queued under it is cancelled. A save that changes the item, its
//   deletion, the plugin's uninstall, or losing gate.send stop it too.
//
// Delivery (deliverSends, also the cron) checks each message again when it
// goes: the approval still active and the item unchanged, the address still
// the contact's, no suppression, consent for marketing, the business in the
// footer unchanged, and the daily limit (what is over it waits for the next
// UTC day). Marketing email gets the unsubscribe footer and headers, and
// links to the business site get the os_s marker naming the message. With
// link tracking on (issue #309, engagement.ts), its links then go through
// the kernel's click redirect; with open tracking on (issue #335), the HTML
// part gets the kernel's open image.
import { emailProblems, eventOwnValues, eventUses, eventValueProblems, eventValueTypes, FLOW_FROZEN_MAX_BYTES, type ItemPlace, flowLimits, flowProblems, flowTexts, FLOW_SOURCES, listUses, renderFlowEmail, type EventValues, type Flow, type FlowEmail, type FrozenFlowSteps, type ListItem } from "../../contract/v0/flow.ts";
import { isWebAddress, type EventValueType } from "../../contract/v0/event-data.ts";
import { FOOTER_PLACEHOLDER, placeholderNames } from "../../contract/v0/placeholders.ts";
import { cleanText, declaredList, httpsAddress, declOf, listChange, listItems, listRef, sameDecl, type FrozenList } from "./lists.ts";
import { FORM_SENT_EVENT, markHtml, markText, typedAddress } from "./forms.ts";
import type { ApprovalTicket, Contact, FrozenTrigger, ItemApprovalStatus, SendResult, SendStatus, ShareApprovalStatus, ShareLink } from "../../contract/v0/types.ts";
import { effectiveScopes, SHARE_LINK_MINUTES, shareMinutesProblem, triggerAllows, triggerField, triggerText, type Manifest, type TriggerDecl } from "../../contract/v0/validate.ts";
import { catalogueRow, freezeTrigger, TriggerInputError, triggerContact } from "./triggers.ts";
import { approvalQueue, PENDING_LIMIT_ERROR, signalTicket, type Approval } from "./approvals.ts";
import { consentFor, noConsentText } from "./consent.ts";
import { recordContactEvent } from "./contact-events.ts";
import { getOwnFields } from "./contact-fields.ts";
import { searchContacts, SEARCH_MAX_IDS, SearchInputError } from "./contact-search.ts";
import { trackedEmail } from "./engagement.ts";
import * as crm from "./crm.ts";
import { errorMessage, plugins, publicOrigin, publicUrl, siteOrigins, type KernelEnv } from "./env.ts";
import { LINEAGE_MAX, lineageRefusal, logOnce, mayReceiveNow, parseLineage, pluginLog, withPair, type Cause } from "./events.ts";
import { imagesOf, type Kind } from "./kinds.ts";
import { resolveChannel } from "./outbound.ts";
import { installedPlugins } from "./registry.ts";
import { database } from "./schema.ts";
import { ceilingText, noticePendingCap, pendingCapText, SEND_SCOPES, SendDeferred, sendingSettings, takeSendSlot } from "./send-limits.ts";
import { getThing, type Thing } from "./store.ts";
import { ringKeys } from "./key-ring.ts";
import { activeSuppression, suppressedText } from "./suppression.ts";
import { fileCard, filesUsed, getFile, hiddenFileRefProblem, missingFiles, missingFilesMessage, PUBLIC_FILE_PATH, publishFiles, stampFiles, type FileCard } from "./media.ts";
import { SHARE_PATH, signShare } from "./share.ts";
import { eventMayCarryVisitorText, INTERNAL_PER_ITEM_DAILY, teamOf, templateProblem, type InternalTemplate, type Team, type TeamRole } from "../../contract/v0/internal.ts";
import { kindNamed, ThingError } from "./things.ts";
import { senderForAsk, SenderInputError, senderProblem, type FrozenSender } from "./senders.ts";

export const SEND_SCOPE = "gate.send";
// Issue #350: an item of a kind with approval.share hands out links to its
// files instead of sending. Its ticket has this scope; both are item scopes.
export const SHARE_SCOPE = "gate.share";
// Issue #367: an item of a kind with purpose "internal" tells the team; its
// ticket has this scope, which only an Owner decides (it is not one of the
// Marketers' scopes), so the list of who is told is an Owner's choice. The
// plugin holds gate.send; gate.internal is a ticket scope only.
export const INTERNAL_SCOPE = "gate.internal";
export const ITEM_SCOPES: readonly string[] = [SEND_SCOPE, SHARE_SCOPE, INTERNAL_SCOPE];
export const isItemScope = (scope: string) => ITEM_SCOPES.includes(scope);
export const SUBJECT_MAX = 200;
export const HTML_MAX = 500_000;
export const TEXT_MAX = 100_000;
export const CARD_SAMPLES = 5;

export class SendInputError extends Error {}
const bad = (m: string): never => {
  throw new SendInputError(m);
};

export type Business = { name: string; address: string };

export async function businessNow(env: KernelEnv): Promise<Business | null> {
  const db = await database(env);
  return db.prepare("SELECT name, address FROM business_identity WHERE id = 1").first<Business>();
}

// What every email needs before anything is asked for: the business name and
// address (the footer) and, when the channel sends from one, a sender (the
// item's, or the default). Kernel text, or null.
export async function emailProblem(env: KernelEnv, sender: FrozenSender | null): Promise<string | null> {
  if (!(await businessNow(env))) return "Every email carries the business name and address, and they are not set. An Owner sets them in Settings, Business.";
  if (!sender) {
    const ch = await resolveChannel(env);
    if (ch.ok && ch.channel.fromEmailSender) return "Every email is sent from your sender address, and it is not set. An Owner sets it in Settings, Business, under Email sender.";
  }
  return null;
}

// A gated ask goes into the queue only while the plugin has fewer send
// requests waiting than the Owner's cap.
export async function queueSend(env: KernelEnv, ticket: { plugin: string; scope: string; title: string; request: unknown; runBy: string | null }): Promise<ApprovalTicket> {
  const cap = (await sendingSettings(env)).pendingPerPlugin;
  try {
    return await approvalQueue(env).create({ ...ticket, maxPending: cap, pendingScopes: SEND_SCOPES });
  } catch (err) {
    if (!errorMessage(err).includes(PENDING_LIMIT_ERROR)) throw err;
    await noticePendingCap(env, ticket.plugin, cap);
    throw new Error(pendingCapText(ticket.plugin, cap));
  }
}

// ---------------------------------------------------------------------------
// The item and its digest
// ---------------------------------------------------------------------------

// JSON with every object's keys in order, so the same item always hashes
// the same.
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v ?? null);
}

// The item's name and every field it holds.
export async function itemDigest(t: Pick<Thing, "name" | "data">): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(stable({ name: t.name, data: t.data })));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// An item of one of this plugin's kinds that declares approval.
async function approvableItem(env: KernelEnv, plugin: string | null, id: unknown): Promise<{ item: Thing; kind: Kind & { approval: NonNullable<Kind["approval"]> } }> {
  const item = typeof id === "string" ? await getThing(env, id) : null;
  if (!item) bad("no item has this id");
  let kind: Kind;
  try {
    kind = await kindNamed(env, item!.kind);
  } catch (err) {
    if (err instanceof ThingError) bad(`the kind ${item!.kind} is no longer declared`);
    throw err;
  }
  if (plugin !== null && kind!.owner !== plugin) bad(`this item is a ${kind!.name}, not one of plugin ${plugin}'s kinds`);
  if (!kind!.approval) bad(`${kind!.name} does not declare approval, so nothing can be sent under its items`);
  return { item: item!, kind: kind! as Kind & { approval: NonNullable<Kind["approval"]> } };
}

// ---------------------------------------------------------------------------
// Ask
// ---------------------------------------------------------------------------

type CardField = { name: string; title: string; type: string; value: unknown };

// What a gate.send ticket stores: the card. The recipients are in
// item_audience.
export type ItemTicket = {
  kind: "item";
  item: { id: string; kind: string; kindTitle: string; name: string };
  digest: string;
  purpose: "marketing" | "transactional";
  // The item's trigger, frozen now (issue #276); null for an audience.
  on: FrozenTrigger | null;
  fields: CardField[];
  // The kind's samples View, shown on the card with { id }.
  samples: string | null;
  recipients: number;
  // Contacts in the audience that have no email address: left out.
  leftOut: number;
  // Ids in the audience whose contact no longer exists: skipped.
  missing: number;
  // The contact search the audience is, as the plugin wrote it; null for a
  // list of ids or a trigger. The card shows it whatever card.fields says.
  search: unknown;
  sample: { contactId: string; name: string | null; email: string }[];
  business: Business;
  // Issue #258: who it is sent from, frozen now: the identity the kind's
  // sender field names, or the channel's default. Null only when no default
  // is set and the channel needs none (the test channel).
  sender: FrozenSender | null;
  // Issue #262: the files the item uses (at /_os/m/<id> in its text
  // fields), shown on the card; exactly these become public at the yes.
  // Issue #297: each at the version current at the ask, pinned also in
  // approval_files; every email sent under it carries that version.
  files: FileCard[];
  // Issue #309: whether the links of the emails sent under it go through
  // the click redirect: a marketing item asked while the Owner's setting
  // was on. Delivery tracks only when this is true and the setting is still
  // on.
  trackClicks: boolean;
  // Issue #335: whether the HTML emails sent under it carry the open image,
  // the same way: a marketing item asked while the Owner's "track opens"
  // setting was on, and the setting still on when each email goes.
  trackOpens: boolean;
  // Issue #336: whether the Owner's "track clicks and opens on
  // transactional email" setting was on at the ask. A transactional item's
  // trackClicks and trackOpens are true only when it was; delivery also
  // needs it still on. The card says why a transactional item is not
  // tracked.
  trackTransactional: boolean;
  // Issue #307: the item's flow, frozen now, with the most one person's run
  // can send and wait; null for an item without one. The card shows every
  // email in full and each step in plain words.
  flow?: FrozenFlow | null;
  // Issue #436: what each list the flow's emails show gave at the ask, by
  // "<plugin>.<name>", so the card shows the emails filled with today's
  // items. Only a preview: each email reads its lists when it goes.
  // `scopes`: what the provider may do, as the card shows it.
  listsPreview?: Record<string, { items: ListItem[]; readAt: string; scopes: string[] }>;
};

// Issue #436: `lists`, each list the flow's emails show as frozen at the
// ask: its provider, its declaration and the count (lists.ts).
// Issue #460: `events`, the type of each value of the trigger's event the
// emails use ({{event.<name>}}), as its declaration gave it at the ask. A
// send checks each value against it, whatever the emitter declares later.
// `ownValues`: those a subject may show (eventOwnValues): for an event a
// visitor can cause, the ones the emitting plugin makes itself.
export type FrozenFlow = { flow: FrozenFlowSteps; maxEmails: number; maxDays: number; lists?: FrozenList[]; events?: Record<string, EventValueType>; ownValues?: string[] };

// Issue #350: what a gate.share ticket stores. `share` are the files the
// item's share fields named, each at the version current at the ask (also in
// approval_shares and approval_files). Nothing is made public at the yes.
export type ShareFile = FileCard & { field: string; fieldTitle: string };
export type ShareTicket = {
  kind: "share";
  item: { id: string; kind: string; kindTitle: string; name: string };
  digest: string;
  fields: CardField[];
  share: ShareFile[];
  // Issue #461: how long each link works, in minutes, frozen at the ask.
  minutes: number;
};

// The audience field: contact ids, or a contact search with the plugin's
// own search rights. At most the workspace's recipient limit. Either way it
// needs crm.contacts.read (issue #323): an audience reads who the contacts
// are, and a search may match any plugin's contact fields.
async function resolveAudience(env: KernelEnv, plugin: string, value: unknown, max: number): Promise<{ contacts: Contact[]; missing: number }> {
  if (value === undefined) bad("the audience field is empty: give contact ids or a contact search");
  const m = await plugins(env, plugin).manifest();
  if (!m || !effectiveScopes(m.scopes).includes("crm.contacts.read")) bad(`an audience needs the scope crm.contacts.read, and plugin ${plugin} does not hold it. Nothing was queued.`);
  let ids: string[];
  if (Array.isArray(value)) {
    if (value.length < 1 || value.some((x) => typeof x !== "string")) bad("the audience must be a list of contact ids, or a contact search");
    ids = [...new Set(value as string[])];
    if (ids.length > max) bad(`the audience names ${ids.length} contacts; the limit is ${max.toLocaleString("en-US")}`);
  } else {
    const limit = Math.min(max, SEARCH_MAX_IDS);
    try {
      const r = await searchContacts(env, { ...(value as object), limit }, { plugin, timeline: effectiveScopes(m!.scopes).includes("crm.timeline.read") });
      if (r.more) bad(`the audience search matches more than ${limit.toLocaleString("en-US")} contacts, the limit`);
      ids = [...r.ids];
    } catch (err) {
      if (err instanceof SearchInputError) bad(`the audience search: ${err.message}`);
      throw err;
    }
  }
  // An id whose contact was deleted since is skipped and counted on the card.
  const contacts = await crm.getContacts(env, ids!);
  return { contacts, missing: ids!.length - contacts.length };
}

const chunks = <T>(xs: T[], n: number): T[][] => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

// The item's trigger, read from its filter/trigger field and frozen (triggers.ts).
async function frozenOn(env: KernelEnv, owner: string, m: Manifest, on: TriggerDecl, value: unknown): Promise<FrozenTrigger> {
  try {
    return await freezeTrigger(env, owner, m, on, value);
  } catch (err) {
    if (err instanceof TriggerInputError) bad(`the trigger field ${triggerField(on)}: ${err.message}`);
    throw err;
  }
}

// GATE.ask, and request_send_approval over MCP (plugin null: the item's own).
export async function askItem(env: KernelEnv, plugin: string | null, input: unknown, runBy: string | null): Promise<ApprovalTicket> {
  const id = typeof input === "string" ? input : (input as { item?: unknown } | null)?.item;
  const { item, kind } = await approvableItem(env, plugin, id);
  const owner = kind.owner;
  const m = await plugins(env, owner).manifest();
  const ap = kind.approval;
  if (ap.share !== undefined) return askShare(env, item, kind, m, runBy);
  if (!m || !effectiveScopes(m.scopes).includes(SEND_SCOPE)) bad(`plugin ${owner} does not hold gate.send`);
  if (ap.purpose === "internal") return askInternal(env, item, kind, m!, runBy);
  let sender: FrozenSender | null = null;
  try {
    sender = await senderForAsk(env, ap.sender, ap.sender !== undefined ? item.data[ap.sender] : undefined, item);
  } catch (err) {
    if (err instanceof SenderInputError) bad(err.message);
    throw err;
  }
  const problem = await emailProblem(env, sender);
  if (problem) bad(`${problem} Nothing was queued.`);
  let reach: Contact[] = [];
  let leftOut = 0;
  let missing = 0;
  let search: unknown = null;
  const on = ap.on ? await frozenOn(env, owner, m!, ap.on, item.data[triggerField(ap.on)]) : null;
  const settings = await sendingSettings(env);
  if (ap.audience !== undefined) {
    const value = item.data[ap.audience];
    const r = await resolveAudience(env, owner, value, settings.sendRecipients);
    const all = r.contacts;
    missing = r.missing;
    if (!Array.isArray(value)) search = value;
    reach = all.filter((c) => c.email);
    leftOut = all.length - reach.length;
    if (all.length === 0) bad("no contact in the audience exists. Nothing was queued.");
    if (reach.length === 0) bad("none of the contacts in the audience has an email address. Nothing was queued.");
  }
  // Issue #307: a flow is checked and frozen now; the card shows it whole.
  let flow: FrozenFlow | null = null;
  let listsPreview: ItemTicket["listsPreview"] = undefined;
  if (ap.flow !== undefined) {
    const value = item.data[ap.flow];
    const scopes = effectiveScopes(m!.scopes);
    const own = { plugin: owner, fields: (m!.contactFields ?? []).map((f) => f.name) };
    const allowedFields = scopes.includes("crm.contacts.read")
      ? new Set((await installedPlugins(env)).flatMap((p) => (p.manifest.contactFields ?? []).map((f) => `${p.name}.${f.name}`)))
      : new Set(own.fields.map((f) => `${owner}.${f}`));
    const notValid = (problems: { path: string; message: string }[]) =>
      bad(`the flow in ${ap.flow} is not valid: ${problems.slice(0, 5).map((p) => `${p.path || "/"}: ${p.message}`).join("; ")}. Nothing was queued.`);
    const problems = flowProblems(value, { own, fields: allowedFields });
    if (problems.length) notValid(problems);
    // Each send step's template is read now and its copy frozen into the
    // step: the card shows it, the run sends it, and a later edit to the
    // template changes nothing approved. Holding store.read allows using
    // another plugin's template item directly.
    const canReadStore = scopes.includes("store.read");
    const written = value as Flow;
    if (written.steps.some((s) => "tag" in s) && !scopes.includes("crm.contacts.write")) {
      bad(`the flow in ${ap.flow} has a tag step, which requires the scope crm.contacts.write. Nothing was queued.`);
    }
    const copies = new Map<string, FlowEmail>();
    const missing: { path: string; message: string }[] = [];
    for (const [i, s] of written.steps.entries()) {
      if (!("send" in s) || copies.has(s.send.template)) continue;
      const t = await getThing(env, s.send.template);
      if (!t || (!t.kind.startsWith(`${owner}.`) && !canReadStore)) {
        missing.push({ path: `/steps/${i}/send/template`, message: !t ? `${s.send.template} is not an item in the store` : `${s.send.template} is not an item of one of plugin ${owner}'s own kinds (add store.read to use another plugin's template)` });
        continue;
      }
      const copy = { subject: t.data.subject, html: t.data.html, text: t.data.text };
      const wrong = emailProblems(copy, `/steps/${i}/send (template ${s.send.template})`);
      // Issue #477: {{unsubscribe_url}} only in a marketing flow.
      if ((ap.purpose ?? "marketing") !== "marketing") {
        for (const k of ["html", "text"] as const) {
          const v: unknown = copy[k];
          if (typeof v === "string" && [...v.matchAll(FOOTER_PLACEHOLDER)].some((x) => x[1] === "unsubscribe_url")) {
            wrong.push({ path: `/steps/${i}/send (template ${s.send.template})/${k}`, message: "{{unsubscribe_url}} is for marketing email only; this flow is transactional, so its emails carry no unsubscribe link" });
          }
        }
      }
      if (wrong.length) missing.push(...wrong);
      else copies.set(s.send.template, copy as FlowEmail);
    }
    if (missing.length) notValid(missing);
    const frozen: FrozenFlowSteps = {
      ...written,
      steps: written.steps.map((s) => ("send" in s ? { ...s, send: { template: s.send.template, ...copies.get(s.send.template)! } } : s)),
    };
    const bytes = new TextEncoder().encode(JSON.stringify(frozen)).length;
    if (bytes > FLOW_FROZEN_MAX_BYTES) bad(`the flow in ${ap.flow} with its emails is ${Math.ceil(bytes / 1024)} KiB, over the ${FLOW_FROZEN_MAX_BYTES / 1024} KiB a flow may be with every email in it (each send step carries its template's copy). Use shorter emails or fewer send steps. Nothing was queued.`);
    const limits = flowLimits(frozen)!;
    flow = { flow: frozen, maxEmails: limits.maxEmails, maxDays: limits.maxDays };
    // Issue #436: each list an email shows is named in the flow, provided by
    // an installed plugin, and used with its declared fields; a text field
    // never inside an HTML tag (only a checked https address goes in an
    // attribute). The declaration and the count are frozen, and the
    // provider is called now: the card shows the emails filled with what it
    // gives.
    const uses = new Map<string, { fields: Set<string>; places: ItemPlace[]; at: string }>();
    frozen.steps.forEach((s, i) => {
      if (!("send" in s)) return;
      for (const [list, u] of listUses(s.send)) {
        const all = uses.get(list) ?? uses.set(list, { fields: new Set(), places: [], at: `/steps/${i}/send` }).get(list)!;
        u.fields.forEach((f) => all.fields.add(f));
        all.places.push(...u.places);
      }
    });
    const wrongLists: { path: string; message: string }[] = [];
    const lists: FrozenList[] = [];
    const scopesOf = new Map<string, string[]>();
    for (const [list, u] of uses) if (!frozen.lists || !(list in frozen.lists)) wrongLists.push({ path: u.at, message: `its email shows the list ${list}, so the flow names it: lists: { "${list}": { count? } }` });
    for (const [ref, want] of Object.entries(frozen.lists ?? {})) {
      const at = `/lists/${ref}`;
      const dot = ref.indexOf(".");
      const provider = ref.slice(0, dot);
      const pm = await plugins(env, provider).manifest();
      scopesOf.set(provider, [...(pm?.scopes ?? [])]);
      const decl = declaredList(pm, ref.slice(dot + 1));
      if (!decl) {
        wrongLists.push({ path: at, message: `no installed plugin provides the list ${ref} (plugin ${provider}, manifest lists)` });
        continue;
      }
      const count = want.count ?? decl.max;
      if (count > decl.max) wrongLists.push({ path: `${at}/count`, message: `the list ${ref} gives at most ${decl.max} items` });
      const u = uses.get(ref);
      for (const f of u?.fields ?? []) if (!decl.fields.some((x) => x.name === f)) wrongLists.push({ path: u!.at, message: `{{item.${f}}} is not a field of the list ${ref}; it has ${decl.fields.map((x) => x.name).join(", ")}` });
      if (!u) wrongLists.push({ path: at, message: `the flow names the list ${ref}, but no email shows it; take it out of lists` });
      for (const pl of u?.places ?? []) {
        if (pl.where === "bad") wrongLists.push({ path: u!.at, message: `{{item.${pl.field}}} is ${pl.why}` });
        else if (pl.where !== "text" && decl.fields.find((x) => x.name === pl.field)?.type === "text") wrongLists.push({ path: u!.at, message: `{{item.${pl.field}}} is text, so it cannot be the value of ${pl.where}; only a url or an image field can` });
      }
      lists.push({ ...declOf(decl), plugin: provider, count });
    }
    if (wrongLists.length) notValid(wrongLists);
    // Issue #460: each event value the emails use is one the trigger's event
    // declares (as GATE.triggers() gives it), in a place its type may take.
    if (eventUses(frozen).size) {
      const row = on ? await catalogueRow(env, on.event, m!) : null;
      const event = on?.event ?? "(no trigger)";
      const wrongEvents = eventValueProblems(frozen, event, row?.data, row?.ownValues);
      if (wrongEvents.length) notValid(wrongEvents);
      flow.events = eventValueTypes(frozen, row?.data);
      flow.ownValues = eventOwnValues(frozen, event, row?.ownValues);
    }
    if (lists.length) {
      flow.lists = lists;
      listsPreview = {};
      for (const l of lists) {
        const r = await listItems(env, l, { fresh: true });
        if (r.items === null) bad(`the list ${listRef(l)} could not be read just now (${r.error ?? "its provider failed"}), so the card could not show its items. Nothing was queued.`);
        listsPreview[listRef(l)] = { items: r.items!, readAt: new Date().toISOString(), scopes: scopesOf.get(l.plugin) ?? [] };
      }
    }
  }
  const texts = [...Object.values(item.data), ...(flow ? flowTexts(flow.flow) : [])];
  const hidden = hiddenFileRefProblem(texts);
  if (hidden) bad(hidden);
  const business = (await businessNow(env))!;
  const request: ItemTicket = {
    kind: "item",
    item: { id: item.id, kind: kind.name, kindTitle: kind.title, name: item.name },
    digest: await itemDigest(item),
    purpose: ap.purpose,
    on,
    fields: ap.card.fields.map((n) => kind.fields.find((f) => f.name === n)).filter((f) => !!f).map((f) => ({ name: f!.name, title: f!.title, type: f!.type, value: item.data[f!.name] ?? null })),
    samples: ap.card.samples ?? null,
    recipients: reach.length,
    leftOut,
    missing,
    search,
    sample: reach.slice(0, CARD_SAMPLES).map((c) => ({ contactId: c.id, name: c.name?.text ?? null, email: c.email! })),
    business,
    sender,
    // Issue #288: an image field's file counts as used, like an address.
    files: await filesUsed(env, [...texts, ...imagesOf(kind, item.data).map((i) => `${PUBLIC_FILE_PATH}${i.id}`)]),
    flow,
    ...(listsPreview ? { listsPreview } : {}),
    trackClicks: (ap.purpose === "marketing" || settings.trackTransactional) && settings.trackClicks,
    trackOpens: (ap.purpose === "marketing" || settings.trackTransactional) && settings.trackOpens,
    trackTransactional: settings.trackTransactional,
  };
  const title = flow && on
    ? `${kind.title} "${item.name}": a flow of at most ${flow.maxEmails} email${flow.maxEmails === 1 ? "" : "s"} to each person per run (each time the trigger fires), started each time ${triggerText(on)}`
    : on ? `${kind.title} "${item.name}": an email to the person each time ${triggerText(on)}` : `${kind.title} "${item.name}": email to ${reach.length} contact${reach.length === 1 ? "" : "s"}`;
  const ticket = await queueSend(env, { plugin: owner, scope: SEND_SCOPE, title: title.slice(0, 200), request, runBy });
  const db = await database(env);
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare("INSERT INTO item_approvals (id, item_id, kind, plugin, digest, purpose, on_trigger, flow, business, sender, recipients, track_clicks, track_opens, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)")
      .bind(ticket.approvalId, item.id, kind.name, owner, request.digest, request.purpose, on ? JSON.stringify(on) : null, flow ? JSON.stringify(flow) : null, JSON.stringify(business), JSON.stringify(sender), reach.length, Number(request.trackClicks), Number(request.trackOpens), now),
    ...chunks(reach, 200).map((part) =>
      db
        .prepare("INSERT INTO item_audience (approval_id, contact_id, address) SELECT ?, json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)")
        .bind(ticket.approvalId, JSON.stringify(part.map((c) => [c.id, c.email]))),
    ),
    ...(request.files.length
      ? [
          db
            .prepare("INSERT OR IGNORE INTO approval_files (approval_id, file_id, version) SELECT ?, json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)")
            .bind(ticket.approvalId, JSON.stringify(request.files.map((f) => [f.id, f.version]))),
        ]
      : []),
  ]);
  return ticket;
}

// Issue #350: the ask of a share item. No email part applies (no business,
// sender, channel or audience): it freezes the item's digest and each file
// its share fields name, at the version current now, and puts one card in
// the inbox that shows them. An empty share field is skipped; at least one
// must name a file the workspace keeps.
async function askShare(env: KernelEnv, item: Thing, kind: Kind & { approval: NonNullable<Kind["approval"]> }, m: Manifest | null, runBy: string | null): Promise<ApprovalTicket> {
  const owner = kind.owner;
  if (!m || !effectiveScopes(m.scopes).includes(SHARE_SCOPE)) bad(`plugin ${owner} does not hold gate.share`);
  const ap = kind.approval;
  const share: ShareFile[] = [];
  for (const name of ap.share ?? []) {
    const field = kind.fields.find((f) => f.name === name);
    const id = item.data[name];
    if (!field || typeof id !== "string") continue;
    const file = await getFile(env, id);
    if (!file) bad(`the field ${name} names a file that is no longer in Media. Nothing was queued.`);
    if (share.some((s) => s.id === file!.id)) continue;
    share.push({ ...fileCard(file!), field: name, fieldTitle: field.title });
  }
  if (share.length === 0) bad(`none of the fields ${(ap.share ?? []).join(", ")} names a file, so there is nothing to share. Nothing was queued.`);
  // Issue #461: the links' lifetime: fixed by the kind, or the item's
  // number field (empty: the default). Refused, never clamped, out of range.
  const minutes = typeof ap.shareMinutes === "string" ? (item.data[ap.shareMinutes] ?? SHARE_LINK_MINUTES) : (ap.shareMinutes ?? SHARE_LINK_MINUTES);
  const wrongLife = shareMinutesProblem(minutes);
  if (wrongLife) bad(`${typeof ap.shareMinutes === "string" ? `the field ${ap.shareMinutes}: ` : ""}${wrongLife}. Nothing was queued.`);
  const request: ShareTicket = {
    kind: "share",
    item: { id: item.id, kind: kind.name, kindTitle: kind.title, name: item.name },
    digest: await itemDigest(item),
    fields: ap.card.fields.map((n) => kind.fields.find((f) => f.name === n)).filter((f) => !!f).map((f) => ({ name: f!.name, title: f!.title, type: f!.type, value: item.data[f!.name] ?? null })),
    share,
    minutes: minutes as number,
  };
  const title = `${kind.title} "${item.name}": download links to ${share.length === 1 ? `the file ${share[0].name}` : `${share.length} files`} for anyone the plugin gives one`;
  const ticket = await queueSend(env, { plugin: owner, scope: SHARE_SCOPE, title: title.slice(0, 200), request, runBy });
  const db = await database(env);
  const pins = JSON.stringify(share.map((f) => [f.id, f.version, f.field, minutes]));
  // purpose, business and recipients are columns of every item approval; a
  // share item sends nothing, so they hold placeholders nothing reads.
  await db.batch([
    db
      .prepare("INSERT INTO item_approvals (id, item_id, kind, plugin, digest, purpose, business, recipients, state, created_at) VALUES (?, ?, ?, ?, ?, 'transactional', 'null', 0, 'pending', ?)")
      .bind(ticket.approvalId, item.id, kind.name, owner, request.digest, new Date().toISOString()),
    db.prepare("INSERT OR IGNORE INTO approval_shares (approval_id, file_id, version, field, minutes) SELECT ?, json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), json_extract(value, '$[3]') FROM json_each(?)").bind(ticket.approvalId, pins),
    db.prepare("INSERT OR IGNORE INTO approval_files (approval_id, file_id, version) SELECT ?, json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)").bind(ticket.approvalId, pins),
  ]);
  return ticket;
}

// Issue #367: what a gate.internal ticket stores. Who is told (`team`, and
// who holds each role now, for the card: a role means its active users when
// each email goes), the email as written (`template`; the kernel fills it in
// from each event), the trigger, the sender and the business of the footer.
// Also frozen in item_approvals.team.
export type InternalTicket = {
  kind: "internal";
  item: { id: string; kind: string; kindTitle: string; name: string };
  digest: string;
  purpose: "internal";
  on: FrozenTrigger;
  fields: CardField[];
  team: Team;
  members: { role: TeamRole; name: string; email: string }[];
  template: InternalTemplate;
  perDay: number;
  business: Business;
  sender: FrozenSender | null;
  files: FileCard[];
};
export type FrozenInternal = { team: Team; template: InternalTemplate };

// The active users who hold one of `roles` (signed up, not disabled), each
// with their sign-in address.
export async function roleHolders(env: KernelEnv, roles: readonly TeamRole[]): Promise<{ id: string; role: TeamRole; name: string; email: string }[]> {
  if (roles.length === 0) return [];
  const db = await database(env);
  return (await db
    .prepare("SELECT id, role, name, email FROM users WHERE role IN (SELECT value FROM json_each(?)) AND joined_at IS NOT NULL AND disabled_at IS NULL ORDER BY role, created_at, id")
    .bind(JSON.stringify(roles))
    .all<{ id: string; role: TeamRole; name: string; email: string }>()).results;
}

// Issue #367: the ask of an internal item. Its trigger, who is told and its
// email are checked and frozen now; the card shows every address and role,
// the subject and text as written and the trigger. Only an Owner decides it.
async function askInternal(env: KernelEnv, item: Thing, kind: Kind & { approval: NonNullable<Kind["approval"]> }, m: Manifest, runBy: string | null): Promise<ApprovalTicket> {
  const owner = kind.owner;
  const ap = kind.approval;
  if (!ap.on || ap.team === undefined) bad(`${kind.name} is internal but names no trigger or team field`);
  const team = teamOf(item.data[ap.team!]);
  if (typeof team === "string") bad(`the team field ${ap.team}: ${team}. Nothing was queued.`);
  const template = { subject: item.data.subject, text: item.data.text };
  const wrong = templateProblem(template.subject, template.text);
  if (wrong) bad(`${wrong}. Nothing was queued.`);
  let sender: FrozenSender | null = null;
  try {
    sender = await senderForAsk(env, ap.sender, ap.sender !== undefined ? item.data[ap.sender] : undefined, item);
  } catch (err) {
    if (err instanceof SenderInputError) bad(err.message);
    throw err;
  }
  const problem = await emailProblem(env, sender);
  if (problem) bad(`${problem} Nothing was queued.`);
  const on = await frozenOn(env, owner, m, ap.on!, item.data[triggerField(ap.on!)]);
  const t = team as Team;
  const members = (await roleHolders(env, t.roles)).map((u) => ({ role: u.role, name: u.name, email: u.email }));
  const frozen: FrozenInternal = { team: t, template: template as InternalTemplate };
  const request: InternalTicket = {
    kind: "internal",
    item: { id: item.id, kind: kind.name, kindTitle: kind.title, name: item.name },
    digest: await itemDigest(item),
    purpose: "internal",
    on,
    fields: ap.card.fields.map((n) => kind.fields.find((f) => f.name === n)).filter((f) => !!f).map((f) => ({ name: f!.name, title: f!.title, type: f!.type, value: item.data[f!.name] ?? null })),
    team: t,
    members,
    template: frozen.template,
    perDay: INTERNAL_PER_ITEM_DAILY,
    business: (await businessNow(env))!,
    sender,
    files: [],
  };
  const who = [...t.addresses, ...t.roles.map((r) => `every ${r}`)];
  const title = `${kind.title} "${item.name}": an email to your team (${who.slice(0, 3).join(", ")}${who.length > 3 ? ` and ${who.length - 3} more` : ""}) each time ${triggerText(on)}`;
  const ticket = await queueSend(env, { plugin: owner, scope: INTERNAL_SCOPE, title: title.slice(0, 200), request, runBy });
  const db = await database(env);
  await db
    .prepare("INSERT INTO item_approvals (id, item_id, kind, plugin, digest, purpose, on_trigger, business, sender, recipients, team, state, created_at) VALUES (?, ?, ?, ?, ?, 'internal', ?, ?, ?, ?, ?, 'pending', ?)")
    .bind(ticket.approvalId, item.id, kind.name, owner, request.digest, JSON.stringify(on), JSON.stringify(request.business), JSON.stringify(sender), t.addresses.length, JSON.stringify(frozen), new Date().toISOString())
    .run();
  return ticket;
}

// The kind of an approval row: a share kind's approvals hand out links,
// every other kind's send email.
const isShareKind = (m: Manifest | null, kind: string): boolean => !!(m?.store?.kinds ?? []).find((k) => `${m!.name}.${k.name}` === kind)?.approval?.share;

// Issue #350: GATE.shareLink. A signed link to one file of an approved
// item of this plugin's share kinds, at the version the ask froze. Refused
// for another plugin's item, an item that is not approved now, an item
// changed since (which ends its approval), a plugin no longer holding
// gate.share, and a file the approval does not cover. Each link given out
// is counted on the approval, in the same statement that checks it is
// still active. The link's lifetime is the one that statement reads, as the
// ask froze it (issue #461), never the kind's or the item's now.
export async function shareLinkFor(env: KernelEnv, plugin: string, itemId: unknown, fileId: unknown, nowMs = Date.now()): Promise<ShareLink> {
  if (typeof fileId !== "string" || fileId === "") bad("give the id of one of the item's files: GATE.shareLink(item, fileId)");
  const { item, kind } = await approvableItem(env, plugin, itemId);
  if (!kind.approval.share) bad(`${kind.name} does not declare approval.share, so its items share no files`);
  const db = await database(env);
  const row = await db.prepare("SELECT * FROM item_approvals WHERE item_id = ? AND plugin = ? AND state = 'active'").bind(item.id, plugin).first<ApprovalRow>();
  if (!row) {
    const last = await db.prepare("SELECT state FROM item_approvals WHERE item_id = ? AND plugin = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").bind(item.id, plugin).first<{ state: string }>();
    const why: Record<string, string> = {
      pending: "this item is waiting for approval; no link is given until an Owner or a Marketer approves it",
      changed: "this item changed after it was approved, so its approval ended; ask for approval again",
      withdrawn: "this item's approval was withdrawn; no link is given until it is approved again",
    };
    bad(why[last?.state ?? ""] ?? "this item is not approved; ask for approval (GATE.ask) and wait for a yes");
  }
  if ((await itemDigest(item)) !== row!.digest) {
    await endApprovals(env, { id: row!.id }, "changed", CHANGED);
    bad("this item changed after it was approved, so its approval ended; ask for approval again");
  }
  const m = await plugins(env, plugin).manifest();
  if (!m || !effectiveScopes(m.scopes).includes(SHARE_SCOPE)) bad(`plugin ${plugin} no longer holds gate.share`);
  if (!publicOrigin(env)) bad("the public host's address (PUBLIC_ORIGIN) is not set, so no link can be made");
  const hit = await db
    .prepare("UPDATE approval_shares SET links = links + 1 WHERE approval_id = ? AND file_id = ? AND EXISTS (SELECT 1 FROM item_approvals WHERE id = ? AND state = 'active') RETURNING version, minutes")
    .bind(row!.id, fileId, row!.id)
    .first<{ version: number; minutes: number }>();
  if (!hit) bad("this file is not one of the files this item's approval covers; a link is given only for a file shown on its card");
  const v = await db.prepare("SELECT name FROM file_versions WHERE file_id = ? AND version = ?").bind(fileId, hit!.version).first<{ name: string }>();
  if (!v) bad("this file is no longer in Media");
  const exp = Math.floor(nowMs / 1000) + hit!.minutes * 60;
  const token = await signShare(env, { approvalId: row!.id, fileId: fileId as string, version: hit!.version, exp });
  return { url: publicUrl(env, `${SHARE_PATH}${token}`)!, expiresAt: new Date(exp * 1000).toISOString(), name: v!.name, version: hit!.version };
}

// GATE.status of a share item (issue #350).
async function shareStatus(env: KernelEnv, row: ApprovalRow): Promise<ShareApprovalStatus> {
  const db = await database(env);
  const files = (await db
    .prepare("SELECT s.field, s.file_id AS id, s.version, s.links, v.name FROM approval_shares s LEFT JOIN file_versions v ON v.file_id = s.file_id AND v.version = s.version WHERE s.approval_id = ? ORDER BY s.rowid")
    .bind(row.id)
    .all<{ field: string; id: string; version: number; links: number; name: string | null }>()).results;
  return { approvalId: row.id, state: row.state, share: true, files: files.map((f) => ({ field: f.field, id: f.id, name: f.name ?? "", version: f.version, links: f.links })) };
}

// ---------------------------------------------------------------------------
// Approve, end, withdraw
// ---------------------------------------------------------------------------

const failed = (reason: string) => ({ ok: false, error: reason, reason });

// The plugin still holds gate.send.
async function stillGranted(env: KernelEnv, plugin: string, scope = SEND_SCOPE): Promise<boolean> {
  const m = await plugins(env, plugin).manifest();
  return !!m && effectiveScopes(m.scopes).includes(scope);
}

// The business on the card is the business now: the footer names it.
const sameBusiness = (a: Business | null, b: Business | null) => !!a && !!b && a.name === b.name && a.address === b.address;
const BUSINESS_CHANGED = "The business name or address in Settings changed after this was approved, and every email carries them at the bottom, so what was approved is no longer what would go out. Nothing was sent. Ask again.";
// What uses up once per contact (the partial unique index sends_once, schema 0036).
const ONCE_STATUSES = "'queued', 'sending', 'sent', 'unknown'";
const CHANGED = "The item was changed after it was asked for or approved, so this approval no longer holds. Ask again.";

type ApprovalRow = { id: string; item_id: string; kind: string; plugin: string; digest: string; purpose: "marketing" | "transactional" | "internal"; on_trigger: string | null; flow: string | null; team: string | null; business: string; sender: string | null; recipients: number; state: ItemApprovalStatus["state"]; reason: string | null; created_at: string; approved_at: string | null; track_clicks: number; track_opens: number };

const frozenSender = (row: Pick<ApprovalRow, "sender">): FrozenSender | null => (row.sender ? (JSON.parse(row.sender) as FrozenSender | null) : null);
const frozenTrigger = (row: Pick<ApprovalRow, "on_trigger">): FrozenTrigger | null => (row.on_trigger ? (JSON.parse(row.on_trigger) as FrozenTrigger) : null);

async function approvalRow(env: KernelEnv, id: string): Promise<ApprovalRow | null> {
  const db = await database(env);
  return db.prepare("SELECT * FROM item_approvals WHERE id = ?").bind(id).first<ApprovalRow>();
}

// Ends approvals of one item (or of one approval), and cancels what is
// still queued under them. Pending tickets are withdrawn from the inbox.
async function endApprovals(env: KernelEnv, where: { item?: string; id?: string; plugin?: string }, state: "changed" | "withdrawn" | "replaced", reason: string, by: string | null = null): Promise<string[]> {
  const db = await database(env);
  const now = new Date().toISOString();
  const [col, val] = where.id ? ["id", where.id] : where.item ? ["item_id", where.item] : ["plugin", where.plugin!];
  const ended = (await db
    .prepare(`UPDATE item_approvals SET state = ?, reason = ?, ended_at = ?, ended_by = ? WHERE ${col} = ? AND state IN ('pending', 'active') RETURNING id, state`)
    .bind(state, reason, now, by, val)
    .all<{ id: string }>()).results.map((r) => r.id);
  if (ended.length === 0) return [];
  await db.prepare("UPDATE sends SET status = 'cancelled', reason = ?, html = '', text = '', at = ? WHERE status = 'queued' AND approval_id IN (SELECT value FROM json_each(?))").bind(reason, now, JSON.stringify(ended)).run();
  for (const id of ended) if (await approvalQueue(env).withdrawOne(id, reason)) await signalTicket(env, id);
  return ended;
}

// A save of an approvable item (things.ts): an approval whose digest no
// longer matches ends. `item` null: the item was deleted.
export async function itemSaved(env: KernelEnv, item: Thing | null, deletedId?: string): Promise<void> {
  const db = await database(env);
  const id = item?.id ?? deletedId!;
  const open = (await db.prepare("SELECT id, digest FROM item_approvals WHERE item_id = ? AND state IN ('pending', 'active')").bind(id).all<{ id: string; digest: string }>()).results;
  if (open.length === 0) return;
  const digest = item ? await itemDigest(item) : null;
  for (const a of open) if (a.digest !== digest) await endApprovals(env, { id: a.id }, "changed", item ? CHANGED : "The item was deleted, so nothing more is sent under it.");
}

// The performer of an approved gate.send ticket: the item's approval
// becomes active, if the item is still what the card showed.
export async function performItemApproval(env: KernelEnv, a: Approval): Promise<unknown> {
  const share = a.scope === SHARE_SCOPE;
  const req = a.request as ItemTicket;
  const row = await approvalRow(env, a.approvalId);
  if (!row || row.state !== "pending") return failed("This approval is no longer waiting for sign-off, so it was not made active.");
  // gate.internal is a ticket scope only: the plugin holds gate.send.
  const held = a.scope === INTERNAL_SCOPE ? SEND_SCOPE : a.scope;
  if (!(await stillGranted(env, a.plugin, held))) {
    await endApprovals(env, { id: a.approvalId }, "withdrawn", `Plugin ${a.plugin} no longer holds ${held}.`);
    return failed(`Plugin ${a.plugin} no longer holds ${held}, so ${share ? "no file will be shared" : "nothing will be sent"}.`);
  }
  const item = await getThing(env, req.item.id);
  if (!item || (await itemDigest(item)) !== row.digest) {
    await endApprovals(env, { id: a.approvalId }, "changed", CHANGED);
    return failed(CHANGED);
  }
  // Issue #350: a share item: every file on the card must still be there at
  // the version it showed. It sends nothing and makes nothing public.
  if (share) return activateShare(env, row, (a.request as ShareTicket).share);
  if (!sameBusiness(req.business, await businessNow(env))) {
    await endApprovals(env, { id: a.approvalId }, "withdrawn", BUSINESS_CHANGED);
    return failed(BUSINESS_CHANGED);
  }
  const senderGone = await senderProblem(env, frozenSender(row), item);
  if (senderGone) {
    await endApprovals(env, { id: a.approvalId }, "withdrawn", senderGone);
    return failed(senderGone);
  }
  // Issue #288: every file the card showed must still be there.
  const gone = await missingFiles(env, req.files);
  if (gone.length) {
    const why = missingFilesMessage(gone, "nothing will be sent");
    await endApprovals(env, { id: a.approvalId }, "withdrawn", why);
    return failed(why);
  }
  const db = await database(env);
  const at = new Date().toISOString();
  const [, r] = await db.batch([
    db.prepare("UPDATE item_approvals SET state = 'replaced', reason = 'A newer approval of the same item took over.', ended_at = ? WHERE item_id = ? AND state = 'active' AND id <> ?").bind(at, row.item_id, row.id),
    db.prepare("UPDATE item_approvals SET state = 'active', approved_at = ? WHERE id = ? AND state = 'pending'").bind(at, row.id),
  ]);
  if ((r.meta.changes ?? 0) === 0) return failed("This approval is no longer waiting for sign-off, so it was not made active.");
  // A file deleted between the check and the activation: the approval is
  // ended again (the item's earlier approval stays replaced).
  const lost = await missingFiles(env, req.files);
  if (lost.length) {
    const why = missingFilesMessage(lost, "nothing will be sent");
    await db.prepare("UPDATE item_approvals SET state = 'withdrawn', reason = ?, ended_at = ? WHERE id = ? AND state = 'active'").bind(why, new Date().toISOString(), row.id).run();
    return failed(why);
  }
  // The files the card showed become public (the item is unchanged since).
  await publishFiles(env, req.files);
  if (row.purpose === "internal") return { ok: true, item: row.item_id, on: frozenTrigger(row), note: "Approved. opensignoff now emails the team on the card each time the trigger fires." };
  return { ok: true, item: row.item_id, recipients: row.recipients, ...(row.on_trigger ? { on: frozenTrigger(row) } : {}), note: "Approved. The plugin now sends under it; each email is checked for each person when it goes." };
}

async function activateShare(env: KernelEnv, row: ApprovalRow, files: readonly ShareFile[]): Promise<unknown> {
  const gone = await missingFiles(env, files);
  if (gone.length) {
    const why = missingFilesMessage(gone, "no file will be shared");
    await endApprovals(env, { id: row.id }, "withdrawn", why);
    return failed(why);
  }
  const db = await database(env);
  const at = new Date().toISOString();
  const [, r] = await db.batch([
    db.prepare("UPDATE item_approvals SET state = 'replaced', reason = 'A newer approval of the same item took over.', ended_at = ? WHERE item_id = ? AND state = 'active' AND id <> ?").bind(at, row.item_id, row.id),
    db.prepare("UPDATE item_approvals SET state = 'active', approved_at = ? WHERE id = ? AND state = 'pending'").bind(at, row.id),
  ]);
  if ((r.meta.changes ?? 0) === 0) return failed("This approval is no longer waiting for sign-off, so it was not made active.");
  const lost = await missingFiles(env, files);
  if (lost.length) {
    const why = missingFilesMessage(lost, "no file will be shared");
    await db.prepare("UPDATE item_approvals SET state = 'withdrawn', reason = ?, ended_at = ? WHERE id = ? AND state = 'active'").bind(why, new Date().toISOString(), row.id).run();
    return failed(why);
  }
  return { ok: true, item: row.item_id, files: files.length, note: "Approved. The plugin may now give out short-lived links to exactly these files; changing the item or withdrawing the approval stops them." };
}

// The ticket's Workflow, once its wait ends: an approval whose ticket was not
// approved ends with it.
const ENDED: Partial<Record<string, ItemApprovalStatus["state"]>> = { rejected: "rejected", changes_requested: "rejected", expired: "expired", withdrawn: "withdrawn" };
export async function endGateTicket(env: KernelEnv, a: Pick<Approval, "approvalId" | "scope" | "state">): Promise<void> {
  const to = ENDED[a.state];
  if (!isItemScope(a.scope) || !to) return;
  const db = await database(env);
  await db.prepare("UPDATE item_approvals SET state = ?, ended_at = ? WHERE id = ? AND state = 'pending'").bind(to, new Date().toISOString(), a.approvalId).run();
}

// An Owner or a Marketer withdraws an active approval (api.ts, MCP
// withdraw_approval). Sends under it stop at once. True when it was active.
export async function withdrawItemApproval(env: KernelEnv, approvalId: string, userId: string): Promise<boolean> {
  const db = await database(env);
  const row = await db.prepare("SELECT state FROM item_approvals WHERE id = ?").bind(approvalId).first<{ state: string }>();
  if (row?.state !== "active") return false;
  return (await endApprovals(env, { id: approvalId }, "withdrawn", "An Owner or a Marketer withdrew this approval. Nothing more is sent under it.", userId)).length > 0;
}

// For an uninstall card (issue #255): how many of the plugin's send
// approvals are active now. The uninstall ends them.
export async function activeApprovalsOf(env: KernelEnv, plugin: string): Promise<number> {
  const db = await database(env);
  return (await db.prepare("SELECT COUNT(*) AS n FROM item_approvals WHERE plugin = ? AND state = 'active'").bind(plugin).first<{ n: number }>())?.n ?? 0;
}

// An uninstalled plugin's approvals end with it, and so does everything
// queued under them.
export async function endApprovalsOf(env: KernelEnv, plugin: string): Promise<void> {
  await endApprovals(env, { plugin }, "withdrawn", `Plugin ${plugin} was uninstalled. Nothing more is sent.`);
}

// After an upgrade or a rollback: an approval whose kind the plugin no longer
// declares, declares without approval, or no longer declares its trigger event
// for, ends, and so does everything queued under it. Losing gate.send ends
// them all, with that reason.
// Issue #350: a share approval (`share`, it pinned files in approval_shares)
// needs gate.share and its kind still declaring approval.share.
type OpenRow = { kind: string; on_trigger: string | null; share: number; purpose: string };
const OPEN_COLUMNS = "kind, on_trigger, purpose, EXISTS (SELECT 1 FROM approval_shares s WHERE s.approval_id = item_approvals.id) AS share";
function approvalEndReason(plugin: string, m: Manifest | null, row: OpenRow): string | null {
  if (row.share) {
    if (!m || !effectiveScopes(m.scopes).includes(SHARE_SCOPE)) return `Plugin ${plugin} no longer holds gate.share, so no more links are given under it.`;
    if (!isShareKind(m, row.kind)) return `Plugin ${plugin} no longer declares ${row.kind} with approval.share, so no more links are given under it.`;
    return null;
  }
  if (!m || !effectiveScopes(m.scopes).includes(SEND_SCOPE)) return `Plugin ${plugin} no longer holds gate.send, so nothing more is sent under it.`;
  const k = (m.store?.kinds ?? []).find((x) => `${plugin}.${x.name}` === row.kind && x.approval && !x.approval.share);
  if (!k) return `Plugin ${plugin} no longer declares ${row.kind} with approval, so nothing more is sent under it.`;
  // Issue #367: an internal approval tells the team, any other emails
  // contacts; a kind that changed between the two needs a new approval.
  if ((row.purpose === "internal") !== (k.approval!.purpose === "internal")) return `Plugin ${plugin} changed whether ${row.kind} tells your team or emails contacts, so nothing more is sent under it.`;
  if (row.on_trigger) {
    const ev = (JSON.parse(row.on_trigger) as FrozenTrigger).event;
    if (!k.approval!.on || !triggerAllows(k.approval!.on, ev)) return `Plugin ${plugin} no longer declares ${ev} as a trigger for ${row.kind}, so nothing more is sent under it.`;
  }
  return null;
}

// For an upgrade or rollback card: how many of the plugin's active send
// approvals stay active under the new code, and how many it ends.
export async function sendApprovalsAfter(env: KernelEnv, plugin: string, next: Manifest | null): Promise<{ stay: number; end: number }> {
  const db = await database(env);
  const rows = (await db.prepare(`SELECT ${OPEN_COLUMNS} FROM item_approvals WHERE plugin = ? AND state = 'active'`).bind(plugin).all<OpenRow>()).results;
  const stay = rows.filter((r) => approvalEndReason(plugin, next, r) === null).length;
  return { stay, end: rows.length - stay };
}

export async function endUndeclaredApprovals(env: KernelEnv, plugin: string): Promise<void> {
  const m = await plugins(env, plugin).manifest();
  if (!m) return;
  const db = await database(env);
  const open = (await db.prepare(`SELECT id, ${OPEN_COLUMNS} FROM item_approvals WHERE plugin = ? AND state IN ('pending', 'active')`).bind(plugin).all<OpenRow & { id: string }>()).results;
  for (const a of open) {
    const why = approvalEndReason(plugin, m, a);
    if (!why) continue;
    await endApprovals(env, { id: a.id }, "withdrawn", why);
  }
}

// Issue #436: the open flow approvals (any plugin's) whose emails show a
// list `provider` provides, and that its version `next` would end (null:
// uninstalled). For the update card.
export async function listApprovalsEndedBy(env: KernelEnv, provider: string, next: Manifest | null): Promise<{ approvalId: string; plugin: string; list: string }[]> {
  const db = await database(env);
  const open = (await db.prepare("SELECT id, plugin, flow FROM item_approvals WHERE state IN ('pending', 'active') AND flow IS NOT NULL AND flow LIKE '%\"lists\"%' ORDER BY created_at").all<{ id: string; plugin: string; flow: string }>()).results;
  const out: { approvalId: string; plugin: string; list: string }[] = [];
  for (const a of open) {
    const ended = ((JSON.parse(a.flow) as FrozenFlow).lists ?? []).find((l) => {
      if (l.plugin !== provider) return false;
      const d = declaredList(next, l.name);
      return !d || !sameDecl(d, l);
    });
    if (ended) out.push({ approvalId: a.id, plugin: a.plugin, list: listRef(ended) });
  }
  return out;
}

// Issue #436: after a plugin's upgrade, rollback or uninstall, every open
// flow approval (any plugin's) whose emails show a list it provided as
// frozen, and no longer does, ends.
export async function endListApprovals(env: KernelEnv, provider: string): Promise<void> {
  const db = await database(env);
  const open = (await db.prepare("SELECT id, flow FROM item_approvals WHERE state IN ('pending', 'active') AND flow IS NOT NULL AND flow LIKE '%\"lists\"%'").all<{ id: string; flow: string }>()).results;
  for (const a of open) {
    for (const l of (JSON.parse(a.flow) as FrozenFlow).lists ?? []) {
      if (l.plugin !== provider) continue;
      const why = await listChange(env, l);
      if (why) {
        await endApprovals(env, { id: a.id }, "withdrawn", why);
        break;
      }
    }
  }
}

// Where an item approval stands, for the card and the approval list.
// Issue #350: `links`, how many links were given out under a share approval.
export async function standingOf(env: KernelEnv, approvalId: string): Promise<{ state: ItemApprovalStatus["state"]; reason: string | null; sent: number; links: number } | null> {
  const row = await approvalRow(env, approvalId);
  if (!row) return null;
  const db = await database(env);
  const n = await db
    .prepare("SELECT (SELECT COUNT(*) FROM sends WHERE approval_id = ? AND status = 'sent') + (SELECT COUNT(*) FROM team_sends WHERE approval_id = ? AND status = 'sent') AS n, (SELECT COALESCE(SUM(links), 0) FROM approval_shares WHERE approval_id = ?) AS links")
    .bind(approvalId, approvalId, approvalId)
    .first<{ n: number; links: number }>();
  return { state: row.state, reason: row.reason, sent: n?.n ?? 0, links: n?.links ?? 0 };
}

// Issue #331: the standing of many item approvals in two queries, for a
// list. The ids go as one JSON value: D1 allows at most 100 bound values.
export async function standingsOf(env: KernelEnv, approvalIds: readonly string[]): Promise<Map<string, { state: ItemApprovalStatus["state"]; reason: string | null; sent: number }>> {
  const out = new Map<string, { state: ItemApprovalStatus["state"]; reason: string | null; sent: number }>();
  if (approvalIds.length === 0) return out;
  const db = await database(env);
  const ids = JSON.stringify([...new Set(approvalIds)]);
  const [rows, sent] = await Promise.all([
    db.prepare("SELECT id, state, reason FROM item_approvals WHERE id IN (SELECT value FROM json_each(?))").bind(ids).all<{ id: string; state: ItemApprovalStatus["state"]; reason: string | null }>(),
    db.prepare("SELECT approval_id, COUNT(*) AS n FROM (SELECT approval_id FROM sends WHERE approval_id IN (SELECT value FROM json_each(?)) AND status = 'sent' UNION ALL SELECT approval_id FROM team_sends WHERE approval_id IN (SELECT value FROM json_each(?)) AND status = 'sent') GROUP BY approval_id").bind(ids, ids).all<{ approval_id: string; n: number }>(),
  ]);
  const counts = new Map(sent.results.map((r) => [r.approval_id, r.n]));
  for (const r of rows.results) out.set(r.id, { state: r.state, reason: r.reason, sent: counts.get(r.id) ?? 0 });
  return out;
}

// GATE.status: the item's latest approval.
export async function itemStatus(env: KernelEnv, plugin: string, itemId: unknown): Promise<ItemApprovalStatus | ShareApprovalStatus | null> {
  if (typeof itemId !== "string") return null;
  const db = await database(env);
  const row = await db.prepare("SELECT * FROM item_approvals WHERE item_id = ? AND plugin = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").bind(itemId, plugin).first<ApprovalRow>();
  if (!row) return null;
  if (await db.prepare("SELECT 1 FROM approval_shares WHERE approval_id = ? LIMIT 1").bind(row.id).first()) return shareStatus(env, row);
  const unsent = row.on_trigger
    ? []
    : (await db
        .prepare(`SELECT a.contact_id AS id FROM item_audience a WHERE a.approval_id = ? AND NOT EXISTS (SELECT 1 FROM sends s WHERE s.once_key = ? || '|' || a.contact_id AND s.status IN (${ONCE_STATUSES})) ORDER BY a.contact_id`)
        .bind(row.id, itemId)
        .all<{ id: string }>()).results.map((r) => r.id);
  const sent = await db.prepare(`SELECT COUNT(*) AS n FROM ${row.purpose === "internal" ? "team_sends" : "sends"} WHERE item_id = ? AND status = 'sent'`).bind(itemId).first<{ n: number }>();
  return { approvalId: row.id, state: row.state, purpose: row.purpose, on: frozenTrigger(row), recipients: row.recipients, unsent, sent: sent?.n ?? 0, from: frozenSender(row)?.address ?? null };
}

// ---------------------------------------------------------------------------
// Send
// ---------------------------------------------------------------------------

// GATE.send: one email the plugin rendered, to one contact, under an
// approved item. `cause`: the stub's causation chain, the only source of
// the form post that fired the item's trigger; the post must match the trigger the
// ask froze (issue #276).
export async function sendUnder(env: KernelEnv, plugin: string, input: unknown, cause: Cause | null): Promise<SendResult> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) bad("the send must be an object: { under, to, subject, html, text }");
  const { under, to, subject, html, text, purpose, from } = input as Record<string, unknown>;
  if (typeof to !== "string" || to === "" || to.length > 100) bad("to must be one contact id");
  if (typeof subject !== "string" || subject.trim() === "" || subject.length > SUBJECT_MAX || /[\r\n]/.test(subject)) bad(`subject must be one line of 1 to ${SUBJECT_MAX} characters`);
  if (typeof html !== "string" || html.trim() === "" || html.length > HTML_MAX) bad(`html must be 1 to ${HTML_MAX} characters`);
  if (typeof text !== "string" || text.trim() === "" || text.length > TEXT_MAX) bad(`text must be 1 to ${TEXT_MAX} characters`);
  const { item, kind: underKind } = await approvableItem(env, plugin, under);
  // Issue #350: a share item's approval covers links to its files, never email.
  if (underKind.approval.share) bad("this item shares files (approval.share); nothing is emailed under it. Use GATE.shareLink for a link to one of its files");
  const db = await database(env);
  const row = await db.prepare("SELECT * FROM item_approvals WHERE item_id = ? AND state = 'active'").bind(item.id).first<ApprovalRow>();
  if (!row) {
    // Why not, from the item's latest approval.
    const last = await db.prepare("SELECT state FROM item_approvals WHERE item_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").bind(item.id).first<{ state: string }>();
    const why: Record<string, string> = {
      pending: "this item is waiting for approval; nothing is sent under it until an Owner or a Marketer approves it",
      changed: "this item changed after it was approved, so its approval ended; ask for approval again",
      withdrawn: "this item's approval was withdrawn; nothing more is sent under it until it is approved again",
    };
    bad(why[last?.state ?? ""] ?? "this item is not approved; ask for approval (GATE.ask) and wait for a yes");
  }
  if ((await itemDigest(item)) !== row!.digest) {
    await endApprovals(env, { id: row!.id }, "changed", CHANGED);
    bad("this item changed after it was approved, so its approval ended; ask for approval again");
  }
  if (!(await stillGranted(env, plugin))) bad(`plugin ${plugin} no longer holds gate.send`);
  // Issue #307: a flow's emails are the ones on its card, and the kernel
  // sends each at its step; nothing else goes under it.
  if (row!.flow) bad("this item is a flow: the kernel sends each of its emails at its step, exactly as the card showed them, and the plugin sends nothing under it");
  // Issue #367: an internal item's email goes only to the team its card
  // shows, and the kernel sends it; the plugin can send it to no one.
  if (row!.purpose === "internal") bad("this item tells your team: the kernel emails the team its card shows each time its trigger fires, and the plugin sends nothing under it");
  if (purpose !== undefined && purpose !== row!.purpose) bad(`this item was approved as ${row!.purpose} email; purpose must be ${row!.purpose} or left out`);
  // Issue #258: every send under the item is from the sender it was approved
  // with; `from`, when given, must be that address.
  const sender = frozenSender(row!);
  if (from !== undefined && (typeof from !== "string" || !sender || from.trim().toLowerCase() !== sender.address.toLowerCase())) {
    bad(sender ? `this item was approved to be sent from ${sender.address}; from must be that address or left out` : "this item was approved with no sender address; leave from out");
  }
  // What would cancel every email is refused before a row is made.
  if (!sameBusiness(JSON.parse(row!.business) as Business, await businessNow(env))) bad("the business name or address in Settings changed after this item was approved, and every email carries them at the bottom; ask for approval again");
  const senderGone = await senderProblem(env, sender, item);
  if (senderGone) bad(senderGone);
  const ch = await resolveChannel(env);
  if (!ch.ok) bad(ch.reason);
  let address: string;
  let onceKey: string;
  let eventId: string | null = null;
  const trigger = frozenTrigger(row!);
  if (trigger) {
    // An item with a trigger: the contact of an event that matches the
    // frozen trigger, raised after the approval: the event this call handles
    // (or whose handler started its workflow), read from the call's own
    // causation chain. The plugin must still be one that receives that event
    // (its read scopes, checked again now; for form.sent, the page's own
    // plugin or one holding forms.read).
    const ev = cause ? await db.prepare("SELECT id, type, caused_by, payload, occurred_at, chain, root_id FROM events WHERE id = ?").bind(cause.eventId).first<{ id: string; type: string; caused_by: string | null; payload: string; occurred_at: string; chain: string; root_id: string }>() : null;
    if (!ev || ev.type !== trigger.event) bad(`this item sends only when its trigger fires: while handling a ${trigger.event} event that matches its trigger (or in a workflow that handler started)`);
    const payload = JSON.parse(ev!.payload) as Record<string, unknown>;
    const m = await plugins(env, plugin).manifest();
    if (!m || !(await mayReceiveNow(env, m, ev!.type, ev!.caused_by))) bad(`plugin ${plugin} does not receive this ${ev!.type} event`);
    const about = await triggerContact(env, trigger, payload, ev!.caused_by);
    if (about === null) bad(`this ${ev!.type} event does not match the item's trigger (when ${triggerText(trigger)})${trigger.event === "form.sent" ? ", or its page is no longer live" : ""}`);
    if (ev!.occurred_at < row!.approved_at!) bad(`this ${ev!.type} event came before the item was approved`);
    if (about !== to) bad(`to must be the contact of the ${ev!.type} event being handled`);
    const contact = await crm.getContact(env, to);
    if (!contact?.email) bad("this contact has no email address");
    // Issue #323: a post emails only the address typed in it, also through
    // anything it caused (its tags, its keep rules, a handler's writes).
    // Issue #344: likewise an event that says emailTyped: false.
    const refused = await postRefuses(db, ev!, contact!.email!);
    if (refused) bad(refused);
    address = contact!.email!;
    eventId = ev!.id;
    onceKey = `${item.id}|e|${ev!.id}`;
  } else {
    const a = await db.prepare("SELECT address FROM item_audience WHERE approval_id = ? AND contact_id = ?").bind(row!.id, to).first<{ address: string }>();
    if (!a) bad("this contact is not one this item was approved for");
    address = a!.address;
    onceKey = `${item.id}|${to}`;
  }
  // Cycle detection (issue #322, events.ts "Lineage"): a send of this item
  // to this person is refused when the event that caused it was itself set
  // off by this item for this person (its own email, or what that led to),
  // or when the chain is a runaway (LINEAGE_MAX). One log line per event.
  const lineage = cause?.lineage ?? [];
  const refused = lineageRefusal(lineage, item.id, to as string);
  if (refused) {
    const why =
      refused === "cycle"
        ? "the event that would send it was caused by this item's own earlier email or run for the same person, so sending it would start a loop"
        : `the event that would send it comes after ${LINEAGE_MAX} automated runs and emails for the same person in one chain, so it was stopped as a runaway`;
    await logOnce(env, plugin, "send.cycle", `An email of item ${item.id} to a contact was not sent: ${why}.`, { item: item.id, contactId: to, eventId: cause?.eventId ?? null });
    bad(why);
  }
  // Issue #297: every address of a file the approval pinned names the
  // version it was approved with, whatever version the plugin wrote; one
  // the kernel could not see (character references, a relative path) is
  // refused.
  const hiddenRef = hiddenFileRefProblem([html, text]);
  if (hiddenRef) bad(hiddenRef);
  const pins = (await db.prepare("SELECT af.file_id AS id, af.version AS version, v.name AS name FROM approval_files af JOIN file_versions v ON v.file_id = af.file_id AND v.version = af.version WHERE af.approval_id = ?").bind(row!.id).all<{ id: string; version: number; name: string }>()).results;
  const sendHtml = stampFiles(html as string, pins);
  const sendText = stampFiles(text as string, pins);
  const sendId = crypto.randomUUID();
  const now = new Date().toISOString();
  const ins = await db
    .prepare("INSERT OR IGNORE INTO sends (id, approval_id, item_id, plugin, contact_id, address, event_id, once_key, purpose, subject, html, text, status, created_at, lineage) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)")
    .bind(sendId, row!.id, item.id, plugin, to, address!, eventId, onceKey!, row!.purpose, subject, sendHtml, sendText, now, JSON.stringify(withPair(lineage, item.id, to as string)))
    .run();
  if ((ins.meta.changes ?? 0) === 0) bad(trigger ? `this item was already sent for this ${trigger.event} event, or is waiting to go` : "this item was already sent to this contact, or is waiting to go");
  await deliverSends(env, { only: sendId });
  const s = await db.prepare("SELECT status, reason, waiting_until FROM sends WHERE id = ?").bind(sendId).first<{ status: SendResult["status"]; reason: string | null; waiting_until: string | null }>();
  const reason = s?.reason ?? (s?.status === "queued" && s.waiting_until ? `The daily sending limit is reached; it goes from ${s.waiting_until}.` : null);
  return { sendId, status: s?.status ?? "queued", ...(reason ? { reason } : {}) };
}

// Issue #412 (GATE.sendStatus): how one of the plugin's own sends stands
// now, so a plugin whose send answered "queued" can learn how it ended. The
// plugin is the stub's; another plugin's send and an id never made answer
// the same null. Only the state, the kernel's reason and when it settled.
export async function sendStatusOf(env: KernelEnv, plugin: string, sendId: unknown): Promise<SendStatus | null> {
  if (typeof sendId !== "string" || sendId === "" || sendId.length > 100) bad("sendId must be the id GATE.send returned");
  const db = await database(env);
  const s = await db.prepare("SELECT status, reason, waiting_until, at FROM sends WHERE id = ? AND plugin = ?").bind(sendId, plugin).first<{ status: SendStatus["status"]; reason: string | null; waiting_until: string | null; at: string | null }>();
  if (!s) return null;
  const open = s.status === "queued" || s.status === "sending";
  const reason = s.reason ?? (s.status === "queued" && s.waiting_until ? `The daily sending limit is reached; it goes from ${s.waiting_until}.` : null);
  return { sendId: sendId as string, status: s.status, ...(reason ? { reason } : {}), ...(!open && s.at ? { at: s.at } : {}) };
}

// Issue #307: one email of a flow, at one step pass ("again#2"), to the
// person the run is for: the step's email exactly as the card showed it,
// with the placeholders filled from the contact's name and the files set to
// their pinned versions. Once per item, step pass, person and triggering
// event (sends_once): a second call for the same pass records nothing.
// Then it goes through delivery's checks like any email.
// `lineage`: the run's (flows.ts), which already holds its own item and person.
export type FlowRunRef = { approvalId: string; itemId: string; plugin: string; contactId: string; eventId: string; lineage: string[] };
const NOT_TYPED = "the form was sent without this contact's email address (with a phone number only, or with another address), so nothing it causes is emailed to the stored address";
// Issue #323: whether the chain an event is on began with a form post that
// does not allow email to `address` (forms.ts typedAddress). A post's own
// writes, and everything handlers do about them, are rooted at its form.sent
// event. A root not written yet (the post is still being handled) refuses.
// Issue #344: the same rule for any event that says so: an event whose
// payload has `emailTyped: false` (a plugin's event about someone who gave
// no email address in it, such as a website form sent with a phone number
// only) emails no one, nor does anything on a chain it began.
const NOT_TYPED_EVENT = (type: string) => `the ${type} event says the person did not give an email address in it (emailTyped is false), so nothing it causes is emailed to the stored address`;
type ChainEvent = { id: string; type: string; payload: string; root_id: string };
const saysNotTyped = (e: ChainEvent): boolean => {
  try {
    const p = JSON.parse(e.payload) as unknown;
    return !!p && typeof p === "object" && !Array.isArray(p) && (p as Record<string, unknown>).emailTyped === false;
  } catch {
    return false;
  }
};
// The reason no email may go to `address` because of `ev`, or null.
async function postRefuses(db: D1Database, ev: ChainEvent, address: string): Promise<string | null> {
  if (ev.type !== FORM_SENT_EVENT && saysNotTyped(ev)) return NOT_TYPED_EVENT(ev.type);
  const root = ev.root_id === ev.id ? ev : await db.prepare("SELECT id, type, payload, root_id FROM events WHERE id = ?").bind(ev.root_id).first<ChainEvent>();
  if (!root) return NOT_TYPED;
  if (root.type === FORM_SENT_EVENT) return typedAddress(JSON.parse(root.payload)) !== address ? NOT_TYPED : null;
  return saysNotTyped(root) ? NOT_TYPED_EVENT(root.type) : null;
}
// Issue #460: the values of the event that started the run (`ev`, the
// kernel's own copy, which the run keeps by its id), by the types frozen at
// the ask: a text through cleanText (one line, no web address), a number as
// written, a url only as an http or https address without a user name or
// password (httpsAddress, as a list's url). Anything else is left
// out, so the email takes the fallback.
// A value goes in a subject only when the ask froze it as one a subject may
// show (FrozenFlow.ownValues) and, for an event a visitor can cause, the
// emitter's manifest still marks it as its own (issue #472): an upgrade
// that stops marking a value, or an uninstall, takes it out of subjects
// already approved. A cheap read of the installed manifests, only when the
// frozen list names a value.
async function runEventValues(env: KernelEnv, flow: string | null, ev: ChainEvent | null): Promise<EventValues> {
  const frozen = flow ? (JSON.parse(flow) as FrozenFlow) : null;
  const types = frozen?.events;
  if (!types || !ev) return {};
  let own = new Set(frozen?.ownValues ?? []);
  if (own.size && eventMayCarryVisitorText(ev.type)) {
    const now = new Set((await catalogueRow(env, ev.type))?.ownValues ?? []);
    own = new Set([...own].filter((n) => now.has(n)));
  }
  let data: unknown;
  try {
    data = (JSON.parse(ev.payload) as { data?: unknown } | null)?.data;
  } catch {
    return {};
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return {};
  const out: Record<string, { type: EventValueType; value: string; own?: boolean }> = {};
  for (const [name, type] of Object.entries(types)) {
    const v = Object.hasOwn(data, name) ? (data as Record<string, unknown>)[name] : undefined;
    if (type === "number" && typeof v === "number" && Number.isFinite(v)) out[name] = { type, value: String(v) };
    else if (type === "url" && typeof v === "string" && isWebAddress(v) && httpsAddress(v, true)) out[name] = { type, value: httpsAddress(v, true)! };
    else if (type === "text" && typeof v === "string" && cleanText(v)) out[name] = { type, value: cleanText(v) };
    if (out[name] && own.has(name)) out[name].own = true;
  }
  return out;
}
export async function sendFlowStep(env: KernelEnv, run: FlowRunRef, email: FlowEmail, pass: string): Promise<{ status: SendResult["status"] | "duplicate"; reason?: string }> {
  const db = await database(env);
  const row = await approvalRow(env, run.approvalId);
  if (!row || row.state !== "active") return { status: "cancelled", reason: row?.reason ?? "The approval no longer holds." };
  const contact = await crm.getContact(env, run.contactId);
  if (!contact?.email) return { status: "skipped", reason: "The contact was deleted or has no email address." };
  // Issue #323: a run whose trigger a post caused (the post itself, its
  // tags, its keep rules) emails only the address typed in it; its other
  // steps (tags) still run.
  const ev = await db.prepare("SELECT id, type, payload, root_id FROM events WHERE id = ?").bind(run.eventId).first<ChainEvent>();
  const refused = ev ? await postRefuses(db, ev, contact.email) : null;
  if (refused) return { status: "skipped", reason: `Not sent: ${refused}.` };
  const fieldRefs = new Set<string>();
  for (const t of [email.subject, email.html, email.text]) {
    for (const n of placeholderNames(t, FLOW_SOURCES)) if (n.startsWith("field.")) fieldRefs.add(n.slice(6));
  }
  const fields: Record<string, string | number | boolean> = {};
  if (fieldRefs.size > 0) {
    const rm = await plugins(env, run.plugin).manifest();
    const canReadAll = !!rm && effectiveScopes(rm.scopes).includes("crm.contacts.read");
    const byPlugin = new Map<string, string[]>();
    for (const ref of fieldRefs) {
      const dot = ref.indexOf(".");
      if (dot <= 0) continue;
      const fp = ref.slice(0, dot);
      if (fp !== run.plugin && !canReadAll) continue;
      (byPlugin.get(fp) ?? byPlugin.set(fp, []).get(fp)!).push(ref.slice(dot + 1));
    }
    for (const [fp, names] of byPlugin) {
      const fm = fp === run.plugin ? rm : await plugins(env, fp).manifest();
      if (!fm) continue;
      const vals = (await getOwnFields(env, fm, contact.id)) ?? {};
      for (const fn of names) if (vals[fn] !== undefined) fields[`${fp}.${fn}`] = vals[fn];
    }
  }
  // Issue #436: the items of each list the email shows, from its provider
  // now (or the short cache); a list with none leaves its section out.
  const lists: Record<string, ListItem[]> = {};
  const used = listUses(email);
  for (const l of used.size && row.flow ? ((JSON.parse(row.flow) as FrozenFlow).lists ?? []) : []) {
    if (!used.has(listRef(l))) continue;
    const r = await listItems(env, l);
    lists[listRef(l)] = r.items ?? [];
    if (!lists[listRef(l)].length) {
      const why =
        r.why === "stale"
          ? `the last items it gave are more than 7 days old and its provider failed now${r.error ? ` (${r.error})` : ""}`
          : r.why === "busy"
            ? "another email's call to its provider was still in flight and no items were kept yet"
            : r.why === "failed"
              ? `its provider failed and no items were kept from an earlier call${r.error ? ` (${r.error})` : ""}`
              : "its provider gave none";
      await logOnce(env, run.plugin, r.why === "stale" ? "flow.list_stale" : "flow.list_empty", `A flow email went without the items of the list ${listRef(l)}: ${why}. The rest of the email went as approved.`, { item: run.itemId, approvalId: row.id, list: listRef(l), day: new Date().toISOString().slice(0, 10) });
    }
  }
  const out = renderFlowEmail(email, { name: contact.name?.text ?? null, email: contact.email, phone: contact.phone, fields }, lists, await runEventValues(env, row.flow, ev));
  const pins = (await db.prepare("SELECT af.file_id AS id, af.version AS version, v.name AS name FROM approval_files af JOIN file_versions v ON v.file_id = af.file_id AND v.version = af.version WHERE af.approval_id = ?").bind(row.id).all<{ id: string; version: number; name: string }>()).results;
  const sendId = crypto.randomUUID();
  const ins = await db
    .prepare("INSERT OR IGNORE INTO sends (id, approval_id, item_id, plugin, contact_id, address, event_id, once_key, purpose, subject, html, text, step, status, created_at, lineage) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)")
    .bind(sendId, row.id, run.itemId, run.plugin, contact.id, contact.email, run.eventId, `${run.itemId}|f|${run.eventId}|${contact.id}|${pass}`, row.purpose, out.subject, stampFiles(out.html, pins), stampFiles(out.text, pins), pass, new Date().toISOString(), JSON.stringify(withPair(run.lineage, run.itemId, contact.id)))
    .run();
  if ((ins.meta.changes ?? 0) === 0) return { status: "duplicate" };
  await deliverSends(env, { only: sendId });
  const s = await db.prepare("SELECT status, reason FROM sends WHERE id = ?").bind(sendId).first<{ status: SendResult["status"]; reason: string | null }>();
  return { status: s?.status ?? "queued", ...(s?.reason ? { reason: s.reason } : {}) };
}

// ---------------------------------------------------------------------------
// Delivery (right after a send, and the cron)
// ---------------------------------------------------------------------------

type SendRow = { id: string; approval_id: string; item_id: string; plugin: string; contact_id: string; address: string; purpose: "marketing" | "transactional"; subject: string; html: string; text: string; step: string | null; lineage: string };

// The plugin log line of a refused cycle or a held send (issue #322); a
// failure to write it never changes the outcome.
export async function logCycle(env: KernelEnv, plugin: string, kind: string, message: string, data: Record<string, unknown>): Promise<void> {
  try {
    await pluginLog(env, plugin, kind, message, data);
  } catch (err) {
    console.error(`could not write the ${kind} log line of ${plugin}: ${errorMessage(err)}`);
  }
}

// The Owner's ceiling (issue #322, send-limits.ts perPersonDaily): emails
// sent to this contact in the last 24 hours, over every plugin and item,
// and those being sent right now (another delivery run's claimed email,
// timed by its lease), this one left out.
async function sentToPersonToday(env: KernelEnv, contactId: string, self: string): Promise<number> {
  const db = await database(env);
  const r = await db
    .prepare("SELECT COUNT(*) AS n FROM sends WHERE contact_id = ? AND status IN ('sending', 'sent', 'unknown') AND id <> ? AND COALESCE(at, lease) > ?")
    .bind(contactId, self, new Date(Date.now() - 86_400_000).toISOString())
    .first<{ n: number }>();
  return r?.n ?? 0;
}

export const PER_RUN = 50;
export const RUN_MS = 50_000;
const STALE_MS = 15 * 60_000;
export const STALE_REASON = "The run sending this email stopped before it finished, so it may have been sent. It is not sent again.";
const THREW_REASON = "The send broke off before the kernel knew how it ended, so it may have been sent. It is not sent again.";

// Whether the approval a message goes under still holds; kernel text when
// it does not. The item unchanged, the plugin holding gate.send, the
// business in the footer unchanged.
export async function approvalHolds(env: KernelEnv, approvalId: string): Promise<{ stop: string } | { business: Business; sender: FrozenSender | null; trackClicks: boolean; trackOpens: boolean }> {
  const row = await approvalRow(env, approvalId);
  if (!row || row.state !== "active") return { stop: row?.reason ?? "The approval this email went under no longer holds. Nothing was sent." };
  if (!(await stillGranted(env, row.plugin))) return { stop: `Plugin ${row.plugin} no longer holds gate.send or is no longer installed, so nothing more is sent.` };
  const declared = await kindNamed(env, row.kind).then((k) => !!k.approval, (err) => { if (err instanceof ThingError) return false; throw err; });
  if (!declared) {
    const why = `Plugin ${row.plugin} no longer declares ${row.kind} with approval, so nothing more is sent under it.`;
    await endApprovals(env, { id: row.id }, "withdrawn", why);
    return { stop: why };
  }
  const item = await getThing(env, row.item_id);
  if (!item || (await itemDigest(item)) !== row.digest) {
    await endApprovals(env, { id: row.id }, "changed", CHANGED);
    return { stop: CHANGED };
  }
  // Issue #436: each list the flow's emails show is still provided as frozen.
  for (const l of row.flow ? ((JSON.parse(row.flow) as FrozenFlow).lists ?? []) : []) {
    const why = await listChange(env, l);
    if (why) {
      await endApprovals(env, { id: row.id }, "withdrawn", why);
      return { stop: why };
    }
  }
  const business = JSON.parse(row.business) as Business;
  if (!sameBusiness(business, await businessNow(env))) return { stop: BUSINESS_CHANGED };
  const sender = frozenSender(row);
  const senderGone = await senderProblem(env, sender, item);
  if (senderGone) return { stop: senderGone };
  return { business, sender, trackClicks: row.track_clicks === 1, trackOpens: row.track_opens === 1 };
}

// One claimed message.
async function sendOne(env: KernelEnv, s: SendRow): Promise<"next" | "day-full"> {
  const db = await database(env);
  // Issue #309: `provider` is the provider-events endpoint that reports on
  // the channel the email went through, so a provider event matches only
  // emails that provider sent (null when none reports).
  const settle = (status: string, reason: string | null, ref: string | null = null, provider: string | null = null) =>
    db.prepare("UPDATE sends SET status = ?, reason = ?, provider_ref = ?, provider = ?, lease = NULL, html = '', text = '', at = ? WHERE id = ? AND status = 'sending'").bind(status, reason, ref, provider, new Date().toISOString(), s.id).run();
  const holds = await approvalHolds(env, s.approval_id);
  if ("stop" in holds) {
    await settle("cancelled", holds.stop);
    return "next";
  }
  const contact = await crm.getContact(env, s.contact_id);
  if (!contact || contact.email !== s.address) {
    await settle("skipped", "The contact was deleted, or its email address changed, after this was approved. Nothing was sent.");
    return "next";
  }
  // Issue #425: the vault key ring is read once for this message, and every
  // stop-list lookup below (and the channel's own guard) uses it.
  const keys = await ringKeys(env);
  const suppressed = await activeSuppression(env, "email", s.address, s.purpose, keys);
  if (suppressed) {
    await settle("skipped", `${suppressedText(suppressed, "email")} Nothing was sent.`);
    return "next";
  }
  if (s.purpose === "marketing") {
    const c = await consentFor(env, contact.id, "email", "marketing", Date.now(), keys);
    if (!c.valid) {
      await settle("skipped", `${noConsentText(c, "email")} Nothing was sent.`);
      return "next";
    }
  }
  const ch = await resolveChannel(env);
  if (!ch.ok) {
    await settle("cancelled", ch.reason);
    return "next";
  }
  // The Owner's ceiling: the backstop for a chain cycle detection cannot
  // see (a plugin acting later from its own cron). The email is skipped,
  // not held for the next day: what a runaway chain would send is not
  // worth sending late.
  const ceiling = (await sendingSettings(env)).perPersonDaily;
  if (ceiling > 0 && (await sentToPersonToday(env, contact.id, s.id)) >= ceiling) {
    const why = ceilingText(ceiling);
    await settle("skipped", why);
    await logCycle(env, s.plugin, "send.ceiling", `An email of item ${s.item_id} to a contact was not sent. ${why}`, { item: s.item_id, sendId: s.id, contactId: contact.id, ceiling });
    return "next";
  }
  let slot;
  try {
    slot = await takeSendSlot(env, ch.channel);
  } catch (err) {
    if (!(err instanceof SendDeferred)) throw err;
    // The daily limit is the workspace's: everything queued waits.
    await db.batch([
      db.prepare("UPDATE sends SET status = 'queued', lease = NULL WHERE id = ? AND status = 'sending'").bind(s.id),
      db.prepare("UPDATE sends SET waiting_until = ? WHERE status = 'queued'").bind(err.until),
    ]);
    return "day-full";
  }
  let res;
  try {
    const marketing = s.purpose === "marketing";
    const origin = publicOrigin(env);
    const marked = [...(origin ? [origin] : []), ...siteOrigins(env)];
    // The os_s marker first, so a tracked link redirects to the marked one.
    const settings = await sendingSettings(env);
    const body = await trackedEmail(env, {
      sendId: s.id,
      purpose: s.purpose,
      // Issue #336: turning it off stops transactional tracking at once.
      transactional: settings.trackTransactional,
      clicks: holds.trackClicks && settings.trackClicks,
      opens: holds.trackOpens && settings.trackOpens,
      html: marketing ? markHtml(s.html, marked, s.id) : s.html,
      text: marketing ? markText(s.text, marked, s.id) : s.text,
    });
    res = await ch.channel.send(s.address, { contactId: contact.id, subject: s.subject, body: body.text }, { approvalId: s.approval_id, plugin: s.plugin, purpose: s.purpose, html: body.html, ...(holds.sender ? { sender: { address: holds.sender.address, name: holds.sender.name, replyTo: holds.sender.replyTo } } : {}) }, { keys });
  } catch (err) {
    console.error(`send ${s.id}: the channel threw: ${errorMessage(err)}`);
    await settle("unknown", THREW_REASON);
    return "next";
  }
  if (!res.ok) {
    await slot.release();
    await settle(res.suppressed ? "skipped" : "failed", res.reason ?? "The channel did not send it.");
    return "next";
  }
  await settle("sent", null, res.providerRef, ch.channel.eventsFrom ?? null);
  // Issue #322: the entry's event is caused by the sending plugin and keeps
  // the send's lineage, so a trigger on it never sends this item again.
  await crm.appendHistory(
    env,
    "core",
    contact.id,
    {
      kind: "message.sent",
      summary: `Email "${s.subject}" sent to ${s.address}, under approval ${s.approval_id}`.slice(0, 1000),
      data: { channel: ch.channel.name, plugin: s.plugin, approvalId: s.approval_id, item: s.item_id, sendId: s.id, providerRef: res.providerRef },
    },
    null,
    { causedBy: s.plugin, lineage: parseLineage(s.lineage) },
  );
  // The per-contact event record (issue #307): a flow's conditions read it.
  await recordContactEvent(env, { contactId: contact.id, type: "email.sent", itemId: s.item_id, step: s.step });
  return "next";
}

// The queued messages, oldest first, each claimed right before it is sent,
// at most `perRun` and for at most RUN_MS. A message whose run stopped part
// way is ended first and never sent again. `only`: just this message (right
// after GATE.send).
export async function deliverSends(env: KernelEnv, o: { only?: string; perRun?: number } = {}): Promise<{ handled: number }> {
  const db = await database(env);
  const start = Date.now();
  const perRun = o.perRun ?? PER_RUN;
  if (!o.only) {
    await db
      .prepare("UPDATE sends SET status = 'unknown', reason = ?, lease = NULL, html = '', text = '', at = ? WHERE status = 'sending' AND lease <= ?")
      .bind(STALE_REASON, new Date(start).toISOString(), new Date(start - STALE_MS).toISOString())
      .run();
  }
  const now = new Date(start).toISOString();
  const ids = (
    o.only
      ? await db.prepare("SELECT id FROM sends WHERE id = ? AND status = 'queued' AND (waiting_until IS NULL OR waiting_until <= ?)").bind(o.only, now).all<{ id: string }>()
      : await db.prepare("SELECT id FROM sends WHERE status = 'queued' AND (waiting_until IS NULL OR waiting_until <= ?) ORDER BY created_at, id LIMIT ?").bind(now, perRun).all<{ id: string }>()
  ).results.map((r) => r.id);
  let handled = 0;
  for (const id of ids) {
    if (handled >= perRun || Date.now() - start >= RUN_MS) break;
    const s = await db.prepare("UPDATE sends SET status = 'sending', lease = ?, waiting_until = NULL WHERE id = ? AND status = 'queued' RETURNING *").bind(new Date().toISOString(), id).first<SendRow>();
    if (!s) continue;
    const next = await sendOne(env, s);
    handled++;
    if (next === "day-full") break;
  }
  return { handled };
}
