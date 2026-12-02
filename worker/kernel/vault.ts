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

export async function putSecret(env: KernelEnv, plugin: string, name: string, secret: string, by: { userId: string }): Promise<void> {
  if (typeof secret !== "string" || secret === "" || secret.length > 8192) throw new Error("a secret must be 1 to 8192 characters");
  const key = await vaultKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad(plugin, name, KEY_VERSION) }, key, enc.encode(secret)));
  const db = await database(env);
  await db
    .prepare(
      "INSERT INTO vault (plugin, name, iv, ciphertext, key_version, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (plugin, name) DO UPDATE SET iv = excluded.iv, ciphertext = excluded.ciphertext, key_version = excluded.key_version, updated_at = excluded.updated_at, updated_by = excluded.updated_by",
    )
    .bind(plugin, name, b64(iv), b64(ct), KEY_VERSION, new Date().toISOString(), by.userId)
    .run();
}

// The plaintext secret, or null when it was never connected. Throws when
// the key is missing or the ciphertext does not decrypt under this plugin
// and name.
export async function readSecret(env: KernelEnv, plugin: string, name: string): Promise<string | null> {
  const db = await database(env);
  const row = await db.prepare("SELECT iv, ciphertext, key_version FROM vault WHERE plugin = ? AND name = ?").bind(plugin, name).first<{ iv: string; ciphertext: string; key_version: number }>();
  if (!row) return null;
  const key = await vaultKey(env);
  try {
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(row.iv), additionalData: aad(plugin, name, row.key_version) }, key, unb64(row.ciphertext));
    return new TextDecoder().decode(pt);
  } catch {
    throw new Error(`credential ${name} of plugin ${plugin} could not be decrypted`);
  }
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
