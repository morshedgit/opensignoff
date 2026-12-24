// TEST FIXTURE. NOT THE KERNEL.
//
// An in-process stand-in for the kernel API that the admin shell calls
// (docs/shell.md). It exists so the shell can be tested and looked at before
// the real kernel routes exist (issues #3 and #4). It is never mounted in the
// Worker and has no security of its own: no auth, no sandbox, no gateway.
//
// What it does for real:
// - loads the event-checkin plugin bundle (plugins/event-checkin), checks it
//   with validateBundle, applies its migrations to an in-memory SQLite
//   (node:sqlite), and runs the plugin's actual worker.ts handlers;
// - checks every action input against the action's inputSchema with the
//   contract's JSON Schema interpreter and answers 400 when it fails, so the
//   shell cannot pass a test by sending input the kernel would reject;
// - gives the plugin only the stub methods its scopes grant (bindingsFor);
// - turns GATE.ask on an item of an approvable kind into a pending approval
//   in the kernel's shape (worker/kernel/approvals.ts shellPayload).
//
// What it fakes: contacts live in a Map, workflows are recorded but never
// run, events are recorded, approving a message only records it as sent.
// Send approvals and pages (gate.send, gate.publish): a test queues one
// with a payload it writes itself (exampleEmailPayload, examplePagePayload);
// like the kernel, the list leaves a page's `document` out, GET
// /api/approvals/:id has the whole payload, and /content and /content/bare
// serve the document. An approved send approval stays active until
// POST /api/approvals/:id/withdraw. The store has GET /api/kinds and /api/store/:kind.
// GET and POST /api/appearance answer for the themes and layouts installed
// (issue #259); a first install of one makes it active.
import { DatabaseSync } from "node:sqlite";
import { validateSchema } from "../../contract/v0/jsonschema.ts";
import { bindingsFor, validateBundle, type Bundle, type Manifest } from "../../contract/v0/validate.ts";
import { payloadDigest } from "../../src/shell/digest.ts";
import { PLUGINS_DIR, readPluginBundle } from "../plugin-bundle.ts";
import { CONTRACT_DIGEST, CONTRACT_HEADER } from "../../contract/digest.ts";
import { kindWithLayout } from "../../contract/v0/theme.ts";
import { bundleIcon, iconBytes } from "../../contract/v0/icon.ts";
import { sanitizeCard } from "../../worker/kernel/card-sanitizer.ts";
import { asSummary, withLine } from "./approval-line.ts";

// The bundle reader skips the plugin's tests/ folder (docs/contract.md
// section 13).
export const readExampleBundle = (name: string): Bundle => readPluginBundle(name);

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
  standing?: { state: string; reason: string | null; sent: number };
};
// `files`: the bundle, for its icon (issue #270).
type Installed = { manifest: Manifest & { displayName: string }; ui: unknown; actions: Record<string, (input: any, ctx: any) => unknown>; db: DatabaseSync; files?: Bundle };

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
  // Queues an email or a page (scope gate.send or gate.publish) from the
  // plugin event-checkin with this exact payload.
  queueGate(payload: Record<string, unknown>): string;
  // The store: the kinds GET /api/kinds lists, and the things kept per kind.
  readonly kinds: {
    name: string;
    title: string;
    plural: string;
    owner: string;
    description?: string;
    build?: string;
    menu?: { section: string; order?: number };
    list?: { columns: string[]; status?: string; actions: { name: string; title: string; roles?: string[] }[]; view?: "table" | "board" | "cards"; card?: string; empty?: string };
    detail?: { summary?: string[]; groups?: { title: string; fields: string[]; open?: boolean }[]; view?: string; panel?: string; code?: string[] };
    // Issue #324: an approvable kind; its things' screens show where their
    // latest approval stands.
    approval?: { sender?: string };
    fields: { name: string; title: string; type: string; required?: boolean; options?: string[] }[];
  }[];
  // Installs a bundle validated like any other, with handlers the test
  // writes in place of its worker.ts; its store kinds are listed as the
  // kernel lists them (menu, and list with each action's title and roles).
  installInline(files: Bundle, actions: Record<string, (input: any, ctx: any) => unknown>): void;
  readonly things: { id: string; kind: string; owner: string; name: string; data: Record<string, unknown>; revision: number; updatedAt: string; updatedBy: string | null }[];
  // Issue #301: each card call the app made (POST /api/kinds/:kind/cards).
  readonly cardCalls: { kind: string; ids: string[] }[];
  identity: { name: string; address: string; updatedAt: string; updatedBy: string } | null;
  // The email sender and what carries an email now (issue #214), as
  // GET /api/settings/email answers them. Nothing is set and no email
  // channel is connected until a test says so.
  emailSender: { fromAddress: string; fromName: string | null; replyTo: string | null; updatedAt: string; updatedBy: string } | null;
  emailCarrier: string | null;
  // Contacts as GET /api/contacts returns them, and the deletions an Owner
  // made (issue #163). A deletion here lists one plugin that confirmed and
  // one that does not handle the event.
  readonly contacts: { id: string; name: { kind: "untrusted_text"; text: string; source: string } | null; email: string | null; phone: string | null; updatedAt: string }[];
  readonly contactDeletions: { id: string; deletedBy: string; deletedAt: string; counts: Record<string, number>; plugins: { plugin: string; status: string; updatedAt: string }[] }[];
  // The do-not-contact list (issue #189): the plain addresses the fake
  // treats as listed (the real kernel keeps fingerprints), and the removals.
  readonly doNotContact: Set<string>;
  // The removals of suppression entries (issue #224).
  readonly suppressionRemovals: { id: string; channel: "email"; reason: "hard_bounce" | "complaint"; listedAt: string; removedBy: string; removedByName: string | null; removedAt: string }[];
  readonly dncRemovals: { id: string; channel: string; listedAt: string; removedBy: string; removedByName: string | null; removedAt: string }[];
  // A contact's page (issue #218). `consents` holds, per "<contact
  // id>:<channel>", what GET /api/contacts/:id/consent answers: the decision
  // and the stop that stands. A test sets a state here (an unsubscribe by
  // the link, consent from a form); the record route changes it under the
  // kernel's role rules (Staff cannot record "agreed", after a stop only an
  // Owner can, nobody can for an address on the do-not-contact list).
  // `suppressions` is the suppression list, with plain addresses; an Owner
  // lists it and removes an entry.
  readonly consents: Map<string, FakeConsent>;
  readonly suppressions: { id: string; channel: "email"; address: string | null; reason: "hard_bounce" | "complaint"; source: string; createdAt: string }[];
  // Sending limits (issue #164), as GET /api/settings/sending answers them.
  sending: { sendRecipients: number; dailyMessages: number; pendingPerPlugin: number; perPersonDaily: number; trackClicks: boolean; trackOpens: boolean; trackTransactional: boolean };
  sendingChanges: { at: string; by: string; byName: string | null; setting: string; from: number; to: number; raised: boolean }[];
  // Activity (issue #261): the records GET /api/activity lists as they are
  // (a test writes them, newest first), and the signed-in user's unread
  // notices. The running count and how many move come from the records.
  readonly activity: ActivityRecord[];
  readonly notices: { id: string; title: string; body: string; createdAt: string }[];
  // Every request the fixture answered, as "GET /api/..." (for tests).
  readonly requests: string[];
};

export type ActivityRecord = {
  id: string;
  kind: "plugin" | "send" | "workflow" | "approval";
  plugin: string | null;
  title: string;
  state: "queued" | "running" | "waiting" | "done" | "failed";
  done: number | null;
  total: number | null;
  message: string | null;
  item: string | null;
  startedBy: string | null;
  startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
  link: string | null;
};

// What the fixture keeps for one contact and channel (issue #218): the
// kernel's consent decision as JSON, and the stop that stands.
// A stop a plugin recorded names it in `source`, with its `label` (#342).
export type FakeConsent = { consent: Record<string, unknown>; withdrawal: { at: string; how: string; recordedBy: { userId: string; name: string | null } | null; source?: string; label?: string | null } | null };

// The kernel's sentences for a suppression entry (worker/kernel/
// suppression.ts suppressedText), copied so the fixture shows the same words.
function suppressedText(reason: string): string {
  return reason === "hard_bounce"
    ? "Email to this address bounced permanently, so nothing more is sent to it. An Owner can remove it from the suppression list once the address works again."
    : "This person marked an earlier email as spam, so no marketing email is sent to this address.";
}

// The fixture's one Owner. Test values, not secrets.
export const FAKE_OWNER = { email: "owner@example.test", password: "owner-password-1" };

// `role`: the signed-in fixture user's role (Owner by default).
// `demo` fills the fixture with made-up data for a look in a browser (a
// business name, contacts, campaigns, messages sent today). Only
// serve-fake-kernel.ts sets it; tests get the fixture without it.
export async function createFakeKernel(opts: { seed?: boolean; now?: () => Date; signedIn?: boolean; role?: "owner" | "marketer" | "staff"; demo?: boolean } = {}): Promise<FakeKernel> {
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
      // The plugin's own items, kept in `things` like the kernel's store.
      STORE: {
        async save(kind: string, input: { id?: string; name?: string; data?: Record<string, unknown> }) {
          const t = { id: input.id ?? id("thing"), kind, owner: manifest.name, name: input.name ?? "", data: input.data ?? {}, revision: 1, updatedAt: iso(), updatedBy: null };
          const at = things.findIndex((x) => x.id === t.id);
          if (at >= 0) things.splice(at, 1, { ...t, revision: things[at].revision + 1 });
          else things.push(t);
          return t;
        },
        async list(kind: string) {
          return { things: things.filter((t) => t.kind === kind), next: null };
        },
        async get(kind: string, tid: string) {
          return things.find((t) => t.kind === kind && t.id === tid) ?? null;
        },
      },
      GATE: {
        // As the kernel (worker/kernel/sends.ts askItem): the item's card
        // fields, and the contacts its audience names.
        async ask(req: { item: string }) {
          const t = things.find((x) => x.id === req.item);
          const decl = (manifest as { store?: { kinds: { name: string; title: string; fields: { name: string; title: string; type: string }[]; approval?: { purpose?: "marketing" | "transactional"; card: { fields: string[] }; audience?: string; on?: string } }[] } }).store?.kinds.find((k) => t && `${manifest.name}.${k.name}` === t.kind);
          if (!t || !decl?.approval) throw new Error("this item cannot be approved");
          const a = decl.approval;
          const ids = a.audience ? ((t.data[a.audience] as string[]) ?? []) : [];
          const withEmail = ids.map((cid) => contacts.get(cid)).filter((c) => c?.email);
          const approvalId = queueApproval(manifest, "gate.send", {
            ...exampleEmailPayload({ purpose: a.purpose ?? "marketing", ...(a.on ? { on: a.on } : {}) }),
            item: { id: t.id, kind: t.kind, kindTitle: decl.title, name: t.name },
            fields: a.card.fields.map((f) => {
              const field = decl.fields.find((x) => x.name === f)!;
              return { name: f, title: field.title, type: field.type, value: t.data[f] ?? null };
            }),
            recipients: withEmail.length,
            leftOut: ids.length - withEmail.length,
            sample: withEmail.slice(0, 5).map((c) => ({ contactId: c!.id, name: c!.name, email: c!.email })),
          });
          return { status: "pending_approval", approvalId };
        },
        async send() {
          throw new Error("the fake kernel sends nothing");
        },
        async status() {
          return null;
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
    // The plugin's real handlers. Node strips the type-only import.
    const mod = await import(new URL(`${manifest.name}/worker.ts`, PLUGINS_DIR).href);
    plugins.set(manifest.name, { manifest, ui: JSON.parse(files["ui.json"]), actions: mod.default.actions, db, files });
  }

  function installInline(files: Bundle, actions: Installed["actions"]): void {
    const report = validateBundle(files);
    if (!report.ok) throw new Error(`fake kernel: bundle does not validate: ${JSON.stringify(report.errors)}`);
    const manifest = JSON.parse(files["manifest.json"]) as Installed["manifest"] & { actions: { name: string; title?: string; roles?: string[] }[] };
    const db = new DatabaseSync(":memory:");
    for (const f of Object.keys(files).filter((f) => f.startsWith("migrations/")).sort()) db.exec(files[f]);
    plugins.set(manifest.name, { manifest, ui: JSON.parse(files["ui.json"]), actions, db, files });
    // As the kernel's allKinds (worker/kernel/things.ts).
    for (const k of manifest.store?.kinds ?? []) {
      const list = k.list
        ? {
            columns: k.list.columns ?? [],
            ...(k.list.status ? { status: k.list.status } : {}),
            ...(k.list.view ? { view: k.list.view } : {}),
            ...(k.list.card ? { card: k.list.card } : {}),
            ...(k.list.empty ? { empty: k.list.empty } : {}),
            actions: (k.list.actions ?? []).flatMap((n) => manifest.actions.filter((a) => a.name === n).map((a) => ({ name: a.name, title: a.title ?? a.name, ...(a.roles ? { roles: a.roles } : {}) }))),
          }
        : undefined;
      kinds.push({ name: `${manifest.name}.${k.name}`, title: k.title, plural: k.plural, owner: manifest.name, build: `${manifest.version} fake`, ...(k.menu ? { menu: k.menu } : {}), ...(list ? { list } : {}), ...(k.detail ? { detail: k.detail } : {}), ...(k.approval ? { approval: k.approval.sender ? { sender: k.approval.sender } : {} } : {}), fields: k.fields });
    }
    // Issue #259: a first install of a theme or layout makes it the active one.
    if (manifest.theme) state.appearance.theme = manifest.name;
    if (manifest.layout) state.appearance.layout = manifest.name;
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

  // Identity, faked: one session for the whole fixture (no cookies), signed
  // in as the Owner unless `signedIn` is false. Setup always answers that the
  // workspace has an owner. Invite codes and MCP tokens are made up and kept
  // in plain text here; the real kernel keeps only hashes.
  type User = { id: string; email: string; name: string; role: "owner" | "marketer" | "staff"; createdAt: string; active: boolean; disabled: boolean };
  // Catalog plugins asked for in this kernel, so their rows carry a ticket.
  const catalogAsked = new Set<string>();
  const users: User[] = [{ id: "user_owner", email: FAKE_OWNER.email, name: "Owner", role: opts.role ?? "owner", createdAt: iso(), active: true, disabled: false }];
  const invites = new Map<string, string>();
  const wasActive = new Set<string>();
  const tokens: { id: string; userId: string; label: string; createdBy: string; createdAt: string; lastUsedAt: string | null; revokedAt: string | null; mayApprove: boolean; mayBuild: boolean }[] = [];
  let signedIn = opts.signedIn !== false;
  const invite = (u: User) => {
    for (const [code, userId] of invites) if (userId === u.id) invites.delete(code);
    const code = `invite_${id("code")}`;
    invites.set(code, u.id);
    return json(200, { user: u, inviteToken: code, expiresAt: new Date(now().getTime() + 72 * 3600_000).toISOString() });
  };

  async function identity(request: Request, path: string): Promise<Response | null> {
    const body = request.method === "POST" ? ((await request.json().catch(() => ({}))) as Record<string, unknown>) : {};
    let match: RegExpMatchArray | null;
    if (request.method === "POST" && path === "/api/setup") return error(409, "setup.done", "This workspace already has an owner.");
    if (request.method === "POST" && path === "/api/login") {
      if (String(body.email).toLowerCase() !== FAKE_OWNER.email || body.password !== FAKE_OWNER.password) return error(401, "auth.failed", "The email or password is not correct.");
      signedIn = true;
      return json(200, { user: users[0] });
    }
    if (request.method === "POST" && path === "/api/invites/accept") {
      const userId = invites.get(String(body.token));
      const u = users.find((x) => x.id === userId);
      if (!u) return error(403, "invite.invalid", "The invite is not valid or has expired.");
      invites.delete(String(body.token));
      u.active = true;
      return json(200, { user: u });
    }
    if (!signedIn) return error(401, "auth.required", "Sign in first.");
    if (request.method === "GET" && path === "/api/me") return json(200, { user: users[0] });
    // Issue #288: the Media screen and an image field's picker; the fixture
    // keeps no files.
    if (request.method === "GET" && path === "/api/files") return json(200, { files: [], next: null } as never);
    if (request.method === "POST" && path === "/api/logout") {
      signedIn = false;
      return json(200, { ok: true });
    }
    if (request.method === "GET" && path === "/api/users") return json(200, { users });
    if (request.method === "POST" && path === "/api/users") {
      const role = body.role as User["role"];
      if (typeof body.email !== "string" || typeof body.name !== "string" || !["owner", "marketer", "staff"].includes(role)) return error(400, "input.invalid", "email, name and role are required.");
      if (users.some((u) => u.email === String(body.email).toLowerCase())) return error(409, "user.exists", "A user with this email already exists.");
      const u: User = { id: id("user"), email: String(body.email).toLowerCase(), name: body.name, role, createdAt: iso(), active: false, disabled: false };
      users.push(u);
      const r = invite(u);
      return new Response(r.body, { status: 201, headers: r.headers });
    }
    if (request.method === "POST" && (match = path.match(/^\/api\/users\/([^/]+)\/invite$/))) {
      const u = users.find((x) => x.id === decodeURIComponent(match![1]) && !x.active && !x.disabled);
      return u ? invite(u) : error(404, "invite.unknown", "No pending invite for this user.");
    }
    if (request.method === "POST" && (match = path.match(/^\/api\/users\/([^/]+)\/disable$/))) {
      const u = users.find((x) => x.id === decodeURIComponent(match![1]));
      if (!u) return error(404, "user.unknown", "No user with this id.");
      if (u.id === users[0].id) return error(409, "user.self", "You cannot disable your own account. Another Owner can.");
      if (u.disabled) return error(409, "user.disabled", "This user is already disabled.");
      u.disabled = true;
      if (u.active) wasActive.add(u.id);
      u.active = false;
      for (const [code, userId] of invites) if (userId === u.id) invites.delete(code);
      let tokensRevoked = 0;
      for (const t of tokens) if (t.userId === u.id && !t.revokedAt) (t.revokedAt = iso()), tokensRevoked++;
      return json(200, { user: u, sessionsEnded: 0, tokensRevoked });
    }
    if (request.method === "POST" && (match = path.match(/^\/api\/users\/([^/]+)\/enable$/))) {
      const u = users.find((x) => x.id === decodeURIComponent(match![1]));
      if (!u) return error(404, "user.unknown", "No user with this id.");
      if (!u.disabled) return error(409, "user.not_disabled", "This user is not disabled.");
      u.disabled = false;
      u.active = wasActive.delete(u.id);
      return json(200, { user: u });
    }
    if (request.method === "GET" && path === "/api/mcp/tokens") return json(200, { tokens });
    if (request.method === "POST" && path === "/api/mcp/tokens") {
      const u = users.find((x) => x.id === body.userId && x.active);
      if (!u) return error(404, "user.unknown", "No active user with this id.");
      if (typeof body.label !== "string" || !body.label.trim()) return error(400, "input.invalid", "A label of 1 to 80 characters is required.");
      const info = { id: id("tok"), userId: u.id, label: body.label.trim(), createdBy: users[0].id, createdAt: iso(), lastUsedAt: null, revokedAt: null, mayApprove: body.mayApprove === true, mayBuild: body.mayBuild !== false };
      tokens.push(info);
      return json(201, { token: `osmcp_fake_${id("secret")}`, info });
    }
    if (request.method === "POST" && (match = path.match(/^\/api\/mcp\/tokens\/([^/]+)\/revoke$/))) {
      const t = tokens.find((x) => x.id === decodeURIComponent(match![1]) && !x.revokedAt);
      if (!t) return error(404, "token.unknown", "No active token with this id.");
      t.revokedAt = iso();
      return json(200, { ok: true });
    }
    if (request.method === "POST" && (match = path.match(/^\/api\/mcp\/tokens\/([^/]+)\/build-switch$/))) {
      const t = tokens.find((x) => x.id === decodeURIComponent(match![1]) && !x.revokedAt);
      if (!t) return error(404, "token.unknown", "No active token with this id.");
      if (typeof body.mayBuild !== "boolean") return error(400, "input.invalid", "mayBuild must be true or false.");
      t.mayBuild = body.mayBuild;
      return json(200, { info: t });
    }
    if (request.method === "POST" && (match = path.match(/^\/api\/mcp\/tokens\/([^/]+)\/approve-switch$/))) {
      const t = tokens.find((x) => x.id === decodeURIComponent(match![1]) && !x.revokedAt);
      if (!t) return error(404, "token.unknown", "No active token with this id.");
      if (typeof body.mayApprove !== "boolean") return error(400, "input.invalid", "mayApprove must be true or false.");
      t.mayApprove = body.mayApprove;
      return json(200, { info: t });
    }
    return null;
  }

  const kinds: FakeKernel["kinds"] = [];
  const things: FakeKernel["things"] = [];
  const cardCalls: FakeKernel["cardCalls"] = [];
  const listedContacts: FakeKernel["contacts"] = [];
  const contactDeletions: FakeKernel["contactDeletions"] = [];
  const doNotContact: FakeKernel["doNotContact"] = new Set();
  const dncRemovals: FakeKernel["dncRemovals"] = [];
  const suppressionRemovals: FakeKernel["suppressionRemovals"] = [];
  const contactConsents: FakeKernel["consents"] = new Map();
  const suppressions: FakeKernel["suppressions"] = [];
  const state = {
    identity: null as FakeKernel["identity"],
    emailSender: null as FakeKernel["emailSender"],
    emailCarrier: null as FakeKernel["emailCarrier"],
    sending: { sendRecipients: 2000, dailyMessages: 1000, pendingPerPlugin: 50, perPersonDaily: 20, trackClicks: true, trackOpens: true, trackTransactional: false } as FakeKernel["sending"],
    sendingChanges: [] as FakeKernel["sendingChanges"],
    // Issue #259: which plugin gives the theme and which the layout.
    appearance: { theme: null, layout: null } as { theme: string | null; layout: string | null },
  };
  const requests: string[] = [];
  function queueGate(payload: Record<string, unknown>): string {
    return queueApproval(plugins.get("event-checkin")!.manifest, payload.kind === "page_publish" ? "gate.publish" : "gate.send", payload);
  }
  // Like the kernel (issue #331): the list is summaries, each ticket's line
  // and never its payload; the full ticket comes with its line.
  const listed = (a: ApprovalRecord) => asSummary(a);

  // The store (docs/store.md), as far as the shell uses it.
  async function storeRoutes(request: Request, path: string): Promise<Response> {
    if (request.method === "GET" && path === "/api/kinds") {
      const layout = state.appearance.layout ? (plugins.get(state.appearance.layout)?.manifest.layout ?? null) : null;
      return json(200, { kinds: kinds.map((k) => kindWithLayout(k, layout)) as never });
    }
    // Issue #301: a kind's cards, as the kernel answers them: the plugin's
    // card action with { ids }, each card through the kernel's sanitizer.
    const cm = /^\/api\/kinds\/([^/]+)\/cards$/.exec(path);
    if (cm && request.method === "POST") {
      const kind = kinds.find((k) => k.name === decodeURIComponent(cm[1]));
      if (!kind?.list?.card) return error(404, "card.none", "This kind draws no cards.");
      const body = (await request.json().catch(() => ({}))) as { ids?: unknown };
      const ids = Array.isArray(body.ids) ? (body.ids as string[]) : [];
      if (!ids.length || ids.length > 50) return error(400, "input.invalid", "Send ids: 1 to 50 thing ids.");
      cardCalls.push({ kind: kind.name, ids });
      const handler = plugins.get(kind.owner)?.actions[kind.list.card];
      let result: unknown;
      try {
        result = await handler?.({ ids }, {});
      } catch (err) {
        return json(200, { build: kind.build ?? "", cards: {}, refused: {}, error: String(err) } as never);
      }
      const given = ((result as { cards?: Record<string, { html?: unknown }> } | undefined)?.cards ?? {}) as Record<string, { html?: unknown }>;
      const cards: Record<string, unknown> = {};
      const refused: Record<string, string> = {};
      for (const id of ids) {
        if (!Object.hasOwn(given, id)) continue;
        const r = sanitizeCard(given[id]?.html);
        if (r.ok) cards[id] = { nodes: r.nodes, css: r.css };
        else refused[id] = r.problems[0].message;
      }
      return json(200, { build: kind.build ?? "", cards, refused } as never);
    }
    const m = /^\/api\/store\/([^/]+)(?:\/([^/]+))?(\/delete)?$/.exec(path);
    const kind = m ? kinds.find((k) => k.name === decodeURIComponent(m[1])) : undefined;
    if (!m || !kind) return error(404, "kind.unknown", "No such kind.");
    const view = (t: FakeKernel["things"][number]) => ({ ...t, name: { kind: "untrusted_text", text: t.name, source: "form" } });
    // Issue #324: an approvable item's latest approval, as the kernel's
    // item_approvals answer it (approved is active).
    const approvalOf = (t: FakeKernel["things"][number]) => {
      const a = approvals.filter((x) => (x.payload.item as { id?: unknown } | undefined)?.id === t.id).at(-1);
      if (!a) return null;
      const state = a.state === "approved" ? "active" : a.state === "changes_requested" ? "changed" : a.state;
      return state === "pending" || state === "active" ? { state, approvalId: a.approvalId } : { state };
    };
    const read = (t: FakeKernel["things"][number]) => json(200, { thing: view(t), links: [], linkedFrom: [], ...(kind.approval ? { approval: approvalOf(t) } : {}) } as never);
    const thing = m[2] ? things.find((t) => t.kind === kind.name && t.id === decodeURIComponent(m[2])) : undefined;
    if (m[2] && !thing) return error(404, "thing.unknown", "No such thing.");
    if (request.method === "GET" && !m[2]) return json(200, { things: things.filter((t) => t.kind === kind.name).map(view) as never, next: null });
    if (request.method === "GET" && thing) return read(thing);
    if (request.method !== "POST") return error(404, "route.unknown", "No such route.");
    if (m[3] && thing) {
      things.splice(things.indexOf(thing), 1);
      return json(200, { ok: true });
    }
    const body = (await request.json().catch(() => ({}))) as { name?: unknown; data?: unknown; revision?: unknown };
    const data = (body.data && typeof body.data === "object" ? body.data : {}) as Record<string, unknown>;
    const missing = kind.fields.find((f) => f.required && (data[f.name] === undefined || data[f.name] === ""));
    if (missing) return error(400, "input.invalid", `${missing.name} is required`);
    if (thing) {
      if (body.revision !== thing.revision) return error(409, "thing.changed", "Someone changed it since you opened it.");
      Object.assign(thing, { name: typeof body.name === "string" ? body.name : thing.name, data, revision: thing.revision + 1, updatedAt: iso(), updatedBy: users[0].id });
      return read(thing);
    }
    const made = { id: id("thing"), kind: kind.name, owner: kind.owner, name: typeof body.name === "string" ? body.name : "", data, revision: 1, updatedAt: iso(), updatedBy: users[0].id };
    things.push(made);
    return read(made);
  }

  async function appRoutes(request: Request, path: string): Promise<Response | null> {
    const role = users[0].role;
    // Issue #218: contacts in the app. Like the kernel, any role adds and
    // corrects a contact and reads its consent, recording follows the
    // kernel's role rules, and the suppression list is the Owner's.
    type Listed = FakeKernel["contacts"][number];
    type Channel = "email";
    const standing = (c: Listed, channel: Channel): FakeConsent => {
      const address = c.email;
      if (address && doNotContact.has(address.toLowerCase())) return { consent: { valid: false, status: "do_not_contact", at: "2026-12-10T10:00:00.000Z" }, withdrawal: null };
      return contactConsents.get(`${c.id}:${channel}`) ?? { consent: { valid: false, status: "none", at: null }, withdrawal: null };
    };
    // The kernel's sentence for why the contact has no address that
    // "agreed" could be recorded for, or null (consent.ts noAddressFor).
    const noAddressFor = (c: Listed): string | null => (c.email ? null : "This contact has no email address, so consent to marketing email has nothing to be recorded for.");
    // The list (issue #221). Like the kernel, the search ignores case and
    // the answer holds at most `limit` contacts (50 when none is given).
    if (request.method === "GET" && path === "/api/contacts") {
      const asked = new URL(request.url).searchParams;
      const text = (asked.get("text") ?? "").toLowerCase();
      const limit = Number(asked.get("limit") ?? 50);
      const found = listedContacts.filter((c) => text === "" || (c.name?.text ?? "").toLowerCase().includes(text) || (c.email ?? "").toLowerCase().includes(text)).slice(0, limit);
      return json(200, { contacts: found as never });
    }
    // The kernel's contact write for a workspace user in the app (worker/
    // kernel/contact-save.ts). With `target`, that contact is changed: a
    // field left out keeps what is stored. An Owner may change the email of
    // a contact who asked to stop; for a Marketer or Staff another address
    // is refused. Without `target` a contact is added, and one that the email or the
    // phone finds is never changed: the answer is that contact and what
    // found it.
    // A number as the kernel keeps and finds it (worker/kernel/phone.ts):
    // "+" and the digits when it was typed
    // with "+" or "00", else as typed; and it is found in every form it may
    // be stored in.
    const storedPhone = (p: string) => (p.startsWith("+") ? p : p.startsWith("00") ? `+${p.slice(2)}` : p);
    const phoneForms = (p: string) => {
      const full = storedPhone(p);
      return full.startsWith("+") ? [full, full.slice(1), `00${full.slice(1)}`, p] : [p];
    };
    const saveContact = async (target: Listed | null): Promise<Response> => {
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const unknown = Object.keys(body).find((key) => !["name", "email", "phone"].includes(key));
      if (unknown !== undefined) return error(400, "input.invalid", `unknown field ${unknown}`);
      const given = (key: string): string | null | undefined => (body[key] === undefined ? undefined : typeof body[key] === "string" ? (body[key] as string).trim() : null);
      const name = given("name");
      const emailIn = given("email");
      const phoneIn = given("phone");
      if (name === null) return error(400, "input.invalid", "name must be a string");
      if (emailIn === null || (emailIn !== undefined && !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(emailIn))) return error(400, "input.invalid", "email is not a valid address");
      const phone = typeof phoneIn === "string" ? phoneIn.replace(/[\s().-]/g, "") : phoneIn;
      if (phone === null || (phone !== undefined && !/^\+?[0-9]{7,15}$/.test(phone))) return error(400, "input.invalid", "phone must be 7 to 15 digits, optionally starting with + or 00");
      const email = emailIn?.toLowerCase();
      const byEmail = email ? listedContacts.find((c) => c.email === email) : undefined;
      const byPhone = phone ? listedContacts.find((c) => c.phone !== null && phoneForms(phone).includes(c.phone)) : undefined;
      if (target) {
        if (byEmail && byEmail !== target) return error(400, "input.invalid", "another contact has this email");
        if (byPhone && byPhone !== target) return error(400, "input.invalid", "another contact has this phone");
      } else {
        if (email === undefined && phone === undefined) return error(400, "input.invalid", "a contact needs an email or a phone");
        if (byEmail && byPhone && byEmail !== byPhone) return error(400, "input.invalid", "the email and the phone belong to two different contacts");
      }
      const existing = target ?? byEmail ?? byPhone;
      if (!existing) {
        // An id as the shell's contact route reads it: letters, digits, dashes.
        const made: Listed = { id: id("contact").replace("_", "-"), name: name ? { kind: "untrusted_text", text: name, source: "plugin" } : null, email: email ?? null, phone: phone ? storedPhone(phone) : null, updatedAt: iso() };
        listedContacts.unshift(made);
        return json(201, { contact: made, created: true, matched: [] } as never);
      }
      if (!target) return json(200, { contact: existing, created: false, matched: [...(byEmail ? ["email"] : []), ...(byPhone ? ["phone"] : [])] } as never);
      const next = { name: name || (existing.name?.text ?? null), email: email ?? existing.email, phone: phone ? storedPhone(phone) : existing.phone };
      // A stop is kept with the contact, so only an Owner changes the address
      // it was said for.
      if (role !== "owner" && existing.email !== null && next.email !== existing.email && standing(existing, "email").consent.status === "withdrawn") {
        return error(409, "contact.stop-kept", "This contact asked to stop getting marketing email, and that is kept with the contact. Only an Owner can change their email address. Nothing was saved.");
      }
      const changed = next.name !== (existing.name?.text ?? null) || next.email !== existing.email || next.phone !== existing.phone;
      if (changed) {
        existing.name = next.name === null ? null : { kind: "untrusted_text", text: next.name, source: "plugin" };
        existing.email = next.email;
        existing.phone = next.phone;
        existing.updatedAt = iso();
      }
      return json(200, { contact: existing, changed } as never);
    };
    if (request.method === "POST" && path === "/api/contacts") return saveContact(null);
    const oneContact = /^\/api\/contacts\/([^/]+)$/.exec(path);
    if (oneContact) {
      const c = listedContacts.find((x) => x.id === decodeURIComponent(oneContact[1]));
      if (!c) return error(404, "contact.unknown", "No such contact.");
      if (request.method === "GET") return json(200, { contact: c, history: [] } as never);
      if (request.method === "POST") return saveContact(c);
    }
    const consentOf = /^\/api\/contacts\/([^/]+)\/consent$/.exec(path);
    if (consentOf) {
      const c = listedContacts.find((x) => x.id === decodeURIComponent(consentOf[1]));
      if (!c) return error(404, "contact.unknown", "No such contact.");
      if (request.method === "GET") {
        // Like the kernel: a bounce first, then the newest.
        const entries = suppressions
          .filter((s) => c.email !== null && s.address === c.email)
          .sort((a, b) => Number(b.reason === "hard_bounce") - Number(a.reason === "hard_bounce") || (a.createdAt < b.createdAt ? 1 : -1));
        // Only an Owner is sent an entry's id.
        const stops = { withdrawal: standing(c, "email").withdrawal, suppressions: entries.map((s) => ({ ...(role === "owner" ? { id: s.id } : {}), reason: s.reason, text: suppressedText(s.reason), since: s.createdAt })), noAddress: noAddressFor(c) };
        return json(200, { consent: { marketing: { email: standing(c, "email").consent } }, stops: { email: stops } } as never);
      }
      if (request.method === "POST") {
        const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
        const channel = body.channel;
        if (channel !== "email") return error(400, "input.invalid", "channel must be email");
        if (body.basis !== "express" && body.basis !== "withdrawn") return error(400, "input.invalid", "basis must be express or withdrawn");
        const by = { userId: users[0].id, name: users[0].name };
        const at = iso();
        // A stop: any role.
        if (body.basis === "withdrawn") {
          contactConsents.set(`${c.id}:${channel}`, { consent: { valid: false, status: "withdrawn", at }, withdrawal: { at, how: "recorded by a workspace user", recordedBy: by } });
          return json(200, { consentId: id("cns") });
        }
        // "Agreed": an Owner or a Marketer; after a stop an Owner; nobody
        // for an address on the do-not-contact list, or without an address
        // a message can go to (consent.ts recordByUser).
        if (role !== "owner" && role !== "marketer") return error(403, "consent.refused", "Only an Owner or a Marketer can record that a contact asked for marketing messages.");
        const now = standing(c, channel).consent;
        if (now.status === "do_not_contact") return error(403, "consent.refused", `This contact's email address belonged to a contact deleted on request and is on the do-not-contact list, so a marketing message cannot be sent to it.`);
        if (role !== "owner" && now.status === "withdrawn") {
          return error(403, "consent.refused", "This contact withdrew consent to marketing email. Only an Owner can record that they asked for these messages again.");
        }
        const why = noAddressFor(c);
        if (why !== null) return error(403, "consent.refused", why);
        const consentId = id("cns");
        contactConsents.set(`${c.id}:${channel}`, { consent: { valid: true, basis: "express", consentId, givenAt: at, source: "core", how: "recorded by a workspace user", recordedBy: by }, withdrawal: null });
        return json(200, { consentId });
      }
    }
    if (path === "/api/suppressions" || path.startsWith("/api/suppressions/")) {
      if (role !== "owner") return error(403, "auth.forbidden", "Owners only.");
      if (request.method === "GET" && path === "/api/suppressions") {
        const address = new URL(request.url).searchParams.get("address")?.trim().toLowerCase();
        if (address !== undefined && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) return error(400, "input.invalid", "address must be a valid email address.");
        const list = suppressions.filter((s) => address === undefined || s.address === address).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).slice(0, 500);
        return json(200, {
          suppressions: list.map((s) => {
            const c = s.address === null ? undefined : listedContacts.find((x) => x.email === s.address);
            return { ...s, text: suppressedText(s.reason), contact: c ? { id: c.id, name: c.name?.text ?? null } : null };
          }) as never,
        });
      }
      if (request.method === "GET" && path === "/api/suppressions/removals") return json(200, { removals: suppressionRemovals as never });
      const entry = request.method === "DELETE" ? /^\/api\/suppressions\/([^/]+)$/.exec(path) : null;
      if (entry) {
        const i = suppressions.findIndex((s) => s.id === decodeURIComponent(entry[1]));
        if (i < 0) return error(404, "suppression.unknown", "No such entry on the suppression list.");
        const [gone] = suppressions.splice(i, 1);
        suppressionRemovals.unshift({ id: `sremoval-${suppressionRemovals.length + 1}`, channel: "email", reason: gone.reason, listedAt: gone.createdAt, removedBy: users[0].id, removedByName: null, removedAt: new Date().toISOString() });
        return json(200, { ok: true });
      }
    }
    const del = request.method === "POST" ? /^\/api\/contacts\/([^/]+)\/delete$/.exec(path) : null;
    if (del) {
      if (role !== "owner") return error(403, "auth.forbidden", "Owners only.");
      const i = listedContacts.findIndex((c) => c.id === decodeURIComponent(del[1]));
      if (i < 0) return error(404, "contact.unknown", "No such contact.");
      // Like the kernel: the deleted contact's email goes on the
      // do-not-contact list.
      const [gone] = listedContacts.splice(i, 1);
      if (gone.email) doNotContact.add(gone.email.toLowerCase());
      const d = {
        id: `deletion-${contactDeletions.length + 1}`,
        deletedBy: users[0].id,
        deletedAt: iso(),
        counts: { timelineEntries: 2, consentRecords: 1, approvalsWithdrawn: 1, sendsEnded: 0, approvalsCleaned: 1 },
        plugins: [
          { plugin: "event-checkin", status: "not_subscribed", updatedAt: iso() },
          { plugin: "keeper", status: "confirmed", updatedAt: iso() },
        ],
      };
      contactDeletions.unshift(d);
      return json(200, { deletion: d as never });
    }
    if (request.method === "GET" && path === "/api/contact-deletions") {
      if (role !== "owner") return error(403, "auth.forbidden", "Owners only.");
      return json(200, { deletions: contactDeletions as never });
    }
    if (path.startsWith("/api/do-not-contact/")) {
      if (role !== "owner") return error(403, "auth.forbidden", "Owners only.");
      if (request.method === "GET" && path === "/api/do-not-contact/removals") return json(200, { removals: dncRemovals as never });
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const address = typeof body.address === "string" ? body.address.trim().toLowerCase() : "";
      if (address === "") return error(400, "input.invalid", "address must be a non-empty string");
      if (!address.includes("@")) return error(400, "input.invalid", "That is not an email address.");
      const channel = "email";
      if (path === "/api/do-not-contact/check") return json(200, { entries: [{ channel, listed: doNotContact.has(address), addedAt: doNotContact.has(address) ? "2026-12-10T10:00:00.000Z" : null }] as never });
      if (path === "/api/do-not-contact/remove") {
        if (!doNotContact.delete(address)) return error(404, "do-not-contact.unknown", "That address is not on the do-not-contact list.");
        dncRemovals.unshift({ id: `removal-${dncRemovals.length + 1}`, channel, listedAt: "2026-12-10T10:00:00.000Z", removedBy: users[0].id, removedByName: null, removedAt: iso() });
        return json(200, { removed: [{ channel, listed: false, addedAt: "2026-12-10T10:00:00.000Z" }] as never });
      }
    }
    if (request.method === "GET" && path === "/api/settings/business") return json(200, { identity: state.identity });
    if (request.method === "POST" && path === "/api/settings/business") {
      if (role !== "owner") return error(403, "auth.forbidden", "Owners only.");
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      if (typeof body.name !== "string" || !body.name.trim() || typeof body.address !== "string" || !body.address.trim()) return error(400, "input.invalid", "name and address are required.");
      state.identity = { name: body.name.trim(), address: body.address.trim(), updatedAt: iso(), updatedBy: users[0].id };
      return json(200, { identity: state.identity });
    }
    // Issue #214. Like the kernel, a save replaces all three values, and an
    // empty name or reply-to address clears it.
    const emailSettings = () => ({ sender: state.emailSender, connected: state.emailCarrier === "cloudflare-email", carrier: state.emailCarrier });
    if (request.method === "GET" && path === "/api/settings/email") return json(200, emailSettings());
    if (request.method === "POST" && path === "/api/settings/email") {
      if (role !== "owner") return error(403, "auth.forbidden", "Owners only.");
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const plain = (v: unknown) => typeof v === "string" && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(v.trim());
      const optional = (v: unknown) => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);
      if (!plain(body.fromAddress)) return error(400, "input.invalid", "fromAddress must be a plain email address, such as hello@example.com.");
      if (optional(body.replyTo) !== null && !plain(body.replyTo)) return error(400, "input.invalid", "replyTo must be a plain email address, such as hello@example.com.");
      state.emailSender = { fromAddress: (body.fromAddress as string).trim(), fromName: optional(body.fromName), replyTo: optional(body.replyTo), updatedAt: iso(), updatedBy: users[0].id };
      return json(200, emailSettings());
    }
    // Issue #259, as worker/kernel/api.ts answers them.
    if (request.method === "GET" && path === "/api/appearance") {
      const one = (slot: "theme" | "layout") => {
        const p = state.appearance[slot] ? plugins.get(state.appearance[slot]!) : undefined;
        return p?.manifest[slot] ? p : undefined;
      };
      const t = one("theme");
      const l = one("layout");
      const list = (slot: "theme" | "layout") => [...plugins.values()].filter((p) => p.manifest[slot]).map((p) => ({ name: p.manifest.name, displayName: p.manifest.displayName }));
      return json(200, {
        theme: t ? { plugin: t.manifest.name, displayName: t.manifest.displayName, key: `${t.manifest.name}@${t.manifest.version}`, ...(t.manifest.theme!.logo ? { logo: t.manifest.theme!.logo } : {}), ...(t.manifest.theme!.mode ? { mode: t.manifest.theme!.mode } : {}) } : null,
        layout: l ? { plugin: l.manifest.name, displayName: l.manifest.displayName, ...l.manifest.layout } : null,
        themes: list("theme"),
        layouts: list("layout"),
      } as never);
    }
    if (request.method === "POST" && path === "/api/appearance") {
      if (role !== "owner") return error(403, "auth.forbidden", "Owners only.");
      const body = (await request.json().catch(() => ({}))) as { slot?: unknown; plugin?: unknown };
      if (body.slot !== "theme" && body.slot !== "layout") return error(400, "input.invalid", "slot is theme or layout");
      if (body.plugin !== null && !(typeof body.plugin === "string" && plugins.get(body.plugin)?.manifest[body.slot])) return error(404, "plugin.unknown", `No installed plugin declares a ${body.slot}.`);
      state.appearance[body.slot] = body.plugin as string | null;
      return json(200, { ok: true } as never);
    }
    if (request.method === "GET" && path === "/api/settings/sending") {
      return json(200, { settings: { ...state.sending, updatedAt: null, updatedBy: null }, sentToday: opts.demo ? 398 : 12, ...(role === "owner" ? { changes: state.sendingChanges } : {}) });
    }
    if (request.method === "POST" && path === "/api/settings/sending") {
      if (role !== "owner") return error(403, "auth.forbidden", "Owners only.");
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      for (const [key, v] of Object.entries(body)) {
        if (!(key in state.sending)) return error(400, "input.invalid", `unknown field ${key}`);
        const min = key === "perPersonDaily" ? 0 : 1;
        if (key === "trackClicks" || key === "trackOpens" || key === "trackTransactional" ? typeof v !== "boolean" : !Number.isInteger(v) || (v as number) < min) return error(400, "input.invalid", `${key} must be a whole number from ${min}`);
      }
      for (const [key, raw] of Object.entries(body) as [keyof FakeKernel["sending"], number | boolean][]) {
        const from = Number(state.sending[key]);
        const v = Number(raw);
        if (from !== v) state.sendingChanges.unshift({ at: iso(), by: users[0].id, byName: "Owner", setting: key, from, to: v, raised: key === "perPersonDaily" && (from === 0 || v === 0) ? v === 0 : v > from });
        (state.sending as Record<string, number | boolean>)[key] = raw;
      }
      return json(200, { settings: { ...state.sending, updatedAt: iso(), updatedBy: users[0].id }, sentToday: 12, changes: state.sendingChanges });
    }
    return null;
  }

  const activity: ActivityRecord[] = [];
  const notices: FakeKernel["notices"] = [];
  const unfinished = (a: ActivityRecord) => a.kind !== "approval" && (a.state === "queued" || a.state === "running" || a.state === "waiting");

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    requests.push(`${request.method} ${url.pathname}${url.search}`);
    const path = url.pathname.replace(/\/+$/, "");
    const m = (re: RegExp) => path.match(re);
    let match: RegExpMatchArray | null;
    if (path === "/api/activity" || path.startsWith("/api/activity/") || path.startsWith("/api/notifications/")) {
      if (!signedIn) return error(401, "auth.required", "Sign in first.");
      if (request.method === "GET" && path === "/api/activity/summary") {
        return json(200, { running: activity.filter(unfinished).length, moving: activity.filter((a) => a.state === "queued" || a.state === "running").length, notices: notices as never });
      }
      if (request.method === "GET" && path === "/api/activity") {
        const items = url.searchParams.has("item") ? url.searchParams.getAll("item") : null;
        return json(200, { activity: activity.filter((a) => !items || (a.item !== null && items.includes(a.item))) as never, running: activity.filter(unfinished).length });
      }
      if (request.method === "POST" && (match = m(/^\/api\/notifications\/([^/]+)\/read$/))) {
        const i = notices.findIndex((n) => n.id === decodeURIComponent(match![1]));
        if (i < 0) return error(404, "notification.unknown", "No such notification.");
        notices.splice(i, 1);
        return json(200, { ok: true });
      }
      return error(404, "route.unknown", "No such route.");
    }
    if (/^\/api\/(setup|login|logout|me|users|invites|mcp)(\/|$)/.test(path)) {
      if (request.method === "POST" && !(request.headers.get("content-type") ?? "").startsWith("application/json")) return error(415, "content_type", "Send application/json.");
      const r = await identity(request, path);
      if (r) return r;
    }
    if (/^\/api\/(settings|contacts|contact-deletions|do-not-contact|suppressions|kinds|store|appearance)(\/|$)/.test(path)) {
      // Like the kernel, every request that changes something carries JSON,
      // and these routes answer only someone who is signed in.
      if (request.method !== "GET" && !(request.headers.get("content-type") ?? "").startsWith("application/json")) return error(415, "content_type", "Send application/json.");
      if (!signedIn) return error(401, "auth.required", "Sign in first.");
      if (/^\/api\/(kinds|store)(\/|$)/.test(path)) return storeRoutes(request, path);
      const r = await appRoutes(request, path);
      if (r) return r;
    }
    // Issue #270: each plugin's icon as the kernel serves it; for an Owner,
    // the badges (the fixture never has an upgrade waiting or a failure).
    const iconOf = (p: Installed) => (p.files && bundleIcon(p.files) ? `/api/plugins/${p.manifest.name}/icon?v=${encodeURIComponent(p.manifest.version)}` : null);
    const ownerOnly = (v: Record<string, unknown>) => (users[0].role === "owner" ? v : {});
    if (request.method === "GET" && path === "/api/plugins") {
      return json(200, { plugins: [...plugins.values()].map((p) => ({ name: p.manifest.name, displayName: p.manifest.displayName, version: p.manifest.version, icon: iconOf(p), ...ownerOnly({ updateWaiting: false, failing: false }) })) });
    }
    if (request.method === "GET" && (match = m(/^\/api\/plugins\/([^/]+)\/icon$/))) {
      const p = plugins.get(decodeURIComponent(match[1]));
      const icon = p?.files ? bundleIcon(p.files) : null;
      if (!icon) return error(404, "icon.none", "This plugin has no icon.");
      return new Response(iconBytes(icon), { headers: { "content-type": icon.contentType, "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox" } });
    }
    if (request.method === "GET" && (match = m(/^\/api\/plugins\/([^/]+)\/log$/))) {
      if (!plugins.has(decodeURIComponent(match[1]))) return error(404, "plugin.unknown", "No such plugin.");
      return json(200, { log: [{ id: "l1", at: "2026-12-01T09:00:00.000Z", kind: "plugin.installed", message: "Installed after an Owner's sign-off.", data: null }], next: null });
    }
    // Issue #341: the fake's plugins take no calls from outside; the real
    // kernel's routes are tested in scripts/inbound.test.ts.
    if (request.method === "GET" && (match = m(/^\/api\/plugins\/([^/]+)\/inbound$/))) {
      if (!plugins.has(decodeURIComponent(match[1]))) return error(404, "plugin.unknown", "No such plugin.");
      return json(200, { declared: null, endpoint: null, keys: [], public: { enabled: false, origins: [], updatedAt: null, updatedBy: null } });
    }
    // Issue #166: the fake keeps no data of uninstalled plugins and does not
    // uninstall; the real kernel's routes are tested in scripts/uninstall.test.ts.
    if (request.method === "GET" && path === "/api/kept-data") return json(200, { kept: [] });
    // Issue #343: a fixed catalog of three made-up plugins, one in each
    // state the app shows. The real kernel's catalog is tested in
    // scripts/catalog.test.ts. A request answers a made-up ticket.
    if (request.method === "GET" && path === "/api/catalog") {
      const owner = users[0].role === "owner";
      const entry = (name: string, displayName: string, state: string, more: Record<string, unknown>) => ({
        name,
        displayName,
        description: `${displayName}, a made-up catalog plugin.`,
        version: "1.1.0",
        author: "opensignoff catalog",
        scopes: [{ name: "store.write", title: "Keep its own things in your store", needsApproval: false }, { name: "gate.send", title: "Email your contacts (with your approval)", needsApproval: true }],
        icon: null,
        readme: `# ${displayName}\n`,
        state,
        installedVersion: null,
        basedOn: null,
        offer: null,
        blocked: null,
        waiting: catalogAsked.has(name),
        waitingId: catalogAsked.has(name) ? `appr_catalog_${name}` : null,
        ...more,
        ...(owner ? {} : { offer: null, blocked: null }),
      });
      return json(200, {
        plugins: [
          entry("greeter", "Greeter", "available", { offer: "install" }),
          entry("tidy", "Tidy", "update", { installedVersion: "1.0.0", basedOn: "1.0.0", offer: "upgrade" }),
          entry("tally", "Tally", "own", { installedVersion: "1.0.5", basedOn: "1.0.0", offer: "upgrade" }),
        ],
      });
    }
    if (request.method === "POST" && (match = m(/^\/api\/catalog\/([^/]+)\/request$/))) {
      if (users[0].role !== "owner") return error(403, "auth.forbidden", "Only an Owner can do this.");
      const name = decodeURIComponent(match[1]);
      catalogAsked.add(name);
      return json(202, { ticket: { approvalId: `appr_catalog_${name}`, status: "pending" }, mode: name === "greeter" ? "install" : "upgrade" });
    }
    if (request.method === "GET" && (match = m(/^\/api\/plugins\/([^/]+)\/ui$/))) {
      const p = plugins.get(decodeURIComponent(match[1]));
      if (!p) return error(404, "plugin.unknown", "No such plugin.");
      return json(200, { name: p.manifest.name, displayName: p.manifest.displayName, version: p.manifest.version, ...ownerOnly({ scopes: p.manifest.scopes }), icon: iconOf(p), ui: p.ui as Json });
    }
    if (request.method === "POST" && (match = m(/^\/api\/plugins\/([^/]+)\/actions\/([^/]+)$/))) {
      if (!(request.headers.get("content-type") ?? "").startsWith("application/json")) return error(415, "content_type", "Send application/json.");
      const body = (await request.json().catch(() => null)) as { input?: unknown } | null;
      if (!body || typeof body !== "object" || typeof body.input !== "object" || body.input === null) return error(400, "body.invalid", "Body must be { input: { ... } }.");
      return runAction(decodeURIComponent(match[1]), decodeURIComponent(match[2]), body.input);
    }
    // Issue #266: a page's queries in one request, each answered as the
    // action route would answer it.
    if (request.method === "POST" && (match = m(/^\/api\/plugins\/([^/]+)\/queries$/))) {
      const body = (await request.json().catch(() => null)) as { sources?: unknown } | null;
      const sources = body?.sources;
      if (!Array.isArray(sources) || !sources.length || !sources.every((x) => typeof x === "string")) return error(400, "input.invalid", "Send sources: a list of query action names.");
      const name = decodeURIComponent(match[1]);
      if (!plugins.has(name)) return error(404, "plugin.unknown", `No plugin named ${name} is installed.`);
      const results: Record<string, Json> = {};
      for (const source of sources as string[]) {
        const kind = plugins.get(name)!.manifest.actions.find((a) => a.name === source)?.kind;
        const res = kind && kind !== "query" ? error(422, "action.refused", `${source} is not a query.`) : await runAction(name, source, {});
        const answer = (await res.json()) as { result?: Json; error?: Json };
        results[source] = "result" in answer ? { result: answer.result ?? null } : { error: answer.error ?? null };
      }
      return json(200, { results });
    }
    if (request.method === "GET" && path === "/api/approvals") {
      const state = url.searchParams.get("state") ?? "pending";
      const plugin = url.searchParams.get("plugin");
      // The fake Owner asked for nothing and ran no plugin action that queued a send.
      if (url.searchParams.get("view") === "requested") return json(200, { approvals: [], next: null });
      const list = approvals.filter((a) => (state === "all" || a.state === state) && (!plugin || a.plugin.name === plugin));
      const limit = Number(url.searchParams.get("limit") ?? 50);
      return json(200, { approvals: [...list].reverse().slice(0, limit).map(listed) as never, next: null });
    }
    if (request.method === "GET" && path === "/api/approvals/counts") {
      const counts: Record<string, number> = { pending: 0, approved: 0, rejected: 0, changes_requested: 0, expired: 0, withdrawn: 0 };
      const pendingByKind: Record<string, number> = {};
      if (url.searchParams.get("view") !== "requested") {
        for (const a of approvals) {
          counts[a.state] = (counts[a.state] ?? 0) + 1;
          if (a.state === "pending") pendingByKind[String(a.payload.kind)] = (pendingByKind[String(a.payload.kind)] ?? 0) + 1;
        }
      }
      return json(200, { counts, pendingByKind });
    }
    if (request.method === "GET" && (match = m(/^\/api\/approvals\/([^/]+)$/))) {
      const a = approvals.find((x) => x.approvalId === decodeURIComponent(match![1]));
      if (!a) return error(404, "approval.unknown", "No such approval.");
      return json(200, { approval: withLine(a) as never });
    }
    // The document under the kernel's frame CSP: styled, or without styles.
    if (request.method === "GET" && (match = m(/^\/api\/approvals\/([^/]+)\/content(\/bare)?$/))) {
      const a = approvals.find((x) => x.approvalId === decodeURIComponent(match![1]));
      if (!a || typeof a.payload.document !== "string") return error(404, "approval.unknown", "No such document.");
      const doc = match[2] ? a.payload.document.replace(/<style[\s\S]*?<\/style>/gi, "").replace(/ style="[^"]*"/gi, "") : a.payload.document;
      return new Response(doc, { headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src https: data:; base-uri 'none'; frame-ancestors 'self'; sandbox" } });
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
      if (a.state === "approved" && (a.payload.kind === "email_item" || a.payload.kind === "http_send")) sent.push({ approvalId: a.approvalId, payload: a.payload });
      // A send approval holds until withdrawn (worker/kernel/sends.ts).
      if (a.payload.kind === "email_item") a.standing = { state: a.state === "approved" ? "active" : a.state, reason: null, sent: 0 };
      return json(200, { approval: withLine(a) as never });
    }
    if (request.method === "POST" && (match = m(/^\/api\/approvals\/([^/]+)\/withdraw$/))) {
      const a = approvals.find((x) => x.approvalId === decodeURIComponent(match![1]));
      if (!a || a.payload.kind !== "email_item") return error(404, "approval.unknown", "No such approval.");
      if (a.standing?.state !== "active") return error(409, "approval.not_active", "This approval is not active.");
      a.standing = { state: "withdrawn", reason: "Withdrawn by Owner.", sent: a.standing.sent };
      return json(200, { approval: withLine(a) as never });
    }
    if (request.method === "GET" && (match = m(/^\/api\/assets\/([^/]+)$/))) {
      const asset = assets.get(decodeURIComponent(match[1]));
      if (!asset) return error(404, "asset.unknown", "No such asset.");
      return new Response(asset.body, { headers: { "content-type": asset.contentType, "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox" } });
    }
    return error(404, "not_found", "No such route.");
  }

  await install(readExampleBundle("event-checkin"));

  if (opts.seed !== false) seedApprovals({ plugins, queueApproval, assets });

  if (opts.demo) {
    // The example plugin's number on Home, and a kind it keeps in the store.
    const visitor = plugins.get("event-checkin");
    if (visitor) {
      const ui = structuredClone(visitor.ui) as { pages: { components: { type: string; home?: boolean }[] }[] };
      for (const c of ui.pages[0].components) if (c.type === "StatCard") c.home = true;
      visitor.ui = ui;
    }
    kinds.push({ name: "event-checkin.session", title: "Session", plural: "Sessions", owner: "event-checkin", fields: [{ name: "room", title: "Room", type: "text", required: true }, { name: "seats", title: "Seats", type: "number" }] });
    things.push({ id: "thing-demo-1", kind: "event-checkin.session", owner: "event-checkin", name: "Morning workshop", data: { room: "Hall A", seats: 30 }, revision: 1, updatedAt: iso(), updatedBy: null });
    // Issue #245: a Marketing section from two plugins, and campaigns with
    // a status and a Send button.
    for (const b of marketingBundles()) installInline(b.files, b.actions);
    const campaign = (n: number, name: string, subject: string, audience: string, status: string) =>
      things.push({ id: `campaign-${n}`, kind: "campaigns.campaign", owner: "core", name, data: { subject, audience, status }, revision: 1, updatedAt: iso(), updatedBy: null });
    campaign(1, "Spring open day", "Come by on Saturday", "Local clients", "draft");
    campaign(2, "Winter offer", "Twenty percent off in January", "Regulars", "waiting");
    campaign(3, "Autumn news", "What is new this autumn", "Everyone", "sent");
    things.push({ id: "segment-1", kind: "audiences.segment", owner: "core", name: "Regulars", data: { rule: "tag is regular" }, revision: 1, updatedAt: iso(), updatedBy: null });
    state.identity = { name: "Example Studio", address: "418 Alder Street, Unit 2, Fairview", updatedAt: iso(), updatedBy: users[0].id };
    state.emailSender = { fromAddress: "hello@example.com", fromName: "Example Studio", replyTo: null, updatedAt: iso(), updatedBy: users[0].id };
    state.emailCarrier = "cloudflare-email";
    const people: [string, string, string | null][] = [
      ["Sample Client", "sample.client@example.com", "+12025550142"],
      ["Visitor", "visitor@example.com", "+12025550117"],
      ["Regular Guest", "regular.guest@example.com", "+12025550163"],
      ["New Visitor", "new.visitor@example.com", null],
      ["Promo Due", "promo.due@example.com", "+12025550108"],
      ["Gift Card", "gift.card@example.com", "+12025550175"],
      ["Sample Visitor", "sample.visitor@example.com", null],
    ];
    people.forEach(([name, email, phone], i) => listedContacts.push({ id: `demo-contact-${i + 1}`, name: { kind: "untrusted_text", text: name, source: "form" }, email, phone, updatedAt: new Date(now().getTime() - i * 3 * 86_400_000).toISOString() }));
    // Issue #218: the states a contact's page can show, on the contacts
    // above. The rest have nothing recorded.
    const at = (days: number) => new Date(now().getTime() - days * 86_400_000).toISOString();
    const byOwner = { userId: users[0].id, name: users[0].name };
    const agreed = (n: number, days: number): FakeConsent => ({ consent: { valid: true, basis: "express", consentId: `demo-consent-${n}`, givenAt: at(days), source: "core", how: "recorded by a workspace user", recordedBy: byOwner }, withdrawal: null });
    const stopped = (days: number, how: string): FakeConsent => ({ consent: { valid: false, status: "withdrawn", at: at(days) }, withdrawal: { at: at(days), how, recordedBy: null } });
    // Sample Client agreed to email in person, and bought something.
    contactConsents.set("demo-contact-1:email", agreed(1, 40));
    // Visitor pressed the unsubscribe link in a campaign email.
    contactConsents.set("demo-contact-2:email", stopped(2, "unsubscribe link"));
    // Regular Guest marked an email as spam: a stop, and an entry on the
    // suppression list.
    contactConsents.set("demo-contact-3:email", stopped(6, "spam complaint"));
    // New Visitor has nothing recorded.
    contactConsents.set("demo-contact-4:email", { consent: { valid: false, status: "none", at: null }, withdrawal: null });
    // Promo Due agreed on a form, then their mailbox bounced.
    contactConsents.set("demo-contact-5:email", { consent: { valid: true, basis: "express", consentId: "demo-consent-4", givenAt: at(70), source: "pages", how: "public form", recordedBy: null }, withdrawal: null });
    suppressions.push(
      { id: "demo-suppression-1", channel: "email", address: "regular.guest@example.com", reason: "complaint", source: "generic", createdAt: at(6) },
      { id: "demo-suppression-2", channel: "email", address: "promo.due@example.com", reason: "hard_bounce", source: "generic", createdAt: at(3) },
    );
  }

  return {
    handle,
    fetch: (input, init) => handle(new Request(input, init)),
    sent,
    workflows,
    events,
    approvals,
    queueGate,
    kinds,
    cardCalls,
    installInline,
    things,
    contacts: listedContacts,
    doNotContact,
    suppressionRemovals,
    dncRemovals,
    consents: contactConsents,
    suppressions,
    contactDeletions,
    get identity() {
      return state.identity;
    },
    set identity(v) {
      state.identity = v;
    },
    get emailSender() {
      return state.emailSender;
    },
    set emailSender(v) {
      state.emailSender = v;
    },
    get emailCarrier() {
      return state.emailCarrier;
    },
    set emailCarrier(v) {
      state.emailCarrier = v;
    },
    sending: state.sending,
    sendingChanges: state.sendingChanges,
    activity,
    notices,
    requests,
  };
}

// Sample approvals so the inbox has something to show: an update of the
// example plugin, a design sign-off from a made-up plugin (acceptance demo 2)
// and an outbound HTTP request. All of it is fixture data.
function seedApprovals(k: { plugins: Map<string, Installed>; queueApproval: (m: Installed["manifest"], scope: string | null, payload: Record<string, unknown>) => string; assets: Map<string, { contentType: string; body: string }> }) {
  const studio = k.plugins.get("event-checkin")!;
  const installed = readExampleBundle("event-checkin");
  k.queueApproval(studio.manifest, null, { kind: "plugin_upgrade", installed, next: exampleUpgrade(installed) });

  const campaign = { name: "holiday-campaign", displayName: "Holiday campaign", version: "0.1.0" } as Installed["manifest"];
  k.assets.set("asset_banner", {
    contentType: "image/svg+xml",
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="160"><rect width="480" height="160" fill="#b3261e"/><text x="24" y="92" font-size="36" fill="#fff" font-family="sans-serif">Holiday offers: 20% off</text></svg>',
  });
  k.queueApproval(campaign, "approvals.request", {
    kind: "request",
    title: "Holiday campaign banner and post",
    items: [
      { kind: "asset", label: "Banner", assetId: "asset_banner", url: "/api/files/asset_banner", contentType: "image/svg+xml" },
      { kind: "text", label: "Post text", text: "Holiday offers are here. 20% off gel sets until Dec 24. Book now!" },
      { kind: "diff", label: "Landing page headline", before: "Fall colors are here", after: "Holiday offers: 20% off gel sets" },
      { kind: "link", label: "Preview page", url: "https://example.com/holiday-preview" },
    ],
  });
  k.queueApproval(campaign, "http.write", {
    kind: "http_send",
    request: { url: "https://api.example.com/v1/posts", method: "POST", headers: { "content-type": "application/json" }, body: '{"text":"Holiday offers are here. 20% off gel sets until Dec 24."}', credential: "social", purpose: "Publish the approved holiday post." },
  });
}

// A made-up version 1.4.0 of the example: one more scope, a new migration and
// a changed message, so the update view has real differences to show.
export function exampleUpgrade(installed: Bundle): Bundle {
  const manifest = JSON.parse(installed["manifest.json"]);
  manifest.version = "1.4.0";
  manifest.scopes = [...manifest.scopes, "crm.timeline.read"];
  return {
    ...installed,
    "manifest.json": JSON.stringify(manifest, null, 2) + "\n",
    "worker.ts": installed["worker.ts"].replace("Thanks for coming to our open day!", "Thanks for coming to our open day, it was great to meet you!"),
    "migrations/0003_visit_notes.sql": "ALTER TABLE visits ADD COLUMN notes TEXT;\n",
  };
}

function json(status: number, body: Json): Response {
  // Like the kernel, every answer names the contract it was built from
  // (contract/digest.ts), so the shell offers Approve.
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", [CONTRACT_HEADER]: CONTRACT_DIGEST } });
}

function error(status: number, code: string, message: string, issues?: { path: string; message: string }[]): Response {
  return json(status, { error: issues ? { code, message, issues } : { code, message } });
}

// A send approval in the kernel's shape (worker/kernel/approvals.ts
// shellPayload, kind email_item), made up for tests: an item of an
// approvable kind with its card fields and one recipient. `on` makes it an
// automation (no recipients; the contact of each later form post).
export function exampleEmailPayload(o: { purpose?: "marketing" | "transactional"; subject?: string; text?: string; on?: unknown; samples?: boolean } = {}): Record<string, unknown> {
  const subject = o.subject ?? "Our spring promo ends soon";
  return {
    kind: "email_item",
    item: { id: "thing-email-1", kind: "event-checkin.reminder", kindTitle: "Promo reminder", name: subject },
    purpose: o.purpose ?? "marketing",
    on: o.on ?? null,
    fields: [
      { name: "subject", title: "Subject", type: "text", value: subject },
      { name: "text", title: "Text", type: "longtext", value: o.text ?? "Our spring promo ends soon." },
    ],
    samples: o.samples ?? false,
    recipients: o.on ? 0 : 1,
    leftOut: 0,
    missing: 0,
    search: null,
    sample: o.on ? [] : [{ contactId: "contact-1", name: "Sample Client", email: "sample.client@example.com" }],
    business: { name: "Example Studio", address: "1 Example Street" },
    trackClicks: (o.purpose ?? "marketing") === "marketing",
    trackOpens: (o.purpose ?? "marketing") === "marketing",
    trackTransactional: false,
  };
}

// A page in the kernel's shape, made up for tests: a landing page with a
// form. `replaces` is the page live at that path now.
export function examplePagePayload(o: { title?: string; document?: string; replaces?: { approvalId: string; plugin: string } | null } = {}): Record<string, unknown> {
  const title = o.title ?? "Spring open day";
  return {
    kind: "page_publish",
    path: "/open-day",
    title,
    document: o.document ?? `<!doctype html><html><head><title>${title}</title><style>h1 { color: #b3261e; }</style></head><body><h1>Spring open day</h1><form method="post" action="/_os/f"><input name="email"><label><input type="checkbox" name="consent"> Send me news by email.</label><button>Send</button></form></body></html>`,
    form: { consentText: "Send me news by email.", tags: ["open-day"], thanksPath: null, keep: [{ param: "utm_source", field: "event-checkin.source", keep: "first" }] },
    replaces: o.replaces ?? null,
  };
}

// Issue #245: two plugins that both place their kinds (and one page) in a
// "Marketing" section, for the shell's tests and a look in a browser.
// campaigns: Campaigns (order 1) with a list of columns, a status and a
// Send button, and Notes with no menu (it stays under its plugin).
// audiences: Segments (order 2), Templates (order 3), a page Overview and
// a settings page Connection with a Form (issue #287).
// Each Send answers what a gate send answers: a ticket waiting for sign-off.
export function marketingBundles(): { files: Bundle; actions: Record<string, (input: any, ctx: any) => unknown> }[] {
  const manifest = (name: string, displayName: string, kinds: unknown[], actions: unknown[]) =>
    JSON.stringify({ contractVersion: "0.7", name, displayName, version: "1.0.0", description: `${displayName} for the business.`, author: { name: "morshedgit" }, scopes: ["store.write"], store: { kinds }, actions });
  const byId = { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string" } } };
  const none = { type: "object", additionalProperties: false, properties: {} };
  return [
    {
      files: {
        "manifest.json": manifest(
          "campaigns",
          "Campaigns",
          [
            {
              name: "campaign",
              title: "Campaign",
              plural: "Campaigns",
              menu: { section: "Marketing", order: 1 },
              list: { columns: ["subject", "audience"], status: "status", actions: ["sendCampaign"] },
              fields: [
                { name: "subject", title: "Subject", type: "text", required: true },
                { name: "audience", title: "Audience", type: "text" },
                { name: "status", title: "Status", type: "choice", options: ["draft", "waiting", "sent"] },
              ],
            },
            { name: "note", title: "Note", plural: "Notes", fields: [{ name: "text", title: "Text", type: "longtext" }] },
          ],
          [{ name: "sendCampaign", kind: "command", title: "Send", description: "Asks for sign-off to send the campaign to its audience.", roles: ["owner", "marketer"], inputSchema: byId }],
        ),
        "ui.json": JSON.stringify({ contractVersion: "0.7", pages: [] }),
        "worker.ts": "export default { actions: { async sendCampaign() { return null; } } };",
      },
      actions: { sendCampaign: (input: { id: string }) => ({ status: "pending_approval", approvalId: `ap-${input.id}` }) },
    },
    {
      files: {
        "manifest.json": manifest(
          "audiences",
          "Audiences",
          [
            { name: "segment", title: "Segment", plural: "Segments", menu: { section: "Marketing", order: 2 }, list: { columns: ["rule"] }, fields: [{ name: "rule", title: "Rule", type: "text", required: true }] },
            { name: "template", title: "Template", plural: "Templates", menu: { section: "Marketing", order: 3 }, list: { columns: ["subject"] }, fields: [{ name: "subject", title: "Subject", type: "text", required: true }, { name: "html", title: "HTML", type: "html" }] },
          ],
          [
            { name: "countSegments", kind: "query", title: "Count", description: "How many segments there are.", inputSchema: none },
            { name: "connect", kind: "command", title: "Connect", description: "Keeps the account to sync segments from.", roles: ["owner", "marketer"], inputSchema: { type: "object", additionalProperties: false, required: ["account"], properties: { account: { type: "string", maxLength: 80 } } } },
          ],
        ),
        "ui.json": JSON.stringify({
          contractVersion: "0.7",
          pages: [
            { id: "overview", title: "Overview", components: [{ type: "StatCard", id: "segments", label: "Segments", source: "countSegments", field: "count" }] },
            {
              id: "setup",
              title: "Connection",
              settings: true,
              components: [
                { type: "StatCard", id: "setup-count", label: "Segments synced", source: "countSegments", field: "count" },
                { type: "Form", id: "connect", action: "connect", submitLabel: "Connect", fields: [{ name: "account", label: "Account", input: "text", required: true }] },
              ],
            },
          ],
        }),
        "worker.ts": "export default { actions: { async countSegments() { return { count: 0 }; }, async connect() { return { connected: true }; } } };",
      },
      actions: { countSegments: () => ({ count: 2 }), connect: (input: { account: string }) => ({ connected: input.account }) },
    },
  ];
}
