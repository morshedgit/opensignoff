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
import { fakeCore, fakeCoreOn } from "./fake-core.ts";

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
export type StoredContactMessage = { message: ContactMessage; recipient: Recipient; purpose?: MessagePurpose; consent?: ConsentShown };

export function messagePurpose(manifest: Pick<Manifest, "transactionalMessages"> | null, messageClass: string | undefined): MessagePurpose | null {
  if (messageClass === undefined) return { kind: "marketing" };
  const c: MessageClass | undefined = (manifest?.transactionalMessages ?? []).find((x) => x.name === messageClass);
  return c ? { kind: "transactional", class: c.name, title: c.title, description: c.description } : null;
}

// `manifest` is the plugin's installed manifest: only a class it declares,
// which the Owner approved at install, makes a message transactional.
export async function prepareContactMessage(env: KernelEnv, message: ContactMessage, manifest: Pick<Manifest, "transactionalMessages"> | null): Promise<StoredContactMessage> {
  if (typeof message !== "object" || message === null) throw new NotifyInputError("message must be an object");
  for (const k of Object.keys(message)) if (!["contactId", "channel", "subject", "body", "messageClass"].includes(k)) throw new NotifyInputError(`unknown field ${k}`);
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

// The interface a real SMS or email provider will implement. `approvalId` is
// null only for a double opt-in confirmation, which the kernel sends without
// a ticket (its wording was approved with the form; consent.ts).
export interface OutboundChannel {
  readonly name: string;
  send(to: string, message: ContactMessage, ref: { approvalId: string | null; plugin: string }): Promise<{ ok: true; providerRef: string } | { ok: false; error: string }>;
}

// Test-only channel: records the message in FakeCore and says it was sent.
// Available only when the harness turns FakeCore on.
const testChannel = (env: KernelEnv, channel: "email" | "sms"): OutboundChannel => ({
  name: `test-${channel}`,
  async send(to, message, ref) {
    if (await fakeCore(env).channelFails()) return { ok: false, error: "the test channel refused the message" };
    const seq = await fakeCore(env).record(ref.plugin, "OUTBOUND", "send", [{ to, channel, approvalId: ref.approvalId, message }]);
    return { ok: true, providerRef: `test-${seq}` };
  },
});

export function outboundChannel(env: KernelEnv, channel: "email" | "sms"): OutboundChannel | null {
  if (fakeCoreOn(env)) return testChannel(env, channel);
  return null;
}

export const noChannelReason = (channel: "email" | "sms") => `No ${channel === "sms" ? "text message (SMS)" : "email"} channel is connected yet, so nothing was sent.`;

// Performs an approved notify.contact ticket. `manifest` is the plugin's
// manifest now: a transactional class it no longer declares makes the
// message marketing again, so it needs consent.
export async function deliverContactMessage(env: KernelEnv, plugin: string, approvalId: string, stored: StoredContactMessage, manifest: Pick<Manifest, "transactionalMessages"> | null) {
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
  if (purpose.kind === "marketing") {
    const c = await consentFor(env, contact.id, message.channel);
    if (!c.valid) return { ok: false, error: `no consent for marketing ${message.channel} (${c.status}); nothing was sent`, reason: `${noConsentText(c, message.channel)} Nothing was sent.` };
  }
  const ch = outboundChannel(env, message.channel);
  // `reason` is the kernel's own words, shown as the failure reason in the
  // inbox, over MCP and in the failure notice (issue #52). A provider's
  // error (below) is upstream text and never becomes the reason.
  if (!ch) return { ok: false, error: `no ${message.channel} channel is configured; nothing was sent`, reason: noChannelReason(message.channel) };
  const sent = await ch.send(to, message, { approvalId, plugin });
  if (!sent.ok) return { ok: false, error: sent.error };
  await crm.appendHistory(env, "core", recipient.contactId, {
    kind: "message.sent",
    summary: `Sent via ${ch.name} to ${to}, approved in ${approvalId}`,
    data: { channel: ch.name, plugin, approvalId, providerRef: sent.providerRef },
  });
  return { ok: true, channel: ch.name, providerRef: sent.providerRef };
}
