// Issue #428 (F-13, F-14): the campaigns worker's actions in plain Node
// against a context that counts every kernel call and fails the 501st
// (scripts/catalog-kit.ts countingCtx): one plugin call may make 500 kernel
// calls on Cloudflare, and local workerd does not enforce it. Then a send
// where the kernel skips someone: the skipped person is settled, so the
// campaign ends as sent.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { countingCtx, KERNEL_CALLS_PER_PLUGIN_CALL, loadCatalogWorker } from "../../../scripts/catalog-kit.ts";

const KIND = "campaigns.campaign";
type Thing = { id: string; kind: string; name: string; data: Record<string, unknown>; updatedAt: string };
type Mail = { to: string; subject: string; html: string; text: string };
type Status = { state: string; unsent: string[]; sent: number; recipients: number; from: string };

function fakes(things: Map<string, Thing>, status: (id: string) => Status | null, send: (to: string, m: Mail) => { status: string; reason?: string }, name = "Ann Lee") {
  const finished: { ok: boolean; message: string }[] = [];
  const saves: { id?: string; data: Record<string, unknown> }[] = [];
  return {
    finished,
    saves,
    env: {
      STORE: {
        get: (_k: string, id: string) => things.get(id) ?? null,
        save: (_k: string, t: { id?: string; name?: string; data: Record<string, unknown> }) => {
          saves.push(t);
          const old = t.id ? things.get(t.id) : undefined;
          const next: Thing = { id: t.id ?? `c-${things.size + 1}`, kind: KIND, name: t.name ?? old?.name ?? "", data: { ...old?.data, ...t.data }, updatedAt: "" };
          things.set(next.id, next);
          return next;
        },
        list: (_k: string, o: { after?: string; limit: number }) => {
          const all = [...things.values()];
          const start = o.after ? Number(o.after) : 0;
          return { things: all.slice(start, start + o.limit), next: start + o.limit < all.length ? String(start + o.limit) : null };
        },
      },
      GATE: { status, send: (m: Mail) => send(m.to, m) },
      CRM: { getContact: (id: string) => ({ id, name: { text: name }, email: `${id}@example.com`, phone: null, tags: [] }) },
      ACTIVITY: { start: () => "h-1", progress: () => undefined, finish: (_h: string, f: { ok: boolean; message: string }) => void finished.push(f) },
      WORKFLOWS: { start: () => undefined },
    },
  };
}

const campaign = (id: string, audience: string[], status = "asked"): Thing => ({ id, kind: KIND, name: "Spring", data: { subject: "Spring news", html: "<p>Hi {{first_name|there}}</p>", text: "Hi {{first_name|there}}", audience, status }, updatedAt: "" });

describe("campaigns: every action stays under the kernel call limit", () => {
  test("the recipients of a campaign of 600 show the first 400 and say so", async () => {
    const w = await loadCatalogWorker("campaigns");
    const ids = Array.from({ length: 600 }, (_, i) => `p${i}`);
    const things = new Map([["c1", campaign("c1", ids)]]);
    const f = fakes(things, () => ({ state: "active", unsent: ids, sent: 0, recipients: 600, from: "" }), () => ({ status: "sent" }));
    const k = countingCtx("campaigns", f.env);
    const r = await w.actions.campaignRecipients({ id: "c1" }, k.ctx);
    assert.equal(r.rows.length, 401, "400 people and a last row that says the table is cut");
    assert.equal(r.rows[400].name, "Showing the first 400 of 600 people.");
    assert.equal(r.note, "Showing the first 400 of 600 people.");
    assert.ok(k.calls() <= KERNEL_CALLS_PER_PLUGIN_CALL, `${k.calls()} calls`);
  });

  test("the stats over 700 campaigns read the first 400 and say so", async () => {
    const w = await loadCatalogWorker("campaigns");
    const things = new Map<string, Thing>();
    for (let i = 0; i < 700; i++) things.set(`c${i}`, campaign(`c${i}`, ["p1"], "draft"));
    const f = fakes(things, () => ({ state: "pending", unsent: ["p1"], sent: 0, recipients: 1, from: "" }), () => ({ status: "sent" }));
    const k = countingCtx("campaigns", f.env);
    const stats = await w.actions.campaignStats({}, k.ctx);
    assert.equal(stats.campaigns, 400);
    assert.equal(stats.note, "Counts the first 400 campaigns; there are more.");
    assert.ok(k.calls() <= KERNEL_CALLS_PER_PLUGIN_CALL, `${k.calls()} calls`);
  });
});

describe("campaigns: a skipped person is settled (issue #428, F-14)", () => {
  test("one sent and one skipped: the campaign moves to Sent, says so, and a second Send sends nobody", async () => {
    const w = await loadCatalogWorker("campaigns");
    const things = new Map([["c1", campaign("c1", ["ann", "bob"])]]);
    const unsent = new Set(["ann", "bob"]);
    let sent = 0;
    const f = fakes(
      things,
      () => ({ state: "active", unsent: [...unsent], sent, recipients: 2, from: "" }),
      (to) => {
        if (to === "bob") return { status: "skipped", reason: "The person has not consented to marketing email." };
        unsent.delete(to);
        sent++;
        return { status: "sent" };
      },
    );
    const k = countingCtx("campaigns", f.env);
    const started = await w.actions.sendCampaign({ id: "c1" }, k.ctx);
    assert.equal(started.started, "h-1");
    assert.match(started.message, /Sending to 2 people/);
    const batch = await w.actions.sendBatch({ id: "c1", handle: "h-1" }, k.ctx);
    assert.equal(batch.done, true);
    assert.equal(f.finished.length, 1);
    assert.match(f.finished[0].message, /1 sent, 1 skipped\. Not sent: 1 no marketing consent on record\./);
    assert.ok(f.saves.some((s) => s.id === "c1" && s.data.status === "sent"), "the card moved to Sent");
    assert.equal(things.get("c1")!.data.status, "sent");

    const again = await w.actions.sendCampaign({ id: "c1" }, k.ctx);
    assert.equal(again.started, undefined);
    assert.match(again.message, /Everyone approved was sent or skipped: Sent to 1 person, skipped 1/);
    const refreshed = await w.actions.refreshCampaign({ id: "c1" }, k.ctx);
    assert.equal(refreshed.message, "Sent to 1 person, skipped 1.");
    const cards = await w.actions.campaignCards({ ids: ["c1"] }, k.ctx);
    assert.match(cards.cards.c1.html, /Sent to 1 person, skipped 1/);
  });
});

describe("campaigns: a cancelled send is not settled (issue #428 review)", () => {
  test("the kernel cancels a send when no email channel resolves; the next Send tries that person again", async () => {
    const w = await loadCatalogWorker("campaigns");
    const things = new Map([["c1", campaign("c1", ["ann"])]]);
    const unsent = new Set(["ann"]);
    let sent = 0;
    let channel = false;
    const tries: string[] = [];
    const f = fakes(
      things,
      () => ({ state: "active", unsent: [...unsent], sent, recipients: 1, from: "" }),
      (to) => {
        tries.push(to);
        if (!channel) return { status: "cancelled", reason: "No email channel is set up." };
        unsent.delete(to);
        sent++;
        return { status: "sent" };
      },
    );
    const k = countingCtx("campaigns", f.env);
    await w.actions.sendCampaign({ id: "c1" }, k.ctx);
    await w.actions.sendBatch({ id: "c1", handle: "h-1" }, k.ctx);
    assert.deepEqual(tries, ["ann"]);
    assert.notEqual(things.get("c1")!.data.status, "sent", "not settled: the card stays where it was");
    const rows = (await w.actions.campaignRecipients({ id: "c1" }, k.ctx)).rows;
    assert.equal(rows[0].result, "Cancelled, tried again on the next Send");

    channel = true;
    // The run above is finished; a new one gets its own handle.
    f.env.ACTIVITY.start = () => "h-2";
    const again = await w.actions.sendCampaign({ id: "c1" }, k.ctx);
    assert.equal(again.started, "h-2", JSON.stringify(again));
    assert.match(again.message, /Sending to 1 person/);
    await w.actions.sendBatch({ id: "c1", handle: "h-2" }, k.ctx);
    assert.deepEqual(tries, ["ann", "ann"]);
    assert.equal(things.get("c1")!.data.status, "sent");
  });
});

describe("campaigns: names a visitor typed (issue #428, F-03)", () => {
  const sendOne = async (name: string, data: Record<string, unknown>) => {
    const w = await loadCatalogWorker("campaigns");
    const things = new Map([["c1", { ...campaign("c1", ["ann"]), data: { ...campaign("c1", ["ann"]).data, ...data } }]]);
    const mails: Mail[] = [];
    const f = fakes(things, () => ({ state: "active", unsent: mails.length ? [] : ["ann"], sent: mails.length, recipients: 1, from: "" }), (_to, m) => (mails.push(m), { status: "sent" }), name);
    const k = countingCtx("campaigns", f.env);
    await w.actions.sendCampaign({ id: "c1" }, k.ctx);
    await w.actions.sendBatch({ id: "c1", handle: "h-1" }, k.ctx);
    assert.equal(mails.length, 1);
    return mails[0];
  };

  test("an apostrophe in a name is escaped in the HTML, and the subject takes it", async () => {
    const m = await sendOne("Ann O'Brien", { subject: "Hi {{first_name|there}}", html: "<p title='{{name}}'>Hi {{name}}</p>" });
    assert.equal(m.subject, "Hi Ann");
    assert.equal(m.html, "<p title='Ann O&#39;Brien'>Hi Ann O&#39;Brien</p>");
  });

  test("names written with a dot are kept in the subject and the email", async () => {
    for (const name of ["J.Smith", "A.Khan", "Mohd.Ali", "Mary St.Clair", "Dr.Ann Lee"]) {
      const m = await sendOne(name, { subject: "Hi {{name|there}}", html: "<p>Hi {{name|there}}</p>" });
      assert.equal(m.subject, `Hi ${name}`, name);
      assert.equal(m.html, `<p>Hi ${name}</p>`, name);
    }
  });

  test("a name with a web address is left out everywhere; a name that is not name-like is left out of the subject", async () => {
    const link = await sendOne("www.evil.example.com", { subject: "Hi {{first_name|there}}", html: "<p>Hi {{name|there}}</p>", text: "Hi {{name|there}}" });
    assert.equal(link.subject, "Hi there");
    assert.equal(link.html, "<p>Hi there</p>");
    assert.equal(link.text, "Hi there");
    const odd = await sendOne("Ann <i>Lee</i>", { subject: "Hi {{name|there}}", html: "<p>Hi {{name}}</p>" });
    assert.equal(odd.subject, "Hi there");
    assert.equal(odd.html, "<p>Hi Ann &lt;i&gt;Lee&lt;/i&gt;</p>");
  });
});

describe("campaigns: the email footer's placeholders reach the kernel as written (issue #477)", () => {
  test("{{unsubscribe_url}}, {{business.name}} and {{business.address}} are not merge fields; the others are filled", async () => {
    const w = await loadCatalogWorker("campaigns");
    const html = `<p>Hi {{first_name|there}}</p><p>{{business.name}}, {{business.address}}</p><a href="{{unsubscribe_url}}">Unsubscribe</a>`;
    const text = "Hi {{first_name|there}}\n{{business.name}}, {{business.address}}\nStop: {{unsubscribe_url}}";
    const things = new Map([["c1", { ...campaign("c1", ["ann"]), data: { ...campaign("c1", ["ann"]).data, html, text } }]]);
    const mails: Mail[] = [];
    const f = fakes(things, () => ({ state: "active", unsent: mails.length ? [] : ["ann"], sent: mails.length, recipients: 1, from: "" }), (_to, m) => {
      mails.push(m);
      return { status: "sent" };
    });
    const k = countingCtx("campaigns", f.env);
    await w.actions.sendCampaign({ id: "c1" }, k.ctx);
    await w.actions.sendBatch({ id: "c1", handle: "h-1" }, k.ctx);
    assert.equal(mails.length, 1);
    assert.equal(mails[0].html, `<p>Hi Ann</p><p>{{business.name}}, {{business.address}}</p><a href="{{unsubscribe_url}}">Unsubscribe</a>`);
    assert.equal(mails[0].text, "Hi Ann\n{{business.name}}, {{business.address}}\nStop: {{unsubscribe_url}}");
  });
});

describe("campaigns: a merged value never becomes a footer placeholder (review of #478)", () => {
  test("a contact named {{unsubscribe_url}} gets the braces broken in both parts", async () => {
    const w = await loadCatalogWorker("campaigns");
    const things = new Map([["c1", { ...campaign("c1", ["ann"]), data: { ...campaign("c1", ["ann"]).data, html: "<p>Hi {{first_name|there}}</p>", text: "Hi {{first_name|there}}" } }]]);
    const mails: Mail[] = [];
    const f = fakes(things, () => ({ state: "active", unsent: mails.length ? [] : ["ann"], sent: mails.length, recipients: 1, from: "" }), (_to, m) => {
      mails.push(m);
      return { status: "sent" };
    }, "{{unsubscribe_url}}");
    const k = countingCtx("campaigns", f.env);
    await w.actions.sendCampaign({ id: "c1" }, k.ctx);
    await w.actions.sendBatch({ id: "c1", handle: "h-1" }, k.ctx);
    assert.equal(mails[0].html, "<p>Hi &#123;{unsubscribe_url}}</p>");
    assert.equal(mails[0].text, "Hi  { {unsubscribe_url}}");
    assert.doesNotMatch(mails[0].subject, /\{\{/);
  });
});
