// Issue #477: the templates plugin's footer actions in plain Node against a
// context that counts every kernel call and fails the 501st
// (scripts/catalog-kit.ts countingCtx). "Update every template" changes at
// most 400 templates a press, says when it stopped early, and stays under
// the limit; one footer is used by both actions. Sample data is made up.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { countingCtx, KERNEL_CALLS_PER_PLUGIN_CALL, loadCatalogWorker } from "../../../scripts/catalog-kit.ts";

type Thing = { id: string; kind: string; name: string; data: Record<string, unknown>; updatedAt: string };

function store() {
  const things = new Map<string, Thing>();
  let next = 0;
  return {
    things,
    STORE: {
      get: (_k: string, id: string) => things.get(id) ?? null,
      save: (kind: string, t: { id?: string; name?: string; data: Record<string, unknown> }) => {
        const old = t.id ? things.get(t.id) : undefined;
        const v: Thing = { id: t.id ?? `${kind}-${++next}`, kind, name: t.name ?? old?.name ?? "", data: { ...old?.data, ...t.data }, updatedAt: "" };
        things.set(v.id, v);
        return v;
      },
      list: (kind: string, o: { after?: string; limit: number }) => {
        const all = [...things.values()].filter((t) => t.kind === kind);
        const start = o.after ? Number(o.after) : 0;
        return { things: all.slice(start, start + o.limit), next: start + o.limit < all.length ? String(start + o.limit) : null };
      },
    },
  };
}

describe("templates: the footer actions (issue #477)", () => {
  test("Update every template changes at most 400 a press, says it stopped, and finishes on the next press", async () => {
    const w = await loadCatalogWorker("templates");
    const s = store();
    const k = countingCtx("templates", { STORE: s.STORE });
    const ids: string[] = [];
    for (let i = 0; i < 450; i++) ids.push(s.STORE.save("templates.template", { name: `T${i}`, data: { subject: "S", html: "<p>x</p>", text: "x" } }).id);
    for (const id of ids) {
      k.reset();
      await w.actions.useFooter({ id }, k.ctx);
    }
    const f = [...s.things.values()].find((t) => t.kind === "templates.footer")!;
    s.STORE.save("templates.footer", { id: f.id, data: { html: "<p>New {{business.name}}</p>", text: "New {{business.name}}" } });
    k.reset();
    const first = await w.actions.applyFooter({ id: f.id }, k.ctx);
    assert.match(first.message, /^Updated the footer on 400 templates\. It stopped after 400; press Update every template again for the rest\./);
    assert.ok(k.calls() <= KERNEL_CALLS_PER_PLUGIN_CALL, `${k.calls()} calls`);
    const updated = ids.filter((id) => String(s.things.get(id)!.data.text).endsWith("\n\n-- \nNew {{business.name}}"));
    assert.equal(updated.length, 400);
    k.reset();
    const second = await w.actions.applyFooter({}, k.ctx);
    assert.match(second.message, /^Updated the footer on 50 templates\. 400 already had it\./);
    assert.ok(k.calls() <= KERNEL_CALLS_PER_PLUGIN_CALL, `${k.calls()} calls`);
    assert.ok(ids.every((id) => String(s.things.get(id)!.data.text).endsWith("\n\n-- \nNew {{business.name}}")));
  });

  test("a template whose footer was changed by hand is left as it is, and the message says why", async () => {
    const w = await loadCatalogWorker("templates");
    const s = store();
    const k = countingCtx("templates", { STORE: s.STORE });
    const save = (name: string) => s.STORE.save("templates.template", { name, data: { subject: "S", html: "<html><body><p>x</p></body></html>", text: "Body\n-- \nnot the footer, a line the author wrote" } }).id;
    const [noClose, textEdited, fine] = [save("No close"), save("Text edited"), save("Fine")];
    for (const id of [noClose, textEdited, fine]) await w.actions.useFooter({ id }, k.ctx);
    // The author's own "-- " line stays: only the footer's own block is replaced.
    assert.ok(String(s.things.get(fine)!.data.text).startsWith("Body\n-- \nnot the footer, a line the author wrote\n\n-- \n{{business.name}}"));
    const html = String(s.things.get(noClose)!.data.html).replace("<!-- /templates:footer -->", "");
    s.STORE.save("templates.template", { id: noClose, data: { html } });
    s.STORE.save("templates.template", { id: textEdited, data: { text: `${s.things.get(textEdited)!.data.text} (edited)` } });
    const before = { noClose: { ...s.things.get(noClose)!.data }, textEdited: { ...s.things.get(textEdited)!.data } };
    const f = [...s.things.values()].find((t) => t.kind === "templates.footer")!;
    s.STORE.save("templates.footer", { id: f.id, data: { html: "<p>Two</p>", text: "Two" } });
    const r = await w.actions.applyFooter({ id: f.id }, k.ctx);
    assert.match(r.message, /^Updated the footer on 1 template\. Not changed: "No close": its HTML has the start of the footer but not its end/);
    assert.match(r.message, /"Text edited": its plain text no longer ends with the footer that was put there/);
    assert.deepEqual(s.things.get(noClose)!.data, before.noClose);
    assert.deepEqual(s.things.get(textEdited)!.data, before.textEdited);
    assert.ok(String(s.things.get(fine)!.data.text).endsWith("not the footer, a line the author wrote\n\n-- \nTwo"));
    await assert.rejects(w.actions.useFooter({ id: noClose }, k.ctx), /The footer was not added to "No close": its HTML has the start of the footer but not its end/);
  });

  test("one footer: both actions use the one recorded, and another footer's Update is refused", async () => {
    const w = await loadCatalogWorker("templates");
    const s = store();
    const k = countingCtx("templates", { STORE: s.STORE });
    const t = s.STORE.save("templates.template", { name: "T", data: { subject: "S", html: "<p>x</p>", text: "x" } }).id;
    await w.actions.useFooter({ id: t }, k.ctx);
    const used = [...s.things.values()].find((x) => x.kind === "templates.footer")!;
    const other = s.STORE.save("templates.footer", { name: "Second", data: { html: "<p>Second</p>", text: "Second" } });
    await assert.rejects(w.actions.applyFooter({ id: other.id }, k.ctx), /Templates use one email footer, "Email footer"\. Edit that one/);
    const again = await w.actions.useFooter({ id: t }, k.ctx);
    assert.match(again.message, /^Added the email footer "Email footer" to "T"\.$/);
    assert.ok(!String(s.things.get(t)!.data.html).includes("Second"));
    assert.equal(used.kind, "templates.footer");
  });
});
