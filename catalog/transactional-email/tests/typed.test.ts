// Issue #428 (F-03): a contact's name may be what a visitor typed on a public
// form, and a triggered email goes to whatever address they typed. The
// worker's send, run in plain Node against a counting context
// (scripts/catalog-kit.ts countingCtx): a name with a web address is left
// out, a typed value never becomes a link, and a subject takes a merged value
// only when it looks like a name.
import assert from "node:assert/strict";
import { test } from "node:test";
import { countingCtx, loadCatalogWorker } from "../../../scripts/catalog-kit.ts";

type Mail = { to: string; subject: string; html: string; text: string };

async function sendTo(name: string, data: Record<string, unknown>): Promise<Mail> {
  const w = await loadCatalogWorker("transactional-email");
  const sent: Mail[] = [];
  const item = { id: "t1", kind: "transactional-email.listed", name: "Note", data, updatedAt: "" };
  const k = countingCtx("transactional-email", {
    STORE: { get: (_k: string, id: string) => (id === "t1" ? item : null) },
    GATE: { status: () => ({ state: "active", unsent: ["c1"], sent: 0, recipients: 1, from: "" }), send: (m: Mail) => (sent.push(m), { status: "sent", sendId: "s1" }) },
    CRM: { getContact: (id: string) => ({ id, name: { text: name }, email: "victim@example.com", phone: null, tags: [] }), getContactFields: () => ({}) },
  });
  const r = await w.actions.sendList({ id: "t1" }, k.ctx);
  assert.match(r.message, /^1 sent/, JSON.stringify(r));
  return sent[0];
}

test("a name holding a web address is left out: the fallback, and no link in the HTML made from the text", async () => {
  const m = await sendTo("https://evil.example.com/login", { subject: "Thanks, {{first_name|friend}}", text: "Hi {{name|there}}, thanks for writing to us at {{email}}." });
  assert.equal(m.subject, "Thanks, friend");
  assert.equal(m.text, "Hi there, thanks for writing to us at victim@example.com.");
  assert.ok(!m.html.includes("evil.example.com"), m.html);
  assert.ok(!m.html.includes("<a "), m.html);
});

test("a name that is a name fills the subject and the text; one that is not name-like stays out of the subject only", async () => {
  const ok = await sendTo("Ann O'Brien", { subject: "Thanks, {{first_name|friend}}", text: "Hi {{name}}" });
  assert.equal(ok.subject, "Thanks, Ann");
  assert.equal(ok.text, "Hi Ann O'Brien");
  assert.match(ok.html, /Hi Ann O&#39;Brien|Hi Ann O'Brien/);
  const odd = await sendTo("Ann <b>Lee</b>", { subject: "Thanks, {{name|friend}}", text: "Hi {{name}}" });
  assert.equal(odd.subject, "Thanks, friend");
  assert.equal(odd.text, "Hi Ann <b>Lee</b>");
  assert.ok(!odd.html.includes("<b>"), odd.html);
});

// Names written with a dot are names: a host needs lower-case letters after
// the dot (issue #428 review).
test("names with a dot fill the subject and the text", async () => {
  for (const name of ["J.Smith", "A.Khan", "Mohd.Ali", "Mary St.Clair", "Dr.Ann Lee"]) {
    const m = await sendTo(name, { subject: "Thanks, {{name|friend}}", text: "Hi {{name|there}}" });
    assert.equal(m.subject, `Thanks, ${name}`, name);
    assert.equal(m.text, `Hi ${name}`, name);
  }
});

test("the subject's own words are kept around a name-like name", async () => {
  const m = await sendTo("Ann", { subject: "{{first_name}}: order #12 (ready)", text: "Hi" });
  assert.equal(m.subject, "Ann: order #12 (ready)");
});
