// Pure Node unit tests of the vault (worker/kernel/vault.ts) on a node:sqlite
// stand-in for D1. The Worker tests (scripts/kernel.test.ts) cover the same
// module on real D1 through the API and the gateway.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ownWebsite, WEBSITE, websiteAddress } from "../worker/kernel/gateway.ts";
import { putSecret, readSecret, VaultInputError } from "../worker/kernel/vault.ts";
import { fakeD1 } from "./fake-d1.ts";

const KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1)).toString("base64");
const OTHER_KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => 200 - i)).toString("base64");
const SECRET = "sk_live_vault_unit_secret";
const by = { userId: "u1" };

function envWith(key: string | undefined, db = fakeD1()) {
  return { DB: db, VAULT_KEY: key } as any;
}

describe("vault", () => {
  test("a stored secret round-trips and is not stored in plain text", async () => {
    const env = envWith(KEY);
    await putSecret(env, "plug", "api-key", SECRET, by);
    assert.equal(await readSecret(env, "plug", "api-key"), SECRET);
    const rows = env.DB.raw.prepare("SELECT * FROM vault").all();
    assert.equal(rows.length, 1);
    assert.doesNotMatch(JSON.stringify(rows), /sk_live/);
    assert.equal(await readSecret(env, "plug", "missing"), null);
  });

  test("negative: a secret with a control or hidden character is refused before anything is stored (issue #52)", async () => {
    const env = envWith(KEY);
    for (const ch of ["\n", "\r", "\u0000", "\t", "\u007f", "\u0085", "\u2028", "\u2029", "\u202e", "\u2066", "\u200b", "\ufeff", "\u00ad"]) {
      await assert.rejects(putSecret(env, "plug", "api-key", `${SECRET}${ch}x`, by), (err: unknown) => {
        assert.ok(err instanceof VaultInputError, String(err));
        assert.ok(!(err as Error).message.includes(SECRET), "the message quotes the secret");
        return true;
      }, `U+${ch.codePointAt(0)!.toString(16).padStart(4, "0")} was accepted`);
    }
    // Refused before the database was even opened.
    assert.equal(env.DB.raw.prepare("SELECT name FROM sqlite_master WHERE name = 'vault'").all().length, 0);
    // Ordinary key characters still pass.
    await putSecret(env, "plug", "api-key", "sk_live-AZaz09._~+/=", by);
    assert.equal(await readSecret(env, "plug", "api-key"), "sk_live-AZaz09._~+/=");
  });

  test("each write uses a fresh IV", async () => {
    const env = envWith(KEY);
    await putSecret(env, "plug", "a", SECRET, by);
    const iv1 = env.DB.raw.prepare("SELECT iv FROM vault").get().iv;
    await putSecret(env, "plug", "a", SECRET, by);
    const iv2 = env.DB.raw.prepare("SELECT iv FROM vault").get().iv;
    assert.notEqual(iv1, iv2);
  });

  test("a website an Owner names may have a name in any alphabet, never a number for an address", () => {
    assert.equal(websiteAddress("https://пример.рф/feed.xml"), "https://xn--e1afmkfd.xn--p1ai/feed.xml");
    for (const bad of ["https://127.0.0.1/feed.xml", "https://localhost/", "https://[::1]/", "http://example.com/"]) assert.throws(() => websiteAddress(bad), Error, bad);
  });

  test("negative: a ciphertext moved to another plugin or name does not decrypt", async () => {
    const env = envWith(KEY);
    await putSecret(env, "plug", "api-key", SECRET, by);
    env.DB.raw.exec("INSERT INTO vault SELECT 'evil', name, iv, ciphertext, key_version, updated_at, updated_by FROM vault WHERE plugin = 'plug'");
    env.DB.raw.exec("INSERT INTO vault SELECT plugin, 'other', iv, ciphertext, key_version, updated_at, updated_by FROM vault WHERE plugin = 'plug' AND name = 'api-key'");
    await assert.rejects(readSecret(env, "evil", "api-key"), /could not be decrypted/);
    await assert.rejects(readSecret(env, "plug", "other"), /could not be decrypted/);
  });

  test("a row decrypts under its own key_version label, so the label can change for a rotation", async () => {
    const env = envWith(KEY);
    await putSecret(env, "plug", "seed", SECRET, by);
    const key = await crypto.subtle.importKey("raw", Buffer.from(KEY, "base64"), "AES-GCM", false, ["encrypt"]);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const aad = new TextEncoder().encode("opensignoff-vault-v7\nplug\nold");
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad }, key, new TextEncoder().encode("old-secret")));
    env.DB.raw.prepare("INSERT INTO vault (plugin, name, iv, ciphertext, key_version, updated_at, updated_by) VALUES (?, ?, ?, ?, 7, ?, ?)").run("plug", "old", Buffer.from(iv).toString("base64"), Buffer.from(ct).toString("base64"), new Date().toISOString(), "u1");
    assert.equal(await readSecret(env, "plug", "old"), "old-secret");
    env.DB.raw.exec("UPDATE vault SET key_version = 1 WHERE name = 'old'");
    await assert.rejects(readSecret(env, "plug", "old"), /could not be decrypted/, "the label is checked");
    // A website an Owner named (gateway.ts) is then as if not set, so it can
    // be given again and the plugin's other websites still answer.
    await env.DB.prepare("UPDATE vault SET name = ? WHERE name = ?").bind(WEBSITE, "old").run();
    assert.equal(await ownWebsite(env as never, "plug", { allowedHosts: [], website: { label: "Your blog" } }), null);
  });

  test("negative: a different key does not decrypt", async () => {
    const db = fakeD1();
    await putSecret(envWith(KEY, db), "plug", "api-key", SECRET, by);
    await assert.rejects(readSecret(envWith(OTHER_KEY, db), "plug", "api-key"), /could not be decrypted/);
  });

  test("negative: without VAULT_KEY, or with a key of the wrong size, nothing is stored or read", async () => {
    const db = fakeD1();
    await putSecret(envWith(KEY, db), "plug", "api-key", SECRET, by);
    for (const key of [undefined, "", Buffer.from("short").toString("base64"), "not base64 !!"]) {
      await assert.rejects(putSecret(envWith(key, db), "plug", "x", SECRET, by), /VAULT_KEY/);
      await assert.rejects(readSecret(envWith(key, db), "plug", "api-key"), /VAULT_KEY/);
    }
    assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM vault").get().n, 1);
  });
});
