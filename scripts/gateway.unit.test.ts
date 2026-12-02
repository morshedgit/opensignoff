// Pure Node unit test (no Worker): prepareRequest is idempotent. The
// http.write performer prepares the stored request again and refuses to send
// unless the result equals what was stored (gateway.ts gatewayFetch with
// `expected`). That comparison is only honest if preparing an already
// prepared request gives the same request back. From the PR #13 re-review.
import assert from "node:assert/strict";
import { test } from "node:test";
import { prepareRequest, type GatewayRequest } from "../worker/kernel/gateway.ts";

const http = {
  allowedHosts: ["api.partner.test", "*.cdn.partner.test"],
  credentials: [{ name: "partner-key", description: "Key.", hosts: ["api.partner.test"] }],
};

const CASES: GatewayRequest[] = [
  { url: "https://api.partner.test/v1/items", method: "POST", body: "{}" },
  { url: "https://API.Partner.test./v1/../v2/a b?q=1#frag", method: "PUT", headers: { "X-Thing": "1", Accept: "application/json" } },
  { url: "https://api.partner.test/x\t\ny", method: "PATCH", headers: { Authorization: "Bearer plugin-set", Cookie: "a=b", "Content-Type": "text/plain" }, credential: "partner-key", body: "hi" },
  { url: "https://a.b.cdn.partner.test/", method: "DELETE" },
  { url: "https://api.partner.test/%7Euser?x=%20", method: "POST", headers: { "x-empty": "" } },
];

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
