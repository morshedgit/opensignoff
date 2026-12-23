// Issue #406: OAuth sign-in for MCP clients (worker/kernel/mcp-oauth.ts,
// docs/mcp.md section 2). A client with no token discovers the
// authorization server from /mcp's 401, registers, sends the person to the
// authorize endpoint, gets a code after Allow on the shell's consent page,
// exchanges it with its PKCE verifier and calls tools as that person, with
// that person's role. Run with `npm test`.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { startKernel, type Started } from "./harness.ts";
import { api, type Session } from "./kit.ts";
import { readWranglerConfig } from "./predeploy-check.ts";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let marketer: Session;
let staff: Session;
let origin: string;
const clients: Client[] = [];

const REDIRECT = "http://127.0.0.1:9/callback";
const b64url = (b: Buffer) => b.toString("base64url");
// A client address per request, so the rate limit (OAUTH_GATE) counts only
// where a test means it to.
let ips = 0;
const ip = () => `198.51.100.${++ips % 250}`;
const REGISTRATION = { client_name: "Test AI", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] };

function pkce() {
  const verifier = b64url(randomBytes(32));
  return { verifier, challenge: b64url(createHash("sha256").update(verifier).digest()) };
}

async function register(name = "Test AI"): Promise<string> {
  const r = await k.request("POST", "/oauth/register", {
    headers: { "content-type": "application/json", "cf-connecting-ip": ip() },
    body: { ...REGISTRATION, client_name: name },
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.client_id;
}

type Started_ = { handle: string; binding: string; verifier: string; state: string };
// GET /oauth/authorize as the client sends the browser there. Answers the
// handle of the shell's consent page and the browser-binding cookie.
async function authorize(clientId: string, o: { pkce?: boolean } = {}): Promise<Started_> {
  const p = pkce();
  const state = b64url(randomBytes(8));
  const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, state, scope: "mcp", resource: `${origin}/mcp` });
  if (o.pkce !== false) q.set("code_challenge", p.challenge), q.set("code_challenge_method", "S256");
  const r = await k.request("GET", `/oauth/authorize?${q}`, { headers: { "cf-connecting-ip": ip() } });
  assert.equal(r.status, 302, JSON.stringify(r.body));
  const loc = r.headers.get("location") ?? "";
  const m = new RegExp(`^${origin.replace(/[.]/g, "\\.")}/#/authorize/(.+)$`).exec(loc);
  assert.ok(m, `the browser goes to the shell's consent page: ${loc}`);
  const binding = r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  assert.ok(binding.startsWith("__Host-oauth-consent"), binding);
  return { handle: decodeURIComponent(m[1]), binding, verifier: p.verifier, state };
}

async function decide(s: Session | null, a: Started_, decision: "allow" | "deny") {
  const cookie = [s?.cookie, a.binding].filter(Boolean).join("; ");
  return A.call("POST", "/oauth/consent", { body: { handle: a.handle, decision }, headers: { cookie } });
}

async function token(body: Record<string, string>) {
  return k.request("POST", "/oauth/token", { headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body).toString() });
}

// The whole flow for one user: register, authorize, Allow, code for tokens.
async function signIn(s: Session, name = "Test AI") {
  const clientId = await register(name);
  const a = await authorize(clientId);
  const facts = await A.call("GET", `/oauth/consent/${encodeURIComponent(a.handle)}`, { session: s });
  assert.equal(facts.status, 200, JSON.stringify(facts.body));
  const d = await decide(s, a, "allow");
  assert.equal(d.status, 200, JSON.stringify(d.body));
  const back = new URL(d.body.redirectTo);
  assert.equal(`${back.origin}${back.pathname}`, REDIRECT);
  assert.equal(back.searchParams.get("state"), a.state);
  const code = back.searchParams.get("code");
  assert.ok(code, d.body.redirectTo);
  const t = await token({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: a.verifier, resource: `${origin}/mcp` });
  assert.equal(t.status, 200, JSON.stringify(t.body));
  return { clientId, facts: facts.body, access: t.body.access_token as string, refresh: t.body.refresh_token as string };
}

async function connect(bearer: string): Promise<Client> {
  const client = new Client({ name: "opensignoff-oauth-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", k.url), { requestInit: { headers: { authorization: `Bearer ${bearer}` } } }));
  clients.push(client);
  return client;
}

async function tool(client: Client, name: string, args: Record<string, unknown> = {}) {
  const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  return { isError: r.isError === true, value: JSON.parse(r.content.map((c) => c.text).join("")) };
}

const rawMcp = (authorization?: string) =>
  k.request("POST", "/mcp", {
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(authorization ? { authorization } : {}) },
    body: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
  });

before(async () => {
  k = await startKernel();
  A = api(k);
  origin = k.url.origin;
  owner = await A.setup();
  marketer = await A.addUser(owner, "marketer", "marketer@example.test");
  staff = await A.addUser(owner, "staff", "staff@example.test");
});

after(async () => {
  for (const c of clients) await c.close().catch(() => {});
  await k?.stop();
});

describe("discovery", () => {
  test("/mcp without a token answers 401 naming the protected resource metadata", async () => {
    const r = await rawMcp();
    assert.equal(r.status, 401);
    const h = r.headers.get("www-authenticate") ?? "";
    assert.match(h, /^Bearer /);
    assert.ok(h.includes(`resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`), h);
    assert.ok(h.includes('scope="mcp"'), h);
    // A wrong token says so too.
    const bad = await rawMcp("Bearer not-a-token");
    assert.equal(bad.status, 401);
    assert.match(bad.headers.get("www-authenticate") ?? "", /error="invalid_token"/);
  });

  test("the protected resource metadata names /mcp and this server as its authorization server", async () => {
    for (const path of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"]) {
      const r = await k.request("GET", path);
      assert.equal(r.status, 200, `${path}: ${JSON.stringify(r.body)}`);
      assert.equal(r.body.resource, `${origin}/mcp`, path);
      assert.deepEqual(r.body.authorization_servers, [origin], path);
    }
  });

  test("no CORS headers on the OAuth routes either: the Worker sends none", async () => {
    for (const [method, path] of [["GET", "/.well-known/oauth-authorization-server"], ["GET", "/.well-known/oauth-protected-resource/mcp"], ["POST", "/oauth/token"], ["OPTIONS", "/oauth/token"], ["POST", "/oauth/register"]]) {
      const r = await k.request(method, path, { headers: { origin: "https://elsewhere.example", "content-type": "application/x-www-form-urlencoded" }, body: method === "POST" ? "grant_type=x" : undefined });
      assert.deepEqual([...r.headers.keys()].filter((h) => h.startsWith("access-control-")), [], `${method} ${path}`);
    }
  });

  test("the authorization server metadata: authorize, token, registration, PKCE S256 only", async () => {
    const r = await k.request("GET", "/.well-known/oauth-authorization-server");
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.issuer, origin);
    assert.equal(r.body.authorization_endpoint, `${origin}/oauth/authorize`);
    assert.equal(r.body.token_endpoint, `${origin}/oauth/token`);
    assert.equal(r.body.registration_endpoint, `${origin}/oauth/register`);
    assert.deepEqual(r.body.code_challenge_methods_supported, ["S256"]);
    assert.ok(r.body.grant_types_supported.includes("refresh_token"));
  });

  test("registration gives a client id; a client without redirect URIs is refused", async () => {
    assert.ok(await register());
    const r = await k.request("POST", "/oauth/register", { headers: { "content-type": "application/json", "cf-connecting-ip": ip() }, body: { client_name: "x", redirect_uris: [] } });
    assert.equal(r.status, 400);
  });

  // The limiter counts in fixed windows aligned to the wall clock (a minute).
  // A burst that straddles a minute boundary is counted in two windows and
  // never reaches the limit, so a slow run would see 302 where 429 is
  // expected. The limit stays as it is; this runs the burst against a fresh
  // client address until one burst fits inside one window, which the test
  // checks with the clock on both sides of it.
  const WINDOW_MS = 60_000;
  async function inOneWindow<T>(burst: (address: string) => Promise<T>): Promise<T> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const address = ip();
      const first = Math.floor(Date.now() / WINDOW_MS);
      const out = await burst(address);
      if (Math.floor(Date.now() / WINDOW_MS) === first) return out;
    }
    throw new Error("a burst of requests never fit inside one minute window in 5 tries");
  }

  test("negative: registration and authorize are rate limited per client address (10 and 30 a minute), 429 with Retry-After", async () => {
    const reg = (address: string) => k.request("POST", "/oauth/register", { headers: { "content-type": "application/json", "cf-connecting-ip": address }, body: REGISTRATION });
    const regResult = await inOneWindow(async (address) => {
      const statuses: number[] = [];
      for (let i = 0; i < 11; i++) statuses.push((await reg(address)).status);
      const refused = await reg(address);
      return { statuses, refused };
    });
    assert.deepEqual(regResult.statuses, [...Array(10).fill(201), 429]);
    assert.equal(regResult.refused.status, 429);
    assert.equal(regResult.refused.headers.get("retry-after"), "60");
    // Another address is counted on its own.
    assert.ok(await register());
    const clientId = await register();
    const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, scope: "mcp", code_challenge: pkce().challenge, code_challenge_method: "S256" });
    const codes = await inOneWindow(async (address) => {
      const out: number[] = [];
      for (let i = 0; i < 31; i++) out.push((await k.request("GET", `/oauth/authorize?${q}`, { headers: { "cf-connecting-ip": address } })).status);
      return out;
    });
    assert.deepEqual(codes, [...Array(30).fill(302), 429]);
  });
});

describe("the code flow", () => {
  test("a Staff user signs in an AI app and it acts as them, with Staff permissions only", async () => {
    const s = await signIn(staff, "Staff's AI");
    assert.equal(s.facts.clientName, "Staff's AI");
    assert.equal(s.facts.redirectHost, "127.0.0.1");
    assert.equal(s.facts.redirectIsLoopback, true);
    assert.deepEqual(s.facts.user, { name: "staff", email: "staff@example.test", role: "staff" });
    const c = await connect(s.access);
    const me = await tool(c, "whoami");
    assert.equal(me.isError, false, JSON.stringify(me.value));
    assert.equal(me.value.userId, staff.user.id);
    assert.equal(me.value.role, "staff");
    const names = (await c.listTools()).tools.map((t) => t.name);
    assert.ok(names.includes("whoami"));
    assert.ok(!names.includes("request_install"), "an Owner-only tool is not listed");
    assert.ok(!names.includes("preview_plugin"), "an Owner and Marketer tool is not listed");
    const refused = await tool(c, "request_install", {});
    assert.equal(refused.isError, true);
    assert.equal(refused.value.error.code, "auth.forbidden");
    // Listed beside MCP tokens: their own list, and the Owner's list of all.
    const mine = await A.get("/mcp/grants", staff);
    assert.equal(mine.status, 200);
    assert.equal(mine.body.grants.length, 1);
    assert.equal(mine.body.grants[0].label, "Staff's AI");
    assert.equal(mine.body.grants[0].clientId, s.clientId);
    assert.equal(mine.body.grants[0].mayApprove, false);
    const all = await A.get("/mcp/tokens", owner);
    assert.ok(all.body.tokens.some((t: { id: string; clientId: string | null }) => t.id === mine.body.grants[0].id && t.clientId === s.clientId));
    // Approving is never granted through OAuth.
    const sw = await A.post(`/mcp/tokens/${mine.body.grants[0].id}/approve-switch`, { mayApprove: true }, owner);
    assert.equal(sw.status, 404, JSON.stringify(sw.body));
  });

  test("an Owner's sign-in acts with the Owner's role", async () => {
    const s = await signIn(owner);
    const c = await connect(s.access);
    assert.equal((await tool(c, "whoami")).value.role, "owner");
    assert.ok((await c.listTools()).tools.some((t) => t.name === "request_install"));
  });

  test("the consent page and the decision need a session", async () => {
    const a = await authorize(await register());
    assert.equal((await A.call("GET", `/oauth/consent/${encodeURIComponent(a.handle)}`)).status, 401);
    assert.equal((await decide(null, a, "allow")).status, 401);
    // Without the browser's binding cookie the handle is refused.
    const r = await A.call("POST", "/oauth/consent", { body: { handle: a.handle, decision: "allow" }, session: staff });
    assert.equal(r.status, 409, JSON.stringify(r.body));
  });

  test("Deny sends the browser back with access_denied, and the page cannot be used again", async () => {
    const a = await authorize(await register());
    const d = await decide(marketer, a, "deny");
    assert.equal(d.status, 200, JSON.stringify(d.body));
    const back = new URL(d.body.redirectTo);
    assert.equal(back.searchParams.get("error"), "access_denied");
    assert.equal(back.searchParams.get("state"), a.state);
    assert.equal(back.searchParams.get("code"), null);
    assert.equal((await decide(marketer, a, "allow")).status, 409);
    assert.equal((await A.get("/mcp/grants", marketer)).body.grants.length, 0);
  });

  test("a request without PKCE goes back with invalid_request", async () => {
    const clientId = await register();
    const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, state: "s1", scope: "mcp" });
    const r = await k.request("GET", `/oauth/authorize?${q}`);
    assert.equal(r.status, 302);
    const back = new URL(r.headers.get("location") ?? "");
    assert.equal(`${back.origin}${back.pathname}`, REDIRECT);
    assert.equal(back.searchParams.get("error"), "invalid_request");
  });

  test("a wrong PKCE verifier gets no token", async () => {
    const clientId = await register();
    const a = await authorize(clientId);
    const d = await decide(marketer, a, "allow");
    const code = new URL(d.body.redirectTo).searchParams.get("code")!;
    const t = await token({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: pkce().verifier, resource: `${origin}/mcp` });
    assert.equal(t.status, 400, JSON.stringify(t.body));
    assert.equal(t.body.error, "invalid_grant");
  });

  test("refresh gives a new access token that works", async () => {
    const s = await signIn(marketer);
    const t = await token({ grant_type: "refresh_token", refresh_token: s.refresh, client_id: s.clientId });
    assert.equal(t.status, 200, JSON.stringify(t.body));
    assert.notEqual(t.body.access_token, s.access);
    const c = await connect(t.body.access_token);
    assert.equal((await tool(c, "whoami")).value.userId, marketer.user.id);
  });
});

describe("ending a grant", () => {
  test("revoked by its user: /mcp refuses the token and refresh fails", async () => {
    const s = await signIn(staff, "To revoke");
    assert.equal((await rawMcp(`Bearer ${s.access}`)).status, 200);
    const id = (await A.get("/mcp/grants", staff)).body.grants.find((g: { label: string; revokedAt: string | null }) => g.label === "To revoke" && g.revokedAt === null).id;
    // Another non-Owner cannot revoke it.
    assert.equal((await A.post(`/mcp/grants/${id}/revoke`, {}, marketer)).status, 404);
    const r = await A.post(`/mcp/grants/${id}/revoke`, {}, staff);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await rawMcp(`Bearer ${s.access}`)).status, 401);
    const t = await token({ grant_type: "refresh_token", refresh_token: s.refresh, client_id: s.clientId });
    assert.equal(t.status, 400, JSON.stringify(t.body));
  });

  test("revoked by an Owner on the MCP tokens page", async () => {
    const s = await signIn(marketer, "Owner revokes");
    const id = (await A.get("/mcp/grants", marketer)).body.grants.find((g: { label: string; revokedAt: string | null }) => g.label === "Owner revokes" && g.revokedAt === null).id;
    assert.equal((await A.post(`/mcp/tokens/${id}/revoke`, {}, owner)).status, 200);
    assert.equal((await rawMcp(`Bearer ${s.access}`)).status, 401);
  });

  test("the user is disabled: /mcp refuses, refresh fails, and Enable does not bring it back", async () => {
    const extra = await A.addUser(owner, "staff", "staff2@example.test");
    const s = await signIn(extra);
    assert.equal((await rawMcp(`Bearer ${s.access}`)).status, 200);
    assert.equal((await A.post(`/users/${extra.user.id}/disable`, {}, owner)).status, 200);
    assert.equal((await rawMcp(`Bearer ${s.access}`)).status, 401);
    assert.equal((await token({ grant_type: "refresh_token", refresh_token: s.refresh, client_id: s.clientId })).status, 400);
    assert.equal((await A.post(`/users/${extra.user.id}/enable`, {}, owner)).status, 200);
    assert.equal((await rawMcp(`Bearer ${s.access}`)).status, 401);
  });

  test("issue #409: the library's grant of a disabled user is deleted by the sweep (the cron's), and a live one is kept", async () => {
    const gone = await A.addUser(owner, "staff", "staff3@example.test");
    const a = await signIn(gone, "Sweep gone");
    const live = await signIn(staff, "Sweep live");
    assert.equal((await A.post(`/users/${gone.user.id}/disable`, {}, owner)).status, 200);
    const first = await k.post("/test/oauth/sweep", {});
    assert.equal(first.body.ended, 1, JSON.stringify(first.body));
    assert.equal((await k.post("/test/oauth/sweep", {})).body.ended, 0);
    // The grant itself is gone, not only refused by its row: refresh finds no grant.
    assert.equal((await token({ grant_type: "refresh_token", refresh_token: a.refresh, client_id: a.clientId })).status, 400);
    assert.equal((await rawMcp(`Bearer ${live.access}`)).status, 200);
    assert.equal((await token({ grant_type: "refresh_token", refresh_token: live.refresh, client_id: live.clientId })).status, 200);
  });

  test("issue #490: a run reads a second bulk batch (100 keys skipped first), ends at most the cap of 40, and stays under 250 KV operations", async () => {
    const live = await signIn(staff, "Sweep cap live");
    await k.post("/test/oauth/sweep", {}); // dead grants of earlier tests first
    assert.equal((await k.post("/test/oauth/seed-grants", { skipped: 110, dead: 130 })).status, 200);
    const runs: { ended: number; kvOps: number }[] = [];
    for (let i = 0; i < 6; i++) {
      runs.push((await k.post("/test/oauth/sweep", {})).body);
      if (runs[i].ended === 0) break;
    }
    // Batch 1 is all skipped (the seeded 110 sort first), the ended ones come from batch 2.
    assert.deepEqual(runs.map((r) => r.ended), [40, 40, 40, 10, 0], JSON.stringify(runs));
    for (const r of runs) assert.ok(r.kvOps <= 250, `KV operations ${r.kvOps}`);
    assert.equal((await rawMcp(`Bearer ${live.access}`)).status, 200);
    assert.equal((await token({ grant_type: "refresh_token", refresh_token: live.refresh, client_id: live.clientId })).status, 200);
  });
});

describe("MCP tokens are unchanged", () => {
  test("a token from the MCP tokens page still works in all three forms", async () => {
    const r = await A.post("/mcp/tokens", { userId: marketer.user.id, label: "pasted" }, owner);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    for (const h of [`Bearer ${r.body.token}`, r.body.token, `Bearer Bearer ${r.body.token}`]) assert.equal((await rawMcp(h)).status, 200, h);
    const c = await connect(r.body.token);
    assert.equal((await tool(c, "whoami")).value.userId, marketer.user.id);
  });
});

describe("a deploy without OAUTH_GATE", () => {
  let bare: Started;
  let dir: string;
  before(async () => {
    const root = fileURLToPath(new URL("..", import.meta.url));
    const c = (await readWranglerConfig(join(root, "wrangler.jsonc"))) as Record<string, any>;
    delete c.$schema;
    c.ratelimits = c.ratelimits.filter((r: { name: string }) => r.name !== "OAUTH_GATE");
    c.main = join(root, c.main);
    c.assets = { ...c.assets, directory: join(root, c.assets.directory) };
    dir = mkdtempSync(join(tmpdir(), "os-oauth-"));
    writeFileSync(join(dir, "wrangler.json"), JSON.stringify(c));
    bare = await startKernel({ config: join(dir, "wrangler.json") });
  });
  after(async () => {
    await bare?.stop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test("issue #409, negative: registration and authorize fail closed with 503 and write nothing; the rest still answers", async () => {
    const reg = await bare.request("POST", "/oauth/register", { headers: { "content-type": "application/json" }, body: REGISTRATION });
    assert.equal(reg.status, 503, JSON.stringify(reg.body));
    const auth = await bare.request("GET", "/oauth/authorize?response_type=code&client_id=x");
    assert.equal(auth.status, 503);
    assert.equal((await bare.request("GET", "/.well-known/oauth-authorization-server")).status, 200);
  });
});

describe("a deploy without OAUTH_KV", () => {
  let bare: Started;
  let dir: string;
  before(async () => {
    // wrangler.jsonc without the KV binding, paths made absolute.
    const root = fileURLToPath(new URL("..", import.meta.url));
    const c = (await readWranglerConfig(join(root, "wrangler.jsonc"))) as Record<string, any>;
    delete c.$schema;
    delete c.kv_namespaces;
    c.main = join(root, c.main);
    c.assets = { ...c.assets, directory: join(root, c.assets.directory) };
    dir = mkdtempSync(join(tmpdir(), "os-oauth-"));
    writeFileSync(join(dir, "wrangler.json"), JSON.stringify(c));
    bare = await startKernel({ config: join(dir, "wrangler.json") });
  });
  after(async () => {
    await bare?.stop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test("negative: every OAuth route answers 503, never 404; /mcp still answers 401", async () => {
    for (const [method, path] of [["GET", "/.well-known/oauth-protected-resource/mcp"], ["GET", "/.well-known/oauth-authorization-server"], ["POST", "/oauth/register"], ["GET", "/oauth/authorize"], ["POST", "/oauth/token"]] as const) {
      const r = await bare.request(method, path);
      assert.equal(r.status, 503, `${method} ${path}`);
    }
    const r = await bare.request("POST", "/mcp", { headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} } });
    assert.equal(r.status, 401);
    assert.match(r.headers.get("www-authenticate") ?? "", /^Bearer realm="opensignoff", error="invalid_token"$/);
  });
});
