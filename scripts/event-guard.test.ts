// Issue #23: event guard follow-ups from the PR #20 re-review.
//   1. Stubs are per call: a stub kept from a call that has ended is refused.
//   2. An echo (an event not delivered back to the plugin whose handler
//      caused it) is logged, not reported to the Owners as a cut chain.
//   3. Core events from a plugin's CRM writes outside any event chain (an
//      import) have their own budget, so a 200-contact import delivers all
//      its events, while plugin-emitted events keep the per-plugin limit.
//
// Local runtime only (wrangler's workerd). The plugin-emitted event limit is
// lowered to 20 a minute in this test kernel (TEST_EMIT_LIMIT); the import
// test shows the import budget does not follow it.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Bundle } from "../contract/v0/validate.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, bundle, stashBundle, type Session } from "./kit.ts";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;

before(async () => {
  k = await startKernel({ vars: { TEST_EMIT_LIMIT: "20" } });
  A = api(k);
  owner = await A.setup();
});

after(async () => {
  await k?.stop();
});

let counter = 0;
const uniqueName = (prefix: string) => `${prefix}-${process.pid % 1000}-${++counter}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(what: string, fn: () => Promise<T | null | undefined | false>, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(250);
  }
}

async function install(b: Bundle) {
  const res = await k.post("/test/plugins/install", { bundle: b });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: "owner-1" });
  assert.equal(ok.body.approval.result?.value?.ok, true, JSON.stringify(ok.body));
}

async function act(plugin: string, action: string, input: unknown = {}) {
  const res = await k.post(`/test/plugins/${plugin}/actions/${action}`, { input });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.result;
}
const logOf = async (plugin: string) => ((await act(plugin, "sql", { s: "SELECT what FROM log ORDER BY id" })).value as { what: string }[]).map((r) => r.what);
const pluginLog = async (plugin: string) => (await A.get(`/plugins/${plugin}/log`, owner)).body.log as { at: string; kind: string; message: string; data: any }[];
const cutNotes = async (plugin: string) =>
  ((await A.get("/notifications", owner)).body.notifications as { title: string }[]).filter((n) => n.title === `Stopped an event chain from plugin ${plugin}`);

const MIGRATION = "CREATE TABLE log (id INTEGER PRIMARY KEY, what TEXT NOT NULL);";
const SQL_ACTION = `sql(input: any, ctx: any) { return { ok: true, value: ctx.sql.exec(input.s).toArray() }; },`;
const TRY = `async function tryStub(env: any, o: any) {
  try { return { ok: true, value: await env[o.binding][o.method](...(o.args ?? [])) }; }
  catch (err: any) { return { ok: false, error: String(err?.message ?? err) }; }
}`;

// ---------------------------------------------------------------------------
// 1. Per-call stubs
// ---------------------------------------------------------------------------

describe("stubs belong to one call: a stub kept from a call that has ended is refused", () => {
  const p = uniqueName("stash");
  const emit = { binding: "EVENTS", method: "emit", args: [`${p}.ping`, { n: 1 }] };
  const write = { binding: "CRM", method: "upsertContact", args: [{ email: `stash-${Date.now()}@example.test` }] };
  const ended = /belongs to a call of plugin .* that has ended/;

  before(async () => {
    await install(stashBundle(p));
  });

  test("kept from an action: EVENTS and CRM refuse it in a later call, the later call's own ctx.env works", async () => {
    assert.deepEqual(await act(p, "keep", {}), { ok: true });
    for (const o of [emit, write]) {
      const r = await act(p, "useKept", { o });
      assert.equal(r.ok, false, `${o.binding}.${o.method} through a kept stub: ${JSON.stringify(r)}`);
      assert.match(r.error, ended);
    }
    const fresh = await act(p, "call", { o: write });
    assert.equal(fresh.ok, true, JSON.stringify(fresh));
  });

  test("kept from an event handler: refused after the handler returned", async () => {
    const r = await act(p, "call", { o: emit });
    assert.equal(r.ok, true, JSON.stringify(r));
    await until("the handler", async () => (await logOf(p)).includes("handler kept"));
    const used = await act(p, "useKept", { o: emit });
    assert.equal(used.ok, false, JSON.stringify(used));
    assert.match(used.error, ended);
  });

  test("kept from a cron: refused after the cron returned", async () => {
    const res = await k.request("GET", `/cdn-cgi/handler/scheduled?cron=${encodeURIComponent("* * * * *")}&time=${Date.parse("2026-06-15T10:07:00Z")}`);
    assert.equal(res.status, 200, String(res.body));
    await until("the cron", async () => (await logOf(p)).includes("cron kept"));
    const used = await act(p, "useKept", { o: write });
    assert.equal(used.ok, false, JSON.stringify(used));
    assert.match(used.error, ended);
  });

  test("kept from approvalDecided: refused after the handler returned", async () => {
    const { approvalId } = await act(p, "ask", {});
    const ok = await k.post(`/test/approvals/${approvalId}/approve`, { userId: "owner-1" });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    await until("approvalDecided", async () => (await logOf(p)).includes("decided kept"));
    const used = await act(p, "useKept", { o: emit });
    assert.equal(used.ok, false, JSON.stringify(used));
    assert.match(used.error, ended);
  });

  test("a refusal writes a routine stub.refused line on the plugin's log, throttled, and no notification", async () => {
    const lines = (await pluginLog(p)).filter((l) => l.kind === "stub.refused");
    // Several refusals above. The throttle allows one line a minute, so a
    // slow machine that spent over a minute on them may show more than one
    // (issue #46): at least one, and any two lines a minute apart.
    assert.ok(lines.length >= 1, JSON.stringify(lines));
    const at = lines.map((l) => Date.parse(l.at)).sort((a, b) => a - b);
    for (let i = 1; i < at.length; i++) assert.ok(at[i] - at[i - 1] >= 60_000, `two lines within a minute: ${JSON.stringify(lines)}`);
    assert.match(lines[0].message, /refused because it used a stub from a call that had already ended/);
    assert.deepEqual(Object.keys(lines[0].data).sort(), ["binding", "method", "reason"]);
    assert.equal(lines[0].data.reason, "ended");
    const attention = (await A.get(`/plugins/${p}/log?attention=1`, owner)).body.log as { kind: string }[];
    assert.ok(!attention.some((l) => l.kind === "stub.refused"), "routine, not attention");
    assert.equal((await cutNotes(p)).length, 0);
  });
});

// ---------------------------------------------------------------------------
// 2. Echoes are logged, not reported
// ---------------------------------------------------------------------------

// On its own ping the handler pings again: the second ping is an echo.
function echoBundle(name: string): Bundle {
  return bundle({
    name,
    scopes: ["events.emit", "events.subscribe"],
    actions: ["call", "sql"],
    migrations: [MIGRATION],
    events: { emits: [{ type: `${name}.ping`, description: "Ping." }], subscribes: [`${name}.ping`] },
    worker: `
${TRY}
export default {
  actions: {
    call(input: any, ctx: any) { return tryStub(ctx.env, input.o); },
    ${SQL_ACTION}
  },
  events: {
    ${JSON.stringify(`${name}.ping`)}: async (event: any, ctx: any) => {
      ctx.sql.exec("INSERT INTO log (what) VALUES ('got')");
      if (!event.payload.value.again) await ctx.env.EVENTS.emit(${JSON.stringify(`${name}.ping`)}, { again: true });
    },
  },
};
`,
  });
}

describe("an echo is logged without telling the Owners; real cuts still do", () => {
  test("a handler re-emitting its own event: one delivery, an event.echo log line, no event.cut, no notification", async () => {
    const p = uniqueName("echo");
    await install(echoBundle(p));
    const r = await act(p, "call", { o: { binding: "EVENTS", method: "emit", args: [`${p}.ping`, {}] } });
    assert.equal(r.ok, true, JSON.stringify(r));
    const echo = await until("the echo log line", async () => (await pluginLog(p)).find((l) => l.kind === "event.echo"));
    assert.match(echo.message, /was not delivered back to plugin/);
    await sleep(1500);
    assert.equal((await logOf(p)).filter((l) => l === "got").length, 1, "handled once");
    assert.ok(!(await pluginLog(p)).some((l) => l.kind === "event.cut"), "an echo is not a cut");
    assert.equal((await cutNotes(p)).length, 0, "the Owners are not told about an echo");
    // The attention filter (cut chains, failed workflows) leaves echoes out.
    const attention = (await A.get(`/plugins/${p}/log?attention=1`, owner)).body.log as { kind: string }[];
    assert.ok(!attention.some((l) => l.kind === "event.echo"));

    // A rate-limit cut afterwards on the same plugin is still reported: the
    // echo line does not count as a recent cut for the 10-minute throttle.
    let refused = 0;
    for (let i = 0; i < 25 && refused === 0; i++) {
      const e = await act(p, "call", { o: { binding: "EVENTS", method: "emit", args: [`${p}.ping`, { again: true, i }] } });
      if (!e.ok) {
        refused++;
        assert.match(e.error, /more than 20 events in a minute/);
      }
    }
    assert.equal(refused, 1);
    assert.equal((await cutNotes(p)).length, 1, "the rate-limit cut is reported");
  });
});

// ---------------------------------------------------------------------------
// 3. Import budget
// ---------------------------------------------------------------------------

describe("an import of 200 contacts delivers all its core events", () => {
  test("one action writes 200 contacts; a subscriber gets 200 crm.contact.created events; nothing is cut", async () => {
    const importer = uniqueName("import");
    const sub = uniqueName("isub");
    await install(
      bundle({
        name: importer,
        scopes: ["crm.contacts.write"],
        actions: ["importMany", "sql"],
        migrations: [MIGRATION],
        worker: `
export default {
  actions: {
    async importMany(input: any, ctx: any) {
      const { n, tag } = input.o;
      for (let i = 0; i < n; i++) await ctx.env.CRM.upsertContact({ email: tag + "-" + i + "@example.test", name: "Imported " + i });
      return { ok: true, value: n };
    },
    ${SQL_ACTION}
  },
};
`,
      }),
    );
    await install(
      bundle({
        name: sub,
        scopes: ["events.subscribe", "crm.contacts.read"],
        actions: ["sql"],
        migrations: [MIGRATION],
        events: { subscribes: ["crm.contact.created"] },
        worker: `
export default {
  actions: { ${SQL_ACTION} },
  events: {
    "crm.contact.created": async (event: any, ctx: any) => {
      ctx.sql.exec("INSERT INTO log (what) VALUES (?)", "created:" + event.payload.value.by + ":" + event.payload.value.contactId);
    },
  },
};
`,
      }),
    );
    const t = Date.now();
    const r = await act(importer, "importMany", { o: { n: 200, tag: `imp-${Date.now()}` } });
    const took = Date.now() - t;
    assert.deepEqual(r, { ok: true, value: 200 });
    // The point of the test: all 200 writes, and so all 200 events, inside
    // one minute, which is over the plugin-emitted limit (20 here, 60 deployed).
    assert.ok(took < 60_000, `the import took ${took} ms`);
    const got = await until(
      "200 deliveries",
      async () => {
        const lines = (await logOf(sub)).filter((l) => l.startsWith(`created:${importer}:`));
        return lines.length >= 200 ? lines : null;
      },
      240_000,
    );
    assert.equal(new Set(got).size, 200, "200 different contacts");
    assert.ok(!(await pluginLog(importer)).some((l) => l.kind === "event.cut"), "nothing cut");
    assert.equal((await cutNotes(importer)).length, 0);
  });
});

// ---------------------------------------------------------------------------
// Issue #12 (contract 0.3): an emitted event's readScopes are required of
// its subscribers at install, whatever their own contract version.
// ---------------------------------------------------------------------------

describe("a subscriber without an event's declared read scopes is refused at install", () => {
  const em = uniqueName("emr");
  const type = `${em}.visit`;
  const subscriber = (name: string, scopes: string[]) => bundle({ name, scopes: ["events.subscribe", ...scopes], events: { subscribes: [type] }, uses: [{ plugin: em, events: [type] }] });

  before(async () => {
    await install(
      bundle({ name: em, scopes: ["events.emit"], events: { emits: [{ type, description: "A visit, with the contact's name.", readScopes: ["crm.contacts.read"] }] } }),
    );
  });

  test("a 0.1 subscriber without crm.contacts.read gets 422 manifest.event-scope-missing", async () => {
    const res = await k.post("/test/plugins/install", { bundle: subscriber(uniqueName("nosc"), []) });
    assert.equal(res.status, 422, JSON.stringify(res.body));
    assert.deepEqual(
      res.body.errors.map((e: { code: string; path: string }) => [e.code, e.path]),
      [["manifest.event-scope-missing", "/events/subscribes/0"]],
    );
  });

  test("with the scope it goes to the approval inbox", async () => {
    const res = await k.post("/test/plugins/install", { bundle: subscriber(uniqueName("sc"), ["crm.contacts.read"]) });
    assert.equal(res.status, 202, JSON.stringify(res.body));
  });
});
