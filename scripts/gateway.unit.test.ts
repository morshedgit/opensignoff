// Pure Node unit test (no Worker): prepareRequest is idempotent. The
// http.write performer prepares the stored request again and refuses to send
// unless the result equals what was stored (gateway.ts gatewayFetch with
// `expected`). That comparison is only honest if preparing an already
// prepared request gives the same request back. From the PR #13 re-review.
import assert from "node:assert/strict";
import { test } from "node:test";
import { prepareRequest, setCredentialHeader, type GatewayRequest } from "../worker/kernel/gateway.ts";

const http = {
  allowedHosts: ["api.partner.test", "*.cdn.partner.test"],
  credentials: [
    { name: "partner-key", description: "Key.", hosts: ["api.partner.test"] },
    { name: "api-key", description: "Key.", hosts: ["api.partner.test"], header: "X-Api-Key" },
  ],
};

const CASES: GatewayRequest[] = [
  { url: "https://api.partner.test/v1/items", method: "POST", body: "{}" },
  { url: "https://API.Partner.test./v1/../v2/a b?q=1#frag", method: "PUT", headers: { "X-Thing": "1", Accept: "application/json" } },
  { url: "https://api.partner.test/x\t\ny", method: "PATCH", headers: { Authorization: "Bearer plugin-set", Cookie: "a=b", "Content-Type": "text/plain" }, credential: "partner-key", body: "hi" },
  { url: "https://a.b.cdn.partner.test/", method: "DELETE" },
  { url: "https://api.partner.test/%7Euser?x=%20", method: "POST", headers: { "x-empty": "" } },
  { url: "https://api.partner.test/k", method: "POST", headers: { "X-Api-Key": "plugin-set", Authorization: "Bearer plugin-set" }, credential: "api-key" },
];

// Issue #14: a credential's own header carries the placeholder, replacing any
// value the plugin gave it; a stored manifest with a refused header sends nothing.
test("a credential with a custom header: placeholder in that header, no Authorization", () => {
  const { headers } = prepareRequest("p", http, { url: "https://api.partner.test/k", method: "GET", headers: { "x-api-key": "plugin-set" }, credential: "api-key" });
  assert.deepEqual(headers, { "x-api-key": "<credential api-key>" });
  const basic = { allowedHosts: ["api.partner.test"], credentials: [{ name: "b", description: "K.", hosts: ["api.partner.test"], scheme: "Basic" }] };
  assert.deepEqual(prepareRequest("p", basic, { url: "https://api.partner.test/k", method: "GET", credential: "b" }).headers, { authorization: "Basic <credential b>" });
  for (const header of ["Host", "cookie", "Content-Length", "proxy-authorization", "x-real-ip", "Accept", "Range", "If-Match", "content-language", "x-forwarded-port"]) {
    const bad = { allowedHosts: ["api.partner.test"], credentials: [{ name: "b", description: "K.", hosts: ["api.partner.test"], header }] };
    assert.throws(() => prepareRequest("p", bad, { url: "https://api.partner.test/k", method: "GET", credential: "b" }), /cannot be sent in the/, header);
  }
});

test("a secret with CR or LF fails without echoing the secret (issue #174)", () => {
  for (const secret of ["sk-live-abc\r\nX-Evil: 1", "sk-live-abc\nmore", "sk-live-abc\rmore", "sk-live-abc\u0000more"]) {
    for (const scheme of [undefined, "Bearer"]) {
      let message = "";
      try {
        setCredentialHeader(new Headers(), "partner-key", "authorization", scheme, secret);
      } catch (e) {
        message = String((e as Error).message);
      }
      assert.notEqual(message, "", JSON.stringify(secret));
      assert.ok(!message.includes("sk-live"), message);
    }
  }
  const ok = new Headers();
  setCredentialHeader(ok, "partner-key", "authorization", "Bearer", "sk-live-abc");
  assert.equal(ok.get("authorization"), "Bearer sk-live-abc");
});

test("prepareRequest on an already prepared request returns the same request", () => {
  for (const req of CASES) {
    const { host: _h1, ...once } = prepareRequest("p", http, req);
    const { host: _h2, ...twice } = prepareRequest("p", http, once as GatewayRequest);
    assert.deepEqual(twice, once, JSON.stringify(req));
    assert.equal(JSON.stringify(twice), JSON.stringify(once), "same key order too, since gatewayFetch compares JSON text");
  }
});

test("negative: the comparison would catch a change (a different prepared request is not equal)", () => {
  const { host: _h, ...once } = prepareRequest("p", http, CASES[0]);
  const { host: _h2, ...other } = prepareRequest("p", http, { ...CASES[0], body: "{ }" });
  assert.notEqual(JSON.stringify(other), JSON.stringify(once));
});

test("negative: header values with control characters and header names that are not tokens are refused", () => {
  const base = { url: "https://api.partner.test/x", method: "POST" as const };
  for (const v of ["a\r\nb", "a\nb", "a\u0001b", "a\u007fb", "a\u0000b", "a\tb"]) {
    assert.throws(() => prepareRequest("p", http, { ...base, headers: { "x-a": v } }), /control character/, JSON.stringify(v));
  }
  for (const name of ["x a", "x:a", "", "x\na", "x\u00e9"]) {
    assert.throws(() => prepareRequest("p", http, { ...base, headers: { [name]: "v" } }), /is not allowed/, JSON.stringify(name));
  }
});

// Issue #48: the gateway fetch has a time limit, the body read included.
test("gatewayFetch gives up on a server that is too slow, and works on a quick one", async () => {
  const { createServer } = await import("node:http");
  const { gatewayFetch, GATEWAY_TIMEOUT_MS } = await import("../worker/kernel/gateway.ts");
  assert.equal(GATEWAY_TIMEOUT_MS, 30_000);
  const server = createServer((req, res) => {
    if (req.url === "/slow") setTimeout(() => res.end("late"), 3000);
    else if (req.url === "/slow-body") { res.write("part"); setTimeout(() => res.end("late"), 3000); }
    else res.end("quick");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const env = { SPIKE_ROUTES: "1", TEST_HTTP_ORIGINS: JSON.stringify({ "api.partner.test": `http://127.0.0.1:${port}` }) } as never;
  const cfg = { allowedHosts: ["api.partner.test"], credentials: [] };
  try {
    const ok = await gatewayFetch(env, "p", cfg, { url: "https://api.partner.test/fast", method: "GET" }, undefined, 1000);
    assert.equal(ok.body.text, "quick");
    for (const path of ["/slow", "/slow-body"]) {
      const t = Date.now();
      await assert.rejects(gatewayFetch(env, "p", cfg, { url: `https://api.partner.test${path}`, method: "GET" }, undefined, 300), path);
      assert.ok(Date.now() - t < 2000, `${path} was cut off after ${Date.now() - t} ms`);
    }
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

// Issue #50: tests can lower the gateway timeout, never raise it, and only in test mode.
test("TEST_GATEWAY_TIMEOUT_MS lowers the gateway timeout but never raises it", async () => {
  const { gatewayTimeoutMs, GATEWAY_TIMEOUT_MS } = await import("../worker/kernel/gateway.ts");
  assert.equal(gatewayTimeoutMs({ SPIKE_ROUTES: "1", TEST_GATEWAY_TIMEOUT_MS: "1000" }), 1000);
  assert.equal(gatewayTimeoutMs({ SPIKE_ROUTES: "1", TEST_GATEWAY_TIMEOUT_MS: "999999" }), GATEWAY_TIMEOUT_MS);
  assert.equal(gatewayTimeoutMs({ TEST_GATEWAY_TIMEOUT_MS: "1000" }), GATEWAY_TIMEOUT_MS);
  for (const bad of ["0", "-5", "abc", ""]) assert.equal(gatewayTimeoutMs({ SPIKE_ROUTES: "1", TEST_GATEWAY_TIMEOUT_MS: bad }), GATEWAY_TIMEOUT_MS, bad);
});

// Issue #442: the gateway reads a text answer only up to a fixed size and
// fails clearly past it, without reading the rest into memory.
test("gatewayFetch reads at most GATEWAY_ANSWER_MAX_BYTES of an answer and fails clearly past it", async () => {
  const { createServer } = await import("node:http");
  const { gatewayFetch, gatewayTransfer, readAtMost, AnswerTooLarge, GATEWAY_ANSWER_MAX_BYTES, TRANSFER_MAX_BYTES } = await import("../worker/kernel/gateway.ts");
  assert.equal(GATEWAY_ANSWER_MAX_BYTES, 8 * 1024 * 1024);
  let sentPastLimit = 0;
  const server = createServer((req, res) => {
    // Streamed (chunked, no Content-Length) in 64 KiB pieces.
    const stream = (total: number) => {
      const piece = Buffer.alloc(64 * 1024, "a");
      let sent = 0;
      const more = () => {
        while (sent < total) {
          const n = Math.min(piece.length, total - sent);
          sent += n;
          if (sent > GATEWAY_ANSWER_MAX_BYTES) sentPastLimit = sent;
          if (!res.write(n === piece.length ? piece : piece.subarray(0, n))) return void res.once("drain", more);
        }
        res.end();
      };
      res.on("close", () => (sent = total));
      more();
    };
    if (req.url === "/exact") stream(GATEWAY_ANSWER_MAX_BYTES);
    else if (req.url === "/over") stream(64 * 1024 * 1024);
    else if (req.url === "/declared") {
      res.setHeader("content-length", String(GATEWAY_ANSWER_MAX_BYTES + 1));
      res.end("short");
    } else res.end("é ok");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const env = { SPIKE_ROUTES: "1", TEST_HTTP_ORIGINS: JSON.stringify({ "api.example.com": `http://127.0.0.1:${port}` }) } as never;
  const cfg = { allowedHosts: ["api.example.com"], credentials: [] };
  const get = (path: string, max?: number, over?: "cut") => gatewayFetch(env, "p", cfg, { url: `https://api.example.com${path}`, method: "GET" }, undefined, 10_000, { maxBytes: max, over });
  try {
    assert.equal((await get("/small")).body.text, "é ok", "UTF-8 decoded");
    assert.equal((await get("/exact")).body.text.length, GATEWAY_ANSWER_MAX_BYTES, "exactly the limit is read");
    for (const path of ["/over", "/declared"]) {
      await assert.rejects(get(path), (err: unknown) => {
        assert.ok(err instanceof AnswerTooLarge, path);
        assert.equal(err.message, "api.example.com answered with more than 8 MiB, which is more than the gateway reads");
        return true;
      });
    }
    assert.ok(sentPastLimit < 32 * 1024 * 1024, `the rest of the answer was not read (${sentPastLimit} bytes sent)`);
    // A lower limit (an approved send's).
    await assert.rejects(get("/small", 3), /more than 3 bytes/);
    await assert.rejects(get("/exact", 256 * 1024), /api\.example\.com answered with more than 256 KiB/);
    // Cut (an approved send's answer): the first bytes kept and marked, a
    // split character decoded as U+FFFD, also past a declared length.
    const cut = await get("/small", 1, "cut");
    assert.equal(cut.body.text, "\uFFFD");
    assert.equal(cut.bodyCut, true);
    assert.equal(cut.bodyLimit, 1);
    const whole = await get("/small", 64, "cut");
    assert.equal(whole.body.text, "é ok");
    assert.equal(whole.bodyCut, undefined);
    const declared = await get("/declared", 3, "cut");
    assert.equal(declared.body.text, "sho");
    assert.equal(declared.bodyCut, true);
    // HTTP.transfer's text answer has its own, larger limit.
    const t = await gatewayTransfer(env, "p", cfg, { url: "https://api.example.com/exact", method: "GET" });
    assert.equal(t.body!.text.length, GATEWAY_ANSWER_MAX_BYTES);
    assert.ok(TRANSFER_MAX_BYTES > GATEWAY_ANSWER_MAX_BYTES);
  } finally {
    server.closeAllConnections();
    server.close();
  }
  // The reader itself: bytes up to the limit, `over` past it.
  const body = (s: string, headers?: Record<string, string>) => new Response(s, { headers });
  assert.deepEqual(await readAtMost(body("abc"), 3), { bytes: new TextEncoder().encode("abc"), over: false });
  const cut = await readAtMost(body("abcd"), 3);
  assert.equal(cut.over, true);
  assert.equal(new TextDecoder().decode(cut.bytes), "abc");
  assert.deepEqual(await readAtMost(body("ab", { "content-length": "99" }), 3), { bytes: new Uint8Array(), over: true });
});
