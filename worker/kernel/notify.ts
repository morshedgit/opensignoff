// Notify (pillar 3): in-app notifications to workspace users, and the
// outbound channel interface that an approved contact message goes through.
//
// No real SMS or email provider is connected in this version. A contact
// message is recorded as sent only when an OutboundChannel says it sent it.
// Outside tests there is no channel, so an approved message ends with
// `{ ok: false, error: "no sms channel is configured ...", reason }` and nothing is
// recorded as sent. The test channel exists only in the test harness.
//
// Purpose and consent (contract 0.3, issues #157 and #161): a contact
// message is marketing unless it names one of the plugin's
// transactionalMessages, which the Owner approved at install. A marketing
// message needs the contact's consent for its channel (consent.ts): checked
// when the ticket is created (no ticket without it) and again when the
// approved message is performed.
import type { ContactMessage, TemplateMessage } from "../../contract/v0/types.ts";
import type { Manifest, MessageClass } from "../../contract/v0/validate.ts";
import { consentFor, noConsentText, type ConsentBasis } from "./consent.ts";
import * as crm from "./crm.ts";
import { emailFooter, fallbackSubject, FOOTER_LINK_STANDIN } from "./email-channel.ts";
import type { KernelEnv } from "./env.ts";
import { NOT_INTERNATIONAL, resolveChannel, type OutboundChannel } from "./outbound.ts";
import { takeSendSlot } from "./send-limits.ts";
import { marketingSmsProblem, smsOptOutLine } from "./providers.ts";
import { defaultCountryCode } from "./phone.ts";
import { activeSuppression, normalizeAddress, suppressedText } from "./suppression.ts";
import { database } from "./schema.ts";
import { readTemplateMessage, renderTemplate, TemplateError, templateRefusal, type TemplateVar } from "../../src/shell/template.ts";
import { templateFields } from "./contact-fields.ts";

export { NotifyInputError, notifyTeam, notifyUsers, listNotifications, markRead, type Notification } from "./team.ts";
import { NotifyInputError } from "./team.ts";

// ---------------------------------------------------------------------------
// Contact messages
// ---------------------------------------------------------------------------

export type Recipient = { contactId: string; name: string | null; email: string | null; phone: string | null };

// What the message is for. Transactional only through a declared class; the
// title and description are the manifest's (plugin text), as installed.
export type MessagePurpose = { kind: "marketing" } | { kind: "transactional"; class: string; title: string; description: string };

// The consent a marketing message relies on, as the card shows it. Null for a
// transactional message.
export type ConsentShown = Extract<ConsentBasis, { valid: true }> | null;

// What a notify.contact ticket stores: the exact message and where it will
// go, resolved when the ticket is created, with its purpose and the consent
// it relies on. The approver sees all of it, and the performer sends to
// exactly this address or not at all.
//
// `template` (contract 0.4, issue #159): when the plugin sent a template,
// the template and every placeholder's value as rendered. `message` is the
// rendered text, rendered once here; the card shows both, and the performer
// sends `message` only, never rendering again.
export type StoredTemplate = { subject?: string; body: string; vars: TemplateVar[] };
//
// `footer` (issue #190): for an email, the business name and address as they
// were when the ticket was made, the footer text the email channel will add
// (the unsubscribe link stands in as FOOTER_LINK_STANDIN, since it is made
// for the person when the email is sent) and the subject used when the
// message has none. The send is refused if Settings, Business changed since,
// so what was approved is what goes out.
// For a marketing text message (issue #199): the business as it was and the
// opt-out line (`<business name>: Reply STOP to opt out.`) that the send
// adds on a line of its own; `fallbackSubject` is null. The send is refused
// if the business name changed since.
export type StoredFooter = { business: { name: string; address: string } | null; text: string; fallbackSubject: string | null };
//
// `automation` (contract 0.4, issue #167): the message named an automation
// whose approval did not cover it; `reason` is the kernel's text saying why
// it needs its own sign-off. `message` never carries the automation name.
export type StoredContactMessage = { message: ContactMessage; recipient: Recipient; purpose?: MessagePurpose; consent?: ConsentShown; template?: StoredTemplate; footer?: StoredFooter; automation?: { name: string; reason: string } };

// The exact footer an email will carry, from the business as it is now.
export function footerFor(business: { name: string; address: string } | null, marketing: boolean, subject: string | undefined): StoredFooter {
  return {
    business,
    text: business ? emailFooter(business, marketing, FOOTER_LINK_STANDIN) : "",
    fallbackSubject: business && subject === undefined ? fallbackSubject(business) : null,
  };
}

// Issue #199: the opt-out line of a marketing text message, stored on the
// ticket like an email's footer.
export function smsFooterFor(business: { name: string; address: string }): StoredFooter {
  return { business, text: smsOptOutLine(business.name), fallbackSubject: null };
}
export const NO_SMS_BUSINESS = "The business name is not set yet, and every marketing text message ends with it in its opt-out line. An Owner sets it in Settings, Business.";
const queued = (reason: string) => reason.replace(/ Nothing was sent\.$/, " Nothing was queued.");
const BODY_MAX = 10_000;
export const SMS_BODY_MAX = BODY_MAX;

export async function businessForTemplate(env: KernelEnv): Promise<{ name: string; address: string } | null> {
  const db = await database(env);
  return db.prepare("SELECT name, address FROM business_identity WHERE id = 1").first<{ name: string; address: string }>();
}

// The size and shape rules of a plain message's text.
function checkText(body: unknown, subject: unknown, channel: string): void {
  if (typeof body !== "string" || body === "" || body.length > BODY_MAX) throw new NotifyInputError(`body must be 1 to ${BODY_MAX} characters`);
  if (subject !== undefined && (typeof subject !== "string" || subject.length > 200)) throw new NotifyInputError("subject must be at most 200 characters");
  if (channel === "sms" && subject !== undefined) throw new NotifyInputError("an sms has no subject");
}

// The template and values of a message (contract 0.4), checked for shape,
// or null for a plain message.
function templateOf(raw: Record<string, unknown>): ReturnType<typeof readTemplateMessage> {
  try {
    return readTemplateMessage(raw);
  } catch (err) {
    if (err instanceof TemplateError) throw new NotifyInputError(templateRefusal(err));
    throw err;
  }
}

// Renders a template message for its contact (contract 0.4, issue #159), or
// returns the plain message's text. The preview renders through the same
// renderTemplate against its own contact (preview.ts).
async function messageText(env: KernelEnv, raw: Record<string, unknown>, tpl: ReturnType<typeof templateOf>, contactName: string | null, fields?: () => Promise<Record<string, string | null> | undefined>): Promise<{ text: { subject?: string; body: string }; template?: StoredTemplate }> {
  if (!tpl) return { text: { body: raw.body as string, ...(raw.subject !== undefined ? { subject: raw.subject as string } : {}) } };
  try {
    const f = fields ? await fields() : undefined;
    const r = renderTemplate(tpl.template, { contact: { name: contactName }, business: await businessForTemplate(env), values: tpl.values, ...(f ? { fields: f } : {}) });
    return { text: { body: r.body, ...(r.subject !== undefined ? { subject: r.subject } : {}) }, template: { ...tpl.template, vars: r.vars } };
  } catch (err) {
    if (err instanceof TemplateError) throw new NotifyInputError(templateRefusal(err));
    throw err;
  }
}

export function messagePurpose(manifest: Pick<Manifest, "transactionalMessages"> | null, messageClass: string | undefined): MessagePurpose | null {
  if (messageClass === undefined) return { kind: "marketing" };
  const c: MessageClass | undefined = (manifest?.transactionalMessages ?? []).find((x) => x.name === messageClass);
  return c ? { kind: "transactional", class: c.name, title: c.title, description: c.description } : null;
}

// `manifest` is the plugin's installed manifest: only a class it declares,
// which the Owner approved at install, makes a message transactional.
export async function prepareContactMessage(env: KernelEnv, input: ContactMessage | TemplateMessage, manifest: (Pick<Manifest, "transactionalMessages"> & Partial<Pick<Manifest, "name" | "contactFields">>) | null): Promise<StoredContactMessage> {
  if (typeof input !== "object" || input === null) throw new NotifyInputError("message must be an object");
  const raw = input as unknown as Record<string, unknown>;
  for (const k of Object.keys(raw)) if (!["contactId", "channel", "subject", "body", "messageClass", "template", "values", "automation"].includes(k)) throw new NotifyInputError(`unknown field ${k}`);
  // Contract 0.4 (issue #167): the stub decides what the name means
  // (automations.ts); it is never part of the stored message.
  if (raw.automation !== undefined && (typeof raw.automation !== "string" || !/^[a-z][a-zA-Z0-9]{0,47}$/.test(raw.automation))) throw new NotifyInputError("automation must be the name of one of the plugin's automations");
  const channel = raw.channel as "email" | "sms";
  if (typeof raw.contactId !== "string" || !["email", "sms"].includes(channel)) throw new NotifyInputError("a contact message needs contactId, channel (email or sms) and body (or a template)");
  const tpl = templateOf(raw);
  if (!tpl) {
    if (typeof raw.body !== "string") throw new NotifyInputError("a contact message needs contactId, channel (email or sms) and body (or a template)");
    checkText(raw.body, raw.subject, channel);
  }
  if (raw.messageClass !== undefined && typeof raw.messageClass !== "string") throw new NotifyInputError("messageClass must be a string");
  const messageClass = raw.messageClass as string | undefined;
  const purpose = messagePurpose(manifest, messageClass);
  if (!purpose) throw new NotifyInputError(`messageClass ${messageClass} is not one of this plugin's transactionalMessages; leave it out for a marketing message`);
  const contact = await crm.getContact(env, raw.contactId);
  if (!contact) throw new NotifyInputError(`contact ${raw.contactId} does not exist`);
  if (channel === "email" && !contact.email) throw new NotifyInputError("this contact has no email address");
  if (channel === "sms" && !contact.phone) throw new NotifyInputError("this contact has no phone number");
  if (channel === "sms" && normalizeAddress("sms", contact.phone, await defaultCountryCode(env)) === null) throw new NotifyInputError(`${NOT_INTERNATIONAL.replace(" Nothing was sent.", "")} Nothing was queued.`);
  // Issue #162: the suppression list, before consent (a hard bounce stops a
  // transactional message too).
  const suppressed = await activeSuppression(env, channel, (channel === "email" ? contact.email : contact.phone)!, purpose.kind);
  if (suppressed) throw new NotifyInputError(`${suppressedText(suppressed, channel)} Nothing was queued.`);
  // Issue #199: a marketing text message ends with an opt-out line that
  // promises "Reply STOP", so it is queued only while the provider that
  // carries text messages reports STOP replies (and is checked again at
  // send), and only with a business name to put in the line.
  let smsBusiness: { name: string; address: string } | null = null;
  if (channel === "sms" && purpose.kind === "marketing") {
    const problem = await marketingSmsProblem(env);
    if (problem) throw new NotifyInputError(queued(problem));
    smsBusiness = await businessForTemplate(env);
    if (!smsBusiness?.name) throw new NotifyInputError(`${NO_SMS_BUSINESS} Nothing was queued.`);
  }
  let consent: ConsentShown = null;
  if (purpose.kind === "marketing") {
    const c = await consentFor(env, contact.id, channel);
    if (!c.valid) throw new NotifyInputError(`${noConsentText(c, channel)} Nothing was queued.`);
    consent = c;
  }
  // Issue #159: a template is rendered here, once, for this contact. The
  // rendered text is the message the card shows and the channel sends.
  // Contract 0.4 (issue #168): {{ contact.fields.<key> }} reads the
  // plugin's own contact fields, fixed now like every other value.
  const fields = manifest?.name && manifest.contactFields?.length ? () => templateFields(env, manifest as Manifest, contact.id) : undefined;
  const { text, template } = await messageText(env, raw, tpl, contact.name?.text ?? null, fields);
  const exact: ContactMessage = {
    contactId: raw.contactId,
    channel,
    body: text.body,
    ...(text.subject !== undefined ? { subject: text.subject } : {}),
    ...(messageClass !== undefined ? { messageClass } : {}),
  };
  const footer = channel === "email" ? footerFor(await businessForTemplate(env), purpose.kind === "marketing", text.subject) : smsBusiness ? smsFooterFor(smsBusiness) : undefined;
  // The opt-out line counts toward the size of the message (issue #199).
  if (footer && channel === "sms" && text.body.length + 1 + footer.text.length > BODY_MAX) {
    throw new NotifyInputError(`body must be at most ${BODY_MAX - 1 - footer.text.length} characters for a marketing text message, so the opt-out line (${footer.text.length} characters, on a line of its own) fits in ${BODY_MAX}`);
  }
  return { message: exact, recipient: { contactId: contact.id, name: contact.name?.text ?? null, email: contact.email, phone: contact.phone }, purpose, consent, ...(template ? { template } : {}), ...(footer ? { footer } : {}) };
}

export { noChannelReason, outboundChannel, resolveChannel, type OutboundChannel } from "./outbound.ts";

export const BUSINESS_CHANGED_SMS_REASON = "The business name in Settings, Business changed after this text message was approved, and every marketing text message ends with it in its opt-out line, so what was approved is no longer what would go out. Nothing was sent. Ask for the message again, so the new line can be approved.";
export const NO_SMS_LINE_REASON = "This marketing text message was approved without the opt-out line that every marketing text message ends with, so what was approved is not what would go out. Nothing was sent. Ask for the message again, so the line can be approved.";
export const BUSINESS_CHANGED_REASON = "The business name or address in Settings, Business changed after this email was approved, and every email carries them at the bottom, so what was approved is no longer what would go out. Nothing was sent. Ask for the message again, so the new footer can be approved.";

// Performs an approved notify.contact ticket. `manifest` is the plugin's
// manifest now: a transactional class it no longer declares makes the
// message marketing again, so it needs consent.
// `opts.automation` (issue #167): sent under that automation's approval
// (`approvalId` is the sign-off that turned it on), said so on the timeline.
// `opts.campaign` (issue #160): one recipient of that campaign, approved as
// a whole in `approvalId`.
export async function deliverContactMessage(env: KernelEnv, plugin: string, approvalId: string, stored: StoredContactMessage, manifest: Pick<Manifest, "transactionalMessages"> | null, opts: { automation?: string; campaign?: string } = {}) {
  const { message, recipient } = stored;
  const contact = await crm.getContact(env, recipient.contactId);
  if (!contact) throw new Error("the contact no longer exists; nothing was sent");
  const to = message.channel === "email" ? recipient.email : recipient.phone;
  const now = message.channel === "email" ? contact.email : contact.phone;
  if (!to || to !== now) throw new Error(`the contact's ${message.channel === "email" ? "email address" : "phone number"} changed after this was approved; nothing was sent`);
  // Issue #190: the footer the approver saw carries the business name and
  // address as they were then; if Settings changed since, the email would
  // not be what was approved. Issue #199: the same for the business name in
  // a marketing text message's opt-out line.
  if (stored.footer) {
    const now = await businessForTemplate(env);
    const was = stored.footer.business;
    if (message.channel === "email" && (was?.name !== now?.name || was?.address !== now?.address)) {
      return { ok: false, error: "the business name or address changed after this was approved; nothing was sent", reason: BUSINESS_CHANGED_REASON };
    }
    // A transactional text message carries no line, so the name does not
    // matter to it (a stored line counts only for marketing).
    if (message.channel === "sms" && (messagePurpose(manifest, message.messageClass)?.kind ?? "marketing") === "marketing" && was?.name !== now?.name) {
      return { ok: false, error: "the business name changed after this was approved; nothing was sent", reason: BUSINESS_CHANGED_SMS_REASON };
    }
  }
  // Consent again, now: it may have been withdrawn or expired while the
  // ticket waited. A ticket stored before contract 0.3 has no purpose and
  // counts as marketing.
  const purpose = messagePurpose(manifest, message.messageClass) ?? { kind: "marketing" as const };
  // Issue #162: the suppression list first, as when the ticket was made,
  // and before anything that counts a send (a daily send slot, a deferred
  // send), so every path to the channel is checked. The channel checks it
  // again on send (outbound.ts).
  const suppressed = await activeSuppression(env, message.channel, to, purpose.kind);
  if (suppressed) return { ok: false, error: `the address is on the suppression list (${suppressed}); nothing was sent`, reason: `${suppressedText(suppressed, message.channel)} Nothing was sent.` };
  if (purpose.kind === "marketing") {
    const c = await consentFor(env, contact.id, message.channel);
    if (!c.valid) return { ok: false, error: `no consent for marketing ${message.channel} (${c.status}); nothing was sent`, reason: `${noConsentText(c, message.channel)} Nothing was sent.` };
  }
  // Issue #199: a marketing text message goes out with the opt-out line the
  // card showed, on a line of its own, and only through a provider that
  // reports STOP replies. A ticket without the line (made before #199, or
  // transactional when it was made) is not sent as marketing.
  let outgoing = message;
  if (message.channel === "sms" && purpose.kind === "marketing") {
    if (!stored.footer?.text) return { ok: false, error: "no opt-out line was approved with this marketing text message; nothing was sent", reason: NO_SMS_LINE_REASON };
    const problem = await marketingSmsProblem(env);
    if (problem) return { ok: false, error: "the text message provider does not report STOP replies; nothing was sent", reason: problem };
    outgoing = { ...message, body: `${message.body}\n${stored.footer.text}` };
  }
  // The Owner's provider for the channel, or the kernel's default (issue
  // #155). `reason` is the kernel's own words, shown as the failure reason
  // in the inbox, over MCP and in the failure notice (issue #52). A
  // provider's own answer never becomes the reason.
  const resolved = await resolveChannel(env, message.channel);
  if (!resolved.ok) return { ok: false, error: resolved.error, reason: resolved.reason };
  const ch = resolved.channel;
  // The suppression list was checked above, before takeSendSlot, so a
  // suppressed address takes no place for the day (issue #162).
  // The daily sending limit (issue #164): a place for today, or SendDeferred
  // (approvals.ts keeps the send waiting for the next UTC day). A send the
  // channel refuses gives its place back.
  const slot = await takeSendSlot(env, ch);
  let sent: Awaited<ReturnType<OutboundChannel["send"]>>;
  try {
    sent = await ch.send(to, outgoing, { approvalId, plugin, purpose: purpose.kind });
  } catch (err) {
    await slot.release();
    throw err;
  }
  if (!sent.ok) {
    await slot.release();
    return { ok: false, error: sent.error, ...(sent.reason ? { reason: sent.reason } : {}) };
  }
  await crm.appendHistory(env, "core", recipient.contactId, {
    kind: "message.sent",
    summary: opts.automation
      ? `Sent via ${ch.name} to ${to} by automation ${opts.automation} of plugin ${plugin}, approved in ${approvalId}`
      : opts.campaign
        ? `Sent via ${ch.name} to ${to} in campaign ${opts.campaign}, approved in ${approvalId}`
        : `Sent via ${ch.name} to ${to}, approved in ${approvalId}`,
    data: { channel: ch.name, plugin, approvalId, providerRef: sent.providerRef, ...(opts.automation ? { automation: opts.automation } : {}), ...(opts.campaign ? { campaign: opts.campaign } : {}) },
  });
  return { ok: true, channel: ch.name, providerRef: sent.providerRef };
}
