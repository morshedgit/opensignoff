// Shared test helpers: probe plugin bundles and a signed-in API client.
import assert from "node:assert/strict";
import type { Bundle } from "../contract/v0/validate.ts";
import { readPluginBundle } from "./plugin-bundle.ts";
import { TEST_SECRETS, type Reply, type Started } from "./harness.ts";

export const OPEN_INPUT = {
  type: "object",
  additionalProperties: false,
  properties: { s: { type: "string", maxLength: 2000 }, o: { type: "object" } },
};

// A probe plugin: each action reports what it could or could not do.
export const PROBE_ACTIONS = ["envKeys", "call", "tryFetch", "sql", "version", "context"];
export function probeWorker(version = "v1"): string {
  return `
type Ctx = { origin?: string; actor?: unknown; env: Record<string, any>; sql: { exec(q: string, ...b: unknown[]): { toArray(): unknown[] } } };
type In = { s?: string; o?: { binding: string; method: string; args?: unknown[] } };
async function attempt(fn: () => unknown) {
  try { return { ok: true, value: await fn() }; }
  catch (err: any) { return { ok: false, error: String(err?.message ?? err) }; }
}
export default {
  actions: {
    envKeys(_input: In, ctx: Ctx) { return Object.keys(ctx.env).sort(); },
    call(input: In, ctx: Ctx) {
      const o = input.o!;
      return attempt(() => {
        const stub = ctx.env[o.binding];
        if (stub === undefined) throw new Error(o.binding + " is not bound");
        return stub[o.method](...(o.args ?? []));
      });
    },
    tryFetch(input: In) { return attempt(async () => (await fetch(input.s!)).status); },
    sql(input: In, ctx: Ctx) { return attempt(() => ctx.sql.exec(input.s!).toArray()); },
    version() { return "${version}"; },
    context(_input: In, ctx: any) { return { origin: ctx.origin, actor: ctx.actor ?? null }; },
  },
};
`;
}

export type BundleOpts = {
  name: string;
  // Default "0.1"; a bundle that uses a 0.2, 0.3 or 0.4 scope or field must say so.
  contractVersion?: "0.1" | "0.2" | "0.3" | "0.4" | "0.5";
  version?: string;
  scopes?: string[];
  http?: unknown;
  worker?: string;
  actions?: string[];
  // Contract 0.3: per-action roles, by action name.
  roles?: Record<string, string[]>;
  migrations?: string[];
  events?: unknown;
  transactionalMessages?: { name: string; title: string; description: string }[];
  // Contract 0.4 (issue #168).
  contactFields?: { name: string; title: string; type: string; description?: string; options?: string[] }[];
};

export function bundle(o: BundleOpts): Bundle {
  const manifest: Record<string, unknown> = {
    contractVersion: o.contractVersion ?? "0.1",
    name: o.name,
    displayName: `Test ${o.name}`,
    version: o.version ?? "1.0.0",
    description: "Test plugin for the loader tests.",
    author: { name: "morshedgit" },
    scopes: o.scopes ?? [],
    actions: (o.actions ?? PROBE_ACTIONS).map((name) => ({ name, kind: "command", description: `Probe ${name}.`, inputSchema: OPEN_INPUT, ...(o.roles?.[name] ? { roles: o.roles[name] } : {}) })),
  };
  if (o.http) manifest.http = o.http;
  if (o.events) manifest.events = o.events;
  if (o.transactionalMessages) manifest.transactionalMessages = o.transactionalMessages;
  if (o.contactFields) manifest.contactFields = o.contactFields;
  const files: Bundle = {
    "manifest.json": JSON.stringify(manifest, null, 2),
    "ui.json": JSON.stringify({ contractVersion: o.contractVersion ?? "0.1", pages: [] }),
    "worker.ts": o.worker ?? probeWorker(),
  };
  (o.migrations ?? ["CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL);"]).forEach((sql, i) => {
    files[`migrations/${String(i + 1).padStart(4, "0")}_m${i + 1}.sql`] = sql;
  });
  return files;
}

// The neutral sample plugin (scripts/fixtures/event-checkin), the valid
// bundle the loader and contract tests start from.
export const exampleBundle = (): Bundle => readPluginBundle("event-checkin");

// ---------------------------------------------------------------------------
// Kernel API client: JSON, same-origin Origin header, session cookie.
// ---------------------------------------------------------------------------

export type Session = { cookie: string; user: { id: string; role: string; email: string } };

// Settings, Business (issue #199): a marketing text message ends with the
// business name in its opt-out line, so it is not queued without one.
export const BUSINESS = { name: "Nail Studio", address: "1 Main St, Example City" };
export const SMS_OPT_OUT = `${BUSINESS.name}: Reply STOP to opt out.`;
export async function setBusiness(A: ReturnType<typeof api>, owner: Session): Promise<void> {
  const r = await A.post("/settings/business", BUSINESS, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
}

export function api(k: Started) {
  const call = <T = any>(method: string, path: string, o: { body?: unknown; session?: Session | null; headers?: Record<string, string> } = {}): Promise<Reply<T>> => {
    const headers: Record<string, string> = {};
    if (method !== "GET") {
      headers["content-type"] = "application/json";
      headers.origin = k.url.origin;
    }
    if (o.session) headers.cookie = o.session.cookie;
    return k.request<T>(method, `/api${path}`, { body: method === "GET" ? undefined : (o.body ?? {}), headers: { ...headers, ...o.headers } });
  };
  const sessionFrom = (r: Reply): Session => {
    assert.ok(r.status === 200 || r.status === 201, JSON.stringify(r.body));
    const set = r.headers.get("set-cookie") ?? "";
    return { cookie: set.split(";")[0], user: r.body.user };
  };
  return {
    call,
    get: <T = any>(path: string, session?: Session | null) => call<T>("GET", path, { session }),
    post: <T = any>(path: string, body: unknown, session?: Session | null) => call<T>("POST", path, { body, session }),
    sessionFrom,
    // The first Owner, through the one-time setup token.
    async setup(email = "owner@example.test", password = "owner-password-1"): Promise<Session> {
      return sessionFrom(await call("POST", "/setup", { body: { token: TEST_SECRETS.SETUP_TOKEN, email, name: "Owner", password } }));
    },
    // The Owner invites a user, who accepts and gets a session.
    async addUser(owner: Session, role: "owner" | "marketer" | "staff", email: string, password = `${role}-password-1`): Promise<Session> {
      const inv = await call("POST", "/users", { session: owner, body: { email, name: role, role } });
      assert.equal(inv.status, 201, JSON.stringify(inv.body));
      return sessionFrom(await call("POST", "/invites/accept", { body: { token: inv.body.inviteToken, password } }));
    },
  };
}

// Issue #23: a plugin that keeps ctx.env in a module variable from an action,
// an event handler, a cron or approvalDecided, and uses it from a later call
// (`useKept`). `ask` creates an approval ticket so approvalDecided runs.
export function stashBundle(name: string): Bundle {
  const b = bundle({
    name,
    scopes: ["events.emit", "events.subscribe", "crm.contacts.write", "approvals.request"],
    actions: ["keep", "useKept", "call", "ask", "sql"],
    migrations: ["CREATE TABLE log (id INTEGER PRIMARY KEY, what TEXT NOT NULL);"],
    events: { emits: [{ type: `${name}.ping`, description: "Ping." }], subscribes: [`${name}.ping`] },
    worker: `
async function tryStub(env: any, o: any) {
  try { return { ok: true, value: await env[o.binding][o.method](...(o.args ?? [])) }; }
  catch (err: any) { return { ok: false, error: String(err?.message ?? err) }; }
}
let kept: any = null;
export default {
  actions: {
    keep(_input: any, ctx: any) { kept = ctx.env; return { ok: true }; },
    useKept(input: any) { return kept ? tryStub(kept, input.o) : { ok: false, error: "nothing kept" }; },
    call(input: any, ctx: any) { return tryStub(ctx.env, input.o); },
    async ask(_input: any, ctx: any) {
      const t = await ctx.env.APPROVALS.request({ title: "Keep test", items: [{ kind: "text", label: "Copy", text: "Keep" }] });
      return { approvalId: t.approvalId };
    },
    sql(input: any, ctx: any) { return { ok: true, value: ctx.sql.exec(input.s).toArray() }; },
  },
  events: {
    ${JSON.stringify(`${name}.ping`)}: async (_event: any, ctx: any) => {
      kept = ctx.env;
      ctx.sql.exec("INSERT INTO log (what) VALUES ('handler kept')");
    },
  },
  crons: {
    tick(ctx: any) {
      kept = ctx.env;
      ctx.sql.exec("INSERT INTO log (what) VALUES ('cron kept')");
    },
  },
  approvalDecided(_status: any, ctx: any) {
    kept = ctx.env;
    ctx.sql.exec("INSERT INTO log (what) VALUES ('decided kept')");
  },
};
`,
  });
  const m = JSON.parse(b["manifest.json"]);
  m.crons = [{ name: "tick", schedule: "* * * * *", description: "Every minute." }];
  b["manifest.json"] = JSON.stringify(m);
  return b;
}
