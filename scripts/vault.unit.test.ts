// Pure Node unit tests of the vault (worker/kernel/vault.ts) on a node:sqlite
// stand-in for D1. The Worker tests (scripts/kernel.test.ts) cover the same
// module on real D1 through the API and the gateway.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { putSecret, readSecret } from "../worker/kernel/vault.ts";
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

  test("each write uses a fresh IV", async () => {
    const env = envWith(KEY);
    await putSecret(env, "plug", "a", SECRET, by);
    const iv1 = env.DB.raw.prepare("SELECT iv FROM vault").get().iv;
    await putSecret(env, "plug", "a", SECRET, by);
    const iv2 = env.DB.raw.prepare("SELECT iv FROM vault").get().iv;
    assert.notEqual(iv1, iv2);
  });

  test("negative: a ciphertext moved to another plugin or name does not decrypt", async () => {
    const env = envWith(KEY);
    await putSecret(env, "plug", "api-key", SECRET, by);
    env.DB.raw.exec("INSERT INTO vault SELECT 'evil', name, iv, ciphertext, key_version, updated_at, updated_by FROM vault WHERE plugin = 'plug'");
    env.DB.raw.exec("INSERT INTO vault SELECT plugin, 'other', iv, ciphertext, key_version, updated_at, updated_by FROM vault WHERE plugin = 'plug' AND name = 'api-key'");
    await assert.rejects(readSecret(env, "evil", "api-key"), /could not be decrypted/);
    await assert.rejects(readSecret(env, "plug", "other"), /could not be decrypted/);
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
