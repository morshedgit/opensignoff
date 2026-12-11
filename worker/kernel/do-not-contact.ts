// The do-not-contact list (issue #163; owner 2026-12-11, design review Q10).
//
// When an Owner deletes a contact on request (deletion.ts), the kernel keeps
// a one-way fingerprint of the contact's email and phone, so a later import,
// plugin write or public form that brings the same address back cannot make
// it marketable again. The fingerprint is the suppression list's keyed HMAC
// (suppression.ts addressFingerprint: HMAC-SHA-256 under a key derived from
// VAULT_KEY), so it cannot be reversed, without the key it cannot even be
// tested against a guessed address, and both lists key an address the same
// way. The address itself is never stored.
//
// A separate table, not a reason on the suppression list: the Owner can
// remove suppression entries, and a deleted person's address must not come
// back that way (docs/kernel.md section 20).
//
// The check sits in the consent rule (consent.ts consentFor): a contact whose
// current address for a channel is listed has no valid marketing consent on
// that channel (status "do_not_contact"), whatever consent rows exist. So it
// holds at both existing checks of a marketing message (when the ticket is
// made and again when the approved message is sent), and for an address that
// comes back on a new contact or is added later to another one.
// Transactional messages are not blocked.
//
// Only an Owner lifts a listed address (issue #189, below): not a plugin, not
// a ticked box, not a confirmed sign-up, not another role (docs/kernel.md
// section 20). The double opt-in email is not sent to a listed address.
import type { Channel } from "./consent.ts";
import type { KernelEnv } from "./env.ts";
import { database } from "./schema.ts";
import { defaultCountryCode, e164Candidates, phoneForms } from "./phone.ts";
import { addressFingerprint, normalizeAddress } from "./suppression.ts";

// The fingerprints of an address: the normalized one, and for a phone number
// one for every form it may be stored in (phone.ts phoneForms, issue #183),
// so a number listed in a local form (before the Owner set a default country)
// is still found in its full form, and the other way round. Empty when it does
// not normalize.
export async function fingerprints(env: Pick<KernelEnv, "DB" | "VAULT_KEY">, channel: Channel, value: string): Promise<string[]> {
  return Promise.all((await addressForms(env, channel, value)).map((a) => addressFingerprint(env, channel, a)));
}

// The normalized forms behind those fingerprints.
async function addressForms(env: Pick<KernelEnv, "DB">, channel: Channel, value: string): Promise<string[]> {
  return listForms(channel, value, channel === "sms" ? await defaultCountryCode(env) : null);
}

// The address forms `fingerprints` keys, given the default country code.
// Shared with segments (issue #158), which check many contacts at once.
export function listForms(channel: Channel, value: string, cc: string | null): string[] {
  if (channel === "email") return [normalizeAddress("email", value)].filter((a): a is string => a !== null);
  // Also the number as if its country code was typed twice (phone.ts e164Candidates).
  return [...new Set([...phoneForms(value, cc), ...e164Candidates(value, cc).flatMap((c) => phoneForms(c, cc))])];
}

// The statements that list an address, for the deletion's D1 batch.
export async function listStatements(db: D1Database, env: Pick<KernelEnv, "DB" | "VAULT_KEY">, addresses: { channel: Channel; value: string | null }[], at: string): Promise<D1PreparedStatement[]> {
  const out: D1PreparedStatement[] = [];
  for (const a of addresses) {
    if (a.value === null) continue;
    for (const fp of await fingerprints(env, a.channel, a.value)) {
      out.push(db.prepare("INSERT OR IGNORE INTO do_not_contact (fingerprint, channel, added_at) VALUES (?, ?, ?)").bind(fp, a.channel, at));
      // The suppression list keeps its entries for the address (they still
      // stop sends), without the plain address (issue #162 left it clearable).
      out.push(db.prepare("UPDATE suppressions SET address = NULL WHERE channel = ? AND fingerprint = ?").bind(a.channel, fp));
    }
  }
  return out;
}

// When the address is listed, the time it was listed; null otherwise.
export async function listedAt(env: Pick<KernelEnv, "DB" | "VAULT_KEY">, channel: Channel, value: string | null): Promise<string | null> {
  if (value === null) return null;
  const fps = await fingerprints(env, channel, value);
  if (fps.length === 0) return null;
  const db = await database(env);
  const r = await db.prepare(`SELECT MIN(added_at) AS added_at FROM do_not_contact WHERE channel = ? AND fingerprint IN (${fps.map(() => "?").join(", ")})`).bind(channel, ...fps).first<{ added_at: string | null }>();
  return r?.added_at ?? null;
}

// Issue #189 (owner 2026-12-11: "Yes, Owner only, logged."). The list holds
// only fingerprints, so the Owner types the address; the kernel fingerprints
// it and answers per channel whether it is listed. Addresses are never
// listed back. A channel is tried when the text normalizes for it.
export type ListedEntry = { channel: Channel; listed: boolean; addedAt: string | null };
export type DncRemoval = { id: string; channel: Channel; listedAt: string; removedBy: string; removedByName: string | null; removedAt: string };

export class DncInputError extends Error {}

const CHANNELS: Channel[] = ["email", "sms"];

function addressInput(address: unknown): string {
  if (typeof address !== "string" || address.trim() === "") throw new DncInputError("address must be a non-empty string");
  if (address.length > 320) throw new DncInputError("address must be at most 320 characters");
  return address;
}

// The channels this text could be an address on, and whether each is listed.
export async function checkAddress(env: Pick<KernelEnv, "DB" | "VAULT_KEY">, address: unknown): Promise<ListedEntry[]> {
  const value = addressInput(address);
  const out: ListedEntry[] = [];
  for (const channel of CHANNELS) {
    if ((await fingerprints(env, channel, value)).length === 0) continue;
    const at = await listedAt(env, channel, value);
    out.push({ channel, listed: at !== null, addedAt: at });
  }
  if (out.length === 0) throw new DncInputError("That is not an email address or a phone number.");
  return out;
}

// Owner only (api.ts). Removes the entry on every channel it is listed on and
// records who, when and the fingerprint. Removing it gives no consent: the
// person must opt in again. Returns the removed entries, empty when the
// address was not listed.
export async function removeAddress(env: Pick<KernelEnv, "DB" | "VAULT_KEY">, address: unknown, by: { userId: string }): Promise<ListedEntry[]> {
  const value = addressInput(address);
  const db = await database(env);
  const now = new Date().toISOString();
  const removed: ListedEntry[] = [];
  const statements: D1PreparedStatement[] = [];
  for (const channel of CHANNELS) {
    // Every form the address may be listed under (phone.ts, issue #183).
    let first: string | null = null;
    for (const fp of await fingerprints(env, channel, value)) {
      const row = await db.prepare("SELECT added_at FROM do_not_contact WHERE fingerprint = ? AND channel = ?").bind(fp, channel).first<{ added_at: string }>();
      if (!row) continue;
      if (first === null || row.added_at < first) first = row.added_at;
      statements.push(
        db.prepare("DELETE FROM do_not_contact WHERE fingerprint = ? AND channel = ?").bind(fp, channel),
        db.prepare("INSERT INTO do_not_contact_removals (id, fingerprint, channel, listed_at, removed_by, removed_at) VALUES (?, ?, ?, ?, ?, ?)").bind(crypto.randomUUID(), fp, channel, row.added_at, by.userId, now),
      );
    }
    if (first !== null) {
      removed.push({ channel, listed: false, addedAt: first });
      // Removing the entry grants no consent to anyone: every contact now
      // holding the address gets a withdrawal (source core, at this time) for
      // each purpose it has records for, so old express consent that the list
      // was masking cannot count again. Only a fresh opt-in does.
      const forms = await addressForms(env, channel, value);
      const column = channel === "email" ? "email" : "phone";
      const contacts = (await db.prepare(`SELECT id FROM contacts WHERE ${column} IN (${forms.map(() => "?").join(", ")})`).bind(...forms).all<{ id: string }>()).results;
      for (const c of contacts) {
        const purposes = new Set(["marketing"]);
        for (const r of (await db.prepare("SELECT DISTINCT purpose FROM contact_consents WHERE contact_id = ? AND channel = ?").bind(c.id, channel).all<{ purpose: string }>()).results) purposes.add(r.purpose);
        for (const purpose of purposes) {
          statements.push(
            db
              .prepare("INSERT INTO contact_consents (id, contact_id, purpose, channel, basis, state, reason, source, recorded_by, given_at, created_at) VALUES (?, ?, ?, ?, 'withdrawn', 'active', 'removed from the do-not-contact list', 'core', ?, ?, ?)")
              .bind(crypto.randomUUID(), c.id, purpose, channel, by.userId, now, now),
          );
        }
      }
    }
  }
  if (statements.length > 0) await db.batch(statements);
  return removed;
}

// Newest first, at most 50. No address, no fingerprint.
export async function listRemovals(env: Pick<KernelEnv, "DB">): Promise<DncRemoval[]> {
  const db = await database(env);
  const rows = (
    await db
      .prepare("SELECT r.id, r.channel, r.listed_at, r.removed_by, r.removed_at, u.name AS user_name FROM do_not_contact_removals r LEFT JOIN users u ON u.id = r.removed_by ORDER BY r.removed_at DESC, r.id DESC LIMIT 50")
      .all<{ id: string; channel: Channel; listed_at: string; removed_by: string; removed_at: string; user_name: string | null }>()
  ).results;
  return rows.map((r) => ({ id: r.id, channel: r.channel, listedAt: r.listed_at, removedBy: r.removed_by, removedByName: r.user_name, removedAt: r.removed_at }));
}
