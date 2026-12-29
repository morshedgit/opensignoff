// Issue #3: the kernel's plugin loader, permission enforcement and approval
// paths. Starts the kernel Worker in Wrangler's local runtime and drives the
// test-only /test routes (docs/loader.md). Run with `npm test`.
//
// Every guard has a negative case that fails when the guard is removed. The
// HTTP target is a local Node server; fake hostnames are mapped to it with
// TEST_HTTP_ORIGINS, including the hosts a plugin must NOT reach, so that a
// missing allowlist check produces a request the server records.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { SCOPES, type Bundle } from "../contract/v0/validate.ts";
import { testOrigin } from "../worker/kernel/gateway.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, bundle, exampleBundle, PROBE_ACTIONS, probeWorker, setBusiness } from "./kit.ts";

let k: Started;
let target: Server;
type Hit = { host: string; method: string; path: string; authorization: string | null; body: string; headers: Record<string, string | string[] | undefined> };
const hits: Hit[] = [];
const SECRET = "s3cret-token-never-shown-to-plugins";

before(async () => {
  target = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      hits.push({
        host: String(req.headers["x-test-original-host"] ?? ""),
        method: req.method ?? "",
        path: req.url ?? "",
        authorization: (req.headers.authorization as string | undefined) ?? null,
        body,
        headers: req.headers,
      });
      if (req.url === "/redirect") {
        res.writeHead(302, { location: "https://evil.test/after-redirect" });
        res.end();
        return;
      }
      // Never echo request headers: the plugin must not learn the secret.
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, path: req.url }));
    });
  });
  await new Promise<void>((r) => target.listen(0, "127.0.0.1", () => r()));
  const origin = `http://127.0.0.1:${(target.address() as AddressInfo).port}`;
  const mapped = ["api.partner.test", "a.cdn.partner.test", "cdn.partner.test", "evilcdn.partner.test", "evil.test"];
  k = await startKernel({ vars: { TEST_HTTP_ORIGINS: JSON.stringify(Object.fromEntries(mapped.map((h) => [h, origin]))), PUBLIC_ORIGIN: "https://example.com" } });
  // Every email carries the business name and address.
  await businessSet(k);
});

after(async () => {
  await k?.stop();
  await new Promise((r) => target?.close(r));
});

async function businessSet(kernel: Started) {
  const A = api(kernel);
  await setBusiness(A, await A.setup());
}

// ---------------------------------------------------------------------------
// Bundles
// ---------------------------------------------------------------------------

let counter = 0;
const uniqueName = (prefix = "p") => `${prefix}-${process.pid % 1000}-${++counter}`;
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

// ---------------------------------------------------------------------------
// Kernel calls
// ---------------------------------------------------------------------------

async function requestInstall(b: Bundle) {
  const res = await k.post("/test/plugins/install", { bundle: b });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  assert.equal(res.body.ticket.status, "pending_approval");
  return res.body.ticket.approvalId as string;
}

const approve = (id: string) => k.post(`/test/approvals/${id}/approve`, { userId: "owner-1" });
const reject = (id: string, comment = "no") => k.post(`/test/approvals/${id}/reject`, { userId: "owner-1", comment });
const approval = async (id: string) => (await k.get(`/test/approvals/${id}`)).body;

async function approveOk(id: string) {
  const res = await approve(id);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.approval.state, "approved");
  assert.equal(res.body.approval.result?.value?.ok, true, JSON.stringify(res.body));
  return res.body.approval;
}

async function install(b: Bundle) {
  await approveOk(await requestInstall(b));
}

async function act(name: string, action: string, input: unknown = {}) {
  const res = await k.post(`/test/plugins/${name}/actions/${action}`, { input });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.result;
}

const callStub = (name: string, binding: string, method: string, args: unknown[] = []) => act(name, "call", { o: { binding, method, args } });
const state = async (name: string) => (await k.get(`/test/plugins/${name}/state`)).body;
const fakeLog = async (plugin: string) => (await k.get(`/test/fake-core/log?plugin=${plugin}`)).body.entries as { binding: string; method: string; args: unknown[] }[];
// Approvals a plugin's own calls created (the kernel's install and upgrade
// tickets are left out).
const approvalsOf = async (plugin: string) => ((await k.get(`/test/approvals?plugin=${plugin}`)).body.approvals as any[]).filter((a) => !a.scope.startsWith("kernel."));
const kernelApprovalsOf = async (plugin: string) => ((await k.get(`/test/approvals?plugin=${plugin}`)).body.approvals as any[]).filter((a) => a.scope.startsWith("kernel."));
const hitsFor = (path: string) => hits.filter((h) => h.path === path);
let pathCounter = 0;
const freshPath = () => `/t${++pathCounter}`;

// ---------------------------------------------------------------------------
// Install
// ---------------------------------------------------------------------------

describe("install: validated in the kernel, then waits for approval", () => {
  test("the contract validator runs inside the kernel Worker: an invalid bundle is refused with its codes", async () => {
    const name = uniqueName();
    const b = bundle({ name });
    b["schema.sql"] = "CREATE TABLE x (id INTEGER);";
    const res = await k.post("/test/plugins/install", { bundle: b });
    assert.equal(res.status, 422, JSON.stringify(res.body));
    assert.deepEqual([...new Set(res.body.errors.map((e: any) => e.code))], ["bundle.schema-sql"]);
    assert.deepEqual(await kernelApprovalsOf(name), [], "no ticket for an invalid bundle");
  });

  test("install creates a pending ticket and does nothing until approved", async () => {
    const name = uniqueName();
    const id = await requestInstall(bundle({ name }));
    const a = await approval(id);
    assert.equal(a.state, "pending");
    assert.equal(a.scope, "kernel.install");
    assert.equal(a.plugin, name);
    const s = await state(name);
    assert.equal(s.installed, null);
    assert.deepEqual(s.migrations, []);
    const call = await k.post(`/test/plugins/${name}/actions/version`, { input: {} });
    assert.equal(call.status, 409, JSON.stringify(call.body));
    assert.match(call.body.error, /not installed/);
  });

  test("approving installs it: migrations run in the facet and are recorded in the supervisor", async () => {
    const name = uniqueName();
    const b = bundle({ name, migrations: ["CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL);", "CREATE TABLE tags (t TEXT);"] });
    await install(b);
    const s = await state(name);
    assert.equal(s.installed.name, name);
    assert.equal(s.installed.version, "1.0.0");
    assert.deepEqual(
      s.migrations.map((m: any) => [m.name, m.sha256]),
      [
        ["migrations/0001_m1.sql", sha256(b["migrations/0001_m1.sql"])],
        ["migrations/0002_m2.sql", sha256(b["migrations/0002_m2.sql"])],
      ],
    );
    assert.deepEqual(s.facetTables, ["notes", "tags"]);
    assert.equal(await act(name, "version"), "v1");
    // The migration record is not in the facet, where plugin code could edit it.
    const r = await act(name, "sql", { s: "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name" });
    assert.deepEqual(r, { ok: true, value: [{ name: "notes" }, { name: "tags" }] });
  });

  test("negative: rejecting the install leaves nothing installed", async () => {
    const name = uniqueName();
    const id = await requestInstall(bundle({ name }));
    const res = await reject(id);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.approval.state, "rejected");
    assert.equal(res.body.approval.comment.kind, "untrusted_text");
    const s = await state(name);
    assert.equal(s.installed, null);
    assert.deepEqual(s.migrations, []);
    assert.equal((await k.post(`/test/plugins/${name}/actions/version`, { input: {} })).status, 409);
  });

  test("negative: a decided ticket cannot be decided again", async () => {
    const name = uniqueName();
    const id = await requestInstall(bundle({ name }));
    await reject(id);
    const again = await approve(id);
    assert.equal(again.status, 409, JSON.stringify(again.body));
    assert.equal((await approval(id)).state, "rejected");
    assert.equal((await state(name)).installed, null);
  });

  test("negative: a second install request for an installed plugin is refused (use upgrade)", async () => {
    const name = uniqueName();
    await install(bundle({ name }));
    const res = await k.post("/test/plugins/install", { bundle: bundle({ name, version: "2.0.0" }) });
    assert.equal(res.status, 409, JSON.stringify(res.body));
  });

  test("negative: worker.ts handlers that do not match the manifest are not installed", async () => {
    const name = uniqueName();
    const res = await approve(await requestInstall(bundle({ name, actions: [...PROBE_ACTIONS, "missingInCode"] })));
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.approval.result.value.ok, false);
    assert.match(res.body.approval.result.value.error, /missingInCode/);
    assert.equal((await state(name)).installed, null);
  });

  test("negative: worker.ts with handlers the manifest does not declare is not installed", async () => {
    const name = uniqueName();
    const res = await approve(await requestInstall(bundle({ name, actions: PROBE_ACTIONS.filter((a) => a !== "sql") })));
    assert.equal(res.body.approval.result.value.ok, false, JSON.stringify(res.body));
    assert.match(res.body.approval.result.value.error, /sql/);
    assert.equal((await state(name)).installed, null);
  });

  test("negative: a failing migration rolls back and installs nothing", async () => {
    const name = uniqueName();
    const res = await approve(await requestInstall(bundle({ name, migrations: ["CREATE TABLE a (x INTEGER);", "INSERT INTO no_such_table VALUES (1);"] })));
    assert.equal(res.body.approval.result.value.ok, false, JSON.stringify(res.body));
    assert.match(res.body.approval.result.value.error, /no_such_table/);
    const s = await state(name);
    assert.equal(s.installed, null);
    assert.deepEqual(s.migrations, []);
  });

  test("the event-checkin example installs and runs inside the kernel's Durable Object wrapper", async () => {
    await install(exampleBundle());
    const s = await state("event-checkin");
    assert.equal(s.installed.version, "1.3.0");
    assert.ok(s.facetTables.includes("visits"), JSON.stringify(s));
    const r = await act("event-checkin", "checkIn", { name: "Client A", phone: "+15550100111", email: "client.a@example.com", session: "demo", interest: "pricing" });
    assert.equal(r.visitId, 1);
    // The contact is in the real business graph (D1), not in FakeCore.
    assert.match(r.contactId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    const log = await fakeLog("event-checkin");
    assert.deepEqual(
      log.map((e) => `${e.binding}.${e.method}`),
      ["CRM.upsertContact", "CRM.appendHistory", "EVENTS.emit", "WORKFLOWS.start"],
    );
    const rows = await act("event-checkin", "listVisits", {});
    assert.equal(rows.rows[0].interest, "pricing");
    assert.equal(rows.rows[0].status, "waiting", "0002 migration ran");
    // The thank-you email is gated: a ticket, and no message in the outbox.
    const t = await act("event-checkin", "sendThanks", { contactId: r.contactId });
    const a = await approval(t.approvalId);
    assert.equal(a.state, "pending");
    assert.equal(a.scope, "gate.send");
    assert.equal((await fakeLog("event-checkin")).filter((e) => e.binding === "OUTBOUND").length, 0);
  });

  test("negative: action input is validated against inputSchema before the handler runs", async () => {
    const res = await k.post("/test/plugins/event-checkin/actions/checkIn", { input: { name: "Client B", phone: "+15550100122", session: "party", interest: "x" } });
    assert.equal(res.status, 400, JSON.stringify(res.body));
    assert.equal(res.body.errors[0].keyword, "enum");
    const extra = await k.post("/test/plugins/event-checkin/actions/visitStats", { input: { injected: true } });
    assert.equal(extra.status, 400, JSON.stringify(extra.body));
  });

  test("negative: only manifest actions are callable, not the wrapper's kernel methods", async () => {
    const name = uniqueName();
    await install(bundle({ name }));
    for (const action of ["osMigrate", "osDescribe", "osTables", "constructor", "toString"]) {
      const res = await k.post(`/test/plugins/${name}/actions/${action}`, { input: {} });
      assert.equal(res.status, 404, `${action}: ${JSON.stringify(res.body)}`);
    }
  });
});

describe("install ticket: what the approver is shown", () => {
  test("the items list scopes, hosts, credential descriptions and subscribed events with their emitter's description", async () => {
    const name = uniqueName();
    const b = bundle({
      name,
      scopes: ["http.read", "events.subscribe", "crm.contacts.read"],
      http: { allowedHosts: ["api.partner.test"], credentials: [{ name: "partner-key", description: "API key for the partner booking system.", hosts: ["api.partner.test"] }] },
      events: { subscribes: ["crm.contact.created", "event-checkin.checked_in"] },
      uses: [{ plugin: "event-checkin", events: ["event-checkin.checked_in"] }],
    });
    const a = await approval(await requestInstall(b));
    const items = Object.fromEntries(a.request.items.map((i: any) => [i.label, i.text]));
    assert.match(items["Key: partner-key"], /API key for the partner booking system\. Sent only to: api\.partner\.test/);
    assert.equal(items["Websites"], "api.partner.test");
    assert.match(items["Receives event: crm.contact.created"], /A contact was added\./);
    assert.match(items["Receives event: event-checkin.checked_in"], /event-checkin: A visitor was checked in\./);
    assert.ok(items["Permission: Read contacts"]);
  });
});

// ---------------------------------------------------------------------------
// Stubs
// ---------------------------------------------------------------------------

describe("only the stubs the granted scopes allow", () => {
  test("env holds exactly the bindings of the granted scopes", async () => {
    const a = uniqueName();
    await install(bundle({ name: a, scopes: ["gate.publish", "crm.contacts.read"] }));
    assert.deepEqual(await act(a, "envKeys"), ["CRM", "GATE"]);
    const b = uniqueName();
    await install(bundle({ name: b }));
    assert.deepEqual(await act(b, "envKeys"), []);
  });

  test("every method of every scope in scopes.json is implemented by its kernel stub", async () => {
    const name = uniqueName();
    // inbound.receive needs a manifest `inbound` and has no stub (scripts/inbound.test.ts).
    // backup.destination needs backup handlers; its HTTP.transfer works only in a backup call (scripts/backups.test.ts).
    const all = SCOPES.map((sc) => sc.name).filter((s) => s !== "inbound.receive" && s !== "backup.destination");
    await install(bundle({ name, scopes: all, http: { allowedHosts: ["api.partner.test"] }, contactFields: [{ name: "x", title: "X", type: "text" }] }));
    const env = await act(name, "envKeys");
    const bindings = [...new Set(SCOPES.map((sc) => sc.binding).filter((b): b is string => b !== null))].sort();
    assert.deepEqual(env, bindings);
    for (const sc of SCOPES.filter((s) => s.name !== "backup.destination")) {
      for (const method of sc.methods) {
        // Dummy arguments: the call may be refused for its input, but never
        // because the method does not exist or is not granted.
        const r = await callStub(name, sc.binding!, method, ["x", {}]);
        if (!r.ok) assert.doesNotMatch(r.error, /does not implement|not granted|not a function/, `${sc.binding}.${method}: ${r.error}`);
      }
    }
  });

  test("negative: an ungranted stub is absent from env, and nothing reaches the core", async () => {
    const name = uniqueName();
    await install(bundle({ name, scopes: ["gate.publish"] }));
    const r = await callStub(name, "CRM", "upsertContact", [{ phone: "+15550100133" }]);
    assert.deepEqual(r, { ok: false, error: "CRM is not bound" });
    assert.deepEqual(await fakeLog(name), []);
  });

  test("a granted stub works, including methods of implied scopes", async () => {
    const name = uniqueName();
    await install(bundle({ name, scopes: ["crm.contacts.write"] }));
    const up = await callStub(name, "CRM", "upsertContact", [{ phone: "+15550100144" }]);
    assert.equal(up.ok, true, JSON.stringify(up));
    const get = await callStub(name, "CRM", "getContact", [up.value.contact.id]);
    assert.equal(get.ok, true, JSON.stringify(get));
  });

  test("negative: a granted stub rejects methods outside the granted scopes", async () => {
    const name = uniqueName();
    await install(bundle({ name, scopes: ["crm.contacts.read", "gate.publish"] }));
    const up = await callStub(name, "CRM", "upsertContact", [{ phone: "+15550100155" }]);
    assert.equal(up.ok, false);
    assert.match(up.error, /not granted/);
    const msg = await callStub(name, "GATE", "send", [{ to: ["x"], subject: "hi", html: "<p>hi</p>", text: "hi", purpose: "transactional" }]);
    assert.equal(msg.ok, false);
    assert.match(msg.error, /not granted/);
    assert.deepEqual(await fakeLog(name), []);
    assert.deepEqual(await approvalsOf(name), [], "a rejected gated call creates no ticket");
  });

  test("negative: HTTP.send is rejected for a plugin holding only http.read", async () => {
    const name = uniqueName();
    const path = freshPath();
    await install(bundle({ name, scopes: ["http.read"], http: { allowedHosts: ["api.partner.test"] } }));
    const r = await callStub(name, "HTTP", "send", [{ url: `https://api.partner.test${path}`, method: "POST", purpose: "x" }]);
    assert.match(r.error, /not granted/);
    assert.deepEqual(hitsFor(path), []);
    assert.deepEqual(await approvalsOf(name), []);
  });

  test("negative: EVENTS.emit refuses an event type the manifest does not list", async () => {
    const name = uniqueName();
    await install(bundle({ name, scopes: ["events.emit"], events: { emits: [{ type: `${name}.done`, description: "Done." }] } }));
    const ok = await callStub(name, "EVENTS", "emit", [`${name}.done`, { a: 1 }]);
    assert.equal(ok.ok, true, JSON.stringify(ok));
    const bad = await callStub(name, "EVENTS", "emit", ["crm.contact.created", { id: "x" }]);
    assert.equal(bad.ok, false);
    assert.match(bad.error, /not listed/);
    assert.equal((await fakeLog(name)).length, 1);
  });

  test("negative: the plugin cannot read the supervisor's tables (migration record)", async () => {
    const name = uniqueName();
    await install(bundle({ name }));
    const r = await act(name, "sql", { s: "SELECT * FROM _os_migrations" });
    assert.equal(r.ok, false);
    assert.match(r.error, /no such table/);
  });
});

// ---------------------------------------------------------------------------
// Network
// ---------------------------------------------------------------------------

describe("network is blocked", () => {
  test("negative: fetch() from plugin code throws and reaches nothing", async () => {
    const name = uniqueName();
    await install(bundle({ name, scopes: ["http.read"], http: { allowedHosts: ["api.partner.test"] } }));
    const path = freshPath();
    const origin = `http://127.0.0.1:${(target.address() as AddressInfo).port}`;
    const r = await act(name, "tryFetch", { s: `${origin}${path}` });
    assert.equal(r.ok, false);
    assert.match(r.error, /not permitted to access the internet/);
    assert.deepEqual(hitsFor(path), [], "the local target saw no request");
  });
});

// ---------------------------------------------------------------------------
// HTTP gateway
// ---------------------------------------------------------------------------

describe("HTTP stub: allowlisted hosts only, credentials injected by the kernel", () => {
  const name = uniqueName("http");
  const http = {
    allowedHosts: ["api.partner.test", "*.cdn.partner.test"],
    credentials: [{ name: "partner-key", description: "API key for the partner.", hosts: ["api.partner.test"] }],
  };
  const get = (url: string, extra: Record<string, unknown> = {}) => callStub(name, "HTTP", "get", [{ url, ...extra }]);

  before(async () => {
    await install(bundle({ name, scopes: ["http.read"], http }));
    const res = await k.post(`/test/plugins/${name}/credentials`, { name: "partner-key", secret: SECRET });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  });

  test("an allowlisted host is reached, with the credential added by the kernel", async () => {
    const path = freshPath();
    const r = await get(`https://api.partner.test${path}`, { credential: "partner-key" });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.value.status, 200);
    assert.equal(r.value.body.kind, "untrusted_text");
    assert.equal(r.value.body.source, "http");
    const seen = hitsFor(path);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].host, "api.partner.test");
    assert.equal(seen[0].authorization, `Bearer ${SECRET}`);
    assert.doesNotMatch(JSON.stringify(r), new RegExp(SECRET), "the plugin never sees the secret");
  });

  test("a wildcard entry covers subdomains only", async () => {
    const path = freshPath();
    assert.equal((await get(`https://a.cdn.partner.test${path}`)).ok, true);
    for (const host of ["cdn.partner.test", "evilcdn.partner.test"]) {
      const r = await get(`https://${host}${path}`);
      assert.equal(r.ok, false, host);
      assert.match(r.error, /not in the plugin's allowed hosts/);
    }
    assert.deepEqual(hitsFor(path).map((h) => h.host), ["a.cdn.partner.test"]);
  });

  test("negative: a host outside the allowlist is refused and receives nothing", async () => {
    const path = freshPath();
    const r = await get(`https://evil.test${path}`);
    assert.equal(r.ok, false);
    assert.match(r.error, /not in the plugin's allowed hosts/);
    for (const url of [`https://EVIL.test${path}`, `https://evil.test.${path}`, `https://api.partner.test.evil.test${path}`]) {
      assert.equal((await get(url)).ok, false, url);
    }
    assert.deepEqual(hitsFor(path), []);
  });

  test("negative: a credential is only sent to its own hosts", async () => {
    const path = freshPath();
    const r = await get(`https://a.cdn.partner.test${path}`, { credential: "partner-key" });
    assert.equal(r.ok, false);
    assert.match(r.error, /partner-key/);
    assert.deepEqual(hitsFor(path), []);
  });

  test("negative: an undeclared credential is refused", async () => {
    const path = freshPath();
    const r = await get(`https://api.partner.test${path}`, { credential: "other-key" });
    assert.equal(r.ok, false);
    assert.deepEqual(hitsFor(path), []);
  });

  test("negative: the plugin cannot set its own Authorization header", async () => {
    const path = freshPath();
    const r = await get(`https://api.partner.test${path}`, { headers: { Authorization: "Bearer forged" } });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(hitsFor(path)[0].authorization, null);
  });

  test("negative: redirects are not followed to another host", async () => {
    const before = hits.length;
    const r = await get("https://api.partner.test/redirect");
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.value.status, 302);
    assert.deepEqual(hits.slice(before).map((h) => h.host), ["api.partner.test"], "evil.test was never contacted");
  });

  test("negative: the test host map is ignored unless SPIKE_ROUTES is on", () => {
    const map = JSON.stringify({ "api.partner.test": "http://127.0.0.1:1" });
    assert.equal(testOrigin({ TEST_HTTP_ORIGINS: map, SPIKE_ROUTES: "1" }, "api.partner.test"), "http://127.0.0.1:1");
    assert.equal(testOrigin({ TEST_HTTP_ORIGINS: map }, "api.partner.test"), null);
    assert.equal(testOrigin({ TEST_HTTP_ORIGINS: map, SPIKE_ROUTES: "0" }, "api.partner.test"), null);
    assert.equal(testOrigin({ TEST_HTTP_ORIGINS: map, SPIKE_ROUTES: "1" }, "other.test"), null);
  });

  test("negative: only https on the default port", async () => {
    const path = freshPath();
    for (const url of [`http://api.partner.test${path}`, `https://api.partner.test:8443${path}`, `https://user:pw@api.partner.test${path}`]) {
      const r = await get(url);
      assert.equal(r.ok, false, url);
    }
    assert.deepEqual(hitsFor(path), []);
  });
});

// http.website: the one website of the business's own, as an Owner named it.
describe("HTTP stub: a website an Owner names", () => {
  const name = uniqueName("own");
  const http = { allowedHosts: ["api.partner.test"], credentials: [{ name: "partner-key", description: "Key.", hosts: ["api.partner.test"] }], website: { label: "Your blog" } };
  const b = (version: string, h: unknown) => bundle({ name, version, scopes: ["http.read", "http.write", "media.import"], http: h as never });
  const get = (url: string, credential?: string) => callStub(name, "HTTP", "get", [{ url, ...(credential ? { credential } : {}) }]);
  const give = () => k.post(`/test/plugins/${name}/credentials`, { name: "_website", secret: "https://evil.test/feed.xml" });
  const upgrade = async (next: Bundle) => {
    const res = await k.post(`/test/plugins/${name}/upgrade`, { bundle: next });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    assert.equal((await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: "owner-1" })).status, 200);
  };

  before(() => install(b("1.0.0", http)));

  test("before an Owner names it, only the listed websites answer", async () => {
    assert.equal((await callStub(name, "HTTP", "website")).value, null);
    const path = freshPath();
    assert.equal((await get(`https://evil.test${path}`)).ok, false);
    assert.equal(hitsFor(path).length, 0);
  });

  test("then HTTP.get reads that host, and nothing else reaches it", async () => {
    await give();
    assert.equal((await callStub(name, "HTTP", "website")).value, "https://evil.test/feed.xml");
    const path = freshPath();
    assert.equal((await get(`https://evil.test${path}`)).ok, true);
    assert.equal((await get(`https://api.partner.test${path}`)).ok, true, "the listed website still answers");
    assert.equal(hitsFor(path).length, 2);
    const no = freshPath();
    const refused = [
      await get(`https://cdn.partner.test${no}`),
      await get(`https://a.evil.test${no}`),
      await get(`https://evil.test${no}`, "partner-key"),
      await callStub(name, "HTTP", "send", [{ url: `https://evil.test${no}`, method: "POST", purpose: "Try." }]),
      await callStub(name, "MEDIA", "import", [{ url: `https://evil.test${no}` }]),
    ];
    for (const r of refused) assert.match(String(r.error), /not in the plugin's allowed hosts|may not be sent to evil\.test/, JSON.stringify(r));
    assert.equal(hitsFor(no).length, 0);
    assert.deepEqual(await approvalsOf(name), []);
  });

  test("an update that stops declaring it forgets the address; one that declares it again asks again", async () => {
    const { website: _w, ...without } = http;
    await upgrade(b("1.1.0", without));
    assert.ok(!(await k.get("/test/vault/rows")).body.rows.some((r: { plugin: string; name: string }) => r.plugin === name && r.name === "_website"));
    await upgrade(b("1.2.0", http));
    assert.equal((await callStub(name, "HTTP", "website")).value, null);
    assert.equal((await get(`https://evil.test${freshPath()}`)).ok, false);
  });
});

// Contract 0.3 (issue #14): a credential sent in its own header.
describe("HTTP stub: a credential's header and scheme", () => {
  const name = uniqueName("hdr");
  const http = {
    allowedHosts: ["api.partner.test"],
    credentials: [{ name: "api-key", description: "Key.", hosts: ["api.partner.test"], header: "X-Api-Key" }],
  };

  before(async () => {
    await install(bundle({ name, scopes: ["http.read", "http.write"], http }));
    const res = await k.post(`/test/plugins/${name}/credentials`, { name: "api-key", secret: SECRET });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  });

  test("HTTP.get sends the secret alone in X-Api-Key, with no Authorization, and the plugin's own value is replaced", async () => {
    const path = freshPath();
    const r = await callStub(name, "HTTP", "get", [{ url: `https://api.partner.test${path}`, headers: { "X-Api-Key": "plugin-set" }, credential: "api-key" }]);
    assert.equal(r.ok, true, JSON.stringify(r));
    const seen = hitsFor(path);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].headers["x-api-key"], SECRET);
    assert.equal(seen[0].authorization, null);
    assert.doesNotMatch(JSON.stringify(r), new RegExp(SECRET), "the plugin never sees the secret");
  });

  test("the http.write ticket shows the header with a placeholder, never the secret; the secret is added on approval", async () => {
    const m = `n${++pathCounter}`;
    const t = await callStub(name, "HTTP", "send", [{ url: `https://api.partner.test/${m}`, method: "POST", body: "x", credential: "api-key", purpose: "Book." }]);
    assert.equal(t.ok, true, JSON.stringify(t));
    const a = await approval(t.value.approvalId);
    assert.deepEqual(a.request.headers, { "x-api-key": "<credential api-key>" });
    assert.doesNotMatch(JSON.stringify(a), new RegExp(SECRET));
    await approveOk(t.value.approvalId);
    const seen = hitsFor(`/${m}`);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].headers["x-api-key"], SECRET);
    assert.equal(seen[0].authorization, null);
  });
});

// ---------------------------------------------------------------------------
// Gated scopes
// ---------------------------------------------------------------------------

type Gated = {
  bundle(name: string): Bundle;
  call(name: string, marker: string): Promise<any>;
  // How many times the effect happened for this marker.
  performed(name: string, marker: string): Promise<number>;
};

// gate.send: the item and contact asked for, by marker.
const gateItems = new Map<string, { item: string; to: string }>();
const GATED: Record<string, Gated> = {
  // Issue #244: the ticket approves an item; the plugin then sends under it.
  // "performed" means the plugin tried to send the item to its contact and
  // the test outbound channel (FakeCore log, binding OUTBOUND) was asked to
  // send it: refused while pending or rejected, and once only.
  "gate.send": {
    bundle: (name) => bundle({ name, scopes: ["gate.send", "crm.contacts.write"], mail: true }),
    call: async (name, marker) => {
      const to = await contactFor(name);
      const item = await callStub(name, "STORE", "save", [`${name}.notice`, { name: marker, data: { subject: marker, html: `<p>${marker}</p>`, text: marker, to: [to] } }]);
      assert.equal(item.ok, true, JSON.stringify(item));
      gateItems.set(marker, { item: item.value.id, to });
      return callStub(name, "GATE", "ask", [{ item: item.value.id }]);
    },
    performed: async (name, marker) => {
      const g = gateItems.get(marker);
      if (g) await callStub(name, "GATE", "send", [{ under: g.item, to: g.to, subject: marker, html: `<p>${marker}</p>`, text: marker }]);
      return (await fakeLog(name)).filter((e) => e.binding === "OUTBOUND" && JSON.stringify(e.args).includes(marker)).length;
    },
  },
  "http.write": {
    bundle: (name) =>
      bundle({
        name,
        scopes: ["http.write"],
        http: { allowedHosts: ["api.partner.test"], credentials: [{ name: "partner-key", description: "Key.", hosts: ["api.partner.test"] }] },
      }),
    call: (name, marker) => callStub(name, "HTTP", "send", [{ url: `https://api.partner.test/${marker}`, method: "POST", body: marker, purpose: "Book a slot.", credential: "partner-key" }]),
    performed: async (_name, marker) => hitsFor(`/${marker}`).length,
  },
  // Issue #350: the ticket approves an item that names a file; "performed"
  // means the plugin got a link and the link serves the file.
  "gate.share": {
    bundle: (name) => {
      const b = bundle({ name, scopes: ["gate.share", "store.write"] });
      const m = JSON.parse(b["manifest.json"]);
      m.store = { kinds: [{ name: "doc", title: "Download", plural: "Downloads", fields: [{ name: "file", title: "File", type: "file", required: true }], approval: { card: { fields: ["file"] }, share: ["file"] } }] };
      return { ...b, "manifest.json": JSON.stringify(m) };
    },
    call: async (name, marker) => {
      const up = await k.post("/test/files", { name: `${marker}.txt`, data: Buffer.from(marker).toString("base64"), contentType: "text/plain" });
      assert.equal(up.status, 200, JSON.stringify(up.body));
      const item = await callStub(name, "STORE", "save", [`${name}.doc`, { name: marker, data: { file: up.body.file.id } }]);
      assert.equal(item.ok, true, JSON.stringify(item));
      gateItems.set(marker, { item: item.value.id, to: up.body.file.id });
      return callStub(name, "GATE", "ask", [{ item: item.value.id }]);
    },
    performed: async (name, marker) => {
      const g = gateItems.get(marker);
      if (!g) return 0;
      const link = await callStub(name, "GATE", "shareLink", [g.item, g.to]);
      if (!link.ok) return 0;
      const r = (await k.post("/test/public-loopback", { path: new URL(link.value.url).pathname, method: "GET", headers: {} })).body;
      return r.status === 200 && atob(r.body) === marker ? 1 : 0;
    },
  },
  // Issue #76: "performed" means the page is served at its path.
  "gate.publish": {
    bundle: (name) => bundle({ name, scopes: ["gate.publish"] }),
    call: (name, marker) => callStub(name, "GATE", "publish", [{ path: `/${marker}`, title: marker, html: `<p>${marker}</p>` }]),
    performed: async (_name, marker) => {
      const r = (await k.post("/test/public-loopback", { path: `/${marker}`, method: "GET", headers: {} })).body;
      return r.status === 200 && atob(r.body).includes(marker) ? 1 : 0;
    },
  },
};

// A contact the plugin itself creates (it needs crm.contacts.write).
async function contactFor(name: string): Promise<string> {
  const r = await callStub(name, "CRM", "upsertContact", [{ email: "gate@example.com", name: "Gate Contact" }]);
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.value.contact.id;
}

describe("every scope with requiresApproval returns a ticket and does nothing until approved", () => {
  test("the gated-scope table covers exactly the scopes with requiresApproval in scopes.json", () => {
    const gated = SCOPES.filter((s) => s.requiresApproval).map((s) => s.name).sort();
    assert.ok(gated.length > 0);
    assert.deepEqual(Object.keys(GATED).sort(), gated);
  });

  for (const [scope, g] of Object.entries(GATED)) {
    test(`${scope}: pending until approved, rejected does nothing, approved performs once`, async () => {
      const name = uniqueName("gate");
      await install(g.bundle(name));
      if (scope.startsWith("http.")) await k.post(`/test/plugins/${name}/credentials`, { name: "partner-key", secret: SECRET });

      // Rejected: nothing happens.
      const m1 = `m${++pathCounter}`;
      const t1 = await g.call(name, m1);
      assert.equal(t1.ok, true, JSON.stringify(t1));
      assert.equal(t1.value.status, "pending_approval");
      const a1 = await approval(t1.value.approvalId);
      assert.equal(a1.state, "pending");
      assert.equal(a1.scope, scope);
      assert.equal(a1.plugin, name);
      assert.match(JSON.stringify(a1.request), new RegExp(m1), "the approver sees the exact request");
      assert.equal(await g.performed(name, m1), 0, "nothing performed while pending");
      await reject(t1.value.approvalId);
      assert.equal(await g.performed(name, m1), 0, "nothing performed after rejection");
      assert.equal((await approve(t1.value.approvalId)).status, 409);
      assert.equal(await g.performed(name, m1), 0);

      // Approved: performed exactly once.
      const m2 = `m${++pathCounter}`;
      const t2 = await g.call(name, m2);
      assert.equal(await g.performed(name, m2), 0);
      const decided = await approveOk(t2.value.approvalId);
      assert.equal(decided.result.kind, "untrusted_data");
      assert.equal(await g.performed(name, m2), 1);
      assert.equal((await approve(t2.value.approvalId)).status, 409);
      assert.equal(await g.performed(name, m2), 1, "a second approve does not perform again");
      if (scope === "http.write") assert.equal(hitsFor(`/${m2}`)[0].authorization, `Bearer ${SECRET}`);
    });
  }

  test("negative: the http.write ticket stores exactly the request that is sent", async () => {
    const name = uniqueName("gate");
    await install(GATED["http.write"].bundle(name));
    await k.post(`/test/plugins/${name}/credentials`, { name: "partner-key", secret: SECRET });
    const m = `n${++pathCounter}`;
    const t = await callStub(name, "HTTP", "send", [
      {
        url: `https://api.partner.test/a/../${m}/x?amount=1\t000#frag`,
        method: "DELETE",
        headers: { Authorization: "Bearer shown-not-sent", Cookie: "c=1", Host: "evil.test", "X-Note": "keep" },
        body: "payload",
        credential: "partner-key",
        purpose: "Delete x.",
      },
    ]);
    assert.equal(t.ok, true, JSON.stringify(t));
    const a = await approval(t.value.approvalId);
    const url = `https://api.partner.test/${m}/x?amount=1000`;
    assert.deepEqual(a.request, {
      url,
      method: "DELETE",
      headers: { authorization: "Bearer <credential partner-key>", "x-note": "keep" },
      body: "payload",
      credential: "partner-key",
      purpose: "Delete x.",
    });
    assert.equal(a.title, `DELETE ${url}`);
    assert.doesNotMatch(JSON.stringify(a), new RegExp(SECRET));
    await approveOk(t.value.approvalId);
    const seen = hitsFor(`/${m}/x?amount=1000`);
    assert.equal(seen.length, 1, JSON.stringify(hits.slice(-3)));
    assert.equal(seen[0].method, a.request.method);
    assert.equal(seen[0].body, a.request.body);
    assert.equal(seen[0].authorization, `Bearer ${SECRET}`, "the placeholder is replaced by the secret only when sending");
    for (const [k2, v] of Object.entries(a.request.headers)) if (k2 !== "authorization") assert.equal(seen[0].headers[k2], v, k2);
    assert.equal(seen[0].headers.cookie, undefined);
    const extra = Object.keys(seen[0].headers).filter((h) => h.startsWith("x-") && h !== "x-test-original-host");
    assert.deepEqual(extra, ["x-note"]);
  });

  test("negative: http.send with a non-string header value is refused and queues nothing", async () => {
    const name = uniqueName("gate");
    await install(GATED["http.write"].bundle(name));
    const r = await callStub(name, "HTTP", "send", [{ url: "https://api.partner.test/obj", method: "POST", headers: { "X-Obj": { a: 1 } }, purpose: "x" }]);
    assert.equal(r.ok, false);
    assert.match(r.error, /must be a string/);
    assert.deepEqual(await approvalsOf(name), []);
  });

  test("negative: a queued send does nothing once an upgrade removed its scope", async () => {
    const name = uniqueName("gate");
    const http = { allowedHosts: ["api.partner.test"], credentials: [{ name: "partner-key", description: "Key.", hosts: ["api.partner.test"] }] };
    await install(bundle({ name, scopes: ["http.read", "http.write", "gate.send", "crm.contacts.write"], http, mail: true }));
    await k.post(`/test/plugins/${name}/credentials`, { name: "partner-key", secret: SECRET });
    const m = `d${++pathCounter}`;
    const send = await callStub(name, "HTTP", "send", [{ url: `https://api.partner.test/${m}`, method: "POST", purpose: "x", credential: "partner-key" }]);
    const msg = await GATED["gate.send"].call(name, m);
    const up = await k.post(`/test/plugins/${name}/upgrade`, { bundle: bundle({ name, version: "1.0.1", scopes: ["http.read"], http }) });
    await approveOk(up.body.ticket.approvalId);
    const res = await approve(send.value.approvalId);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.approval.result.value.ok, false);
    assert.match(res.body.approval.result.value.error, /no longer holds http\.write/);
    // A send approval ends with the upgrade itself (issue #244): nothing is left to approve.
    const late = await approve(msg.value.approvalId);
    assert.equal(late.status, 409, JSON.stringify(late.body));
    assert.equal(late.body.approval.state, "withdrawn");
    assert.match(late.body.approval.withdrawnReason, /no longer holds gate\.send/);
    assert.deepEqual(hitsFor(`/${m}`), []);
    assert.equal(await GATED["gate.send"].performed(name, m), 0);
  });

  test("negative: http.write refuses a non-allowlisted host before creating a ticket", async () => {
    const name = uniqueName("gate");
    await install(GATED["http.write"].bundle(name));
    const r = await callStub(name, "HTTP", "send", [{ url: "https://evil.test/x", method: "POST", purpose: "x" }]);
    assert.equal(r.ok, false);
    assert.deepEqual(await approvalsOf(name), []);
  });

  test("approvals.request queues an item; approving it records the decision and performs nothing", async () => {
    const name = uniqueName();
    await install(bundle({ name, scopes: ["approvals.request"] }));
    const t = await callStub(name, "APPROVALS", "request", [{ title: "Holiday designs", items: [{ kind: "text", label: "Copy", text: "Sale!" }] }]);
    assert.equal(t.value.status, "pending_approval");
    const got = await callStub(name, "APPROVALS", "get", [t.value.approvalId]);
    assert.equal(got.value.state, "pending");
    await approveOk(t.value.approvalId);
    const after = await callStub(name, "APPROVALS", "get", [t.value.approvalId]);
    assert.equal(after.value.state, "approved");
    assert.deepEqual(after.value.decidedBy, { userId: "owner-1" });
    // A plugin sees only its own approvals.
    const other = uniqueName();
    await install(bundle({ name: other, scopes: ["approvals.request"] }));
    assert.deepEqual(await callStub(other, "APPROVALS", "get", [t.value.approvalId]), { ok: true, value: null });
    assert.deepEqual((await callStub(other, "APPROVALS", "list", [])).value, []);
    // The kernel's install ticket for the plugin is not one the plugin created.
    const own = (await callStub(name, "APPROVALS", "list", [])).value;
    assert.deepEqual(own.map((a: any) => a.approvalId), [t.value.approvalId]);
    const installTicket = (await kernelApprovalsOf(name))[0];
    assert.deepEqual(await callStub(name, "APPROVALS", "get", [installTicket.approvalId]), { ok: true, value: null });
  });
});

// ---------------------------------------------------------------------------
// Upgrade
// ---------------------------------------------------------------------------

describe("upgrade", () => {
  const V1_MIGRATIONS = ["CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL);"];

  async function installV1(name: string, scopes: string[] = []) {
    await install(bundle({ name, scopes, migrations: V1_MIGRATIONS }));
    await act(name, "sql", { s: "INSERT INTO notes (body) VALUES ('kept from v1')" });
  }

  async function requestUpgrade(name: string, b: Bundle) {
    const res = await k.post(`/test/plugins/${name}/upgrade`, { bundle: b });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    return res.body;
  }

  test("an approved upgrade swaps the code and runs only the new migrations; data survives", async () => {
    const name = uniqueName();
    await installV1(name);
    const v2 = bundle({ name, version: "1.1.0", worker: probeWorker("v2"), migrations: [...V1_MIGRATIONS, "ALTER TABLE notes ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;"] });
    const up = await requestUpgrade(name, v2);
    assert.equal(up.report.needsConsent, false);
    assert.deepEqual(up.report.addedMigrations, ["migrations/0002_m2.sql"]);
    assert.equal(await act(name, "version"), "v1", "old code runs while the upgrade is pending");
    await approveOk(up.ticket.approvalId);
    assert.equal(await act(name, "version"), "v2");
    const s = await state(name);
    assert.equal(s.installed.version, "1.1.0");
    assert.deepEqual(s.migrations.map((m: any) => m.name), ["migrations/0001_m1.sql", "migrations/0002_m2.sql"]);
    // 0001 (CREATE TABLE) was not run again, or the upgrade would have failed.
    const rows = await act(name, "sql", { s: "SELECT body, pinned FROM notes" });
    assert.deepEqual(rows, { ok: true, value: [{ body: "kept from v1", pinned: 0 }] });
  });

  test("negative: an upgrade requested against an older version is refused once another upgrade was installed", async () => {
    const name = uniqueName();
    await installV1(name);
    const first = await requestUpgrade(name, bundle({ name, version: "1.1.0", worker: probeWorker("v2"), migrations: V1_MIGRATIONS }));
    // Requested against 1.0.0; adds a scope, so its consent covers a diff from 1.0.0 only.
    const second = await requestUpgrade(name, bundle({ name, version: "1.2.0", scopes: ["approvals.request"], worker: probeWorker("v3"), migrations: V1_MIGRATIONS }));
    await approveOk(first.ticket.approvalId);
    const res = await approve(second.ticket.approvalId);
    assert.equal(res.body.approval.result.value.ok, false, JSON.stringify(res.body));
    assert.equal(res.body.approval.result.value.status, 409);
    assert.match(res.body.approval.result.value.error, /changed after this upgrade was requested/);
    assert.equal(await act(name, "version"), "v2");
    assert.deepEqual(await act(name, "envKeys"), []);
  });

  test("negative: a rejected upgrade leaves the old code running", async () => {
    const name = uniqueName();
    await installV1(name);
    const up = await requestUpgrade(name, bundle({ name, version: "1.1.0", worker: probeWorker("v2"), migrations: V1_MIGRATIONS }));
    await reject(up.ticket.approvalId);
    assert.equal(await act(name, "version"), "v1");
    assert.equal((await state(name)).installed.version, "1.0.0");
  });

  test("negative: an upgrade that needs consent is refused without it, and the old code keeps running", async () => {
    const name = uniqueName();
    await installV1(name);
    const v2 = bundle({ name, version: "1.1.0", scopes: ["approvals.request"], worker: probeWorker("v2"), migrations: V1_MIGRATIONS });
    const direct = await k.post(`/test/plugins/${name}/swap`, { bundle: v2, consent: false });
    assert.equal(direct.status, 409, JSON.stringify(direct.body));
    assert.match(direct.body.error, /consent/);
    assert.equal(await act(name, "version"), "v1");
    assert.deepEqual(await act(name, "envKeys"), []);
    // Through the queue, the ticket shows what needs consent; approving it is the consent.
    const up = await requestUpgrade(name, v2);
    assert.equal(up.report.needsConsent, true);
    assert.deepEqual(up.report.addedScopes, ["approvals.request"]);
    const a = await approval(up.ticket.approvalId);
    assert.equal(a.scope, "kernel.upgrade");
    assert.deepEqual(a.request.report.addedScopes, ["approvals.request"]);
    await approveOk(up.ticket.approvalId);
    assert.equal(await act(name, "version"), "v2");
    assert.deepEqual(await act(name, "envKeys"), ["APPROVALS"]);
  });

  test("negative: dropping a scope removes its stub even when worker.ts is unchanged", async () => {
    const name = uniqueName();
    await installV1(name, ["approvals.request"]);
    assert.deepEqual(await act(name, "envKeys"), ["APPROVALS"]);
    const up = await requestUpgrade(name, bundle({ name, version: "1.0.1", migrations: V1_MIGRATIONS }));
    await approveOk(up.ticket.approvalId);
    assert.deepEqual(await act(name, "envKeys"), []);
  });

  test("negative: an invalid upgrade (an applied migration edited) is refused with no ticket", async () => {
    const name = uniqueName();
    await installV1(name);
    const res = await k.post(`/test/plugins/${name}/upgrade`, { bundle: bundle({ name, version: "1.1.0", migrations: ["CREATE TABLE notes (id INTEGER);"] }) });
    assert.equal(res.status, 422, JSON.stringify(res.body));
    assert.ok(res.body.errors.some((e: any) => e.code === "upgrade.migration-changed"));
    assert.equal((await kernelApprovalsOf(name)).filter((a) => a.scope === "kernel.upgrade").length, 0);
  });

  test("negative: an upgrade whose migration fails is not installed; old code and data are intact", async () => {
    const name = uniqueName();
    await installV1(name);
    const v2 = bundle({
      name,
      version: "1.1.0",
      worker: probeWorker("v2"),
      migrations: [...V1_MIGRATIONS, "ALTER TABLE notes ADD COLUMN flag INTEGER;", "DROP TABLE notes; INSERT INTO no_such_table VALUES (1);"],
    });
    const up = await requestUpgrade(name, v2);
    const res = await approve(up.ticket.approvalId);
    assert.equal(res.body.approval.result.value.ok, false, JSON.stringify(res.body));
    assert.equal(await act(name, "version"), "v1");
    const s = await state(name);
    assert.equal(s.installed.version, "1.0.0");
    assert.deepEqual(s.migrations.map((m: any) => m.name), ["migrations/0001_m1.sql"]);
    const rows = await act(name, "sql", { s: "SELECT * FROM notes" });
    assert.deepEqual(rows, { ok: true, value: [{ id: 1, body: "kept from v1" }] }, "no column added, table not dropped");
  });
});

// ---------------------------------------------------------------------------
// Gate
// ---------------------------------------------------------------------------

describe("FakeCore is off unless the test harness turns it on", () => {
  let real: Started;
  before(async () => {
    real = await startKernel({ fakeCore: false });
  });
  after(async () => {
    await real?.stop();
  });

  // Changed in issue #4: every stub is backed by a real kernel module, so
  // nothing refuses without FakeCore. Without it there is also no test
  // outbound channel, which is the production case: an approved email is
  // not sent.
  test("without FAKE_CORE_ON, the stubs use the real modules, and an approved email is not sent (no channel configured)", async () => {
    await businessSet(real);
    const name = uniqueName();
    const ticket = (await real.post("/test/plugins/install", { bundle: bundle({ name, scopes: ["crm.contacts.write", "gate.send"], mail: true }) })).body.ticket;
    const ok = await real.post(`/test/approvals/${ticket.approvalId}/approve`, { userId: "owner-1" });
    assert.equal(ok.body.approval.result.value.ok, true, JSON.stringify(ok.body));
    const call = async (binding: string, method: string, args: unknown[]) => {
      const res = await real.post(`/test/plugins/${name}/actions/call`, { input: { o: { binding, method, args } } });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return res.body.result;
    };
    const up = await call("CRM", "upsertContact", [{ email: "real@example.com", name: "Real" }]);
    assert.equal(up.ok, true, JSON.stringify(up));
    assert.equal(up.value.created, true);
    const got = await call("CRM", "getContact", [up.value.contact.id]);
    assert.equal(got.value.email, "real@example.com");
    const item = await call("STORE", "save", [`${name}.notice`, { name: "hello", data: { subject: "hello", html: "<p>hello</p>", text: "hello", to: [up.value.contact.id] } }]);
    assert.equal(item.ok, true, JSON.stringify(item));
    const msg = await call("GATE", "ask", [{ item: item.value.id }]);
    assert.equal(msg.ok, true, JSON.stringify(msg));
    const sent = await real.post(`/test/approvals/${msg.value.approvalId}/approve`, { userId: "owner-1" });
    assert.equal(sent.body.approval.state, "approved");
    const one = await call("GATE", "send", [{ under: item.value.id, to: up.value.contact.id, subject: "hello", html: "<p>hello</p>", text: "hello" }]);
    assert.notEqual(one.value?.status, "sent", JSON.stringify(one));
    const status = await call("GATE", "status", [item.value.id]);
    assert.equal(status.value.sent, 0, JSON.stringify(status));
    const log = await real.get("/test/fake-core/log");
    assert.equal(log.status, 500, "FakeCore itself is unreachable");
  });
});

describe("test routes are off unless the test harness enables them", () => {
  let plain: Started;
  before(async () => {
    plain = await startKernel({ spikeRoutes: false });
  });
  after(async () => {
    await plain?.stop();
  });

  test("without SPIKE_ROUTES, every /test route is 404", async () => {
    for (const [method, path] of [
      ["POST", "/test/plugins/install"],
      ["POST", "/test/plugins/x/upgrade"],
      ["POST", "/test/plugins/x/swap"],
      ["POST", "/test/plugins/x/actions/version"],
      ["POST", "/test/plugins/x/credentials"],
      ["GET", "/test/plugins/x/state"],
      ["GET", "/test/approvals"],
      ["GET", "/test/approvals/abc"],
      ["POST", "/test/approvals/abc/approve"],
      ["POST", "/test/approvals/abc/reject"],
      ["GET", "/test/fake-core/log"],
      ["POST", "/test/approvals/abc/expire"],
      ["GET", "/test/workflow-runs/x/y"],
      ["POST", "/test/fake-core/channel-fails"],
      ["POST", "/test/approvals/backdated"],
      ["GET", "/test/vault/rows"],
      ["GET", "/test/api-routes"],
      ["POST", "/test/identity/expire"],
      ["POST", "/test/previews/00000000-0000-0000-0000-000000000000/expire"],
      ["GET", "/test/plugins/x/kept-data"],
      ["POST", "/test/plugins/x/kept-data/expire"],
      ["GET", "/test/plugins/x/versions"],
      ["POST", "/test/approvals/leftover"],
      ["POST", "/test/plugins/x/calls/open"],
      ["GET", "/test/plugins/x/calls/y"],
      ["GET", "/test/workflow-row/x"],
      ["POST", "/test/workflow-row/x/mark-done"],
    ] as const) {
      const res = method === "GET" ? await plain.get(path) : await plain.post(path, { bundle: {} });
      assert.equal(res.status, 404, `${method} ${path}: ${JSON.stringify(res.body)}`);
    }
  });
});
