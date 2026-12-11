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
import type { ContactMessage } from "../../contract/v0/types.ts";
import type { Manifest, MessageClass } from "../../contract/v0/validate.ts";
import { consentFor, noConsentText, type ConsentBasis } from "./consent.ts";
import * as crm from "./crm.ts";
import type { KernelEnv } from "./env.ts";
import { noChannelReason, outboundChannel, type OutboundChannel } from "./outbound.ts";
import { takeSendSlot } from "./send-limits.ts";
import { activeSuppression, suppressedText } from "./suppression.ts";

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
// `automation` (contract 0.4, issue #167): the message named an automation
// whose approval did not cover it; `reason` is the kernel's text saying why
// it needs its own sign-off. `message` never carries the automation name.
export type StoredContactMessage = { message: ContactMessage; recipient: Recipient; purpose?: MessagePurpose; consent?: ConsentShown; automation?: { name: string; reason: string } };

export function messagePurpose(manifest: Pick<Manifest, "transactionalMessages"> | null, messageClass: string | undefined): MessagePurpose | null {
  if (messageClass === undefined) return { kind: "marketing" };
  const c: MessageClass | undefined = (manifest?.transactionalMessages ?? []).find((x) => x.name === messageClass);
  return c ? { kind: "transactional", class: c.name, title: c.title, description: c.description } : null;
}

// `manifest` is the plugin's installed manifest: only a class it declares,
// which the Owner approved at install, makes a message transactional.
export async function prepareContactMessage(env: KernelEnv, message: ContactMessage, manifest: Pick<Manifest, "transactionalMessages"> | null): Promise<StoredContactMessage> {
  if (typeof message !== "object" || message === null) throw new NotifyInputError("message must be an object");
  for (const k of Object.keys(message)) if (!["contactId", "channel", "subject", "body", "messageClass", "automation"].includes(k)) throw new NotifyInputError(`unknown field ${k}`);
  // Contract 0.4 (issue #167): the stub decides what the name means
  // (automations.ts); it is never part of the stored message.
  if (message.automation !== undefined && (typeof message.automation !== "string" || !/^[a-z][a-zA-Z0-9]{0,47}$/.test(message.automation))) throw new NotifyInputError("automation must be the name of one of the plugin's automations");
  if (typeof message.contactId !== "string" || typeof message.body !== "string" || !["email", "sms"].includes(message.channel)) {
    throw new NotifyInputError("a contact message needs contactId, channel (email or sms) and body");
  }
  if (message.body === "" || message.body.length > 10_000) throw new NotifyInputError("body must be 1 to 10000 characters");
  if (message.subject !== undefined && (typeof message.subject !== "string" || message.subject.length > 200)) throw new NotifyInputError("subject must be at most 200 characters");
  if (message.channel === "sms" && message.subject !== undefined) throw new NotifyInputError("an sms has no subject");
  if (message.messageClass !== undefined && typeof message.messageClass !== "string") throw new NotifyInputError("messageClass must be a string");
  const purpose = messagePurpose(manifest, message.messageClass);
  if (!purpose) throw new NotifyInputError(`messageClass ${message.messageClass} is not one of this plugin's transactionalMessages; leave it out for a marketing message`);
  const contact = await crm.getContact(env, message.contactId);
  if (!contact) throw new NotifyInputError(`contact ${message.contactId} does not exist`);
  if (message.channel === "email" && !contact.email) throw new NotifyInputError("this contact has no email address");
  if (message.channel === "sms" && !contact.phone) throw new NotifyInputError("this contact has no phone number");
  // Issue #162: the suppression list, before consent (a hard bounce stops a
  // transactional message too).
  const suppressed = await activeSuppression(env, message.channel, (message.channel === "email" ? contact.email : contact.phone)!, purpose.kind);
  if (suppressed) throw new NotifyInputError(`${suppressedText(suppressed, message.channel)} Nothing was queued.`);
  let consent: ConsentShown = null;
  if (purpose.kind === "marketing") {
    const c = await consentFor(env, contact.id, message.channel);
    if (!c.valid) throw new NotifyInputError(`${noConsentText(c, message.channel)} Nothing was queued.`);
    consent = c;
  }
  const exact: ContactMessage = {
    contactId: message.contactId,
    channel: message.channel,
    body: message.body,
    ...(message.subject !== undefined ? { subject: message.subject } : {}),
    ...(message.messageClass !== undefined ? { messageClass: message.messageClass } : {}),
  };
  return { message: exact, recipient: { contactId: contact.id, name: contact.name?.text ?? null, email: contact.email, phone: contact.phone }, purpose, consent };
}

export { noChannelReason, outboundChannel, type OutboundChannel } from "./outbound.ts";

// Performs an approved notify.contact ticket. `manifest` is the plugin's
// manifest now: a transactional class it no longer declares makes the
// message marketing again, so it needs consent.
// `opts.automation` (issue #167): sent under that automation's approval
// (`approvalId` is the sign-off that turned it on), said so on the timeline.
export async function deliverContactMessage(env: KernelEnv, plugin: string, approvalId: string, stored: StoredContactMessage, manifest: Pick<Manifest, "transactionalMessages"> | null, opts: { automation?: string } = {}) {
  const { message, recipient } = stored;
  const contact = await crm.getContact(env, recipient.contactId);
  if (!contact) throw new Error("the contact no longer exists; nothing was sent");
  const to = message.channel === "email" ? recipient.email : recipient.phone;
  const now = message.channel === "email" ? contact.email : contact.phone;
  if (!to || to !== now) throw new Error(`the contact's ${message.channel === "email" ? "email address" : "phone number"} changed after this was approved; nothing was sent`);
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
  const ch = outboundChannel(env, message.channel);
  // `reason` is the kernel's own words, shown as the failure reason in the
  // inbox, over MCP and in the failure notice (issue #52). A provider's
  // error (below) is upstream text and never becomes the reason.
  if (!ch) return { ok: false, error: `no ${message.channel} channel is configured; nothing was sent`, reason: noChannelReason(message.channel) };
  // The suppression list was checked above, before takeSendSlot, so a
  // suppressed address takes no place for the day (issue #162).
  // The daily sending limit (issue #164): a place for today, or SendDeferred
  // (approvals.ts keeps the send waiting for the next UTC day). A send the
  // channel refuses gives its place back.
  const slot = await takeSendSlot(env, ch);
  let sent: Awaited<ReturnType<OutboundChannel["send"]>>;
  try {
    sent = await ch.send(to, message, { approvalId, plugin, purpose: purpose.kind });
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
    summary: opts.automation ? `Sent via ${ch.name} to ${to} by automation ${opts.automation} of plugin ${plugin}, approved in ${approvalId}` : `Sent via ${ch.name} to ${to}, approved in ${approvalId}`,
    data: { channel: ch.name, plugin, approvalId, providerRef: sent.providerRef, ...(opts.automation ? { automation: opts.automation } : {}) },
  });
  return { ok: true, channel: ch.name, providerRef: sent.providerRef };
}
