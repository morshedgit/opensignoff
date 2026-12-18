// The do-not-contact list (issue #163).
//
// When an Owner deletes a contact on request (deletion.ts), the kernel keeps
// a one-way fingerprint of the contact's email address, so a later import,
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
// current email address is listed has no valid marketing consent (status
// "do_not_contact"), whatever consent rows exist. So it holds when a
// marketing email is sent, and for an address that comes back on a new
// contact or is added later to another one. Transactional messages are not
// blocked.
//
// Only an Owner lifts a listed address (issue #189, below): not a plugin, not
// a ticked box, not another role (docs/kernel.md section 20).
import type { Channel } from "./consent.ts";
import type { KernelEnv } from "./env.ts";
import { database } from "./schema.ts";
import { addressFingerprint, normalizeAddress } from "./suppression.ts";

// The fingerprint of an address, or null when it does not normalize.
export async function fingerprint(env: Pick<KernelEnv, "VAULT_KEY">, channel: Channel, value: string): Promise<string | null> {
  const a = normalizeAddress(channel, value);
  return a === null ? null : addressFingerprint(env, channel, a);
}

// The statements that list an address, for the deletion's D1 batch.
export async function listStatements(db: D1Database, env: Pick<KernelEnv, "DB" | "VAULT_KEY">, addresses: { channel: Channel; value: string | null }[], at: string): Promise<D1PreparedStatement[]> {
  const out: D1PreparedStatement[] = [];
  for (const a of addresses) {
    const fp = a.value === null ? null : await fingerprint(env, a.channel, a.value);
    if (fp === null) continue;
    out.push(db.prepare("INSERT OR IGNORE INTO do_not_contact (fingerprint, channel, added_at) VALUES (?, ?, ?)").bind(fp, a.channel, at));
    // The suppression list keeps its entries for the address (they still
    // stop sends), without the plain address (issue #162 left it clearable).
    out.push(db.prepare("UPDATE suppressions SET address = NULL WHERE channel = ? AND fingerprint = ?").bind(a.channel, fp));
  }
  return out;
}

// When the address is listed, the time it was listed; null otherwise.
export async function listedAt(env: Pick<KernelEnv, "DB" | "VAULT_KEY">, channel: Channel, value: string | null): Promise<string | null> {
  const fp = value === null ? null : await fingerprint(env, channel, value);
  if (fp === null) return null;
  const db = await database(env);
  const r = await db.prepare("SELECT added_at FROM do_not_contact WHERE channel = ? AND fingerprint = ?").bind(channel, fp).first<{ added_at: string }>();
  return r?.added_at ?? null;
}

// Issue #189: Owner only, logged. The list holds only fingerprints, so the
// Owner types the address; the kernel fingerprints it and answers whether it
// is listed. Addresses are never listed back.
export type ListedEntry = { channel: Channel; listed: boolean; addedAt: string | null };
export type DncRemoval = { id: string; channel: Channel; listedAt: string; removedBy: string; removedByName: string | null; removedAt: string };

export class DncInputError extends Error {}

function addressInput(address: unknown): string {
  if (typeof address !== "string" || address.trim() === "") throw new DncInputError("address must be a non-empty string");
  if (address.length > 320) throw new DncInputError("address must be at most 320 characters");
  if (normalizeAddress("email", address) === null) throw new DncInputError("That is not an email address.");
  return address;
}

// Whether this address is listed.
export async function checkAddress(env: Pick<KernelEnv, "DB" | "VAULT_KEY">, address: unknown): Promise<ListedEntry[]> {
  const at = await listedAt(env, "email", addressInput(address));
  return [{ channel: "email", listed: at !== null, addedAt: at }];
}

// Owner only (api.ts). Removes the entry and records who, when and the
// fingerprint. Removing it gives no consent: the person must opt in again.
// Returns the removed entry, empty when the address was not listed.
export async function removeAddress(env: Pick<KernelEnv, "DB" | "VAULT_KEY">, address: unknown, by: { userId: string }): Promise<ListedEntry[]> {
  const value = addressInput(address);
  const channel: Channel = "email";
  const fp = (await fingerprint(env, channel, value))!;
  const db = await database(env);
  const row = await db.prepare("SELECT added_at FROM do_not_contact WHERE fingerprint = ? AND channel = ?").bind(fp, channel).first<{ added_at: string }>();
  if (!row) return [];
  const now = new Date().toISOString();
  const statements: D1PreparedStatement[] = [
    db.prepare("DELETE FROM do_not_contact WHERE fingerprint = ? AND channel = ?").bind(fp, channel),
    db.prepare("INSERT INTO do_not_contact_removals (id, fingerprint, channel, listed_at, removed_by, removed_at) VALUES (?, ?, ?, ?, ?, ?)").bind(crypto.randomUUID(), fp, channel, row.added_at, by.userId, now),
  ];
  // Removing the entry grants no consent to anyone: every contact now
  // holding the address gets a withdrawal (source core, at this time) for
  // each purpose it has records for, so old express consent that the list
  // was masking cannot count again. Only a fresh opt-in does.
  const contacts = (await db.prepare("SELECT id FROM contacts WHERE email = ?").bind(normalizeAddress(channel, value)).all<{ id: string }>()).results;
  for (const c of contacts) {
    const purposes = new Set(["marketing"]);
    for (const r of (await db.prepare("SELECT DISTINCT purpose FROM contact_consents WHERE contact_id = ? AND channel = ?").bind(c.id, channel).all<{ purpose: string }>()).results) purposes.add(r.purpose);
    for (const purpose of purposes) {
      statements.push(
        db
          .prepare("INSERT INTO contact_consents (id, contact_id, purpose, channel, basis, reason, source, recorded_by, given_at, created_at, address) VALUES (?, ?, ?, ?, 'withdrawn', 'removed from the do-not-contact list', 'core', ?, ?, ?, ?)")
          .bind(crypto.randomUUID(), c.id, purpose, channel, by.userId, now, now, normalizeAddress(channel, value)),
      );
    }
  }
  await db.batch(statements);
  return [{ channel, listed: false, addedAt: row.added_at }];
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
