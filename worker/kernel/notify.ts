// Notify (pillar 3): in-app notifications to workspace users, and the
// outbound channel interface that an approved contact message goes through.
//
// No real SMS or email provider is connected in this version. A contact
// message is recorded as sent only when an OutboundChannel says it sent it.
// Outside tests there is no channel, so an approved message ends with
// `{ ok: false, error: "no sms channel is configured ..." }` and nothing is
// recorded as sent. The test channel exists only in the test harness.
import type { ContactMessage } from "../../contract/v0/types.ts";
import * as crm from "./crm.ts";
import type { KernelEnv } from "./env.ts";
import { fakeCore, fakeCoreOn } from "./fake-core.ts";
import { listUsers, ROLES, type Role } from "./identity.ts";
import { database } from "./schema.ts";

export class NotifyInputError extends Error {}

export type Notification = { id: string; source: string; title: string; body: string; link: string | null; createdAt: string; readAt: string | null };

// Sends one in-app notification to every active user holding one of `roles`
// (default: owners). Returns how many users it reached.
// Only the contract's TeamMessage fields: a plugin cannot set a link.
export async function notifyTeam(env: KernelEnv, source: string, message: { title?: unknown; body?: unknown; roles?: unknown }): Promise<number> {
  if (typeof message !== "object" || message === null) throw new NotifyInputError("message must be an object");
  for (const k of Object.keys(message)) if (!["title", "body", "roles"].includes(k)) throw new NotifyInputError(`unknown field ${k}`);
  const { title, body } = message;
  if (typeof title !== "string" || title === "" || title.length > 120) throw new NotifyInputError("title must be 1 to 120 characters");
  if (typeof body !== "string" || body.length > 2000) throw new NotifyInputError("body must be at most 2000 characters");
  let roles: Role[] = ["owner"];
  if (message.roles !== undefined) {
    if (!Array.isArray(message.roles) || message.roles.length === 0 || !message.roles.every((r) => ROLES.includes(r as Role))) throw new NotifyInputError("roles must be a non-empty list of owner, marketer, staff");
    roles = message.roles as Role[];
  }
  const users = (await listUsers(env, { roles })).filter((u) => u.active);
  return notifyUsers(env, source, users.map((u) => u.id), { title, body, link: null });
}

export async function notifyUsers(env: KernelEnv, source: string, userIds: string[], n: { title: string; body: string; link: string | null }): Promise<number> {
  if (userIds.length === 0) return 0;
  const db = await database(env);
  const now = new Date().toISOString();
  await db.batch(
    userIds.map((u) =>
      db.prepare("INSERT INTO notifications (id, user_id, source, title, body, link, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(crypto.randomUUID(), u, source, n.title, n.body, n.link, now),
    ),
  );
  return userIds.length;
}

export async function listNotifications(env: KernelEnv, userId: string, unreadOnly: boolean): Promise<Notification[]> {
  const db = await database(env);
  const rows = (
    await db
      .prepare(`SELECT * FROM notifications WHERE user_id = ? ${unreadOnly ? "AND read_at IS NULL" : ""} ORDER BY created_at DESC, id LIMIT 200`)
      .bind(userId)
      .all<{ id: string; source: string; title: string; body: string; link: string | null; created_at: string; read_at: string | null }>()
  ).results;
  return rows.map((r) => ({ id: r.id, source: r.source, title: r.title, body: r.body, link: r.link, createdAt: r.created_at, readAt: r.read_at }));
}

// Only the user's own notification.
export async function markRead(env: KernelEnv, userId: string, id: string): Promise<boolean> {
  const db = await database(env);
  const r = await db.prepare("UPDATE notifications SET read_at = COALESCE(read_at, ?) WHERE id = ? AND user_id = ?").bind(new Date().toISOString(), id, userId).run();
  return r.meta.changes > 0;
}

// ---------------------------------------------------------------------------
// Contact messages
// ---------------------------------------------------------------------------

export type Recipient = { contactId: string; name: string | null; email: string | null; phone: string | null };

// What a notify.contact ticket stores: the exact message and where it will
// go, resolved when the ticket is created. The approver sees both, and the
// performer sends to exactly this address or not at all.
export type StoredContactMessage = { message: ContactMessage; recipient: Recipient };

export async function prepareContactMessage(env: KernelEnv, message: ContactMessage): Promise<StoredContactMessage> {
  if (typeof message !== "object" || message === null) throw new NotifyInputError("message must be an object");
  for (const k of Object.keys(message)) if (!["contactId", "channel", "subject", "body"].includes(k)) throw new NotifyInputError(`unknown field ${k}`);
  if (typeof message.contactId !== "string" || typeof message.body !== "string" || !["email", "sms"].includes(message.channel)) {
    throw new NotifyInputError("a contact message needs contactId, channel (email or sms) and body");
  }
  if (message.body === "" || message.body.length > 10_000) throw new NotifyInputError("body must be 1 to 10000 characters");
  if (message.subject !== undefined && (typeof message.subject !== "string" || message.subject.length > 200)) throw new NotifyInputError("subject must be at most 200 characters");
  if (message.channel === "sms" && message.subject !== undefined) throw new NotifyInputError("an sms has no subject");
  const contact = await crm.getContact(env, message.contactId);
  if (!contact) throw new NotifyInputError(`contact ${message.contactId} does not exist`);
  if (message.channel === "email" && !contact.email) throw new NotifyInputError("this contact has no email address");
  if (message.channel === "sms" && !contact.phone) throw new NotifyInputError("this contact has no phone number");
  const exact: ContactMessage = { contactId: message.contactId, channel: message.channel, body: message.body, ...(message.subject !== undefined ? { subject: message.subject } : {}) };
  return { message: exact, recipient: { contactId: contact.id, name: contact.name?.text ?? null, email: contact.email, phone: contact.phone } };
}

// The interface a real SMS or email provider will implement.
export interface OutboundChannel {
  readonly name: string;
  send(to: string, message: ContactMessage, ref: { approvalId: string; plugin: string }): Promise<{ ok: true; providerRef: string } | { ok: false; error: string }>;
}

// Test-only channel: records the message in FakeCore and says it was sent.
// Available only when the harness turns FakeCore on.
const testChannel = (env: KernelEnv, channel: "email" | "sms"): OutboundChannel => ({
  name: `test-${channel}`,
  async send(to, message, ref) {
    const seq = await fakeCore(env).record(ref.plugin, "OUTBOUND", "send", [{ to, channel, approvalId: ref.approvalId, message }]);
    return { ok: true, providerRef: `test-${seq}` };
  },
});

export function outboundChannel(env: KernelEnv, channel: "email" | "sms"): OutboundChannel | null {
  if (fakeCoreOn(env)) return testChannel(env, channel);
  return null;
}

// Performs an approved notify.contact ticket.
export async function deliverContactMessage(env: KernelEnv, plugin: string, approvalId: string, stored: StoredContactMessage) {
  const { message, recipient } = stored;
  const contact = await crm.getContact(env, recipient.contactId);
  if (!contact) throw new Error("the contact no longer exists; nothing was sent");
  const to = message.channel === "email" ? recipient.email : recipient.phone;
  const now = message.channel === "email" ? contact.email : contact.phone;
  if (!to || to !== now) throw new Error(`the contact's ${message.channel === "email" ? "email address" : "phone number"} changed after this was approved; nothing was sent`);
  const ch = outboundChannel(env, message.channel);
  if (!ch) return { ok: false, error: `no ${message.channel} channel is configured; nothing was sent` };
  const sent = await ch.send(to, message, { approvalId, plugin });
  if (!sent.ok) return { ok: false, error: sent.error };
  await crm.appendHistory(env, "core", recipient.contactId, {
    kind: "message.sent",
    summary: `Sent via ${ch.name} to ${to}, approved in ${approvalId}`,
    data: { channel: ch.name, plugin, approvalId, providerRef: sent.providerRef },
  });
  return { ok: true, channel: ch.name, providerRef: sent.providerRef };
}
