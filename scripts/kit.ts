// Shared test helpers: probe plugin bundles and a signed-in API client.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { Bundle } from "../contract/v0/validate.ts";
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
  version?: string;
  scopes?: string[];
  http?: unknown;
  worker?: string;
  actions?: string[];
  migrations?: string[];
  events?: unknown;
};

export function bundle(o: BundleOpts): Bundle {
  const manifest: Record<string, unknown> = {
    contractVersion: "0.1",
    name: o.name,
    displayName: `Test ${o.name}`,
    version: o.version ?? "1.0.0",
    description: "Test plugin for the loader tests.",
    author: { name: "morshedgit" },
    scopes: o.scopes ?? [],
    actions: (o.actions ?? PROBE_ACTIONS).map((name) => ({ name, kind: "command", description: `Probe ${name}.`, inputSchema: OPEN_INPUT })),
  };
  if (o.http) manifest.http = o.http;
  if (o.events) manifest.events = o.events;
  const files: Bundle = {
    "manifest.json": JSON.stringify(manifest, null, 2),
    "ui.json": JSON.stringify({ contractVersion: "0.1", pages: [] }),
    "worker.ts": o.worker ?? probeWorker(),
  };
  (o.migrations ?? ["CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL);"]).forEach((sql, i) => {
    files[`migrations/${String(i + 1).padStart(4, "0")}_m${i + 1}.sql`] = sql;
  });
  return files;
}

const EXAMPLE = "contract/v0/examples/salon-walkin/";
const EXAMPLE_FILES = ["manifest.json", "ui.json", "worker.ts", "migrations/0001_init.sql", "migrations/0002_visit_status.sql"];
export const exampleBundle = (): Bundle => Object.fromEntries(EXAMPLE_FILES.map((f) => [f, readFileSync(new URL(`../${EXAMPLE}${f}`, import.meta.url), "utf8")]));

// ---------------------------------------------------------------------------
// Kernel API client: JSON, same-origin Origin header, session cookie.
// ---------------------------------------------------------------------------

export type Session = { cookie: string; user: { id: string; role: string; email: string } };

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
