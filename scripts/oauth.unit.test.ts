// Issue #352: OAuth 2.0 credentials (worker/kernel/oauth.ts) and the
// gateway's use of them (gateway.ts), in Node on a node:sqlite stand-in for
// D1 with fetch replaced. Generic, so the endpoints here are example ones;
// catalog/backup-google-drive/tests covers the same path in a Worker.
import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { gatewayFetch } from "../worker/kernel/gateway.ts";
import { oauth2AccessToken, oauth2Value } from "../worker/kernel/oauth.ts";
import { readSecret, storeValue, putSecret, VaultInputError } from "../worker/kernel/vault.ts";
import { fakeD1 } from "./fake-d1.ts";

const KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 7)).toString("base64");
const by = { userId: "u1" };
const TOKEN_URL = "https://auth.example.com/oauth/token";
const API = "api.example.com";
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

type Seen = { url: string; headers: Headers; body: string };
// Replaces fetch: the token endpoint answers `token(seen)`, the API `api(seen)`.
function fake(token: (s: Seen) => Response | Promise<Response>, api: (s: Seen) => Response = () => new Response("ok")) {
  const seen: Seen[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const s: Seen = { url: String(input), headers: new Headers(init?.headers), body: typeof init?.body === "string" ? init.body : "" };
    seen.push(s);
    return s.url.startsWith(TOKEN_URL) ? token(s) : api(s);
  }) as typeof fetch;
  return seen;
}
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });

async function setup(decl: { tokenUrl: string; clientAuth?: "body" | "basic" } = { tokenUrl: TOKEN_URL }) {
  const env = { DB: fakeD1(), VAULT_KEY: KEY } as any;
  await storeValue(env, "plug", "svc", oauth2Value({ clientId: "id one", clientSecret: "secret:1", refreshToken: "r-1" }), by);
  const http = { allowedHosts: [API], credentials: [{ name: "svc", description: "x", hosts: [API], oauth2: decl }] };
  return { env, decl, http };
}
const stored = async (env: any) => JSON.parse((await readSecret(env, "plug", "svc"))!);

describe("OAuth 2.0 credentials", () => {
  test("the three parts are required and checked like any key", () => {
    assert.throws(() => oauth2Value({ clientId: "a", clientSecret: "b" }), (e: unknown) => e instanceof VaultInputError && /refresh token is required/.test(e.message));
    assert.throws(() => oauth2Value({ clientId: "a", clientSecret: "b\nc", refreshToken: "r" }), (e: unknown) => e instanceof VaultInputError && /client secret/.test(e.message) && !e.message.includes("b\nc"));
  });

  test("body client authentication by default; the token is kept and reused until near its expiry", async () => {
    const { env, decl } = await setup();
    const seen = fake(() => json({ access_token: `at-${Date.now()}`, expires_in: 3600, token_type: "Bearer" }));
    const now = Date.now();
    const a = await oauth2AccessToken(env, "plug", "svc", decl, { now });
    assert.equal(await oauth2AccessToken(env, "plug", "svc", decl, { now: now + 3_000_000 }), a, "reused");
    assert.equal(seen.length, 1);
    const form = new URLSearchParams(seen[0].body);
    assert.deepEqual(Object.fromEntries(form), { grant_type: "refresh_token", refresh_token: "r-1", client_id: "id one", client_secret: "secret:1" });
    assert.equal(seen[0].headers.get("authorization"), null);
    // Within a minute of expiry: a new one.
    await oauth2AccessToken(env, "plug", "svc", decl, { now: now + 3_550_000 });
    assert.equal(seen.length, 2);
  });

  test("basic client authentication sends the id and secret form-encoded in Authorization, not in the body", async () => {
    const { env } = await setup();
    const seen = fake(() => json({ access_token: "at-basic", expires_in: 60 }));
    await oauth2AccessToken(env, "plug", "svc", { tokenUrl: TOKEN_URL, clientAuth: "basic" });
    assert.equal(seen[0].headers.get("authorization"), `Basic ${Buffer.from("id+one:secret%3A1").toString("base64")}`);
    assert.deepEqual(Object.fromEntries(new URLSearchParams(seen[0].body)), { grant_type: "refresh_token", refresh_token: "r-1" });
  });

  test("a rotated refresh token is kept; who connected it and when do not change", async () => {
    const { env, decl } = await setup();
    const before = (await env.DB.prepare("SELECT updated_at, updated_by FROM vault").first()) as Record<string, unknown>;
    fake(() => json({ access_token: "at-1", expires_in: 3600, refresh_token: "r-2" }));
    await oauth2AccessToken(env, "plug", "svc", decl);
    const s = await stored(env);
    assert.equal(s.refreshToken, "r-2");
    assert.equal(s.accessToken, "at-1");
    assert.deepEqual(await env.DB.prepare("SELECT updated_at, updated_by FROM vault").first(), before);
  });

  test("a refresh never overwrites the Owner connecting the key again meanwhile; its token is still used", async () => {
    const { env, decl } = await setup();
    fake(async () => {
      await storeValue(env, "plug", "svc", oauth2Value({ clientId: "id two", clientSecret: "secret-2", refreshToken: "r-new" }), by);
      return json({ access_token: "at-raced", expires_in: 3600, refresh_token: "r-rotated" });
    });
    assert.equal(await oauth2AccessToken(env, "plug", "svc", decl), "at-raced");
    const s = await stored(env);
    assert.deepEqual([s.clientId, s.refreshToken, s.accessToken], ["id two", "r-new", undefined]);
  });

  test("through the gateway: the access token is sent; a 401 gets one new token and one more try", async () => {
    const { env, http } = await setup();
    let n = 0;
    const seen = fake(
      () => json({ access_token: `at-${++n}`, expires_in: 3600 }),
      (s) => (s.headers.get("authorization") === "Bearer at-1" ? new Response("expired", { status: 401 }) : new Response(`hello ${s.headers.get("authorization")}`)),
    );
    const r = await gatewayFetch(env, "plug", http as any, { url: `https://${API}/v1/thing`, method: "GET", credential: "svc" });
    assert.equal(r.status, 200);
    assert.equal(r.body.text, "hello Bearer at-2");
    assert.deepEqual(seen.map((s) => new URL(s.url).host), ["auth.example.com", API, "auth.example.com", API]);
    // A second 401 is returned as it is, with no third token.
    const again = fake(() => json({ access_token: "at-x", expires_in: 3600 }), () => new Response("no", { status: 401 }));
    assert.equal((await gatewayFetch(env, "plug", http as any, { url: `https://${API}/v1/thing`, method: "GET", credential: "svc" })).status, 401);
    assert.deepEqual(again.map((s) => new URL(s.url).host), [API, "auth.example.com", API]);
  });

  test("an error from the token endpoint says its status and OAuth code, never its text or a secret", async () => {
    const { env, decl } = await setup();
    fake(() => json({ error: "invalid_grant", error_description: "token r-1 for secret:1 is revoked" }, 400));
    await assert.rejects(oauth2AccessToken(env, "plug", "svc", decl), (e: Error) => {
      assert.match(e.message, /answered 400 \(invalid_grant\)\. The refresh token was revoked or has expired\. Connect the key svc again on the plugin's page: About this plugin, Keys it uses\.$/);
      for (const s of ["r-1", "secret:1", "is revoked"]) assert.ok(!e.message.includes(s), s);
      return true;
    });
    fake(() => json({ access_token: "bad\r\nx", expires_in: 3600 }));
    await assert.rejects(oauth2AccessToken(env, "plug", "svc", decl), /cannot be sent in a header/);
  });

  test("a key stored as an OAuth 2.0 client is never sent as a plain key, and a plain key is not taken for a client", async () => {
    const { env } = await setup();
    const plain = { allowedHosts: [API], credentials: [{ name: "svc", description: "x", hosts: [API] }] };
    const seen = fake(() => json({}), () => new Response("ok"));
    await assert.rejects(gatewayFetch(env, "plug", plain as any, { url: `https://${API}/v1`, method: "GET", credential: "svc" }), /connected as a key of another kind/);
    assert.equal(seen.length, 0, "nothing was sent");
    await putSecret(env, "plug", "svc", "sk-plain", by);
    await assert.rejects(oauth2AccessToken(env, "plug", "svc", { tokenUrl: TOKEN_URL }), /not connected as an OAuth 2\.0 client/);
  });
});
