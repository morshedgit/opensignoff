// Issue #52 (owner decisions a12, a13, 2026-12-04): an approved http.write
// whose partner answers 4xx or 5xx is a failed send, in kernel words naming
// the host and the status; a 2xx succeeds; a 3xx is not a failure (the
// gateway does not follow redirects). The notice goes to the approver, the
// Owners and the person who ran the action, once each.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { payloadDigest } from "../src/shell/digest.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, bundle, type Session } from "./kit.ts";

const SECRET = "sk_status_secret_never_shown";
const UPSTREAM_TEXT = "UPSTREAM-STATUS-BODY-QUOTED-DATA-ONLY";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let owner2: Session;
let staff: Session;
let target: Server;
const name = `sendstatus-${process.pid % 1000}`;
const title = `An approved action of plugin ${name} did not go through`;

before(async () => {
  target = createServer((req, res) => {
    // Issue #442: an answer larger than an approved send keeps.
    const m = /^\/(s|big)(\d+)/.exec(req.url ?? "");
    const status = m ? Number(m[2]) : 200;
    res.statusCode = status;
    if (status >= 300 && status < 400) res.setHeader("location", "https://elsewhere.test/");
    res.end(m?.[1] === "big" ? "x".repeat(300 * 1024) : UPSTREAM_TEXT);
  });
  await new Promise<void>((r) => target.listen(0, "127.0.0.1", () => r()));
  const origin = `http://127.0.0.1:${(target.address() as AddressInfo).port}`;
  k = await startKernel({ vars: { TEST_HTTP_ORIGINS: JSON.stringify({ "api.partner.test": origin }) } });
  A = api(k);
  owner = await A.setup();
  owner2 = await A.addUser(owner, "owner", "owner2@example.test");
  staff = await A.addUser(owner, "staff", "staff@example.test");
  const res = await k.post("/test/plugins/install", {
    bundle: bundle({
      name,
      scopes: ["http.write"],
      http: { allowedHosts: ["api.partner.test"], credentials: [{ name: "partner-key", description: "Partner key.", hosts: ["api.partner.test"] }] },
    }),
  });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: owner.user.id });
  assert.equal((await A.post(`/plugins/${name}/credentials/partner-key`, { secret: SECRET }, owner)).status, 200);
});

after(async () => {
  target?.closeAllConnections();
  await new Promise((r) => target?.close(r));
  await k?.stop();
});

async function queue(s: Session, path: string): Promise<string> {
  const r = await A.post(`/plugins/${name}/actions/call`, { input: { o: { binding: "HTTP", method: "send", args: [{ url: `https://api.partner.test${path}`, method: "POST", body: "{}", credential: "partner-key", purpose: "Tell the partner." }] } } }, s);
  assert.equal(r.body.result.ok, true, JSON.stringify(r.body));
  return r.body.result.value.approvalId;
}

async function approve(s: Session, id: string) {
  assert.ok(((await A.get("/approvals?state=pending", s)).body.approvals as any[]).some((a) => a.approvalId === id));
  // The list is summaries (issue #331): the card shown is the full ticket.
  const card = (await A.get(`/approvals/${id}`, s)).body.approval;
  const r = await A.post(`/approvals/${id}/decision`, { decision: "approve", shownDigest: await payloadDigest(card.payload) }, s);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.approval;
}

const notices = async (s: Session) => ((await A.get("/notifications", s)).body.notifications as any[]).filter((n) => n.title === title);
const logLines = async () => ((await A.get(`/plugins/${name}/log?attention=1`, owner)).body.log as any[]).filter((l) => l.kind === "approval.failed");

describe("an approved send the partner answers with an error status", () => {
  test("a 500 fails with the host and status, keeps the answer as data, logs, and notifies the approver, Owners and the person who ran it once each", async () => {
    const id = await queue(staff, "/s500");
    const a = await approve(owner2, id);
    assert.equal(a.state, "approved");
    assert.equal(a.failure.reason, "api.partner.test answered 500. The request reached it but was not accepted; check there before asking again.");
    assert.equal(a.failure.detail, undefined);
    const full = (await k.get(`/test/approvals/${id}`)).body;
    const v = full.result.value;
    assert.equal(v.ok, false);
    assert.equal(v.status, 500);
    assert.equal(v.body.kind, "untrusted_text");
    assert.equal(v.body.text, UPSTREAM_TEXT, "the partner's answer is kept as quoted data");
    assert.ok(!a.failure.reason.includes(UPSTREAM_TEXT));
    const lines = await logLines();
    assert.equal(lines.length, 1, JSON.stringify(lines));
    assert.match(lines[0].message, /answered 500\./);
    assert.ok(!lines[0].message.includes(UPSTREAM_TEXT));
    for (const s of [owner, owner2, staff]) {
      const n = await notices(s);
      assert.equal(n.length, 1, `${s.user.email}: ${JSON.stringify(n)}`);
      assert.match(n[0].body, /answered 500\./);
      assert.ok(!n[0].body.includes(UPSTREAM_TEXT) && !n[0].body.includes(SECRET));
    }
  });

  test("a 404 fails the same way and is logged; the notice is throttled (10 minutes per plugin) as for a timeout", async () => {
    const id = await queue(staff, "/s404");
    const a = await approve(owner, id);
    assert.match(a.failure.reason, /^api\.partner\.test answered 404\. /);
    assert.equal((await logLines()).length, 2);
    for (const s of [owner, owner2, staff]) assert.equal((await notices(s)).length, 1, `${s.user.email} was notified twice`);
  });

  // Issue #442: an answer over 256 KiB is kept cut; the status decides.
  test("a 200 with an answer over 256 KiB is a send that went, its answer kept cut", async () => {
    const id = await queue(staff, "/big200");
    const a = await approve(owner, id);
    assert.equal(a.failure, undefined);
    const v = (await k.get(`/test/approvals/${id}`)).body.result.value;
    assert.equal(v.ok, true);
    assert.equal(v.status, 200);
    assert.equal(v.bodyCut, true);
    assert.equal(v.bodyLimit, 256 * 1024);
    assert.equal(v.body.text.length, 256 * 1024);
  });

  test("a 503 with an answer over 256 KiB fails with its status", async () => {
    const id = await queue(staff, "/big503");
    const a = await approve(owner, id);
    assert.equal(a.failure.reason, "api.partner.test answered 503. The request reached it but was not accepted; check there before asking again.");
    const v = (await k.get(`/test/approvals/${id}`)).body.result.value;
    assert.equal(v.ok, false);
    assert.equal(v.status, 503);
    assert.equal(v.bodyCut, true);
  });

  test("a 200 still succeeds, with no failure and no log line", async () => {
    const before = (await logLines()).length;
    const id = await queue(staff, "/s200");
    const a = await approve(owner, id);
    assert.equal(a.failure, undefined);
    const v = (await k.get(`/test/approvals/${id}`)).body.result.value;
    assert.equal(v.ok, true);
    assert.equal(v.status, 200);
    assert.equal((await logLines()).length, before, "no new log line");
  });

  test("a 302 is not a failure: the gateway does not follow it and returns it as the answer", async () => {
    const id = await queue(staff, "/s302");
    const a = await approve(owner, id);
    assert.equal(a.failure, undefined);
    const v = (await k.get(`/test/approvals/${id}`)).body.result.value;
    assert.equal(v.ok, true);
    assert.equal(v.status, 302);
  });

  test("no secret appears anywhere", async () => {
    const seen = JSON.stringify([(await A.get(`/approvals?plugin=${name}&state=all`, owner)).body, (await A.get(`/plugins/${name}/log`, owner)).body, (await A.get("/notifications", staff)).body]);
    assert.ok(!seen.includes(SECRET));
  });
});
