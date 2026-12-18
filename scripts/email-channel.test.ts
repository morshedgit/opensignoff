// Issue #156: an approved email goes out through Cloudflare Email Service (the
// send_email binding EMAIL). wrangler.jsonc has it commented out (it needs
// Email Routing on the account), so this test runs the kernel with a copy of
// wrangler.jsonc that turns it on. FakeCore is off, so this is the
// production path; the local runtime simulates the binding and sends
// nothing. The channel's own cases (fake binding, errors, footer) are in
// scripts/email-channel.unit.test.ts.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";
import { payloadDigest } from "../src/shell/digest.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, askMail, bundle, sendMail, type Mail, type Session } from "./kit.ts";
import { readWranglerConfig } from "./predeploy-check.ts";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let marketer: Session;
const PLUGIN = `mailer-${process.pid % 1000}`;
let contactId: string;

let dir: string;

// wrangler.jsonc with the email binding uncommented, paths made absolute.
async function configWithEmail(): Promise<string> {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const c = (await readWranglerConfig(join(root, "wrangler.jsonc"))) as Record<string, any>;
  assert.equal(c.send_email, undefined, "wrangler.jsonc keeps the binding commented out");
  delete c.$schema;
  c.main = join(root, c.main);
  c.assets = { ...c.assets, directory: join(root, c.assets.directory) };
  c.send_email = [{ name: "EMAIL" }];
  dir = mkdtempSync(join(tmpdir(), "os-email-"));
  writeFileSync(join(dir, "wrangler.json"), JSON.stringify(c));
  return join(dir, "wrangler.json");
}

before(async () => {
  k = await startKernel({ fakeCore: false, config: await configWithEmail() });
  A = api(k);
  owner = await A.setup();
  marketer = await A.addUser(owner, "marketer", "marketer@example.test");
  const res = await k.post("/test/plugins/install", { bundle: bundle({ name: PLUGIN, scopes: ["crm.contacts.write", "gate.send"], mail: true }) });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: owner.user.id });
  assert.equal(ok.body.approval.result?.value?.ok, true, JSON.stringify(ok.body));
  contactId = (await run("CRM", "upsertContact", [{ email: "jane@example.com", name: "Jane" }])).contact.id;
  assert.equal((await A.post(`/contacts/${contactId}/consent`, { channel: "email", basis: "express" }, owner)).status, 200);
});

after(async () => {
  await k?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

async function run(binding: string, method: string, args: unknown[]) {
  const r = await A.post(`/plugins/${PLUGIN}/actions/call`, { input: { o: { binding, method, args } } }, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.result.ok, true, JSON.stringify(r.body));
  return r.body.result.value;
}

const EMAIL = (): Mail => ({ to: [contactId], purpose: "marketing", subject: "Your refill", html: "<p>Your refill is due.</p>", text: "Your refill is due." });

// Asks for the email, approves it in the inbox, then sends it to each
// contact it was approved for.
async function sendAndApprove() {
  const asked = await askMail(run, PLUGIN, EMAIL());
  const card = (await A.get(`/approvals/${asked.approvalId}`, owner)).body.approval;
  const r = await A.post(`/approvals/${asked.approvalId}/decision`, { decision: "approve", shownDigest: await payloadDigest(card.payload) }, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { approval: r.body.approval, sent: await sendMail(run, asked.item, EMAIL()) };
}

const sentEntries = async () => ((await A.get(`/contacts/${contactId}`, owner)).body.history as any[]).filter((h) => h.kind === "message.sent");

describe("the email channel on the local runtime", () => {
  test("the settings say the binding is connected and no sender is set; only an Owner sets one", async () => {
    const r = await A.get("/settings/email", marketer);
    assert.equal(r.status, 200);
    // `carrier` (issue #214): what would carry an email now.
    assert.deepEqual(r.body, { sender: null, connected: true, carrier: "cloudflare-email" });
    assert.equal((await A.post("/settings/email", { fromAddress: "hello@example.com" }, marketer)).status, 403);
    const bad = await A.post("/settings/email", { fromAddress: "Example Studio <hello@example.com>" }, owner);
    assert.equal(bad.status, 400);
  });

  // The gate refuses at the ask what the channel could not carry (docs/store.md section 4).
  const ask = async () => {
    const m = EMAIL();
    const item = await run("STORE", "save", [`${PLUGIN}.mail`, { name: m.subject, data: { subject: m.subject, html: m.html, text: m.text, to: m.to } }]);
    return A.post(`/plugins/${PLUGIN}/actions/call`, { input: { o: { binding: "GATE", method: "ask", args: [{ item: item.id }] } } }, owner);
  };

  test("without the business name and address the email is refused when it is asked for, because the footer carries them", async () => {
    const r = await ask();
    assert.equal(r.body.result.ok, false, JSON.stringify(r.body));
    assert.match(r.body.result.error, /business name and address, and they are not set\..*Nothing was queued\./);
    assert.deepEqual(await sentEntries(), []);
  });

  test("without a from address it is refused too", async () => {
    assert.equal((await A.post("/settings/business", { name: "Example Studio", address: "1 Main St, Example City" }, owner)).status, 200);
    const r = await ask();
    assert.equal(r.body.result.ok, false, JSON.stringify(r.body));
    assert.match(r.body.result.error, /sent from your sender address, and it is not set\..*Nothing was queued\./);
    assert.equal((await A.post("/settings/email", { fromAddress: "hello@example.com", fromName: "Example Studio" }, owner)).status, 200);
  });

  test("with both set, the approved email is sent and message.sent names the channel", async () => {
    const { approval: a, sent } = await sendAndApprove();
    assert.equal(a.failure, undefined, JSON.stringify(a));
    assert.equal(a.state, "approved");
    assert.equal(sent[contactId]?.status, "sent", JSON.stringify(sent));
    const entries = await sentEntries();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].source, "core", JSON.stringify(entries[0]));
    assert.match(entries[0].summary.text, /^Email "Your refill" sent to jane@example\.com, under approval /);
    assert.equal(entries[0].data.value.channel, "cloudflare-email", JSON.stringify(entries[0]));
  });
});
