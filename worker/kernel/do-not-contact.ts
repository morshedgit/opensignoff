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
// Nothing lifts a listed address in this version: not a plugin, not a ticked
// box, not a confirmed sign-up, not a workspace user (docs/kernel.md section
// 20). The double opt-in email is not sent to a listed address either.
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
export async function listStatements(db: D1Database, env: Pick<KernelEnv, "VAULT_KEY">, addresses: { channel: Channel; value: string | null }[], at: string): Promise<D1PreparedStatement[]> {
  const out: D1PreparedStatement[] = [];
  for (const a of addresses) {
    if (a.value === null) continue;
    const fp = await fingerprint(env, a.channel, a.value);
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
  if (value === null) return null;
  const fp = await fingerprint(env, channel, value);
  if (fp === null) return null;
  const db = await database(env);
  const r = await db.prepare("SELECT added_at FROM do_not_contact WHERE fingerprint = ? AND channel = ?").bind(fp, channel).first<{ added_at: string }>();
  return r?.added_at ?? null;
}
