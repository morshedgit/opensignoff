// Issue #353: AWS Signature Version 4 (worker/kernel/sigv4.ts) against
// AWS's published test vectors.
// - The AWS Signature Version 4 Test Suite (service "service": the path is
//   normalized and encoded as sent), from botocore, in
//   scripts/fixtures/aws4-testsuite/ with its LICENSE and NOTICE. Left out:
//   get-vanilla-with-session-token and post-sts-token (the gateway sends no
//   session token), get-header-key-duplicate and get-header-value-multiline
//   (a header name the request repeats with line breaks, or a value folded
//   over lines, which a Fetch Headers object cannot hold). Repeated header
//   names with plain values (get-header-value-order) are signed joined.
// - The four worked S3 examples of the Amazon S3 API reference ("Signature
//   calculations for the Authorization header", service "s3": the key is
//   encoded once). The signatures below are AWS's published values; the page
//   renders client-side, so they were checked against several independent
//   open-source S3 signers that test the same examples.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { canonicalPath, canonicalQuery, parseSigV4Credential, sha256Hex, signV4 } from "../worker/kernel/sigv4.ts";

type Case = { name: string; req: string; creq: string; sts: string; authz: string };
const suite = JSON.parse(readFileSync(new URL("./fixtures/aws4-testsuite/vectors.json", import.meta.url), "utf8")) as { credential: { accessKeyId: string; secretAccessKey: string; region: string; service: string }; cases: Case[] };

// A raw request of the suite: the request line, header lines up to a blank
// line, then the body.
function parseReq(raw: string) {
  const text = raw.replace(/\r\n/g, "\n");
  const [head, ...rest] = text.split("\n\n");
  const lines = head.split("\n");
  const m = /^(\S+) (.*) HTTP\/1\.1$/.exec(lines[0]);
  assert.ok(m, lines[0]);
  const target = m[2].trimEnd() || "/";
  const q = target.indexOf("?");
  const headers: [string, string][] = [];
  for (const l of lines.slice(1)) {
    if (l.trim() === "") continue;
    const i = l.indexOf(":");
    headers.push([l.slice(0, i), l.slice(i + 1)]);
  }
  return { method: m[1], path: q < 0 ? target : target.slice(0, q), query: q < 0 ? "" : target.slice(q + 1), headers, body: rest.join("\n\n") };
}

describe("the AWS Signature Version 4 test suite", () => {
  assert.ok(suite.cases.length >= 28);
  for (const c of suite.cases) {
    test(c.name, async () => {
      const r = parseReq(c.req);
      const amzDate = r.headers.find(([k]) => k.toLowerCase() === "x-amz-date")![1];
      const s = await signV4({ method: r.method, path: r.path, query: r.query, headers: r.headers, payloadHash: await sha256Hex(r.body), amzDate, credential: suite.credential });
      assert.equal(s.canonicalRequest, c.creq.replace(/\r\n/g, "\n"));
      assert.equal(s.stringToSign, c.sts.replace(/\r\n/g, "\n"));
      assert.equal(s.authorization, c.authz.trim());
    });
  }
});

describe("the Amazon S3 worked examples", () => {
  const credential = { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", region: "us-east-1", service: "s3" };
  const host = "examplebucket.s3.amazonaws.com";
  const amzDate = "20130524T000000Z";
  const empty = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
  const sign = (method: string, path: string, query: string, headers: [string, string][], payloadHash: string) => signV4({ method, path, query, headers: [["host", host], ...headers, ["x-amz-date", amzDate]], payloadHash, amzDate, credential });

  test("GET Object with a Range header", async () => {
    const s = await sign("GET", "/test.txt", "", [["range", "bytes=0-9"], ["x-amz-content-sha256", empty]], empty);
    assert.equal(s.authorization, "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41");
  });

  test("PUT Object, a key with $ and a body", async () => {
    const body = "Welcome to Amazon S3.";
    const hash = await sha256Hex(body);
    assert.equal(hash, "44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072");
    const s = await sign("PUT", "/test$file.text", "", [["date", "Fri, 24 May 2013 00:00:00 GMT"], ["x-amz-storage-class", "REDUCED_REDUNDANCY"], ["x-amz-content-sha256", hash]], hash);
    assert.match(s.canonicalRequest, /^PUT\n\/test%24file\.text\n/);
    assert.equal(s.signature, "98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd");
  });

  test("GET Bucket lifecycle, a query name with no value", async () => {
    const s = await sign("GET", "/", "lifecycle", [["x-amz-content-sha256", empty]], empty);
    assert.match(s.canonicalRequest, /^GET\n\/\nlifecycle=\n/);
    assert.equal(s.signature, "fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543");
  });

  test("GET Bucket (list objects), a sorted query", async () => {
    const s = await sign("GET", "/", "max-keys=2&prefix=J", [["x-amz-content-sha256", empty]], empty);
    assert.equal(s.signature, "34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7");
  });
});

describe("canonical forms", () => {
  test("an S3 key is encoded once, as sent or not, and keeps its slashes and dots", () => {
    assert.equal(canonicalPath("/bucket/a b/c+d=e!*(x)", "s3"), "/bucket/a%20b/c%2Bd%3De%21%2A%28x%29");
    assert.equal(canonicalPath("/bucket/a%20b/%E1%88%B4", "s3"), "/bucket/a%20b/%E1%88%B4");
    assert.equal(canonicalPath("/bucket//x/./y", "s3"), "/bucket//x/./y");
    assert.equal(canonicalPath("/bucket/a%20b", "service"), "/bucket/a%2520b");
  });
  test("a + in a query is a plus, not a space", () => {
    assert.equal(canonicalQuery("prefix=a+b&list-type=2"), "list-type=2&prefix=a%2Bb");
    assert.equal(canonicalQuery("uploads"), "uploads=");
  });
  test("what the Owner connects is checked field by field, with messages that never quote it", () => {
    assert.deepEqual(parseSigV4Credential({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "abc/def+ghi", region: "auto" }), { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "abc/def+ghi", region: "auto", service: "s3" });
    for (const bad of [{}, { accessKeyId: "a b", secretAccessKey: "x", region: "auto" }, { accessKeyId: "a", secretAccessKey: "x y-secret-77", region: "auto" }, { accessKeyId: "a", secretAccessKey: "x", region: "Auto" }]) {
      assert.throws(() => parseSigV4Credential(bad), (e: Error) => !e.message.includes("secret-77"));
    }
  });
});
