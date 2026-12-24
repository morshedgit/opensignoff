// Issue #223: the write limit per MCP credential (worker/kernel/mcp-limit.ts,
// docs/mcp.md section 3).
//
// - one token makes MCP_WRITE_LIMIT_PER_MINUTE calls that change something
//   in a minute, and the next is refused with a plain error that says when
//   to try again;
// - calls that only read are not counted, and still work over the limit;
// - another token of the same user is not affected;
// - the Owners are told once, however many calls are refused;
// - an Owner's credential is not limited (issue #508); a Marketer's is.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { MCP_WRITE_LIMIT_PER_MINUTE as LIMIT } from "../worker/kernel/mcp-limit.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, type Session } from "./kit.ts";

const TITLE = "An MCP client reached its write limit";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let marketer: Session;
const clients: Client[] = [];

async function client(label: string, who: Session = marketer): Promise<Client> {
  const t = await A.post("/mcp/tokens", { userId: who.user.id, label }, owner);
  assert.equal(t.status, 201, JSON.stringify(t.body));
  const c = new Client({ name: "opensignoff-test", version: "1.0.0" });
  await c.connect(new StreamableHTTPClientTransport(new URL("/mcp", k.url), { requestInit: { headers: { authorization: `Bearer ${t.body.token}` } } }));
  clients.push(c);
  return c;
}

async function call(c: Client, name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; value: any }> {
  const r = (await c.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  return { isError: r.isError === true, value: JSON.parse(r.content.map((x) => x.text).join("")) };
}

let n = 0;
const save = (c: Client) => call(c, "save_contact", { email: `p${n++}@example.com` });
const notices = async () => ((await A.get("/notifications", owner)).body.notifications as { title: string; body: string }[]).filter((x) => x.title === TITLE);

before(async () => {
  k = await startKernel();
  A = api(k);
  owner = await A.setup();
  marketer = await A.addUser(owner, "marketer", "marketer@example.com");
});

after(async () => {
  for (const c of clients) await c.close().catch(() => {});
  await k?.stop();
});

describe("the MCP write limit", () => {
  test("tools/list marks exactly the tools that are counted as read-only or not", async () => {
    const c = await client("list");
    const { tools } = await c.listTools();
    const save = tools.find((t) => t.name === "save_contact")!;
    const find = tools.find((t) => t.name === "find_contacts")!;
    assert.equal(save.annotations?.readOnlyHint, false);
    assert.equal(find.annotations?.readOnlyHint, true);
  });

  test("one token is refused past the limit; its reads and another token are not", async () => {
    const a = await client("looping client");
    const b = await client("other client");
    // The window is a fixed minute: start the run early in one, so every
    // call below falls in the same window.
    const left = 60_000 - (Date.now() % 60_000);
    if (left < 30_000) await sleep(left + 250);

    // Reads first: if they counted, the refusal would come early.
    for (let i = 0; i < 20; i++) assert.equal((await call(a, i % 2 ? "whoami" : "find_contacts", i % 2 ? {} : { text: "example" })).isError, false);
    for (let i = 0; i < LIMIT; i++) {
      const r = await save(a);
      assert.equal(r.isError, false, `write ${i + 1}: ${JSON.stringify(r.value)}`);
    }
    const over = await save(a);
    assert.equal(over.isError, true, "the write past the limit is refused");
    assert.equal(over.value.error.code, "rate.limited");
    assert.match(over.value.error.message, /Try again in \d+ seconds/);
    assert.ok(over.value.error.details.retryAfterSeconds >= 1 && over.value.error.details.retryAfterSeconds <= 60, JSON.stringify(over.value));
    assert.equal(over.value.error.details.limitPerMinute, LIMIT);
    // A refused call is not counted and writes nothing.
    const none = await call(a, "find_contacts", { email: `p${n - 1}@example.com` });
    assert.equal(none.isError, false, JSON.stringify(none.value));
    assert.equal(none.value.contacts.length, 0);

    // Reads still work through the same token.
    const who = await call(a, "whoami");
    assert.equal(who.isError, false, JSON.stringify(who.value));
    // Another token of the same user has its own count.
    const other = await save(b);
    assert.equal(other.isError, false, JSON.stringify(other.value));

    // Refused again: still one notice.
    assert.equal((await save(a)).isError, true);
    const told = await notices();
    assert.equal(told.length, 1, JSON.stringify(told));
    assert.match(told[0].body, /looping client/);
  });

  test("an Owner's credential is not limited; the same run refuses a Marketer's", async () => {
    const o = await client("owner client", owner);
    const m = await client("marketer client");
    const left = 60_000 - (Date.now() % 60_000);
    if (left < 30_000) await sleep(left + 250);
    for (let i = 0; i < LIMIT + 10; i++) {
      const r = await save(o);
      assert.equal(r.isError, false, `owner write ${i + 1}: ${JSON.stringify(r.value)}`);
    }
    for (let i = 0; i < LIMIT; i++) assert.equal((await save(m)).isError, false);
    const over = await save(m);
    assert.equal(over.value.error?.code, "rate.limited", JSON.stringify(over.value));
  });
});
