// The gate's send verb (contract gate.send, docs/kernel.md "The gate").
//
// - GATE.send: a plugin asks to email one message to a list of contacts. The
//   kernel freezes the message (subject, HTML, text, purpose), the business
//   the footer names and the recipients (each contact's id and address), and
//   asks an Owner or a Marketer. After a yes it sends, one recipient at a
//   time, each checked again then: the address is still the contact's, it is
//   not suppressed, and a marketing email needs the contact's consent. The
//   daily sending limit applies; what is over it waits for the next UTC day.
// - GATE.rule: a standing rule, approved once: when the event `on` is
//   delivered to the plugin and names a contact (payload.contactId), the
//   kernel sends the rule's exact email to that contact, with no further
//   approval and through the same per-recipient checks. Once per rule and
//   event, so an event delivered twice sends once. Asking again for the same
//   `on` replaces the rule once the new one is approved.
//
// The card shows exactly what goes out (approvals.ts shellPayload): the
// email as a whole document with the footer, the recipient count and a few
// of them. Its digest covers all of it, so what is approved is what is sent.
import { markHtml, markText } from "./forms.ts";
import type { ApprovalTicket, EmailContent, RuleStatus, SendStatus } from "../../contract/v0/types.ts";
import { effectiveScopes } from "../../contract/v0/validate.ts";
import { approvalQueue, PENDING_LIMIT_ERROR, type Approval } from "./approvals.ts";
import { consentFor, noConsentText } from "./consent.ts";
import * as crm from "./crm.ts";
import { emailFooter, emailHtml, FOOTER_LINK_STANDIN, getEmailSender } from "./email-channel.ts";
import { errorMessage, plugins, publicOrigin, type KernelEnv } from "./env.ts";
import { pluginLog } from "./events.ts";
import { resolveChannel } from "./outbound.ts";
import { database } from "./schema.ts";
import { noticePendingCap, pendingCapText, SEND_SCOPES, SendDeferred, sendingSettings, takeSendSlot } from "./send-limits.ts";
import { activeSuppression, suppressedText } from "./suppression.ts";
import { publishAssets } from "./assets.ts";

export const SEND_SCOPE = "gate.send";
export const SUBJECT_MAX = 200;
export const HTML_MAX = 500_000;
export const TEXT_MAX = 100_000;
export const CARD_SAMPLES = 5;

export class SendInputError extends Error {}
const bad = (m: string): never => {
  throw new SendInputError(m);
};

type Business = { name: string; address: string };

export async function businessNow(env: KernelEnv): Promise<Business | null> {
  const db = await database(env);
  return db.prepare("SELECT name, address FROM business_identity WHERE id = 1").first<Business>();
}

// What every email needs before anything is asked for: the business name and
// address (the footer) and, when the channel sends from it, the sender
// address. Kernel text, or null.
export async function emailProblem(env: KernelEnv): Promise<string | null> {
  if (!(await businessNow(env))) return "Every email carries the business name and address, and they are not set. An Owner sets them in Settings, Business.";
  if (!(await getEmailSender(env))) {
    const ch = await resolveChannel(env);
    if (ch.ok && ch.channel.fromEmailSender) return "Every email is sent from your sender address, and it is not set. An Owner sets it in Settings, Business, under Email sender.";
  }
  return null;
}

// The message as the plugin gave it, checked.
export function checkContent(input: unknown, where = ""): EmailContent {
  if (typeof input !== "object" || input === null || Array.isArray(input)) bad(`${where}the email must be an object`);
  const o = input as Record<string, unknown>;
  const { subject, html, text, purpose } = o;
  if (typeof subject !== "string" || subject.trim() === "" || subject.length > SUBJECT_MAX || /[\r\n]/.test(subject)) bad(`${where}subject must be one line of 1 to ${SUBJECT_MAX} characters`);
  if (typeof html !== "string" || html.trim() === "" || html.length > HTML_MAX) bad(`${where}html must be 1 to ${HTML_MAX} characters`);
  if (typeof text !== "string" || text.trim() === "" || text.length > TEXT_MAX) bad(`${where}text must be 1 to ${TEXT_MAX} characters`);
  if (purpose !== "marketing" && purpose !== "transactional") bad(`${where}purpose must be "marketing" or "transactional"`);
  return { subject: subject as string, html: html as string, text: text as string, purpose: purpose as EmailContent["purpose"] };
}

// The email as one document with the footer, as the card shows it (the
// personal unsubscribe link stands in) and the text with its footer.
export function cardEmail(c: EmailContent, business: Business): { document: string; text: string } {
  const marketing = c.purpose === "marketing";
  return {
    document: emailHtml(c.html, { business, marketing, unsubscribeUrl: marketing ? "standin" : null }),
    text: `${c.text}\n\n${emailFooter(business, marketing, marketing ? FOOTER_LINK_STANDIN : null)}\n`,
  };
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
// One send to a list
// ---------------------------------------------------------------------------

// What a gate.send ticket stores. The recipients are in send_recipients.
export type SendTicket = EmailContent & {
  kind: "send";
  sendId: string;
  business: Business;
  recipients: number;
  // Contacts asked for that have no email address: left out.
  leftOut: number;
  sample: { contactId: string; name: string | null; email: string }[];
};

export async function askSend(env: KernelEnv, plugin: string, input: unknown, runBy: string | null): Promise<ApprovalTicket> {
  const content = checkContent(input);
  const to = (input as { to?: unknown }).to;
  const max = (await sendingSettings(env)).sendRecipients;
  if (!Array.isArray(to) || to.length < 1 || to.length > max || to.some((x) => typeof x !== "string")) bad(`to must be a list of 1 to ${max.toLocaleString("en-US")} contact ids`);
  const ids = [...new Set(to as string[])];
  const problem = await emailProblem(env);
  if (problem) bad(`${problem} Nothing was queued.`);
  const business = (await businessNow(env))!;
  const contacts = await crm.getContacts(env, ids);
  if (contacts.length !== ids.length) {
    const known = new Set(contacts.map((c) => c.id));
    bad(`no contact has the id ${ids.find((i) => !known.has(i))}`);
  }
  const reach = contacts.filter((c) => c.email);
  if (reach.length === 0) bad("none of these contacts has an email address. Nothing was queued.");
  const db = await database(env);
  const sendId = crypto.randomUUID();
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare("INSERT INTO sends (id, plugin, purpose, subject, html, text, business, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)")
      .bind(sendId, plugin, content.purpose, content.subject, content.html, content.text, JSON.stringify(business), now),
    ...chunks(reach, 200).map((part) =>
      db
        .prepare("INSERT INTO send_recipients (send_id, contact_id, address, status) SELECT ?, json_extract(value, '$[0]'), json_extract(value, '$[1]'), 'queued' FROM json_each(?)")
        .bind(sendId, JSON.stringify(part.map((c) => [c.id, c.email]))),
    ),
  ]);
  const request: SendTicket = {
    kind: "send",
    sendId,
    ...content,
    business,
    recipients: reach.length,
    leftOut: contacts.length - reach.length,
    sample: reach.slice(0, CARD_SAMPLES).map((c) => ({ contactId: c.id, name: c.name?.text ?? null, email: c.email! })),
  };
  try {
    const ticket = await queueSend(env, { plugin, scope: SEND_SCOPE, title: `Email "${content.subject}" to ${reach.length} contacts`, request, runBy });
    await db.prepare("UPDATE sends SET approval_id = ? WHERE id = ?").bind(ticket.approvalId, sendId).run();
    return ticket;
  } catch (err) {
    await db.batch([db.prepare("DELETE FROM send_recipients WHERE send_id = ?").bind(sendId), db.prepare("DELETE FROM sends WHERE id = ?").bind(sendId)]);
    throw err;
  }
}

const chunks = <T>(xs: T[], n: number): T[][] => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

const failed = (reason: string) => ({ ok: false, error: reason, reason });

// The plugin still holds gate.send. A rule or a send asked for before an
// upgrade that removed it must not go out.
async function stillGranted(env: KernelEnv, plugin: string): Promise<boolean> {
  const m = await plugins(env, plugin).manifest();
  return !!m && effectiveScopes(m.scopes).includes(SEND_SCOPE);
}

// The business on the card is the business now: the footer names it.
const sameBusiness = (a: Business | null, b: Business | null) => !!a && !!b && a.name === b.name && a.address === b.address;
const BUSINESS_CHANGED = "The business name or address in Settings changed after this email was approved, and every email carries them at the bottom, so what was approved is no longer what would go out. Nothing was sent. Ask again.";

// The performer of an approved gate.send ticket.
export async function performGateSend(env: KernelEnv, a: Approval): Promise<unknown> {
  const req = a.request as SendTicket | RuleTicket;
  if (!(await stillGranted(env, a.plugin))) return failed(`Plugin ${a.plugin} no longer holds gate.send, so nothing was sent.`);
  if (!sameBusiness(req.business, await businessNow(env))) {
    if (req.kind === "send") await endSend(env, req.sendId, "failed", BUSINESS_CHANGED);
    else await setRuleState(env, a.approvalId, "rejected");
    return failed(BUSINESS_CHANGED);
  }
  if (req.kind === "rule") return activateRule(env, a);
  const ch = await resolveChannel(env);
  if (!ch.ok) {
    await endSend(env, req.sendId, "failed", ch.reason);
    return failed(ch.reason);
  }
  const db = await database(env);
  const at = new Date().toISOString();
  const r = await db.prepare("UPDATE sends SET state = 'sending', approved_at = ? WHERE id = ? AND state = 'pending'").bind(at, req.sendId).run();
  if ((r.meta.changes ?? 0) === 0) return failed("This send is no longer waiting for sign-off, so nothing was sent.");
  await publishAssets(env, req.html);
  await deliverSends(env, { only: req.sendId });
  return { ok: true, sendId: req.sendId, recipients: req.recipients, note: "Sending started. The send's status shows each recipient's outcome." };
}

async function endSend(env: KernelEnv, sendId: string, state: string, reason: string | null): Promise<void> {
  const db = await database(env);
  const at = new Date().toISOString();
  await db.batch([
    db.prepare("UPDATE sends SET state = ?, reason = ?, finished_at = ? WHERE id = ? AND state IN ('pending', 'sending')").bind(state, reason, at, sendId),
    db.prepare("UPDATE send_recipients SET status = 'cancelled', reason = ?, at = ? WHERE send_id = ? AND status = 'queued'").bind(reason ?? "Not sent.", at, sendId),
  ]);
}

// The ticket's Workflow, once its wait ends: a send or a rule whose ticket
// was not approved ends with it.
const ENDED: Partial<Record<string, string>> = { rejected: "rejected", changes_requested: "rejected", expired: "expired", withdrawn: "withdrawn" };
export async function endGateTicket(env: KernelEnv, a: Pick<Approval, "approvalId" | "scope" | "state" | "request">): Promise<void> {
  const to = ENDED[a.state];
  if (a.scope !== SEND_SCOPE || !to) return;
  const req = a.request as SendTicket | RuleTicket;
  if (req.kind === "send") await endSend(env, req.sendId, to, null);
  else await setRuleState(env, a.approvalId, to as RuleStatus["state"]);
}

// ---------------------------------------------------------------------------
// Delivery (the performer, the event delivery, and the cron)
// ---------------------------------------------------------------------------

type SendRow = { id: string; approval_id: string | null; plugin: string; rule_id: string | null; purpose: "marketing" | "transactional"; subject: string; html: string; text: string; business: string; state: string; waiting_until: string | null };
type RecipientRow = { send_id: string; contact_id: string; address: string };

export const PER_RUN = 50;
export const RUN_MS = 50_000;
const STALE_MS = 15 * 60_000;
export const STALE_REASON = "The run sending this email stopped before it finished, so it may have been sent. It is not sent again.";
const THREW_REASON = "The send broke off before the kernel knew how it ended, so it may have been sent. It is not sent again.";

// One claimed recipient.
async function sendOne(env: KernelEnv, s: SendRow, r: RecipientRow): Promise<"next" | "day-full" | "stop"> {
  const db = await database(env);
  const settle = (status: string, reason: string | null, ref: string | null = null) =>
    db.prepare("UPDATE send_recipients SET status = ?, reason = ?, provider_ref = ?, lease = NULL, at = ? WHERE send_id = ? AND contact_id = ? AND status = 'sending'").bind(status, reason, ref, new Date().toISOString(), s.id, r.contact_id).run();
  const contact = await crm.getContact(env, r.contact_id);
  if (!contact || contact.email !== r.address) {
    await settle("skipped", "The contact was deleted, or its email address changed, after this was approved. Nothing was sent.");
    return "next";
  }
  const suppressed = await activeSuppression(env, "email", r.address, s.purpose);
  if (suppressed) {
    await settle("skipped", `${suppressedText(suppressed, "email")} Nothing was sent.`);
    return "next";
  }
  if (s.purpose === "marketing") {
    const c = await consentFor(env, contact.id, "email");
    if (!c.valid) {
      await settle("skipped", `${noConsentText(c, "email")} Nothing was sent.`);
      return "next";
    }
  }
  if (!sameBusiness(JSON.parse(s.business) as Business, await businessNow(env))) {
    await settle("cancelled", BUSINESS_CHANGED);
    return "stop";
  }
  const ch = await resolveChannel(env);
  if (!ch.ok) {
    await settle("cancelled", ch.reason);
    return "stop";
  }
  let slot;
  try {
    slot = await takeSendSlot(env, ch.channel);
  } catch (err) {
    if (!(err instanceof SendDeferred)) throw err;
    await db.prepare("UPDATE send_recipients SET status = 'queued', lease = NULL WHERE send_id = ? AND contact_id = ? AND status = 'sending'").bind(s.id, r.contact_id).run();
    await db.prepare("UPDATE sends SET waiting_until = ? WHERE id = ?").bind(err.until, s.id).run();
    return "day-full";
  }
  let res;
  try {
    const marketing = s.purpose === "marketing";
    const origin = publicOrigin(env);
    res = await ch.channel.send(r.address, { contactId: contact.id, subject: s.subject, body: marketing ? markText(s.text, origin, s.id) : s.text }, { approvalId: s.approval_id, plugin: s.plugin, purpose: s.purpose, html: marketing ? markHtml(s.html, origin, s.id) : s.html });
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
  await settle("sent", null, res.providerRef);
  await crm.appendHistory(env, "core", contact.id, {
    kind: "message.sent",
    summary: `Email "${s.subject}" sent to ${r.address}, approved in ${s.approval_id ?? "a standing rule"}`.slice(0, 1000),
    data: { channel: ch.channel.name, plugin: s.plugin, approvalId: s.approval_id, sendId: s.id, providerRef: res.providerRef },
  });
  return "next";
}

async function finish(env: KernelEnv, id: string): Promise<void> {
  const db = await database(env);
  await db
    .prepare("UPDATE sends SET state = 'done', finished_at = ?, waiting_until = NULL WHERE id = ? AND state = 'sending' AND NOT EXISTS (SELECT 1 FROM send_recipients WHERE send_id = ? AND status IN ('queued', 'sending'))")
    .bind(new Date().toISOString(), id, id)
    .run();
}

// The sending sends, oldest first, one recipient at a time, each claimed
// right before it is sent, at most `perRun` and for at most RUN_MS. A
// recipient whose run stopped part-way is ended first and never sent again.
// `only`: just this send (right after its approval or its event).
export async function deliverSends(env: KernelEnv, o: { only?: string; perRun?: number } = {}): Promise<{ handled: number }> {
  const db = await database(env);
  const start = Date.now();
  const perRun = o.perRun ?? PER_RUN;
  if (!o.only) {
    const stale = await db
      .prepare("UPDATE send_recipients SET status = 'unknown', reason = ?, lease = NULL, at = ? WHERE status = 'sending' AND lease <= ? RETURNING send_id")
      .bind(STALE_REASON, new Date(start).toISOString(), new Date(start - STALE_MS).toISOString())
      .all<{ send_id: string }>();
    for (const id of new Set(stale.results.map((r) => r.send_id))) await finish(env, id);
  }
  const now = new Date(start).toISOString();
  const rows = o.only
    ? (await db.prepare("SELECT * FROM sends WHERE id = ? AND state = 'sending' AND (waiting_until IS NULL OR waiting_until <= ?)").bind(o.only, now).all<SendRow>()).results
    : (await db.prepare("SELECT * FROM sends WHERE state = 'sending' AND (waiting_until IS NULL OR waiting_until <= ?) ORDER BY approved_at, id").bind(now).all<SendRow>()).results;
  let handled = 0;
  for (const s of rows) {
    if (!(await stillGranted(env, s.plugin))) {
      await endSend(env, s.id, "stopped", `Plugin ${s.plugin} no longer holds gate.send or is no longer installed, so nothing more is sent.`);
      continue;
    }
    if (s.waiting_until) await db.prepare("UPDATE sends SET waiting_until = NULL WHERE id = ?").bind(s.id).run();
    for (;;) {
      if (handled >= perRun || Date.now() - start >= RUN_MS) return { handled };
      const r = await db
        .prepare(
          `UPDATE send_recipients SET status = 'sending', lease = ?
           WHERE send_id = ? AND status = 'queued' AND contact_id = (SELECT contact_id FROM send_recipients WHERE send_id = ? AND status = 'queued' ORDER BY contact_id LIMIT 1)
             AND EXISTS (SELECT 1 FROM sends WHERE id = ? AND state = 'sending')
           RETURNING send_id, contact_id, address`,
        )
        .bind(new Date().toISOString(), s.id, s.id, s.id)
        .first<RecipientRow>();
      if (!r) {
        await finish(env, s.id);
        break;
      }
      const next = await sendOne(env, s, r);
      handled++;
      if (next === "day-full") return { handled };
      if (next === "stop") {
        await endSend(env, s.id, "stopped", "The send stopped: the business in Settings changed, or no email channel is connected.");
        break;
      }
    }
  }
  return { handled };
}

export async function sendStatus(env: KernelEnv, plugin: string, approvalId: string): Promise<SendStatus | null> {
  const db = await database(env);
  const s = await db.prepare("SELECT id, state FROM sends WHERE approval_id = ? AND plugin = ? AND rule_id IS NULL").bind(approvalId, plugin).first<{ id: string; state: SendStatus["state"] }>();
  if (!s) return null;
  const n = await recipientCounts(env, s.id);
  return { approvalId, state: s.state, recipients: n.total, sent: n.sent, skipped: n.skipped, failed: n.failed + n.unknown };
}

export async function recipientCounts(env: KernelEnv, sendId: string): Promise<Record<string, number> & { total: number }> {
  const db = await database(env);
  const out: Record<string, number> & { total: number } = { queued: 0, sending: 0, sent: 0, skipped: 0, failed: 0, unknown: 0, cancelled: 0, total: 0 };
  for (const r of (await db.prepare("SELECT status, COUNT(*) AS n FROM send_recipients WHERE send_id = ? GROUP BY status").bind(sendId).all<{ status: string; n: number }>()).results) {
    out[r.status] = r.n;
    out.total += r.n;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Standing rules
// ---------------------------------------------------------------------------

export const RULE_EVENT = "form.sent";
export type RuleTicket = EmailContent & { kind: "rule"; on: string; business: Business };

export async function askRule(env: KernelEnv, plugin: string, input: unknown, runBy: string | null): Promise<ApprovalTicket> {
  if (typeof input !== "object" || input === null) bad("the rule must be an object");
  const { on, send } = input as { on?: unknown; send?: unknown };
  // Only form.sent: the one event a person outside causes. A rule on an
  // event the plugin or the kernel raises could set itself off again and
  // again (a cron's events, the timeline entry a send writes).
  if (on !== RULE_EVENT) bad(`on must be ${RULE_EVENT}: a standing rule answers a visitor's form post, and no other event`);
  const m = await plugins(env, plugin).manifest();
  if (!m?.events?.subscribes?.includes(on as string)) bad(`plugin ${plugin} does not subscribe to ${on}, so the rule could never run; list it in events.subscribes`);
  const content = checkContent(send, "send: ");
  const problem = await emailProblem(env);
  if (problem) bad(`${problem} Nothing was queued.`);
  const request: RuleTicket = { kind: "rule", on: on as string, ...content, business: (await businessNow(env))! };
  const ticket = await queueSend(env, { plugin, scope: SEND_SCOPE, title: `Standing rule: on ${on}, email "${content.subject}" to the contact`, request, runBy });
  const db = await database(env);
  await db
    .prepare("INSERT INTO send_rules (id, plugin, on_event, purpose, subject, html, text, business, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)")
    .bind(ticket.approvalId, plugin, on, content.purpose, content.subject, content.html, content.text, JSON.stringify(request.business), new Date().toISOString())
    .run();
  return ticket;
}

async function setRuleState(env: KernelEnv, id: string, state: RuleStatus["state"]): Promise<void> {
  const db = await database(env);
  await db.prepare("UPDATE send_rules SET state = ? WHERE id = ? AND state = 'pending'").bind(state, id).run();
}

async function activateRule(env: KernelEnv, a: Approval): Promise<unknown> {
  const req = a.request as RuleTicket;
  const db = await database(env);
  const at = new Date().toISOString();
  const [, r] = await db.batch([
    db.prepare("UPDATE send_rules SET state = 'replaced' WHERE plugin = ? AND on_event = ? AND state = 'active'").bind(a.plugin, req.on),
    db.prepare("UPDATE send_rules SET state = 'active', approved_at = ? WHERE id = ? AND state = 'pending'").bind(at, a.approvalId),
  ]);
  if ((r.meta.changes ?? 0) === 0) return failed("This rule is no longer waiting for sign-off.");
  await publishAssets(env, req.html);
  return { ok: true, rule: a.approvalId, on: req.on };
}

// An uninstalled plugin's rules end with it, and so do its sends that have
// not gone out yet.
export async function endRulesOf(env: KernelEnv, plugin: string): Promise<void> {
  const db = await database(env);
  await db.prepare("UPDATE send_rules SET state = 'withdrawn' WHERE plugin = ? AND state IN ('pending', 'active')").bind(plugin).run();
  for (const r of (await db.prepare("SELECT id FROM sends WHERE plugin = ? AND state IN ('pending', 'sending')").bind(plugin).all<{ id: string }>()).results) await endSend(env, r.id, "withdrawn", `Plugin ${plugin} was uninstalled. Nothing more is sent.`);
}

// An Owner or a Marketer switches one active rule off (api.ts, MCP
// stop_rule). True when it was active.
export async function stopRule(env: KernelEnv, id: string): Promise<boolean> {
  const db = await database(env);
  const r = await db.prepare("UPDATE send_rules SET state = 'stopped' WHERE id = ? AND state = 'active'").bind(id).run();
  return (r.meta.changes ?? 0) > 0;
}

export async function activeRules(env: KernelEnv): Promise<{ id: string; plugin: string; on: string; subject: string; purpose: string; approvedAt: string | null }[]> {
  const db = await database(env);
  return (await db.prepare("SELECT id, plugin, on_event, subject, purpose, approved_at FROM send_rules WHERE state = 'active' ORDER BY approved_at").all<{ id: string; plugin: string; on_event: string; subject: string; purpose: string; approved_at: string | null }>()).results.map((r) => ({ id: r.id, plugin: r.plugin, on: r.on_event, subject: r.subject, purpose: r.purpose, approvedAt: r.approved_at }));
}

export async function ruleStatus(env: KernelEnv, plugin: string, id: string): Promise<RuleStatus | null> {
  const db = await database(env);
  const r = await db.prepare("SELECT on_event, state FROM send_rules WHERE id = ? AND plugin = ?").bind(id, plugin).first<{ on_event: string; state: RuleStatus["state"] }>();
  if (!r) return null;
  const n = await db.prepare("SELECT COUNT(*) AS n FROM send_recipients x JOIN sends s ON s.id = x.send_id WHERE s.rule_id = ? AND x.status = 'sent'").bind(id).first<{ n: number }>();
  return { approvalId: id, on: r.on_event, state: r.state, sent: n?.n ?? 0 };
}

// Called once the event was delivered to `plugin` (workflows.ts
// EventWorkflow): each of its active rules on this event sends its email to
// the contact the event names, once per rule and event.
export async function fireRules(env: KernelEnv, plugin: string, event: { eventId: string; type: string; payload: unknown }): Promise<number> {
  const contactId = (event.payload as { contactId?: unknown } | null)?.contactId;
  if (typeof contactId !== "string") return 0;
  const db = await database(env);
  const rules = (await db.prepare("SELECT * FROM send_rules WHERE plugin = ? AND on_event = ? AND state = 'active'").bind(plugin, event.type).all<{ id: string; purpose: string; subject: string; html: string; text: string; business: string }>()).results;
  if (rules.length === 0 || !(await stillGranted(env, plugin))) return 0;
  const contact = await crm.getContact(env, contactId);
  if (!contact?.email) return 0;
  let n = 0;
  for (const rule of rules) {
    const id = crypto.randomUUID();
    const at = new Date().toISOString();
    const [ins] = await db.batch([
      db
        .prepare("INSERT OR IGNORE INTO sends (id, approval_id, plugin, rule_id, event_id, purpose, subject, html, text, business, state, created_at, approved_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'sending', ?, ?)")
        .bind(id, rule.id, plugin, rule.id, event.eventId, rule.purpose, rule.subject, rule.html, rule.text, rule.business, at, at),
      db.prepare("INSERT INTO send_recipients (send_id, contact_id, address, status) SELECT ?, ?, ?, 'queued' WHERE EXISTS (SELECT 1 FROM sends WHERE id = ?)").bind(id, contact.id, contact.email, id),
    ]);
    if ((ins.meta.changes ?? 0) === 0) continue;
    try {
      await deliverSends(env, { only: id });
    } catch (err) {
      await pluginLog(env, plugin, "approval.failed", `The standing rule ${rule.id} did not send on event ${event.eventId}: ${errorMessage(err)}`, { rule: rule.id, eventId: event.eventId });
    }
    n++;
  }
  return n;
}
