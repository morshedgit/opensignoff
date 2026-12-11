// The do-not-contact list (issue #163; owner 2026-12-11, design review Q10).
//
// When an Owner deletes a contact on request (deletion.ts), the kernel keeps
// a one-way fingerprint of the contact's email and phone, so a later import,
// plugin write or public form that brings the same address back cannot make
// it marketable again. The fingerprint is an HMAC-SHA-256 under a key derived
// from VAULT_KEY by HKDF with its own label, so it cannot be reversed, and
// without the key it cannot even be tested against a guessed address. The
// address itself is never stored.
//
// The check sits in the consent rule (consent.ts consentFor): a contact whose
// current address for a channel is listed has no valid marketing consent on
// that channel (status "do_not_contact"), whatever consent rows exist. So it
// holds at both existing checks of a marketing message (when the ticket is
// made and again when the approved message is sent), and for an address that
// comes back on a new contact or is added later to another one.
// Transactional messages are not marketing and are not blocked.
//
// Nothing lifts a listed address in this version: not a plugin, not a ticked
// box, not a confirmed sign-up, not a workspace user (docs/kernel.md section
// 18). The double opt-in email is not sent to a listed address either.
import { normalizePhone } from "./crm.ts";
import type { KernelEnv } from "./env.ts";
import { b64url, derivedKey } from "./forms.ts";
import { normalizeEmail } from "./identity.ts";
import { database } from "./schema.ts";

export const DO_NOT_CONTACT_LABEL = "opensignoff-do-not-contact-v1";

export type AddressKind = "email" | "phone";

// What is fingerprinted: the normalized email (crm.ts rules), or the phone's
// digits only. normalizePhone keeps an optional leading "+", so "+15550001111"
// and "15550001111" are the same number here; a number stored once with and
// once without its country code ("5550001111") is not (a known gap).
export function canonicalAddress(kind: AddressKind, value: string): string | null {
  if (kind === "email") return normalizeEmail(value);
  const p = normalizePhone(value);
  return p === null ? null : p.replace(/^\+/, "");
}

export async function fingerprint(env: Pick<KernelEnv, "VAULT_KEY">, kind: AddressKind, value: string): Promise<string | null> {
  const canon = canonicalAddress(kind, value);
  if (canon === null) return null;
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await derivedKey(env, DO_NOT_CONTACT_LABEL), new TextEncoder().encode(`v1\n${kind}\n${canon}`)));
  return b64url(sig);
}

// The statements that list an address, for the deletion's D1 batch.
export async function listStatements(db: D1Database, env: Pick<KernelEnv, "VAULT_KEY">, addresses: { kind: AddressKind; value: string | null }[], at: string): Promise<D1PreparedStatement[]> {
  const out: D1PreparedStatement[] = [];
  for (const a of addresses) {
    if (a.value === null) continue;
    const fp = await fingerprint(env, a.kind, a.value);
    if (fp !== null) out.push(db.prepare("INSERT OR IGNORE INTO do_not_contact (fingerprint, kind, added_at) VALUES (?, ?, ?)").bind(fp, a.kind, at));
  }
  return out;
}

// When the address is listed, the time it was listed; null otherwise.
export async function listedAt(env: Pick<KernelEnv, "DB" | "VAULT_KEY">, kind: AddressKind, value: string | null): Promise<string | null> {
  if (value === null) return null;
  const fp = await fingerprint(env, kind, value);
  if (fp === null) return null;
  const db = await database(env);
  const r = await db.prepare("SELECT added_at FROM do_not_contact WHERE fingerprint = ?").bind(fp).first<{ added_at: string }>();
  return r?.added_at ?? null;
}
