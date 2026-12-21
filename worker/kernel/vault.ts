// The secret vault (pillar 1): third-party credentials a plugin's manifest
// declares, connected by the Owner, encrypted at rest in D1.
//
// - AES-256-GCM with a key from the Worker secret VAULT_KEY (base64 of 32
//   random bytes). No key, or a key of the wrong size: every vault call
//   fails. There is no plaintext fallback.
// - Each ciphertext is bound to its plugin and credential name through the
//   GCM additional data, so a row copied to another plugin or name does not
//   decrypt.
// - Plugins never call this module. Only the HTTP gateway reads a secret,
//   to add it to an outgoing request; plugins see the credential's name.
import { database } from "./schema.ts";
import type { KernelEnv } from "./env.ts";
import { b64, unb64 } from "./identity.ts";

const KEY_VERSION = 1;
const enc = new TextEncoder();

async function vaultKey(env: Pick<KernelEnv, "VAULT_KEY">): Promise<CryptoKey> {
  if (!env.VAULT_KEY) throw new Error("the vault key (VAULT_KEY) is not configured; credentials cannot be stored or used");
  let raw: Uint8Array;
  try {
    raw = unb64(env.VAULT_KEY.trim());
  } catch {
    throw new Error("VAULT_KEY must be base64 of 32 bytes");
  }
  if (raw.length !== 32) throw new Error("VAULT_KEY must be base64 of 32 bytes");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

// The version label is the row's key_version, so rows written under an older
// label still decrypt after KEY_VERSION changes for a key rotation.
const aad = (plugin: string, name: string, version: number) => enc.encode(`opensignoff-vault-v${version}\n${plugin}\n${name}`);

// A secret the vault refuses to store. The message is fixed text: it never
// quotes the secret, a character of it or a position in it.
export class VaultInputError extends Error {}

// Control and format characters: C0 controls (NUL, tab, LF, CR and the rest),
// DEL, C1 controls (all Cc), format characters such as bidi controls and
// zero-width characters (Cf), and the line and paragraph separators U+2028
// and U+2029 (Zl, Zp, not covered by Cc or Cf). A secret travels as an HTTP
// header value, where these cannot be sent (workerd answers "Invalid header
// value"), and some of them hide what was pasted. Issue #52.
const HIDDEN_IN_SECRET = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

export const SECRET_HIDDEN_CHARS_MESSAGE =
  "This key contains a line break, tab or other hidden character, so it could never be sent. Copy the key again without spaces or line breaks around it and paste it again.";

// The checks a secret must pass before it is stored. Throws VaultInputError.
export function checkSecret(secret: unknown): asserts secret is string {
  if (typeof secret !== "string" || secret === "" || secret.length > 8192) throw new VaultInputError("A key must be 1 to 8192 characters.");
  if (HIDDEN_IN_SECRET.test(secret)) throw new VaultInputError(SECRET_HIDDEN_CHARS_MESSAGE);
}

export async function putSecret(env: KernelEnv, plugin: string, name: string, secret: string, by: { userId: string }): Promise<void> {
  checkSecret(secret);
  await storeValue(env, plugin, name, secret, by);
}

async function seal(env: KernelEnv, plugin: string, name: string, value: string): Promise<{ iv: string; ct: string }> {
  const key = await vaultKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad(plugin, name, KEY_VERSION) }, key, enc.encode(value)));
  return { iv: b64(iv), ct: b64(ct) };
}

// Whether a vault value is a JSON record (a key of a kind other than a plain
// secret, such as an OAuth 2.0 client, issue #352). The gateway never sends
// one as a plain key, and a plain key may not be one.
export function isRecordValue(value: unknown): boolean {
  if (typeof value !== "string" || !value.trimStart().startsWith("{")) return false;
  try {
    const v = JSON.parse(value);
    return v !== null && typeof v === "object" && !Array.isArray(v);
  } catch {
    return false;
  }
}

// Stores a value the caller has checked: an OAuth 2.0 credential's JSON
// (issue #352), each of whose parts passed checkSecret.
export async function storeValue(env: KernelEnv, plugin: string, name: string, value: string, by: { userId: string }): Promise<void> {
  await (await storeStatement(env, plugin, name, value, by)).run();
}
// The same write as a statement, for a caller's D1 batch.
export async function storeStatement(env: KernelEnv, plugin: string, name: string, value: string, by: { userId: string }): Promise<D1PreparedStatement> {
  const { iv, ct } = await seal(env, plugin, name, value);
  const db = await database(env);
  return db
    .prepare(
      "INSERT INTO vault (plugin, name, iv, ciphertext, key_version, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (plugin, name) DO UPDATE SET iv = excluded.iv, ciphertext = excluded.ciphertext, key_version = excluded.key_version, updated_at = excluded.updated_at, updated_by = excluded.updated_by",
    )
    .bind(plugin, name, iv, ct, KEY_VERSION, new Date().toISOString(), by.userId);
}

// A stored value that does not decrypt under this deploy's key (VAULT_KEY
// changed, or the row was changed), as against a D1 error.
export class VaultSealError extends Error {}

// The plaintext secret, or null when it was never connected. Throws when
// the key is missing or the ciphertext does not decrypt under this plugin
// and name.
export async function readSecret(env: KernelEnv, plugin: string, name: string): Promise<string | null> {
  return (await readSecretRow(env, plugin, name))?.value ?? null;
}

// The plaintext with the stored ciphertext, which replaceValue takes so it
// changes the row only if nothing else changed it meanwhile.
export async function readSecretRow(env: KernelEnv, plugin: string, name: string): Promise<{ value: string; ciphertext: string } | null> {
  const db = await database(env);
  const row = await db.prepare("SELECT iv, ciphertext, key_version FROM vault WHERE plugin = ? AND name = ?").bind(plugin, name).first<{ iv: string; ciphertext: string; key_version: number }>();
  if (!row) return null;
  const key = await vaultKey(env);
  try {
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(row.iv), additionalData: aad(plugin, name, row.key_version) }, key, unb64(row.ciphertext));
    return { value: new TextDecoder().decode(pt), ciphertext: row.ciphertext };
  } catch {
    throw new VaultSealError(`credential ${name} of plugin ${plugin} could not be decrypted`);
  }
}

// Replaces a stored value only while the row still holds `ciphertext` (a
// refreshed OAuth 2.0 access token, issue #352), keeping who connected it and
// when. False when the row changed or is gone.
export async function replaceValue(env: KernelEnv, plugin: string, name: string, ciphertext: string, value: string): Promise<boolean> {
  const { iv, ct } = await seal(env, plugin, name, value);
  const db = await database(env);
  const r = await db.prepare("UPDATE vault SET iv = ?, ciphertext = ?, key_version = ? WHERE plugin = ? AND name = ? AND ciphertext = ?").bind(iv, ct, KEY_VERSION, plugin, name, ciphertext).run();
  return r.meta.changes > 0;
}

// Every value of one owner whose name starts with `prefix` (the key ring,
// key-ring.ts), in the order they were stored. A row that does not decrypt
// under this deploy's key is left out and logged by name, never by value.
export async function readValuesNamed(env: Pick<KernelEnv, "DB" | "VAULT_KEY">, plugin: string, prefix: string): Promise<string[]> {
  const db = await database(env);
  const rows = (
    await db
      .prepare("SELECT name, iv, ciphertext, key_version FROM vault WHERE plugin = ? AND substr(name, 1, ?) = ? ORDER BY updated_at, name")
      .bind(plugin, prefix.length, prefix)
      .all<{ name: string; iv: string; ciphertext: string; key_version: number }>()
  ).results;
  if (!rows.length) return [];
  const key = await vaultKey(env);
  const out: string[] = [];
  for (const row of rows) {
    try {
      const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(row.iv), additionalData: aad(plugin, row.name, row.key_version) }, key, unb64(row.ciphertext));
      out.push(new TextDecoder().decode(pt));
    } catch {
      console.error(`opensignoff: vault entry ${row.name} of ${plugin} could not be decrypted with this deploy's VAULT_KEY; it is ignored`);
    }
  }
  return out;
}

export async function deleteSecret(env: KernelEnv, plugin: string, name: string): Promise<boolean> {
  const db = await database(env);
  return (await db.prepare("DELETE FROM vault WHERE plugin = ? AND name = ?").bind(plugin, name).run()).meta.changes > 0;
}

// Which credentials are connected, with when and by whom. Never the secret.
export async function listSecrets(env: KernelEnv, plugin: string): Promise<{ name: string; updatedAt: string; updatedBy: string }[]> {
  const db = await database(env);
  const rows = (await db.prepare("SELECT name, updated_at, updated_by FROM vault WHERE plugin = ? ORDER BY name").bind(plugin).all<{ name: string; updated_at: string; updated_by: string }>()).results;
  return rows.map((r) => ({ name: r.name, updatedAt: r.updated_at, updatedBy: r.updated_by }));
}
