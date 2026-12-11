// Consent per purpose and channel (issue #157, contract 0.3; owner decisions
// 2026-12-11, design review Q4 and Q5).
//
// One row in `contact_consents` per thing that happened: consent given
// (express or implied) or withdrawn, for one contact, purpose and channel.
// Rows are never updated except to confirm a pending one.
//
// - Express consent: the person asked for the messages (a public form's
//   consent box, or a workspace user recording what the person told them).
//   Kernel-only writes. From a form with double opt-in it is `pending` until
//   the person confirms it from the confirmation email.
// - Implied consent: the person bought something or asked something. A
//   plugin with `crm.consent.write` records it, labelled with the plugin; the
//   kernel sets the expiry from the Owner's settings (defaults below), never
//   the plugin.
// - Withdrawal: kernel-only.
//
// The rule (consentFor):
// - a withdrawal outweighs every implied consent, whatever their dates, so a
//   plugin recording a new visit never re-subscribes someone who said stop;
// - only an express consent given after the latest withdrawal counts again,
//   and only two kinds can be (manager decision on PR #175): the person
//   confirming a double opt-in link (counted from the confirmation), or an
//   Owner recording it; a Marketer cannot record express consent for a
//   contact who withdrew it;
// - pending (unconfirmed) consent and expired implied consent do not count.
//
// The periods are the Owner's settings, not law in code: the owner confirms
// the legal reading (CLAUDE.md section 7, 2026-12-11 Q4). This is not legal
// advice.
import { appendHistory } from "./crm.ts";
import type { KernelEnv } from "./env.ts";
import { listedAt } from "./do-not-contact.ts";
import { b64url, derivedKey, unb64url } from "./forms.ts";
import { database } from "./schema.ts";

export type Channel = "email" | "sms";
export type Purpose = "marketing";
export const CHANNELS: readonly Channel[] = ["email", "sms"];
export type ImpliedReason = "purchase" | "enquiry";

export class ConsentInputError extends Error {}
const bad = (m: string): never => {
  throw new ConsentInputError(m);
};

// ---------------------------------------------------------------------------
// Owner settings
// ---------------------------------------------------------------------------

export type ConsentSettings = { impliedPurchaseDays: number; impliedEnquiryDays: number; updatedAt: string | null; updatedBy: string | null };
// About 2 years after a purchase, 6 months after an enquiry (issue #157).
export const DEFAULT_CONSENT_SETTINGS = { impliedPurchaseDays: 730, impliedEnquiryDays: 183 } as const;
export const MAX_IMPLIED_DAYS = 3650;

export async function consentSettings(env: Pick<KernelEnv, "DB">): Promise<ConsentSettings> {
  const db = await database(env);
  const r = await db.prepare("SELECT implied_purchase_days, implied_enquiry_days, updated_at, updated_by FROM consent_settings WHERE id = 1").first<{ implied_purchase_days: number; implied_enquiry_days: number; updated_at: string; updated_by: string }>();
  if (!r) return { ...DEFAULT_CONSENT_SETTINGS, updatedAt: null, updatedBy: null };
  return { impliedPurchaseDays: r.implied_purchase_days, impliedEnquiryDays: r.implied_enquiry_days, updatedAt: r.updated_at, updatedBy: r.updated_by };
}

const days = (v: unknown, name: string): number =>
  Number.isInteger(v) && (v as number) >= 1 && (v as number) <= MAX_IMPLIED_DAYS ? (v as number) : bad(`${name} must be a whole number of days from 1 to ${MAX_IMPLIED_DAYS}`);

// Owner only (api.ts). A change applies to implied consent recorded from
// then on; a record keeps the expiry it was given.
export async function setConsentSettings(env: Pick<KernelEnv, "DB">, input: unknown, userId: string): Promise<ConsentSettings> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) bad("settings must be an object");
  const i = input as Record<string, unknown>;
  for (const k of Object.keys(i)) if (k !== "impliedPurchaseDays" && k !== "impliedEnquiryDays") bad(`unknown field ${k}`);
  const purchase = days(i.impliedPurchaseDays, "impliedPurchaseDays");
  const enquiry = days(i.impliedEnquiryDays, "impliedEnquiryDays");
  const db = await database(env);
  const now = new Date().toISOString();
  await db
    .prepare(
      "INSERT INTO consent_settings (id, implied_purchase_days, implied_enquiry_days, updated_at, updated_by) VALUES (1, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET implied_purchase_days = excluded.implied_purchase_days, implied_enquiry_days = excluded.implied_enquiry_days, updated_at = excluded.updated_at, updated_by = excluded.updated_by",
    )
    .bind(purchase, enquiry, now, userId)
    .run();
  return { impliedPurchaseDays: purchase, impliedEnquiryDays: enquiry, updatedAt: now, updatedBy: userId };
}

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

export type ConsentRow = {
  id: string;
  contact_id: string;
  purpose: string;
  channel: string;
  basis: "express" | "implied" | "withdrawn";
  state: "active" | "pending";
  reason: string | null;
  source: string;
  recorded_by: string | null;
  // The recorder's name (users.name), joined in by consentFor.
  recorder_name?: string | null;
  given_at: string;
  expires_at: string | null;
  confirmed_at: string | null;
  confirm_sent_at: string | null;
  created_at: string;
};

const channelOf = (v: unknown): Channel => (CHANNELS.includes(v as Channel) ? (v as Channel) : bad("channel must be email or sms"));

async function contactExists(db: D1Database, contactId: unknown): Promise<string> {
  if (typeof contactId !== "string" || contactId === "") bad("contactId must be a string");
  if (!(await db.prepare("SELECT 1 FROM contacts WHERE id = ?").bind(contactId).first())) bad(`contact ${contactId as string} does not exist`);
  return contactId as string;
}

// CRM.recordImpliedConsent (crm.consent.write). The plugin names the contact,
// the channel and what happened; the kernel sets the expiry.
export async function recordImplied(env: KernelEnv, plugin: string, input: unknown, now = Date.now()): Promise<{ consentId: string; expiresAt: string }> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) bad("input must be an object");
  const i = input as Record<string, unknown>;
  for (const k of Object.keys(i)) if (!["contactId", "channel", "reason", "at"].includes(k)) bad(`unknown field ${k}`);
  const channel = channelOf(i.channel);
  if (i.reason !== "purchase" && i.reason !== "enquiry") bad("reason must be purchase or enquiry");
  const reason = i.reason as ImpliedReason;
  let at = now;
  if (i.at !== undefined) {
    const t = typeof i.at === "string" && /^\d{4}-\d{2}-\d{2}T/.test(i.at) ? Date.parse(i.at) : NaN;
    if (Number.isNaN(t)) bad("at must be an ISO 8601 timestamp");
    if (t > now + 5 * 60_000) bad("at must not be in the future");
    at = t;
  }
  const db = await database(env);
  const contactId = await contactExists(db, i.contactId);
  const s = await consentSettings(env);
  const expiresAt = new Date(at + (reason === "purchase" ? s.impliedPurchaseDays : s.impliedEnquiryDays) * 86400_000).toISOString();
  const id = crypto.randomUUID();
  await db
    .prepare("INSERT INTO contact_consents (id, contact_id, purpose, channel, basis, state, reason, source, given_at, expires_at, created_at) VALUES (?, ?, 'marketing', ?, 'implied', 'active', ?, ?, ?, ?, ?)")
    .bind(id, contactId, channel, reason, plugin, new Date(at).toISOString(), expiresAt, new Date(now).toISOString())
    .run();
  // Every record shows on the timeline, so a plugin recording "purchase"
  // again and again to keep consent alive is visible (PR #175 review).
  await appendHistory(env, plugin, contactId, {
    kind: "consent.implied",
    summary: `Implied consent to marketing ${channelWords(channel)} recorded: the contact ${reason === "purchase" ? "bought from you" : "asked you something"}; it expires on ${expiresAt.slice(0, 10)}`,
    data: { consentId: id, channel, reason, expiresAt },
  });
  return { consentId: id, expiresAt };
}

// Express consent a workspace user records (the person asked them in person
// or on the phone), or withdrawal. Kernel-only: the API here; the unsubscribe
// link and provider events use withdrawFor below (#162). Any role may record a withdrawal; express consent
// needs an Owner or a Marketer, and after a withdrawal an Owner (PR #175).
export class ConsentRefused extends Error {}
export async function recordByUser(env: KernelEnv, contactId: unknown, input: unknown, user: { id: string; role: string }): Promise<{ consentId: string }> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) bad("input must be an object");
  const i = input as Record<string, unknown>;
  for (const k of Object.keys(i)) if (!["channel", "basis"].includes(k)) bad(`unknown field ${k}`);
  const channel = channelOf(i.channel);
  if (i.basis !== "express" && i.basis !== "withdrawn") bad("basis must be express or withdrawn");
  const db = await database(env);
  const id = await contactExists(db, contactId);
  if (i.basis === "express") {
    if (user.role !== "owner" && user.role !== "marketer") throw new ConsentRefused("Only an Owner or a Marketer can record that a contact asked for marketing messages.");
    const now = await consentFor(env, id, channel);
    // Only the Owner's removal of the address (issue #189) lifts the
    // do-not-contact list (issue #163), so recording consent that could never
    // count is refused, for every role.
    if (!now.valid && now.status === "do_not_contact") throw new ConsentRefused(noConsentText(now, channel));
    if (user.role !== "owner" && !now.valid && now.status === "withdrawn") {
      throw new ConsentRefused(`This contact withdrew consent to marketing ${channelWords(channel)}. Only an Owner can record that they asked for these messages again, or the contact can sign up again through a form and confirm it.`);
    }
  }
  if (i.basis === "withdrawn") return { consentId: await insertWithdrawal(db, env, id, channel, "byUser", user.id) };
  const consentId = crypto.randomUUID();
  const now = new Date().toISOString();
  await db
    .prepare("INSERT INTO contact_consents (id, contact_id, purpose, channel, basis, state, reason, source, recorded_by, given_at, created_at) VALUES (?, ?, 'marketing', ?, 'express', 'active', 'recorded by a workspace user', 'core', ?, ?, ?)")
    .bind(consentId, id, channel, user.id, now, now)
    .run();
  await appendHistory(env, "core", id, {
    kind: "consent.express",
    summary: `A workspace user recorded that the contact asked for marketing ${channelWords(channel)}`,
    data: { consentId, channel, recordedBy: user.id },
  });
  return { consentId };
}

// How a withdrawal reached the kernel. Each reason and summary is the
// kernel's own wording: a provider's text never becomes one (issue #162).
const WITHDRAWAL = {
  byUser: { reason: "recorded by a workspace user", summary: (ch: string) => `A workspace user recorded that the contact withdrew consent to marketing ${ch}` },
  link: { reason: "unsubscribe link", summary: (ch: string) => `The contact unsubscribed from marketing ${ch} with the unsubscribe link` },
  complaint: { reason: "spam complaint", summary: (ch: string) => `The email provider reported that the contact marked an email as spam, so consent to marketing ${ch} is withdrawn` },
  stop: { reason: "STOP reply", summary: (ch: string) => `The contact replied STOP, so consent to marketing ${ch} is withdrawn` },
} as const;
export type WithdrawalHow = keyof typeof WITHDRAWAL;

async function insertWithdrawal(db: D1Database, env: KernelEnv, contactId: string, channel: Channel, how: WithdrawalHow, recordedBy: string | null): Promise<string> {
  const w = WITHDRAWAL[how];
  const consentId = crypto.randomUUID();
  const now = new Date().toISOString();
  await db
    .prepare("INSERT INTO contact_consents (id, contact_id, purpose, channel, basis, state, reason, source, recorded_by, given_at, created_at) VALUES (?, ?, 'marketing', ?, 'withdrawn', 'active', ?, 'core', ?, ?, ?)")
    .bind(consentId, contactId, channel, w.reason, recordedBy, now, now)
    .run();
  await appendHistory(env, "core", contactId, {
    kind: "consent.withdrawn",
    summary: w.summary(channelWords(channel)),
    data: { consentId, channel, how: w.reason, ...(recordedBy ? { recordedBy } : {}) },
  });
  return consentId;
}

// A withdrawal no workspace user made: the unsubscribe link, a spam
// complaint or a STOP reply (issue #162). Kernel-only, like every
// withdrawal. Idempotent: when the contact's consent for the channel is
// already withdrawn (and no express consent counts after it), nothing is
// written, so a link pressed twice or an event delivered twice adds one
// record. Null when nothing was written or the contact does not exist.
export async function withdrawFor(env: KernelEnv, contactId: string, channel: Channel, how: Exclude<WithdrawalHow, "byUser">): Promise<string | null> {
  const db = await database(env);
  if (!(await db.prepare("SELECT 1 FROM contacts WHERE id = ?").bind(contactId).first())) return null;
  const now = await consentFor(env, contactId, channel);
  if (!now.valid && now.status === "withdrawn") return null;
  return insertWithdrawal(db, env, contactId, channel, how, null);
}

// The statement that writes the express consent of a public form, next to
// its `consents` row (same id) holding the exact text shown.
export function formConsentStatement(db: D1Database, o: { id: string; contactId: string; plugin: string; pending: boolean; at: string }): D1PreparedStatement {
  return db
    .prepare("INSERT INTO contact_consents (id, contact_id, purpose, channel, basis, state, reason, source, given_at, created_at) VALUES (?, ?, 'marketing', 'email', 'express', ?, 'public form', ?, ?, ?)")
    .bind(o.id, o.contactId, o.pending ? "pending" : "active", o.plugin, o.at, o.at);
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
  | { valid: true; basis: "express"; consentId: string; givenAt: string; source: string; how: string; confirmedAt: string | null; recordedBy: RecordedBy }
  | { valid: true; basis: "implied"; consentId: string; givenAt: string; source: string; how: string; expiresAt: string; recordedBy: RecordedBy }
  | { valid: false; status: "none" | "withdrawn" | "pending" | "expired" | "do_not_contact"; at: string | null };

// When an express consent counts from, against a withdrawal: a confirmed
// sign-up from its confirmation (the person acting now), else when given.
const effectiveAt = (r: ConsentRow) => r.confirmed_at ?? r.given_at;
const recorder = (r: ConsentRow): RecordedBy => (r.recorded_by ? { userId: r.recorded_by, name: r.recorder_name ?? null } : null);

export function decide(rows: readonly ConsentRow[], now: number): ConsentBasis {
  const withdrawals = rows.filter((r) => r.basis === "withdrawn").map((r) => r.given_at).sort();
  const lastWithdrawal = withdrawals.at(-1) ?? null;
  const express = rows
    .filter((r) => r.basis === "express" && r.state === "active" && (lastWithdrawal === null || effectiveAt(r) > lastWithdrawal))
    .sort((a, b) => (effectiveAt(a) < effectiveAt(b) ? 1 : -1))[0];
  if (express) return { valid: true, basis: "express", consentId: express.id, givenAt: express.given_at, source: express.source, how: express.reason ?? "", confirmedAt: express.confirmed_at, recordedBy: recorder(express) };
  if (lastWithdrawal !== null) return { valid: false, status: "withdrawn", at: lastWithdrawal };
  const nowIso = new Date(now).toISOString();
  const implied = rows.filter((r) => r.basis === "implied" && r.expires_at !== null && r.expires_at > nowIso).sort((a, b) => (a.expires_at! < b.expires_at! ? 1 : -1))[0];
  if (implied) return { valid: true, basis: "implied", consentId: implied.id, givenAt: implied.given_at, source: implied.source, how: implied.reason ?? "", expiresAt: implied.expires_at!, recordedBy: recorder(implied) };
  const pending = rows.find((r) => r.basis === "express" && r.state === "pending");
  if (pending) return { valid: false, status: "pending", at: pending.given_at };
  const expired = rows.filter((r) => r.basis === "implied").map((r) => r.expires_at!).sort().at(-1);
  if (expired) return { valid: false, status: "expired", at: expired };
  return { valid: false, status: "none", at: null };
}

// A contact whose address for the channel is on the do-not-contact list
// (do-not-contact.ts, issue #163) has no valid consent there, whatever the
// rows say: an address deleted on request cannot be made marketable again by
// an import, a plugin or a form.
export async function consentFor(env: Pick<KernelEnv, "DB" | "VAULT_KEY">, contactId: string, channel: Channel, purpose: Purpose = "marketing", now = Date.now()): Promise<ConsentBasis> {
  const db = await database(env);
  const contact = await db.prepare("SELECT email, phone FROM contacts WHERE id = ?").bind(contactId).first<{ email: string | null; phone: string | null }>();
  const listed = contact ? await listedAt(env, channel, channel === "email" ? contact.email : contact.phone) : null;
  if (listed !== null) return { valid: false, status: "do_not_contact", at: listed };
  const rows = (
    await db
      .prepare("SELECT cc.*, u.name AS recorder_name FROM contact_consents cc LEFT JOIN users u ON u.id = cc.recorded_by WHERE cc.contact_id = ? AND cc.purpose = ? AND cc.channel = ?")
      .bind(contactId, purpose, channel)
      .all<ConsentRow>()
  ).results;
  return decide(rows, now);
}

// Kernel words for a marketing message that may not go out.
const channelWords = (channel: Channel) => (channel === "sms" ? "text messages" : "email");

export function noConsentText(c: Exclude<ConsentBasis, { valid: true }>, channel: Channel): string {
  const ch = channelWords(channel);
  switch (c.status) {
    case "withdrawn":
      return `This contact withdrew consent to marketing ${ch}, so a marketing message cannot be sent to them.`;
    case "pending":
      return `This contact has not yet confirmed their sign-up for marketing ${ch}, so a marketing message cannot be sent to them.`;
    case "expired":
      return `This contact's implied consent to marketing ${ch} has expired, so a marketing message cannot be sent to them.`;
    case "do_not_contact":
      return `This contact's ${channel === "sms" ? "phone number" : "email address"} belonged to a contact deleted on request and is on the do-not-contact list, so a marketing message cannot be sent to it.`;
    default:
      return `This contact has not consented to marketing ${ch}, so a marketing message cannot be sent to them.`;
  }
}

// ---------------------------------------------------------------------------
// Double opt-in: the confirmation token and the confirmation
// ---------------------------------------------------------------------------

const CONFIRM_LABEL = "opensignoff-consent-confirm-v1";
export const CONFIRM_PATH = "/_os/c/";
export const CONFIRM_MAX_AGE_MS = 30 * 86400_000;
// At most one confirmation email per contact a day, whatever is submitted.
export const CONFIRM_RESEND_MS = 86400_000;
const CONFIRM_RE = /^v1\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(\d{13})\.([A-Za-z0-9_-]{43})$/;
const confirmMessage = (id: string, at: number) => new TextEncoder().encode(`v1\n${id}\n${at}`);

export async function signConfirm(env: Pick<KernelEnv, "VAULT_KEY">, consentId: string, at: number): Promise<string> {
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await derivedKey(env, CONFIRM_LABEL), confirmMessage(consentId, at)));
  return `v1.${consentId}.${at}.${b64url(sig)}`;
}

// The consent id, or null for a token that is malformed, forged or too old.
export async function verifyConfirm(env: Pick<KernelEnv, "VAULT_KEY">, token: string, now = Date.now()): Promise<string | null> {
  const m = token.length <= 200 ? CONFIRM_RE.exec(token) : null;
  if (!m) return null;
  const at = Number(m[2]);
  if (now - at > CONFIRM_MAX_AGE_MS || at - now > 60_000) return null;
  const sig = unb64url(m[3]);
  if (!sig) return null;
  return (await crypto.subtle.verify("HMAC", await derivedKey(env, CONFIRM_LABEL), sig, confirmMessage(m[1], at))) ? m[1] : null;
}

export type PendingLookup = { state: "pending" | "active"; contactId: string } | null;
export async function pendingConsent(env: Pick<KernelEnv, "DB">, consentId: string): Promise<PendingLookup> {
  const db = await database(env);
  const r = await db.prepare("SELECT state, contact_id FROM contact_consents WHERE id = ? AND basis = 'express'").bind(consentId).first<{ state: "pending" | "active"; contact_id: string }>();
  return r ? { state: r.state, contactId: r.contact_id } : null;
}

// One guarded UPDATE: a pending row becomes active once. True when this call
// confirmed it.
export async function confirmConsent(env: Pick<KernelEnv, "DB">, consentId: string, now = Date.now()): Promise<boolean> {
  const db = await database(env);
  const r = await db.prepare("UPDATE contact_consents SET state = 'active', confirmed_at = ? WHERE id = ? AND basis = 'express' AND state = 'pending'").bind(new Date(now).toISOString(), consentId).run();
  return r.meta.changes > 0;
}

// Claims the day's one confirmation email for this contact. True when the
// caller may send it.
export async function claimConfirmSend(env: Pick<KernelEnv, "DB">, consentId: string, contactId: string, now = Date.now()): Promise<boolean> {
  const db = await database(env);
  const since = new Date(now - CONFIRM_RESEND_MS).toISOString();
  const r = await db
    .prepare(
      "UPDATE contact_consents SET confirm_sent_at = ? WHERE id = ? AND NOT EXISTS (SELECT 1 FROM contact_consents WHERE contact_id = ? AND channel = 'email' AND confirm_sent_at IS NOT NULL AND confirm_sent_at > ?)",
    )
    .bind(new Date(now).toISOString(), consentId, contactId, since)
    .run();
  return r.meta.changes > 0;
}
