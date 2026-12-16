// Consent per purpose and channel (issue #157, contract 0.3; owner decisions
// 2026-12-11, design review Q4 and Q5).
//
// One row in `contact_consents` per thing that happened: express consent
// given, or a withdrawal, for one contact, purpose and channel (email, the
// only channel). Both are kernel-only writes: a workspace user recording
// what the person told them (in the app or through an MCP client), or a
// public form's consent box; and the person's stop (unsubscribe link, a
// complaint, a user recording it).
//
// The rule (consentFor): only an express consent given after the latest
// withdrawal counts, and only an Owner may record one for a contact who
// withdrew; a Marketer cannot, and a public form's box never does
// (forms.ts).
//
// Consent stays with the address (issue #323): each record keeps the email
// address the contact had when it was made, and an express consent counts
// only while the contact still has that address. A contact whose address
// changes, by any path (a plugin's CRM.upsertContact, by id or by phone, the
// app, MCP, a merge, an import), starts as "not yet agreed" at the new one.
// A withdrawal counts for the contact whatever its address: a person who
// asked to stop stays stopped until an express consent given after it, at
// any address, lifts it (decide).
//
// This is not legal advice.
import { appendHistory } from "./crm.ts";
import { emitCoreEvent } from "./events.ts";
import type { KernelEnv } from "./env.ts";
import { listedAt } from "./do-not-contact.ts";
import { database } from "./schema.ts";
import { activeSuppression, normalizeAddress, suppressedText } from "./suppression.ts";

export type Channel = "email";
export type Purpose = "marketing";

export class ConsentInputError extends Error {}
const bad = (m: string): never => {
  throw new ConsentInputError(m);
};

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

export type ConsentRow = {
  id: string;
  contact_id: string;
  purpose: string;
  channel: string;
  basis: "express" | "withdrawn";
  reason: string | null;
  source: string;
  recorded_by: string | null;
  // The contact's email address when the record was made (issue #323).
  address: string | null;
  // The recorder's name (users.name), joined in by consentFor.
  recorder_name?: string | null;
  given_at: string;
  created_at: string;
};

const channelOf = (v: unknown): Channel => (v === "email" ? v : bad("channel must be email"));

async function contactExists(db: D1Database, contactId: unknown): Promise<string> {
  if (typeof contactId !== "string" || contactId === "") bad("contactId must be a string");
  if (!(await db.prepare("SELECT 1 FROM contacts WHERE id = ?").bind(contactId).first())) bad(`contact ${contactId as string} does not exist`);
  return contactId as string;
}

// "Agreed" is recorded for an address: the contact's email address, one the
// kernel can send to. The answer is why there is no such address, in words,
// or null when there is one. A workspace user's "agreed" is refused with it
// in the app (recordByUser) and through an MCP client (recordThroughMcp),
// and the contact's page is told it (api.ts, GET /contacts/:id/consent), so
// the three agree. A stop needs no address, and nothing else.
const noAddress = () => "This contact has no email address, so consent to marketing email has nothing to be recorded for.";
export function noAddressFor(channel: Channel, address: string | null): string | null {
  if (!address) return noAddress();
  return normalizeAddress(channel, address) === null ? "This contact's email address is not a valid address, so there is no address to record consent to marketing email for." : null;
}

// Express consent a workspace user records (the person asked them in person
// or on the phone), or withdrawal. Kernel-only: the API here; the unsubscribe
// link and provider events use withdrawFor below (#162). Any role may record a withdrawal; express consent
// needs an Owner or a Marketer, and after a withdrawal an Owner (PR #175).
// Express consent also needs an address the kernel can send to (noAddressFor
// above, issue #218), for every role: consent with nothing to send to could
// never count.
export class ConsentRefused extends Error {}
export async function recordByUser(env: KernelEnv, contactId: unknown, input: unknown, user: { id: string; role: string }): Promise<{ consentId: string }> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) bad("input must be an object");
  const i = input as Record<string, unknown>;
  for (const k of Object.keys(i)) if (!["channel", "basis"].includes(k)) bad(`unknown field ${k}`);
  const channel = channelOf(i.channel);
  if (i.basis !== "express" && i.basis !== "withdrawn") bad("basis must be express or withdrawn");
  const db = await database(env);
  const id = await contactExists(db, contactId);
  if (i.basis === "withdrawn") return { consentId: await insertWithdrawal(db, env, id, channel, "byUser", user.id) };
  if (user.role !== "owner" && user.role !== "marketer") throw new ConsentRefused("Only an Owner or a Marketer can record that a contact asked for marketing messages.");
  const now = await consentFor(env, id, channel);
  // Only the Owner's removal of the address (issue #189) lifts the
  // do-not-contact list (issue #163), so recording consent that could never
  // count is refused, for every role.
  if (!now.valid && now.status === "do_not_contact") throw new ConsentRefused(noConsentText(now, channel));
  if (user.role !== "owner" && !now.valid && now.status === "withdrawn") {
    throw new ConsentRefused(`This contact withdrew consent to marketing ${channelWords(channel)}. Only an Owner can record that they asked for these messages again.`);
  }
  // After the role's refusals, so a Marketer is told about a stop first,
  // as on the contact's page.
  const address = await addressOf(db, id);
  const why = noAddressFor(channel, address);
  if (why !== null) throw new ConsentRefused(why);
  const consentId = await insertExpress(db, env, id, channel, address!, user.id, "app");
  if (consentId === null) throw new Error("the consent record was not written");
  return { consentId };
}

// How a workspace user's statement reached the kernel, kept as the record's
// reason: typed by them in the app (the API route above), or said by them to
// an MCP client that records it under their name (recordThroughMcp below,
// issue #214). The contact view shows which (src/shell/contact-view.ts).
export const BY_USER = "recorded by a workspace user";
export const BY_USER_MCP = "recorded by a workspace user through an MCP client";

// Writes a workspace user's express consent for `address`, the contact's
// email address the user was shown (issue #323: should it change meanwhile,
// the record does not count for the new one), and its timeline entry. Through
// an MCP client the row is written only while the contact has no withdrawal
// on the channel, in one statement. That statement is what refuses "agreed"
// for a contact who asked to stop (recordThroughMcp): with a stop already
// written when it runs, also one written after recordThroughMcp read the
// contact's records, nothing is written and the answer is null.
async function insertExpress(db: D1Database, env: KernelEnv, contactId: string, channel: Channel, address: string, userId: string, via: "app" | "mcp"): Promise<string | null> {
  const consentId = crypto.randomUUID();
  const now = new Date().toISOString();
  const insert = "INSERT INTO contact_consents (id, contact_id, purpose, channel, basis, reason, source, recorded_by, given_at, created_at, address)";
  const row = "?, ?, 'marketing', ?, 'express', ?, 'core', ?, ?, ?, ?";
  const values = [consentId, contactId, channel, via === "mcp" ? BY_USER_MCP : BY_USER, userId, now, now, address];
  const written =
    via === "mcp"
      ? await db
          .prepare(`${insert} SELECT ${row} WHERE NOT EXISTS (SELECT 1 FROM contact_consents WHERE contact_id = ? AND purpose = 'marketing' AND channel = ? AND basis = 'withdrawn')`)
          .bind(...values, contactId, channel)
          .run()
      : await db.prepare(`${insert} VALUES (${row})`).bind(...values).run();
  if (written.meta.changes !== 1) return null;
  await appendHistory(env, "core", contactId, {
    kind: "consent.express",
    summary:
      via === "mcp"
        ? `A workspace user recorded through an MCP client that the contact agreed to marketing ${channelWords(channel)}`
        : `A workspace user recorded that the contact asked for marketing ${channelWords(channel)}`,
    data: { consentId, channel, recordedBy: userId, ...(via === "mcp" ? { via } : {}) },
  });
  return consentId;
}

// How a withdrawal reached the kernel. Each reason and summary is the
// kernel's own wording: a provider's text never becomes one (issue #162).
const WITHDRAWAL = {
  byUser: { reason: BY_USER, summary: (ch: string) => `A workspace user recorded that the contact withdrew consent to marketing ${ch}` },
  byUserMcp: { reason: BY_USER_MCP, summary: (ch: string) => `A workspace user recorded through an MCP client that the contact asked to stop getting marketing ${ch}` },
  link: { reason: "unsubscribe link", summary: (ch: string) => `The contact unsubscribed from marketing ${ch} with the unsubscribe link` },
  complaint: { reason: "spam complaint", summary: (ch: string) => `The email provider reported that the contact marked an email as spam, so consent to marketing ${ch} is withdrawn` },
} as const;
export type WithdrawalHow = keyof typeof WITHDRAWAL;

async function insertWithdrawal(db: D1Database, env: KernelEnv, contactId: string, channel: Channel, how: WithdrawalHow, recordedBy: string | null): Promise<string> {
  const w = WITHDRAWAL[how];
  const consentId = crypto.randomUUID();
  const now = new Date().toISOString();
  await db
    .prepare("INSERT INTO contact_consents (id, contact_id, purpose, channel, basis, reason, source, recorded_by, given_at, created_at, address) VALUES (?, ?, 'marketing', ?, 'withdrawn', ?, 'core', ?, ?, ?, (SELECT email FROM contacts WHERE id = ?))")
    .bind(consentId, contactId, channel, w.reason, recordedBy, now, now, contactId)
    .run();
  await appendHistory(env, "core", contactId, {
    kind: "consent.withdrawn",
    summary: w.summary(channelWords(channel)),
    data: { consentId, channel, how: w.reason, ...(recordedBy ? { recordedBy } : {}), ...(how === "byUserMcp" ? { via: "mcp" } : {}) },
  });
  await emitCoreEvent(env, "crm.contact.unsubscribed", { contactId, channel, how: w.reason }, null, null);
  return consentId;
}

// What a workspace user told an MCP client about a contact (issue #214, the
// save_contact tool): "agreed" is express consent to marketing on the
// channel, "asked_to_stop" a withdrawal. The record carries the user as the
// recorder and the mark that it came through an MCP client (BY_USER_MCP).
// Narrower than recordByUser, on purpose:
// - "agreed" does not lift a withdrawal on the contact it is recorded for,
//   nor a suppression or do-not-contact entry for that contact's address,
//   whatever the user's role: a person's "stop" must outrank anything an AI
//   client was told or tricked into. A person records that in the app. The
//   withdrawal is kept with the contact, not with the address (issue #220).
// - Each statement is recorded once: a client that repeats itself adds no
//   record (`already`, with the express consent's id when there is one).
// As in the app, "agreed" needs an email address (noAddressFor above): the
// one those lists are checked against, and one the kernel can send to.
// "asked_to_stop" is open to every role, as in the app: whoever hears "stop"
// must be able to record it. Plugins still cannot write either.
export type McpStatement = "agreed" | "asked_to_stop";
export const MCP_AGREED_ROLES = "Only an Owner or a Marketer can record that a contact agreed to marketing messages.";
const MCP_NO_LIFT = "An MCP client cannot undo that, even with an Owner's token: a person must record it in the opensignoff app.";

// The contact's email address now, which an express consent must have been
// recorded for to count (decide).
const addressOf = async (db: D1Database, contactId: string) => (await db.prepare("SELECT email FROM contacts WHERE id = ?").bind(contactId).first<{ email: string | null }>())?.email ?? null;

// What the contact's own records for the channel say, whatever the lists
// say: a withdrawal no express consent has lifted stands (decide).
async function ownRecords(db: D1Database, contactId: string, channel: Channel): Promise<ConsentBasis> {
  const rows = (await db.prepare("SELECT * FROM contact_consents WHERE contact_id = ? AND purpose = 'marketing' AND channel = ?").bind(contactId, channel).all<ConsentRow>()).results;
  return decide(rows, Date.now(), await addressOf(db, contactId));
}

// True while the contact has asked to stop marketing on the channel and no
// express consent has lifted that. The stop is kept with the contact, not
// with the address, so save_contact never changes such a contact's stored
// address on that channel (contact-save.ts and crm.ts saveContact, issue
// #214).
export async function stoppedOn(env: Pick<KernelEnv, "DB">, contactId: string, channel: Channel): Promise<boolean> {
  const now = await ownRecords(await database(env), contactId, channel);
  return !now.valid && now.status === "withdrawn";
}

// The stop that stands for the channel, with how it was made and who
// recorded it (a workspace user; null for the unsubscribe link, a spam
// complaint). For the contact's page in the app (issue
// #218): consentFor's answer stays as the cards and the sends read it. Null
// when the contact's own records do not say "withdrawn" now. `how` is one
// of the kernel's own reasons (WITHDRAWAL above).
export type StandingStop = { at: string; how: string; recordedBy: RecordedBy };
export async function standingStop(env: Pick<KernelEnv, "DB">, contactId: string, channel: Channel): Promise<StandingStop | null> {
  const db = await database(env);
  const rows = (
    await db
      .prepare("SELECT cc.*, u.name AS recorder_name FROM contact_consents cc LEFT JOIN users u ON u.id = cc.recorded_by WHERE cc.contact_id = ? AND cc.purpose = 'marketing' AND cc.channel = ?")
      .bind(contactId, channel)
      .all<ConsentRow>()
  ).results;
  const now = decide(rows, Date.now(), await addressOf(db, contactId));
  if (now.valid || now.status !== "withdrawn") return null;
  const last = rows.filter((r) => r.basis === "withdrawn").sort((a, b) => (a.given_at < b.given_at ? 1 : -1))[0];
  return { at: last.given_at, how: last.reason ?? "", recordedBy: recorder(last) };
}

export async function recordThroughMcp(env: KernelEnv, contactId: string, channel: Channel, statement: McpStatement, user: { id: string; role: string }): Promise<{ consentId: string | null; already: boolean }> {
  const db = await database(env);
  const contact = await db.prepare("SELECT email FROM contacts WHERE id = ?").bind(contactId).first<{ email: string | null }>();
  if (!contact) return bad(`contact ${contactId} does not exist`);
  const now = await ownRecords(db, contactId, channel);
  const stopped = !now.valid && now.status === "withdrawn";
  const ch = channelWords(channel);
  if (statement === "asked_to_stop") {
    if (stopped) return { consentId: null, already: true };
    return { consentId: await insertWithdrawal(db, env, contactId, channel, "byUserMcp", user.id), already: false };
  }
  if (user.role !== "owner" && user.role !== "marketer") throw new ConsentRefused(MCP_AGREED_ROLES);
  const address = contact.email;
  // The lists below are checked for an address, so a contact without one is
  // refused first (the first half of noAddressFor).
  if (!address) throw new ConsentRefused(noAddress());
  if ((await listedAt(env, channel, address)) !== null) {
    throw new ConsentRefused(`This contact's email address is on the do-not-contact list: it belonged to a contact deleted on request. ${MCP_NO_LIFT}`);
  }
  const suppressed = await activeSuppression(env, channel, address, "marketing");
  if (suppressed) throw new ConsentRefused(`This contact's email address is on the suppression list. ${suppressedText(suppressed, channel)} ${MCP_NO_LIFT}`);
  // A contact who asked to stop is told that instead, by the write below.
  if (!stopped) {
    const why = noAddressFor(channel, address);
    if (why !== null) throw new ConsentRefused(why);
  }
  if (now.valid && now.basis === "express") return { consentId: now.consentId, already: true };
  // A contact who asked to stop is refused by the write itself, in the one
  // statement that also sees a stop written since the records were read
  // above (insertExpress): with a withdrawal on record and no express
  // consent counting after it (the answer above), nothing is written.
  const consentId = await insertExpress(db, env, contactId, channel, address, user.id, "mcp");
  if (consentId === null) throw new ConsentRefused(`This contact asked to stop getting marketing ${ch}. ${MCP_NO_LIFT}`);
  return { consentId, already: false };
}

// A withdrawal no workspace user made: the unsubscribe link or a spam
// complaint (issue #162). Kernel-only, like every
// withdrawal. Idempotent: when the contact's consent for the channel is
// already withdrawn (and no express consent counts after it), nothing is
// written, so a link pressed twice or an event delivered twice adds one
// record. Null when nothing was written or the contact does not exist.
export async function withdrawFor(env: KernelEnv, contactId: string, channel: Channel, how: Exclude<WithdrawalHow, "byUser" | "byUserMcp">): Promise<string | null> {
  const db = await database(env);
  if (!(await db.prepare("SELECT 1 FROM contacts WHERE id = ?").bind(contactId).first())) return null;
  const now = await consentFor(env, contactId, channel);
  if (!now.valid && now.status === "withdrawn") return null;
  return insertWithdrawal(db, env, contactId, channel, how, null);
}

// ---------------------------------------------------------------------------
// The rule
// ---------------------------------------------------------------------------

// What a sign-off card shows and what a send relies on.
// `recordedBy`: the workspace user who recorded it (express consent they
// recorded), else null. A Marketer may not approve a marketing send that
// relies on consent they recorded themselves (approvals.ts mayDecide).
export type RecordedBy = { userId: string; name: string | null } | null;
export type ConsentBasis =
  | { valid: true; basis: "express"; consentId: string; givenAt: string; source: string; how: string; recordedBy: RecordedBy }
  | { valid: false; status: "none" | "withdrawn" | "do_not_contact"; at: string | null };

const recorder = (r: ConsentRow): RecordedBy => (r.recorded_by ? { userId: r.recorded_by, name: r.recorder_name ?? null } : null);

// `address`: the contact's email address now (issue #323). Any express
// consent given after the latest withdrawal lifts it, whatever address it
// was recorded for; only one recorded for the current address makes consent
// valid. So a contact who withdrew, then agreed at A, and now has B, is "not
// yet agreed"; one who withdrew and never agreed again stays withdrawn
// whatever its address.
export function decide(rows: readonly ConsentRow[], now: number, address: string | null): ConsentBasis {
  const withdrawals = rows.filter((r) => r.basis === "withdrawn").map((r) => r.given_at).sort();
  const lastWithdrawal = withdrawals.at(-1) ?? null;
  const after = rows.filter((r) => r.basis === "express" && (lastWithdrawal === null || r.given_at > lastWithdrawal));
  const express = after.filter((r) => address !== null && r.address === address).sort((a, b) => (a.given_at < b.given_at ? 1 : -1))[0];
  if (express) return { valid: true, basis: "express", consentId: express.id, givenAt: express.given_at, source: express.source, how: express.reason ?? "", recordedBy: recorder(express) };
  if (lastWithdrawal !== null && after.length === 0) return { valid: false, status: "withdrawn", at: lastWithdrawal };
  return { valid: false, status: "none", at: null };
}

// A contact whose address for the channel is on the do-not-contact list
// (do-not-contact.ts, issue #163) has no valid consent there, whatever the
// rows say: an address deleted on request cannot be made marketable again by
// an import, a plugin or a form.
export async function consentFor(env: Pick<KernelEnv, "DB" | "VAULT_KEY">, contactId: string, channel: Channel, purpose: Purpose = "marketing", now = Date.now()): Promise<ConsentBasis> {
  const db = await database(env);
  const contact = await db.prepare("SELECT email FROM contacts WHERE id = ?").bind(contactId).first<{ email: string | null }>();
  const listed = contact ? await listedAt(env, channel, contact.email) : null;
  if (listed !== null) return { valid: false, status: "do_not_contact", at: listed };
  const rows = (
    await db
      .prepare("SELECT cc.*, u.name AS recorder_name FROM contact_consents cc LEFT JOIN users u ON u.id = cc.recorded_by WHERE cc.contact_id = ? AND cc.purpose = ? AND cc.channel = ?")
      .bind(contactId, purpose, channel)
      .all<ConsentRow>()
  ).results;
  return decide(rows, now, contact?.email ?? null);
}

// Kernel words for a marketing message that may not go out.
const channelWords = (_channel: Channel) => "email";

export function noConsentText(c: Exclude<ConsentBasis, { valid: true }>, channel: Channel): string {
  const ch = channelWords(channel);
  switch (c.status) {
    case "withdrawn":
      return `This contact withdrew consent to marketing ${ch}, so a marketing message cannot be sent to them.`;
    case "do_not_contact":
      return `This contact's email address belonged to a contact deleted on request and is on the do-not-contact list, so a marketing message cannot be sent to it.`;
    default:
      return `This contact has not consented to marketing ${ch}, so a marketing message cannot be sent to them.`;
  }
}
