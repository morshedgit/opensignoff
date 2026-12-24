// Sender identities per channel (issue #258, docs/kernel.md section 23). An
// identity is a channel and an address the business sends as. Only email
// exists now; an SMS number, a WhatsApp business number or a push app would
// be another channel here, with its own default.
//
// - The email default is the Owner's setting (Settings, Business, "Email
//   sender"; email-channel.ts). It is for everyone.
// - Any other identity is added through an Owner approval (a kernel.sender
//   ticket), because it is who the business appears to be. It may be limited
//   to named users. A row is never edited.
// - Verified, for email, means the domain is one the channel can send from.
//   Cloudflare Email Service's binding has no call that lists those domains
//   (it only refuses a send from one it cannot use), so the domain is stored
//   as the Owner declared it, and the cards say so.
// - A kind that registers send approval may name its sender field
//   (approval.sender). The ask reads it and freezes the identity (or the
//   default when the field is empty); every send under the item uses that
//   identity, and delivery stops when it no longer holds.
import { ADDRESS, getEmailSender } from "./email-channel.ts";
import type { KernelEnv } from "./env.ts";
import { getUser, listUsers, type User } from "./identity.ts";
import type { ApprovalTicket } from "../../contract/v0/types.ts";
import { approvalQueue, CORE_REQUESTER } from "./approvals.ts";
import { database } from "./schema.ts";
import { hiddenChars } from "../../src/shell/visible.ts";

export const SENDER_SCOPE = "kernel.sender";
export const DEFAULT_ID = "default";
export type Channel = "email";
export const CHANNELS: readonly Channel[] = ["email"];

export type SenderIdentity = {
  id: string;
  channel: Channel;
  address: string;
  name: string | null;
  replyTo: string | null;
  // User ids that may use it; null: everyone.
  users: string[] | null;
  default: boolean;
  // "declared": the Owner declared the domain; the channel could not be asked.
  checked: "declared";
};

// The identity an approval froze: what every send under it uses.
export type FrozenSender = { id: string; channel: Channel; address: string; name: string | null; replyTo: string | null; default: boolean; checked: "declared" };

export class SenderInputError extends Error {}
const bad = (m: string): never => {
  throw new SenderInputError(m);
};

export const DECLARED_TEXT = "Declared by the Owner: opensignoff cannot ask Cloudflare Email Service which domains it may send from. If it may not send from this domain, each email is refused with that reason and nothing is sent.";

export const domainOf = (address: string) => address.slice(address.lastIndexOf("@") + 1).toLowerCase();
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

type Row = { id: string; channel: Channel; address: string; name: string | null; reply_to: string | null; users: string | null };
const fromRow = (r: Row): SenderIdentity => ({ id: r.id, channel: r.channel, address: r.address, name: r.name, replyTo: r.reply_to, users: r.users ? (JSON.parse(r.users) as string[]) : null, default: false, checked: "declared" });

// The channel's default: for email, the Owner's sender setting.
export async function defaultSender(env: KernelEnv, channel: Channel = "email"): Promise<SenderIdentity | null> {
  if (channel !== "email") return null;
  const s = await getEmailSender(env);
  return s ? { id: DEFAULT_ID, channel, address: s.fromAddress, name: s.fromName, replyTo: s.replyTo, users: null, default: true, checked: "declared" } : null;
}

// Every identity of a channel, the default first.
export async function listSenders(env: KernelEnv, channel: Channel = "email"): Promise<SenderIdentity[]> {
  const db = await database(env);
  const rows = (await db.prepare("SELECT * FROM sender_identities WHERE channel = ? ORDER BY created_at, id").bind(channel).all<Row>()).results.map(fromRow);
  const d = await defaultSender(env, channel);
  return d ? [d, ...rows] : rows;
}

// Whether a user (or a plugin, null) may send as this identity.
export const usableBy = (s: Pick<SenderIdentity, "users">, userId: string | null) => s.users === null || (userId !== null && s.users.includes(userId));

// The identities this user may use.
export async function sendersFor(env: KernelEnv, userId: string, channel: Channel = "email"): Promise<SenderIdentity[]> {
  return (await listSenders(env, channel)).filter((s) => usableBy(s, userId));
}

const freeze = (s: SenderIdentity): FrozenSender => ({ id: s.id, channel: s.channel, address: s.address, name: s.name, replyTo: s.replyTo, default: s.default, checked: s.checked });

// Who an item answers to: the user who created it and the user who last
// changed it (null: a plugin). Any Owner or Marketer may change any item, and
// a plugin its own kinds' items, so an identity limited to named users needs
// both to be named and still active; a plugin's save holds the item to
// identities open to everyone.
export type ItemPeople = { createdBy: string | null; updatedBy: string | null };

// Why these people may not use this identity, or null when they may.
async function notUsable(env: KernelEnv, s: Pick<SenderIdentity, "users">, people: ItemPeople): Promise<string | null> {
  if (s.users === null) return null;
  const pairs: [string, string | null][] = [["created", people.createdBy], ["last changed", people.updatedBy]];
  for (const [did, id] of pairs) {
    if (id === null) return `this item was ${did} by a plugin, not by one of them`;
    if (!s.users.includes(id)) return `the person who ${did} this item is not one of them`;
    const u = await getUser(env, id);
    if (!u || u.disabled) return `the person who ${did} this item is no longer an active user`;
  }
  return null;
}

// At ask time: the identity the item's sender field names, or the channel's
// default when the kind names no field or the field is empty. The item's
// creator and last editor must both be allowed to use it (notUsable). Null
// with no default set; the caller decides whether the channel needs one.
// Throws SenderInputError with the kernel's reason.
export async function senderForAsk(env: KernelEnv, field: string | undefined, value: unknown, people: ItemPeople, channel: Channel = "email"): Promise<FrozenSender | null> {
  if (field === undefined || value === undefined || value === null || value === "") {
    const d = await defaultSender(env, channel);
    return d ? freeze(d) : null;
  }
  if (typeof value !== "string") bad(`the sender field ${field} must hold one sender address`);
  const v = (value as string).trim();
  const found = (await listSenders(env, channel)).find((s) => same(s.address, v));
  if (!found) bad(`${v} is not a sender identity for ${channel}. An Owner adds one in Settings, Business (it needs an Owner's approval). Nothing was queued.`);
  const why = await notUsable(env, found!, people);
  if (why) bad(`the sender ${found!.address} is limited to named users, and ${why}. Nothing was queued.`);
  return freeze(found!);
}

// When an email goes: the frozen identity still exists as it was frozen
// (the default still the Owner's setting with the same address, name and
// reply-to), and the item's creator and last editor may still use it.
// Kernel text, or null.
export async function senderProblem(env: KernelEnv, frozen: FrozenSender | null, people: ItemPeople, asked = false): Promise<string | null> {
  // asked: the ticket waits for its yes, so the words say "asked with".
  const was = asked ? "asked with" : "approved with";
  const now = frozen ? (await listSenders(env, frozen.channel)).find((s) => s.id === frozen.id) : await defaultSender(env);
  if (!frozen) return now ? (asked ? "A sender address was set in Settings after this was asked, and the card showed none, so what you are asked to approve is no longer what would go out. Ask again." : "A sender address was set in Settings after this was approved, and the card showed none, so what was approved is no longer what would go out. Nothing was sent. Ask again.") : null;
  if (!now || !same(now.address, frozen.address) || now.name !== frozen.name || now.replyTo !== frozen.replyTo) {
    return asked
      ? `The sender ${frozen.address} this was ${was} is no longer a sender identity as it was asked (it changed or was removed), so nothing would be sent from it. Ask again.`
      : `The sender ${frozen.address} this was ${was} is no longer a sender identity as it was approved (it changed or was removed), so nothing more is sent from it. Nothing was sent. Ask again.`;
  }
  const why = await notUsable(env, now, people);
  if (why) return `The sender ${frozen.address} is limited to named users, and ${why}. ${asked ? "Ask again." : "Nothing was sent."}`;
  return null;
}

// ---------------------------------------------------------------------------
// Adding an identity: an Owner approval
// ---------------------------------------------------------------------------

export type SenderRequest = { channel: Channel; address: string; name: string | null; replyTo: string | null; users: string[] | null };

// The request as given (POST /api/senders), checked. Throws SenderInputError.
export async function checkSenderRequest(env: KernelEnv, input: unknown): Promise<SenderRequest> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) bad("give { channel?, address, name?, replyTo?, users? }");
  const o = input as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!["channel", "address", "name", "replyTo", "users"].includes(k)) bad(`unknown field ${k}`);
  const channel = (o.channel ?? "email") as Channel;
  if (!CHANNELS.includes(channel)) bad(`channel must be one of ${CHANNELS.join(", ")}`);
  const addr = (v: unknown, f: string) => (typeof v === "string" && ADDRESS.test(v.trim()) ? v.trim() : bad(`${f} must be a plain email address, such as sara@example.com`));
  const address = addr(o.address, "address");
  const replyTo = o.replyTo === undefined || o.replyTo === null || o.replyTo === "" ? null : addr(o.replyTo, "replyTo");
  let name: string | null = null;
  if (o.name !== undefined && o.name !== null && o.name !== "") {
    if (typeof o.name !== "string" || o.name.trim() === "" || o.name.length > 100) bad("name must be 1 to 100 characters");
    if (hiddenChars(o.name as string, { newlines: false }).length || /[\r\n]/.test(o.name as string)) bad("name is one line of text with no hidden or control characters");
    name = (o.name as string).trim();
  }
  let users: string[] | null = null;
  if (o.users !== undefined && o.users !== null) {
    if (!Array.isArray(o.users) || o.users.length < 1 || o.users.length > 50 || o.users.some((u) => typeof u !== "string")) bad("users must be a list of 1 to 50 user ids, or left out for everyone");
    users = [...new Set(o.users as string[])];
    for (const id of users) {
      const u = await getUser(env, id);
      if (!u || u.disabled) bad(`no active workspace user has the id ${id}`);
    }
  }
  if ((await listSenders(env, channel)).some((s) => same(s.address, address))) bad(`${address} is already a sender identity`);
  return { channel, address, name, replyTo, users };
}

// What the add card shows: the identity, the users it is limited to by
// their email, the domain and how it was checked.
export async function senderPayload(env: KernelEnv, req: SenderRequest): Promise<Record<string, unknown>> {
  const all = req.users ? await listUsers(env) : [];
  const users = req.users ? req.users.map((id) => ({ id, email: all.find((u: User) => u.id === id)?.email ?? null })) : null;
  return { kind: "sender_add", channel: req.channel, address: req.address, name: req.name, replyTo: req.replyTo, users, domain: domainOf(req.address), checked: "declared", checkedText: DECLARED_TEXT };
}

// The performer: the identity is added, unless one with the address exists.
export async function performSenderAdd(env: KernelEnv, a: { approvalId: string; request: unknown; requestedBy?: { userId: string } }): Promise<unknown> {
  const req = a.request as SenderRequest;
  if ((await listSenders(env, req.channel)).some((s) => same(s.address, req.address))) {
    const reason = `${req.address} is already a sender identity, so nothing was added.`;
    return { ok: false, error: reason, reason };
  }
  const db = await database(env);
  const id = crypto.randomUUID();
  await db
    .prepare("INSERT INTO sender_identities (id, channel, address, name, reply_to, users, checked, created_at, requested_by, approval_id) VALUES (?, ?, ?, ?, ?, ?, 'declared', ?, ?, ?)")
    .bind(id, req.channel, req.address, req.name, req.replyTo, req.users ? JSON.stringify(req.users) : null, new Date().toISOString(), a.requestedBy?.userId ?? null, a.approvalId)
    .run();
  return { ok: true, id, address: req.address };
}

// POST /api/senders: an Owner or a Marketer asks; an Owner approves.
export async function requestSender(env: KernelEnv, input: unknown, userId: string): Promise<ApprovalTicket> {
  const req = await checkSenderRequest(env, input);
  const queue = approvalQueue(env);
  if ((await queue.list({ plugin: CORE_REQUESTER, state: "pending", limit: 500 })).some((a) => a.scope === SENDER_SCOPE && same((a.request as SenderRequest).address, req.address))) {
    bad(`adding ${req.address} is already waiting for an Owner's sign-off`);
  }
  return queue.create({ plugin: CORE_REQUESTER, scope: SENDER_SCOPE, title: `Add the ${req.channel} sender ${req.address}${req.users ? " for named users" : ""}`, request: req, requestedBy: userId });
}
