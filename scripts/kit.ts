// Shared test helpers: probe plugin bundles and a signed-in API client.
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { RESERVED_NAMES, type Bundle } from "../contract/v0/validate.ts";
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
  version?: string;
  scopes?: string[];
  http?: unknown;
  worker?: string;
  actions?: string[];
  // Contract 0.3: per-action roles, by action name.
  roles?: Record<string, string[]>;
  migrations?: string[];
  events?: unknown;
  // Issue #349: the other plugins it uses.
  uses?: { plugin: string; kinds?: string[]; events?: string[]; required?: boolean }[];
  // Contract 0.4 (issue #168).
  contactFields?: { name: string; title: string; type: string; description?: string; options?: string[] }[];
  // Issue #244: the approvable email kinds "<name>.mail" (marketing) and
  // "<name>.notice" (transactional), and the store.write scope they need.
  // Needs gate.send in scopes. See askMail and sendMail.
  mail?: boolean;
  // An automation kind "<name>.thanks" (transactional, on form.sent with
  // its filter in the json field "trigger"); needs events.subscribes to
  // list form.sent.
  automation?: boolean;
  // Issue #307: a flow kind "<name>.flow" (marketing, on form.sent with its
  // filter in "trigger", its flow in the json field "flow").
  flow?: boolean;
};

const MAIL_FIELDS = [
  { name: "subject", title: "Subject", type: "text", required: true },
  { name: "html", title: "HTML", type: "longtext", required: true },
  { name: "text", title: "Text", type: "longtext", required: true },
];
function mailKinds(o: BundleOpts): unknown[] {
  const kind = (name: string, purpose: string, extra: Record<string, unknown>, to: boolean) => ({
    name,
    title: name,
    plural: `${name}s`,
    fields: to ? [...MAIL_FIELDS, { name: "to", title: "To", type: "json", required: true }] : MAIL_FIELDS,
    approval: { purpose, card: { fields: ["subject", "text"] }, ...extra },
  });
  const kinds: unknown[] = [];
  if (o.mail) kinds.push(kind("mail", "marketing", { audience: "to" }, true), kind("notice", "transactional", { audience: "to" }, true));
  if (o.flow) {
    kinds.push({
      name: "flow",
      title: "Flow",
      plural: "Flows",
      fields: [
        { name: "trigger", title: "Trigger", type: "json", required: true },
        { name: "flow", title: "Flow", type: "json", required: true },
      ],
      approval: { purpose: "marketing", card: { fields: ["trigger"] }, on: { event: "form.sent", filter: "trigger" }, flow: "flow" },
    });
    // A flow started when a contact is given a tag (the trigger's value).
    kinds.push({
      name: "tagflow",
      title: "Tag flow",
      plural: "Tag flows",
      fields: [
        { name: "trigger", title: "Trigger", type: "json", required: true },
        { name: "flow", title: "Flow", type: "json", required: true },
      ],
      approval: { purpose: "marketing", card: { fields: ["trigger"] }, on: { event: "crm.contact.tagged", filter: "trigger" }, flow: "flow" },
    });
    // The templates a flow's send steps name: "<name>.template" items.
    kinds.push({ name: "template", title: "Template", plural: "Templates", fields: MAIL_FIELDS });
  }
  if (o.automation) kinds.push({ ...(kind("thanks", "transactional", { on: { event: "form.sent", filter: "trigger" } }, false) as object), fields: [...MAIL_FIELDS, { name: "trigger", title: "Trigger", type: "json", required: true }] });
  return kinds;
}

// Issue #349: the uses entries for the events of other plugins that `name`
// subscribes to (core events and its own need none).
export function usesEvents(name: string, types: string[]): NonNullable<BundleOpts["uses"]> {
  const by = new Map<string, string[]>();
  for (const t of types) {
    const area = t.slice(0, t.indexOf("."));
    if (!t.includes(".") || area === name || RESERVED_NAMES.includes(area)) continue;
    by.set(area, [...(by.get(area) ?? []), t]);
  }
  return [...by].map(([plugin, events]) => ({ plugin, events: [...new Set(events)] }));
}

export function bundle(o: BundleOpts): Bundle {
  const manifest: Record<string, unknown> = {
    contractVersion: "0.7",
    name: o.name,
    displayName: `Test ${o.name}`,
    version: o.version ?? "1.0.0",
    description: "Test plugin for the loader tests.",
    author: { name: "morshedgit" },
    scopes: o.mail || o.automation || o.flow ? [...new Set([...(o.scopes ?? []), "store.write"])] : (o.scopes ?? []),
    actions: (o.actions ?? PROBE_ACTIONS).map((name) => ({ name, kind: "command", description: `Probe ${name}.`, inputSchema: OPEN_INPUT, ...(o.roles?.[name] ? { roles: o.roles[name] } : {}) })),
  };
  if (o.http) manifest.http = o.http;
  if (o.events) manifest.events = o.events;
  if (o.uses) manifest.uses = o.uses;
  if (o.contactFields) manifest.contactFields = o.contactFields;
  if (o.mail || o.automation || o.flow) manifest.store = { kinds: mailKinds(o) };
  const files: Bundle = {
    "manifest.json": JSON.stringify(manifest, null, 2),
    "ui.json": JSON.stringify({ contractVersion: "0.7", pages: [] }),
    "worker.ts": o.worker ?? probeWorker(),
  };
  (o.migrations ?? ["CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL);"]).forEach((sql, i) => {
    files[`migrations/${String(i + 1).padStart(4, "0")}_m${i + 1}.sql`] = sql;
  });
  return files;
}

// An email as the tests ask for it, and a stub caller: (binding, method,
// args) resolving to the stub's value or throwing its error.
export type Mail = { to: string[]; purpose: "marketing" | "transactional"; subject: string; html: string; text: string };
export type StubCall = (binding: string, method: string, args: unknown[]) => Promise<any>;

// Saves the email as an item of the probe's mail (or notice) kind and asks
// for its approval (issue #244). Returns the ticket and the item id.
export async function askMail(call: StubCall, plugin: string, m: Mail): Promise<{ approvalId: string; status: string; item: string }> {
  const item = await call("STORE", "save", [`${plugin}.${m.purpose === "marketing" ? "mail" : "notice"}`, { name: m.subject, data: { subject: m.subject, html: m.html, text: m.text, to: m.to } }]);
  const ticket = await call("GATE", "ask", [{ item: item.id }]);
  return { ...ticket, item: item.id };
}

// After approval: sends the item's email to each contact not yet sent it,
// and returns each contact's result.
export async function sendMail(call: StubCall, item: string, m: Pick<Mail, "subject" | "html" | "text">): Promise<Record<string, { sendId: string; status: string; reason?: string }>> {
  const s = await call("GATE", "status", [item]);
  const out: Record<string, { sendId: string; status: string; reason?: string }> = {};
  for (const to of s?.unsent ?? []) out[to] = await call("GATE", "send", [{ under: item, to, subject: m.subject, html: m.html, text: m.text }]);
  return out;
}

// The neutral sample plugin (scripts/fixtures/event-checkin), the valid
// bundle the loader and contract tests start from.
export const exampleBundle = (): Bundle => readPluginBundle("event-checkin");

// ---------------------------------------------------------------------------
// Kernel API client: JSON, same-origin Origin header, session cookie.
// ---------------------------------------------------------------------------

export type Session = { cookie: string; user: { id: string; role: string; email: string } };

// Settings, Business: a marketing email carries the business name and
// address in its footer, so it is not queued without them.
export const BUSINESS = { name: "Example Studio", address: "1 Main St, Example City" };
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
    // Issue #262: an upload from the app, the file itself as the body.
    async upload(session: Session | null, bytes: Uint8Array, name: string, type = ""): Promise<{ status: number; body: any }> {
      const headers: Record<string, string> = { "content-type": "application/octet-stream", origin: k.url.origin };
      if (session) headers.cookie = session.cookie;
      if (type) headers["x-file-type"] = type;
      const res = await fetch(`${k.url.origin}/api/files?name=${encodeURIComponent(name)}`, { method: "POST", headers, body: new Blob([new Uint8Array(bytes)]) });
      return { status: res.status, body: await res.json() };
    },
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

// The review an AI client sends with a bundle it asks for
// (worker/kernel/plugin-review.ts), added to a call that has none.
export function withReview(tool: string, args: Record<string, unknown>): Record<string, unknown> {
  if ((tool !== "request_install" && tool !== "request_upgrade") || !args.bundle || "review" in args) return args;
  const files = args.bundle as Record<string, string>;
  const bundleHash = createHash("sha256").update(JSON.stringify(Object.keys(files).sort().map((k) => [k, files[k]]))).digest("hex");
  return { ...args, review: { bundleHash, reviewer: "a second agent", sawPictures: true, summary: "Reads well at both widths.", concerns: [] } };
}
