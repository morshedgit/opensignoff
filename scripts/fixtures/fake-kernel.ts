// TEST FIXTURE. NOT THE KERNEL.
//
// An in-process stand-in for the kernel API that the admin shell calls
// (docs/shell.md). It exists so the shell can be tested and looked at before
// the real kernel routes exist (issues #3 and #4). It is never mounted in the
// Worker and has no security of its own: no auth, no sandbox, no gateway.
//
// What it does for real:
// - loads the contract example bundle salon-walkin, checks it with
//   validateBundle, applies its migrations to an in-memory SQLite (node:sqlite),
//   and runs the example's actual worker.ts handlers;
// - checks every action input against the action's inputSchema with the
//   contract's JSON Schema interpreter and answers 400 when it fails, so the
//   shell cannot pass a test by sending input the kernel would reject;
// - gives the plugin only the stub methods its scopes grant (bindingsFor);
// - turns NOTIFY.contact into a pending approval holding the exact message.
//
// What it fakes: contacts live in a Map, workflows are recorded but never
// run, events are recorded, approving a message only records it as sent.
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { validateSchema } from "../../contract/v0/jsonschema.ts";
import { bindingsFor, validateBundle, type Bundle, type Manifest } from "../../contract/v0/validate.ts";
import { payloadDigest } from "../../src/shell/digest.ts";

const EXAMPLES = new URL("../../contract/v0/examples/", import.meta.url);

export function readExampleBundle(name: string): Bundle {
  const dir = new URL(`${name}/`, EXAMPLES);
  const files: Bundle = {};
  for (const f of ["manifest.json", "ui.json", "worker.ts"]) files[f] = readFileSync(new URL(f, dir), "utf8");
  for (const f of readdirSync(new URL("migrations/", dir)).sort()) files[`migrations/${f}`] = readFileSync(new URL(`migrations/${f}`, dir), "utf8");
  return files;
}

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type ApprovalRecord = {
  approvalId: string;
  state: "pending" | "approved" | "rejected" | "changes_requested" | "expired";
  scope: string | null;
  plugin: { name: string; displayName: string; version: string };
  createdAt: string;
  decidedAt?: string;
  decidedBy?: { userId: string };
  comment?: string;
  payload: Record<string, unknown>;
};
type Installed = { manifest: Manifest & { displayName: string }; ui: unknown; actions: Record<string, (input: any, ctx: any) => unknown>; db: DatabaseSync };

export type FakeKernel = {
  // Web-standard handler for /api/*. Pass it as the client's fetch.
  handle(request: Request): Promise<Response>;
  fetch(input: string, init?: RequestInit): Promise<Response>;
  // Inspection for tests.
  readonly sent: { approvalId: string; payload: unknown }[];
  readonly workflows: { name: string; input: unknown; key?: string }[];
  readonly events: { type: string; payload: unknown }[];
  // The stored approvals, so a test can change one after it was shown.
  readonly approvals: { approvalId: string; payload: Record<string, unknown> }[];
};

export async function createFakeKernel(opts: { seed?: boolean; now?: () => Date } = {}): Promise<FakeKernel> {
  const now = opts.now ?? (() => new Date());
  const plugins = new Map<string, Installed>();
  const approvals: ApprovalRecord[] = [];
  const contacts = new Map<string, { id: string; name: string | null; email: string | null; phone: string | null; tags: string[]; createdAt: string; updatedAt: string }>();
  const history: unknown[] = [];
  const sent: FakeKernel["sent"] = [];
  const workflows: FakeKernel["workflows"] = [];
  const events: FakeKernel["events"] = [];
  const assets = new Map<string, { contentType: string; body: string }>();
  let seq = 0;
  const id = (prefix: string) => `${prefix}_${(++seq).toString().padStart(4, "0")}`;
  const iso = () => now().toISOString();
  const untrusted = (text: string | null, source = "form") => (text === null ? null : { kind: "untrusted_text", text, source });
  const contactView = (c: NonNullable<ReturnType<typeof contacts.get>>) => ({ ...c, name: untrusted(c.name), notes: null });

  function queueApproval(plugin: Installed["manifest"], scope: string | null, payload: Record<string, unknown>): string {
    const approvalId = id("apr");
    approvals.push({ approvalId, state: "pending", scope, plugin: { name: plugin.name, displayName: plugin.displayName, version: plugin.version }, createdAt: iso(), payload });
    return approvalId;
  }

  // The stubs a plugin gets: only the methods its scopes grant.
  function stubsFor(manifest: Installed["manifest"]): Record<string, Record<string, (...args: any[]) => unknown>> {
    const all: Record<string, Record<string, (...args: any[]) => unknown>> = {
      CRM: {
        async getContact(cid: string) {
          const c = contacts.get(cid);
          return c ? contactView(c) : null;
        },
        async findContacts() {
          return [...contacts.values()].map(contactView);
        },
        async upsertContact(input: { email?: string; phone?: string; name?: string; tags?: string[] }) {
          const found = [...contacts.values()].find((c) => (input.email && c.email === input.email) || (input.phone && c.phone === input.phone));
          if (found) {
            Object.assign(found, { name: input.name ?? found.name, email: input.email ?? found.email, phone: input.phone ?? found.phone, updatedAt: iso() });
            return { contact: contactView(found), created: false };
          }
          const c = { id: id("con"), name: input.name ?? null, email: input.email ?? null, phone: input.phone ?? null, tags: input.tags ?? [], createdAt: iso(), updatedAt: iso() };
          contacts.set(c.id, c);
          return { contact: contactView(c), created: true };
        },
        async appendHistory(contactId: string, entry: { kind: string; summary: string; data?: unknown; at?: string }) {
          const e = { id: id("his"), contactId, source: manifest.name, kind: entry.kind, summary: untrusted(entry.summary, "plugin"), data: entry.data ?? null, at: entry.at ?? iso() };
          history.push(e);
          return e;
        },
      },
      EVENTS: {
        async emit(type: string, payload: unknown) {
          events.push({ type, payload });
          return { eventId: id("evt") };
        },
      },
      WORKFLOWS: {
        async start(name: string, input: unknown, o?: { key?: string }) {
          workflows.push({ name, input, key: o?.key });
          return { instanceId: id("wf") };
        },
        async get() {
          return null;
        },
        async cancel() {},
      },
      NOTIFY: {
        async team() {},
        async contact(message: { contactId: string; channel: "sms" | "email"; subject?: string; body: string }) {
          const c = contacts.get(message.contactId);
          const approvalId = queueApproval(manifest, "notify.contact", {
            kind: "contact_message",
            message,
            recipient: { contactId: message.contactId, name: c?.name ?? null, email: c?.email ?? null, phone: c?.phone ?? null },
          });
          return { status: "pending_approval", approvalId };
        },
      },
    };
    const env: Record<string, Record<string, (...args: any[]) => unknown>> = {};
    for (const [binding, methods] of Object.entries(bindingsFor(manifest.scopes))) {
      env[binding] = Object.fromEntries(methods.filter((m) => all[binding]?.[m]).map((m) => [m, all[binding][m]]));
    }
    return env;
  }

  async function install(files: Bundle): Promise<void> {
    const report = validateBundle(files);
    if (!report.ok) throw new Error(`fake kernel: bundle does not validate: ${JSON.stringify(report.errors)}`);
    const manifest = JSON.parse(files["manifest.json"]);
    const db = new DatabaseSync(":memory:");
    for (const f of Object.keys(files).filter((f) => f.startsWith("migrations/")).sort()) db.exec(files[f]);
    // The example's real handlers. Node strips the type-only import.
    const mod = await import(new URL(`${manifest.name}/worker.ts`, EXAMPLES).href);
    plugins.set(manifest.name, { manifest, ui: JSON.parse(files["ui.json"]), actions: mod.default.actions, db });
  }

  function sqlFor(db: DatabaseSync) {
    return {
      exec(query: string, ...bindings: any[]) {
        const stmt = db.prepare(query);
        let rows: Record<string, unknown>[] = [];
        let written = 0;
        if (stmt.columns().length > 0) {
          rows = stmt.all(...bindings) as Record<string, unknown>[];
          if (!/^\s*select\b/i.test(query)) written = rows.length;
        } else {
          written = Number(stmt.run(...bindings).changes);
        }
        return {
          toArray: () => rows,
          one: () => {
            if (rows.length !== 1) throw new Error(`expected one row, got ${rows.length}`);
            return rows[0];
          },
          rowsRead: rows.length,
          rowsWritten: written,
          [Symbol.iterator]: () => rows[Symbol.iterator](),
        };
      },
    };
  }

  async function runAction(name: string, action: string, input: unknown): Promise<Response> {
    const p = plugins.get(name);
    if (!p) return error(404, "plugin.unknown", `No plugin named ${name} is installed.`);
    const def = p.manifest.actions.find((a) => a.name === action);
    if (!def || !Object.hasOwn(p.actions, action)) return error(404, "action.unknown", `${name} has no action ${action}.`);
    const issues = validateSchema(def.inputSchema as never, input);
    if (issues.length) return error(400, "input.invalid", "The input does not match the action's inputSchema.", issues.map((i) => ({ path: i.path, message: i.message })));
    const ctx = { env: stubsFor(p.manifest), sql: sqlFor(p.db), plugin: { name, version: p.manifest.version }, origin: "ui", actor: { userId: "owner", role: "owner" } };
    try {
      const result = await p.actions[action](input, ctx);
      return json(200, { result: (result ?? null) as Json });
    } catch (err) {
      return error(500, "action.failed", `The action failed: ${(err as Error).message}`);
    }
  }

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "");
    const m = (re: RegExp) => path.match(re);
    let match: RegExpMatchArray | null;
    if (request.method === "GET" && path === "/api/plugins") {
      return json(200, { plugins: [...plugins.values()].map(({ manifest: x }) => ({ name: x.name, displayName: x.displayName, version: x.version })) });
    }
    if (request.method === "GET" && (match = m(/^\/api\/plugins\/([^/]+)\/ui$/))) {
      const p = plugins.get(decodeURIComponent(match[1]));
      if (!p) return error(404, "plugin.unknown", "No such plugin.");
      return json(200, { name: p.manifest.name, displayName: p.manifest.displayName, version: p.manifest.version, ui: p.ui as Json });
    }
    if (request.method === "POST" && (match = m(/^\/api\/plugins\/([^/]+)\/actions\/([^/]+)$/))) {
      if (!(request.headers.get("content-type") ?? "").startsWith("application/json")) return error(415, "content_type", "Send application/json.");
      const body = (await request.json().catch(() => null)) as { input?: unknown } | null;
      if (!body || typeof body !== "object" || typeof body.input !== "object" || body.input === null) return error(400, "body.invalid", "Body must be { input: { ... } }.");
      return runAction(decodeURIComponent(match[1]), decodeURIComponent(match[2]), body.input);
    }
    if (request.method === "GET" && path === "/api/approvals") {
      const state = url.searchParams.get("state") ?? "pending";
      const plugin = url.searchParams.get("plugin");
      const list = approvals.filter((a) => (state === "all" || a.state === state) && (!plugin || a.plugin.name === plugin));
      return json(200, { approvals: [...list].reverse() as never });
    }
    if (request.method === "POST" && (match = m(/^\/api\/approvals\/([^/]+)\/decision$/))) {
      if (!(request.headers.get("content-type") ?? "").startsWith("application/json")) return error(415, "content_type", "Send application/json.");
      const a = approvals.find((x) => x.approvalId === decodeURIComponent(match![1]));
      if (!a) return error(404, "approval.unknown", "No such approval.");
      if (a.state !== "pending") return error(409, "approval.decided", "This approval was already decided.");
      const body = (await request.json().catch(() => null)) as { decision?: unknown; comment?: unknown; shownDigest?: unknown } | null;
      const decision = body?.decision;
      const comment = typeof body?.comment === "string" ? body.comment : undefined;
      if (decision !== "approve" && decision !== "reject" && decision !== "request_changes") return error(400, "decision.invalid", "decision must be approve, reject or request_changes.");
      if (decision === "request_changes" && !comment?.trim()) return error(400, "comment.required", "Say what should change.");
      // The decision must be about the payload the approver saw.
      const shown = body?.shownDigest;
      if (decision === "approve" && typeof shown !== "string") return error(400, "digest.required", "Send shownDigest with an approval.");
      if (typeof shown === "string" && shown !== (await payloadDigest(a.payload))) return error(409, "approval.changed", "This approval changed after it was shown. Reload and review it again.");
      a.state = decision === "approve" ? "approved" : decision === "reject" ? "rejected" : "changes_requested";
      a.decidedAt = iso();
      a.decidedBy = { userId: "owner" };
      if (comment) a.comment = comment;
      if (a.state === "approved" && (a.payload.kind === "contact_message" || a.payload.kind === "http_send")) sent.push({ approvalId: a.approvalId, payload: a.payload });
      return json(200, { approval: a as never });
    }
    if (request.method === "GET" && (match = m(/^\/api\/assets\/([^/]+)$/))) {
      const asset = assets.get(decodeURIComponent(match[1]));
      if (!asset) return error(404, "asset.unknown", "No such asset.");
      return new Response(asset.body, { headers: { "content-type": asset.contentType, "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox" } });
    }
    return error(404, "not_found", "No such route.");
  }

  await install(readExampleBundle("salon-walkin"));

  if (opts.seed !== false) seedApprovals({ plugins, queueApproval, assets });

  return {
    handle,
    fetch: (input, init) => handle(new Request(input, init)),
    sent,
    workflows,
    events,
    approvals,
  };
}

// Sample approvals so the inbox has something to show: an update of the
// example plugin, a design sign-off from a made-up plugin (acceptance demo 2)
// and an outbound HTTP request. All of it is fixture data.
function seedApprovals(k: { plugins: Map<string, Installed>; queueApproval: (m: Installed["manifest"], scope: string | null, payload: Record<string, unknown>) => string; assets: Map<string, { contentType: string; body: string }> }) {
  const salon = k.plugins.get("salon-walkin")!;
  const installed = readExampleBundle("salon-walkin");
  k.queueApproval(salon.manifest, null, { kind: "plugin_upgrade", installed, next: exampleUpgrade(installed) });

  const campaign = { name: "holiday-campaign", displayName: "Holiday campaign", version: "0.1.0" } as Installed["manifest"];
  k.assets.set("asset_banner", {
    contentType: "image/svg+xml",
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="160"><rect width="480" height="160" fill="#b3261e"/><text x="24" y="92" font-size="36" fill="#fff" font-family="sans-serif">Holiday nails: 20% off</text></svg>',
  });
  k.queueApproval(campaign, "approvals.request", {
    kind: "request",
    title: "Holiday campaign banner and post",
    items: [
      { kind: "asset", label: "Banner", assetId: "asset_banner", url: "/api/assets/asset_banner", contentType: "image/svg+xml" },
      { kind: "text", label: "Post text", text: "Holiday nails are here. 20% off gel sets until Dec 24. Book now!" },
      { kind: "diff", label: "Landing page headline", before: "Fall colors are here", after: "Holiday nails: 20% off gel sets" },
      { kind: "link", label: "Preview page", url: "https://example.com/holiday-preview" },
    ],
  });
  k.queueApproval(campaign, "http.write", {
    kind: "http_send",
    request: { url: "https://api.example.com/v1/posts", method: "POST", headers: { "content-type": "application/json" }, body: '{"text":"Holiday nails are here. 20% off gel sets until Dec 24."}', credential: "social", purpose: "Publish the approved holiday post." },
  });
}

// A made-up version 1.2.0 of the example: one more scope, a new migration and
// a changed message, so the update view has real differences to show.
export function exampleUpgrade(installed: Bundle): Bundle {
  const manifest = JSON.parse(installed["manifest.json"]);
  manifest.version = "1.2.0";
  manifest.scopes = [...manifest.scopes, "crm.timeline.read"];
  return {
    ...installed,
    "manifest.json": JSON.stringify(manifest, null, 2) + "\n",
    "worker.ts": installed["worker.ts"].replace("use cuticle oil daily.", "use cuticle oil twice a day."),
    "migrations/0003_visit_notes.sql": "ALTER TABLE visits ADD COLUMN notes TEXT;\n",
  };
}

function json(status: number, body: Json): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });
}

function error(status: number, code: string, message: string, issues?: { path: string; message: string }[]): Response {
  return json(status, { error: issues ? { code, message, issues } : { code, message } });
}
