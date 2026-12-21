// The vault key ring (issue #392, docs/kernel.md section 4).
//
// A deploy's own key is the Worker secret VAULT_KEY. A restore from a backup
// made by a deploy with another key takes that key over: the backup carries
// every key its deploy read its data with, sealed under the backup key
// (backups.ts), and the restore keeps each one this deploy does not have in
// the vault, owner `_kernel`, name `vault-key:<check>`, so sealed under this
// deploy's own VAULT_KEY like any other secret (AES-GCM, bound to that name).
// The vault is never in a backup, and nothing outside this module and the
// backup reads those rows.
//
// The ring is the deploy's own key first, then the keys taken over. What is
// written is always under the deploy's own key: new signatures, new
// fingerprints, new vault entries. What is read is checked against every key
// of the ring: an address fingerprint (suppressions, the do-not-contact
// list) is looked up under each, and a signed token (an unsubscribe link,
// a tracked link, a form token) verifies under any. So data a restore brought
// keeps working: a fingerprint is a one-way HMAC of an address that may no
// longer be stored anywhere, so it cannot be made again under the new key,
// and a link already sent cannot be signed again.
//
// The ring is read from D1 on every lookup that needs it, never kept in an
// isolate: another isolate may finish a restore at any time, and a stale
// ring would let mail reach an address on a stop list. A key never leaves
// the Worker in plain text: not in a response, a log, an error or a run's
// cursor. Its check (an HMAC under a key derived from it, the same value a
// backup's manifest has had since #351) is what names it.
//
// Issue #425: the ring holds at most RING_MAX keys, this deploy's own
// included, so a lookup's `fingerprint IN (...)` stays far inside D1's 100
// bound values; a restore that would pass it is refused. An Owner can remove
// a key taken over (Settings, Backups), with a warning: what was keyed or
// signed under it stops working.
import type { KernelEnv } from "./env.ts";
import { unb64 } from "./identity.ts";
import { database } from "./schema.ts";
import { deleteSecret, readValuesNamed, storeValue } from "./vault.ts";

const VAULT_OWNER = "_kernel";
const PREFIX = "vault-key:";
// The first name after every name with PREFIX (":" + 1 is ";").
const PAST = "vault-key;";
const CHECK_LABEL = "opensignoff-backup-vault-check-v1";
export const RING_MAX = 20;

// Issue #425: how many times the ring was read from D1, for a test that
// counts the reads of a send step.
let reads = 0;
export function ringReadsForTest(reset: boolean): number {
  const n = reads;
  if (reset) reads = 0;
  return n;
}

// HKDF keys derived from one secret, one per label, kept for the isolate's
// life (a key is a pure function of the secret and the label).
const keyCache = new Map<string, Promise<CryptoKey>>();
export function keyFor(secret: string, label: string): Promise<CryptoKey> {
  const cacheKey = `${label}\n${secret}`;
  let p = keyCache.get(cacheKey);
  if (!p) {
    p = (async () => {
      const base = await crypto.subtle.importKey("raw", unb64(secret), "HKDF", false, ["deriveKey"]);
      return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: new TextEncoder().encode(label) }, base, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign", "verify"]);
    })();
    p.catch(() => keyCache.delete(cacheKey));
    keyCache.set(cacheKey, p);
  }
  return p;
}

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

// A check of a key that does not reveal it.
export async function keyCheck(secret: string): Promise<string> {
  return hex(await crypto.subtle.sign("HMAC", await keyFor(secret.trim(), CHECK_LABEL), new TextEncoder().encode("check"))).slice(0, 32);
}

// Whether text is a key the vault accepts: base64 of 32 bytes.
export function isVaultKey(text: unknown): text is string {
  if (typeof text !== "string") return false;
  try {
    return unb64(text.trim()).length === 32;
  } catch {
    return false;
  }
}

function current(env: Pick<KernelEnv, "VAULT_KEY">): string {
  const secret = env.VAULT_KEY?.trim();
  if (!secret) throw new Error("the vault key (VAULT_KEY) is not configured");
  return secret;
}

// The keys taken over from backups, oldest first. A row this deploy's key
// does not open (VAULT_KEY was changed by hand since) is left out.
export async function oldKeys(env: Pick<KernelEnv, "DB" | "VAULT_KEY">): Promise<string[]> {
  const own = current(env);
  reads++;
  return (await readValuesNamed(env, VAULT_OWNER, PREFIX)).filter((k) => isVaultKey(k) && k.trim() !== own).map((k) => k.trim());
}

// The ring: this deploy's own key first, then the keys taken over.
export async function ringKeys(env: Pick<KernelEnv, "DB" | "VAULT_KEY">): Promise<string[]> {
  return [current(env), ...(await oldKeys(env))];
}

// The checks of the ring's keys, this deploy's own first.
export async function ringChecks(env: Pick<KernelEnv, "DB" | "VAULT_KEY">): Promise<string[]> {
  return Promise.all((await ringKeys(env)).map(keyCheck));
}

// True when `test` passes under this deploy's key or, failing that, under a
// key taken over. Without a database binding (a plain unit test) only the
// deploy's own key is tried.
// Issue #425: a token that fails under the deploy's own key reads the ring
// only when it holds a key taken over (ringTaken, an indexed look at the
// rows' names that reads and decrypts no value), so with an empty ring a
// forged token costs that one look and nothing more.
export async function underAnyKey(env: Pick<KernelEnv, "VAULT_KEY"> & { DB?: D1Database }, test: (env: Pick<KernelEnv, "VAULT_KEY">) => Promise<boolean>): Promise<boolean> {
  if (await test(env)) return true;
  if (!env.DB) return false;
  if (!(await ringTaken(env as Pick<KernelEnv, "DB">))) return false;
  for (const key of await oldKeys(env as Pick<KernelEnv, "DB" | "VAULT_KEY">)) if (await test({ VAULT_KEY: key })) return true;
  return false;
}

// The rows a key taken over is kept in, by name only (the primary key's
// range): no value is read or decrypted.
const range = (db: D1Database, cols: string) => db.prepare(`SELECT ${cols} FROM vault WHERE plugin = ? AND name >= ? AND name < ? ORDER BY updated_at, name`).bind(VAULT_OWNER, PREFIX, PAST);
export async function ringTaken(env: Pick<KernelEnv, "DB">): Promise<boolean> {
  const db = await database(env);
  return (await db.prepare("SELECT 1 AS x FROM vault WHERE plugin = ? AND name >= ? AND name < ? LIMIT 1").bind(VAULT_OWNER, PREFIX, PAST).first()) !== null;
}

// The keys taken over, for Settings, Backups: each by its check (never the
// key) and when it was taken over. A row this deploy's key no longer opens
// is listed too (`opens: false`), so an Owner can remove it.
export async function ringList(env: Pick<KernelEnv, "DB" | "VAULT_KEY">): Promise<{ own: string; taken: { check: string; addedAt: string; opens: boolean }[]; max: number }> {
  const db = await database(env);
  const rows = (await range(db, "name, updated_at").all<{ name: string; updated_at: string }>()).results;
  const open = new Set(await Promise.all((await oldKeys(env)).map(keyCheck)));
  return { own: await keyCheck(current(env)), taken: rows.map((r) => ({ check: r.name.slice(PREFIX.length), addedAt: r.updated_at, opens: open.has(r.name.slice(PREFIX.length)) })), max: RING_MAX };
}

// Removes a key taken over, by its check. False when there is none.
export async function removeFromRing(env: KernelEnv, check: string): Promise<boolean> {
  if (!/^[0-9a-f]{32}$/.test(check)) return false;
  return deleteSecret(env, VAULT_OWNER, `${PREFIX}${check}`);
}

// Keeps each key this deploy does not hold yet in the ring. Returns how
// many were added. Safe to repeat. Refused, adding nothing, when the ring
// would hold more than RING_MAX keys.
export async function takeOver(env: KernelEnv, keys: string[], by: { userId: string }): Promise<number> {
  const have = new Set(await ringChecks(env));
  const adding = new Set<string>();
  for (const key of keys) {
    if (!isVaultKey(key)) throw new Error("a key taken over from a backup is not a vault key");
    const check = await keyCheck(key);
    if (!have.has(check)) adding.add(check);
  }
  if (have.size + adding.size > RING_MAX) throw new Error(ringFullWords(have.size, adding.size));
  let added = 0;
  for (const key of keys) {
    const check = await keyCheck(key);
    if (have.has(check)) continue;
    await storeValue(env, VAULT_OWNER, `${PREFIX}${check}`, key.trim(), by);
    have.add(check);
    added++;
  }
  return added;
}

// The refusal of a ring past its cap, in plain words.
export function ringFullWords(held: number, adding: number): string {
  return `taking over its ${adding} vault ${adding === 1 ? "key" : "keys"} would make this deploy's key ring hold ${held + adding} keys, more than the ${RING_MAX} it may hold. An Owner can remove keys taken over that are no longer needed (Settings, Backups, Vault keys taken over), knowing that what was keyed or signed under them stops working`;
}
