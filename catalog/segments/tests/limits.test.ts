// Issue #428 (F-13): one plugin call may make 500 kernel calls on Cloudflare,
// and local workerd does not enforce it. These run the segments worker's
// actions in plain Node against a context that counts every kernel call and
// fails the 501st (scripts/catalog-kit.ts countingCtx).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { countingCtx, KERNEL_CALLS_PER_PLUGIN_CALL, loadCatalogWorker } from "../../../scripts/catalog-kit.ts";

const KIND = "segments.segment";
type Thing = { id: string; kind: string; name: string; data: Record<string, unknown>; updatedAt: string };

function fakes(things: Map<string, Thing>, contacts: number) {
  let n = 0;
  const save = (_kind: string, t: { id?: string; name?: string; data: Record<string, unknown> }) => {
    const id = t.id ?? `seg-${++n}`;
    const old = things.get(id);
    const next: Thing = { id, kind: KIND, name: t.name ?? old?.name ?? "", data: { ...old?.data, ...t.data }, updatedAt: new Date().toISOString() };
    things.set(id, next);
    return next;
  };
  const all = () => [...things.values()];
  return {
    STORE: {
      save,
      get: (_kind: string, id: string) => things.get(id) ?? null,
      list: (_kind: string, o: { after?: string; limit: number }) => {
        const start = o.after ? Number(o.after) : 0;
        const page = all().slice(start, start + o.limit);
        return { things: page, next: start + o.limit < all().length ? String(start + o.limit) : null };
      },
    },
    CRM: {
      findContacts: (q: { email: string }) => (Number(q.email.split("@")[0].slice(1)) < contacts ? [{ id: `c-${q.email}` }] : []),
      searchContacts: () => ({ ids: Array.from({ length: 900 }, (_, i) => `r-${i}`) }),
      getContact: (id: string) => ({ id, name: { text: "Ann" }, email: `${id}@example.com`, phone: null, tags: [] }),
    },
  };
}

const emails = (n: number) => Array.from({ length: n }, (_, i) => `p${i}@example.com`).join(", ");

describe("segments: every action stays under the kernel call limit", () => {
  test("the kit fails the 501st kernel call, as Cloudflare would", async () => {
    const k = countingCtx("segments", fakes(new Map(), 0));
    for (let i = 0; i < KERNEL_CALLS_PER_PLUGIN_CALL; i++) await k.ctx.env.STORE.get(KIND, "x");
    await assert.rejects(k.ctx.env.STORE.get(KIND, "x"), /more than 500 kernel calls/);
  });

  test("a list of more than 400 emails is refused before any lookup; 400 fit", async () => {
    const seg = await loadCatalogWorker("segments");
    const k = countingCtx("segments", fakes(new Map(), 1000));
    await assert.rejects(seg.actions.createSegment({ name: "Big", emails: emails(600) }, k.ctx), /That is 600 emails; add at most 400 at a time/);
    assert.equal(k.calls(), 0);
    const r = await seg.actions.createSegment({ name: "Fits", emails: emails(400) + ", P0@example.com" }, k.ctx);
    assert.match(r.message, /Created "Fits" with 400 members/);
    assert.ok(k.calls() <= KERNEL_CALLS_PER_PLUGIN_CALL, `${k.calls()} calls`);
  });

  test("the people of a segment of 900 show the first 400 and say so; lists of segments read the first 400 and say so", async () => {
    const seg = await loadCatalogWorker("segments");
    const things = new Map<string, Thing>();
    const k = countingCtx("segments", fakes(things, 0));
    const big = await k.ctx.env.STORE.save(KIND, { name: "Rule", data: { tags: "vip", contactIds: [] } });
    k.reset();
    const people = await seg.actions.segmentPeople({ id: big.id }, k.ctx);
    assert.equal(people.rows.length, 401, "400 people and a last row that says the table is cut");
    assert.equal(people.rows[400].name, "Showing the first 400 of 900 people.");
    assert.equal(people.note, "Showing the first 400 of 900 people.");
    assert.ok(k.calls() <= KERNEL_CALLS_PER_PLUGIN_CALL, `${k.calls()} calls`);
    for (let i = 0; i < 700; i++) things.set(`l-${i}`, { id: `l-${i}`, kind: KIND, name: `List ${i}`, data: { contactIds: ["c-1"] }, updatedAt: "" });
    k.reset();
    const listed = await seg.actions.listSegments({}, k.ctx);
    assert.equal(listed.rows.length, 400);
    assert.equal(listed.note, "Counts the first 400 segments; there are more.");
    k.reset();
    const stats = await seg.actions.segmentStats({}, k.ctx);
    assert.equal(stats.segments, 400);
    assert.equal(stats.note, "Counts the first 400 segments; there are more.");
    assert.ok(k.calls() <= KERNEL_CALLS_PER_PLUGIN_CALL, `${k.calls()} calls`);
    assert.ok(k.calls() <= KERNEL_CALLS_PER_PLUGIN_CALL, `${k.calls()} calls`);
  });
});
