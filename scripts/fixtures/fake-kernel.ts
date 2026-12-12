// TEST FIXTURE. NOT THE KERNEL.
//
// An in-process stand-in for the kernel API that the admin shell calls
// (docs/shell.md). It exists so the shell can be tested and looked at before
// the real kernel routes exist (issues #3 and #4). It is never mounted in the
// Worker and has no security of its own: no auth, no sandbox, no gateway.
//
// What it does for real:
// - loads the salon-walkin plugin bundle (plugins/salon-walkin), checks it
//   with validateBundle, applies its migrations to an in-memory SQLite
//   (node:sqlite), and runs the plugin's actual worker.ts handlers;
// - checks every action input against the action's inputSchema with the
//   contract's JSON Schema interpreter and answers 400 when it fails, so the
//   shell cannot pass a test by sending input the kernel would reject;
// - gives the plugin only the stub methods its scopes grant (bindingsFor);
// - turns NOTIFY.contact into a pending approval holding the exact message.
//
// What it fakes: contacts live in a Map, workflows are recorded but never
// run, events are recorded, approving a message only records it as sent.
// Public pages (issue #93): a test queues a page sign-off with a payload it
// writes itself (examplePagePayload); the list carries its summary, GET
// /api/approvals/:id the whole payload, approving makes it live, and the
// Pages view and the business identity screen have their routes.
import { DatabaseSync } from "node:sqlite";
import { validateSchema } from "../../contract/v0/jsonschema.ts";
import { bindingsFor, validateBundle, type Bundle, type Manifest } from "../../contract/v0/validate.ts";
import { payloadDigest } from "../../src/shell/digest.ts";
import { readTemplateMessage, renderTemplate, type MessageTemplate } from "../../src/shell/template.ts";
import { PLUGINS_DIR, readPluginBundle } from "../plugin-bundle.ts";
import { CONTRACT_DIGEST, CONTRACT_HEADER } from "../../contract/digest.ts";
import { describeRule, readRule, ruleProblems, type SegmentRule } from "../../src/shell/segment-rule.ts";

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
  // Queues a page sign-off (scope pages.publish) with this exact payload;
  // `preview` is set to the ticket's preview path when left out.
  queuePage(payload: Record<string, unknown>): string;
  readonly livePages: { path: string; url: string; plugin: string; title: string; publishedAt: string; approvalId: string; approvedBy: string; forms: string[] }[];
  readonly unpublished: string[];
  // Draft previews as GET /api/pages/previews returns them (Owner or Marketer).
  readonly draftPreviews: { id: string; plugin: string; path: string; createdBy: string | null; createdAt: string; expiresAt: string; preview: string }[];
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
  readonly dncRemovals: { id: string; channel: string; listedAt: string; removedBy: string; removedByName: string | null; removedAt: string }[];
  // A contact's page (issue #218). `consents` holds, per "<contact
  // id>:<channel>", what GET /api/contacts/:id/consent answers: the decision
  // and the stop that stands. A test sets a state here (an unsubscribe by
  // the link, an implied consent); the record route changes it under the
  // kernel's role rules (Staff cannot record "agreed", after a stop only an
  // Owner can, nobody can for an address on the do-not-contact list).
  // `suppressions` is the suppression list, with plain addresses; an Owner
  // lists it and removes an entry.
  readonly consents: Map<string, FakeConsent>;
  readonly suppressions: { id: string; channel: "email" | "sms"; address: string | null; reason: "hard_bounce" | "complaint" | "stop"; source: string; createdAt: string }[];
  // Sending limits (issue #164), as GET /api/settings/sending answers them.
  sending: { campaignRecipients: number; dailyMessages: number; pendingPerPlugin: number };
  sendingChanges: { at: string; by: string; byName: string | null; setting: string; from: number; to: number; raised: boolean }[];
  // Segments (issue #158) as GET /api/segments lists them. Rules are read
  // with the kernel's own readRule and ruleProblems against one field,
  // salon-walkin.tier (a choice of silver or gold). A count is 3 contacts;
  // with a consent clause, 2 of 3 can get marketing and 1 has no consent.
  readonly segments: { id: string; name: string; rule: SegmentRule; plugin: string | null }[];
  // Every request the fixture answered, as "GET /api/..." (for tests).
  readonly requests: string[];
};

// What the fixture keeps for one contact and channel (issue #218): the
// kernel's consent decision as JSON, and the stop that stands.
export type FakeConsent = { consent: Record<string, unknown>; withdrawal: { at: string; how: string; recordedBy: { userId: string; name: string | null } | null } | null };

// The kernel's sentences for a suppression entry (worker/kernel/
// suppression.ts suppressedText), copied so the fixture shows the same words.
function suppressedText(reason: string, channel: string): string {
  if (reason === "hard_bounce") {
    return channel === "email"
      ? "Email to this address bounced permanently, so nothing more is sent to it. An Owner can remove it from the suppression list once the address works again."
      : "Text messages to this number failed permanently, so nothing more is sent to it. An Owner can remove it from the suppression list once the number works again.";
  }
  return reason === "complaint" ? "This person marked an earlier email as spam, so no marketing email is sent to this address." : "This person replied STOP, so no marketing text messages are sent to this number.";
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
  const consents: { consentId: string; contactId: string; channel: string; reason: string; givenAt: string; expiresAt: string }[] = [];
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
        // Contract 0.3: remembered so a marketing message can show it.
        async recordImpliedConsent(input: { contactId: string; channel: "sms" | "email"; reason: string; at?: string }) {
          const at = input.at ?? iso();
          const r = { consentId: id("cns"), contactId: input.contactId, channel: input.channel, reason: input.reason, givenAt: at, expiresAt: new Date(Date.parse(at) + 730 * 86400_000).toISOString() };
          consents.push(r);
          return { consentId: r.consentId, expiresAt: r.expiresAt };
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
        // As the kernel: marketing unless a declared class is named, and a
        // marketing message only with consent for its channel.
        async contact(input: { contactId: string; channel: "sms" | "email"; subject?: string; body?: string; messageClass?: string; template?: MessageTemplate; values?: Record<string, string> }) {
          const c = contacts.get(input.contactId);
          // Contract 0.4 (issue #159): rendered with the kernel's renderer,
          // as the kernel does when it creates the ticket.
          const tpl = readTemplateMessage(input as Record<string, unknown>);
          const rendered = tpl ? renderTemplate(tpl.template, { contact: { name: c?.name ?? null }, business: null, values: tpl.values }) : null;
          const { template: _t, values: _v, ...rest } = input;
          const message = rendered ? { ...rest, body: rendered.body, ...(rendered.subject !== undefined ? { subject: rendered.subject } : {}) } : rest;
          const cls = message.messageClass === undefined ? null : ((manifest as { transactionalMessages?: { name: string; title: string; description: string }[] }).transactionalMessages ?? []).find((x) => x.name === message.messageClass);
          if (message.messageClass !== undefined && !cls) throw new Error(`messageClass ${message.messageClass} is not declared`);
          const consent = cls ? null : consents.filter((x) => x.contactId === message.contactId && x.channel === message.channel).at(-1);
          if (consent === undefined) throw new Error("This contact has not consented to marketing messages on this channel.");
          const approvalId = queueApproval(manifest, "notify.contact", {
            kind: "contact_message",
            message,
            recipient: { contactId: message.contactId, name: c?.name ?? null, email: c?.email ?? null, phone: c?.phone ?? null },
            purpose: cls ? { kind: "transactional", class: cls.name, title: cls.title, description: cls.description } : { kind: "marketing" },
            consent: consent ? { valid: true, basis: "implied", consentId: consent.consentId, givenAt: consent.givenAt, source: manifest.name, how: consent.reason, expiresAt: consent.expiresAt } : null,
            ...(rendered && tpl ? { template: { ...tpl.template, vars: rendered.vars } } : {}),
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
    // The plugin's real handlers. Node strips the type-only import.
    const mod = await import(new URL(`${manifest.name}/worker.ts`, PLUGINS_DIR).href);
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

  // Identity, faked: one session for the whole fixture (no cookies), signed
  // in as the Owner unless `signedIn` is false. Setup always answers that the
  // workspace has an owner. Invite codes and MCP tokens are made up and kept
  // in plain text here; the real kernel keeps only hashes.
  type User = { id: string; email: string; name: string; role: "owner" | "marketer" | "staff"; createdAt: string; active: boolean; disabled: boolean };
  const users: User[] = [{ id: "user_owner", email: FAKE_OWNER.email, name: "Owner", role: opts.role ?? "owner", createdAt: iso(), active: true, disabled: false }];
  const invites = new Map<string, string>();
  const wasActive = new Set<string>();
  const tokens: { id: string; userId: string; label: string; createdBy: string; createdAt: string; lastUsedAt: string | null; revokedAt: string | null }[] = [];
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
      const info = { id: id("tok"), userId: u.id, label: body.label.trim(), createdBy: users[0].id, createdAt: iso(), lastUsedAt: null, revokedAt: null };
      tokens.push(info);
      return json(201, { token: `osmcp_fake_${id("secret")}`, info });
    }
    if (request.method === "POST" && (match = path.match(/^\/api\/mcp\/tokens\/([^/]+)\/revoke$/))) {
      const t = tokens.find((x) => x.id === decodeURIComponent(match![1]) && !x.revokedAt);
      if (!t) return error(404, "token.unknown", "No active token with this id.");
      t.revokedAt = iso();
      return json(200, { ok: true });
    }
    return null;
  }

  const livePages: FakeKernel["livePages"] = [];
  const unpublished: string[] = [];
  const draftPreviews: FakeKernel["draftPreviews"] = [];
  const listedContacts: FakeKernel["contacts"] = [];
  const contactDeletions: FakeKernel["contactDeletions"] = [];
  const doNotContact: FakeKernel["doNotContact"] = new Set();
  const dncRemovals: FakeKernel["dncRemovals"] = [];
  const contactConsents: FakeKernel["consents"] = new Map();
  const suppressions: FakeKernel["suppressions"] = [];
  const segments: FakeKernel["segments"] = [];
  const state = {
    identity: null as FakeKernel["identity"],
    emailSender: null as FakeKernel["emailSender"],
    emailCarrier: null as FakeKernel["emailCarrier"],
    sending: { campaignRecipients: 2000, dailyMessages: 1000, pendingPerPlugin: 50 } as FakeKernel["sending"],
    sendingChanges: [] as FakeKernel["sendingChanges"],
  };
  const requests: string[] = [];
  const pageSummary = (a: ApprovalRecord) =>
    a.payload.kind === "page_publish" ? { ...a, payload: { kind: "page_publish_summary", url: a.payload.url, path: a.payload.path, title: a.payload.title } } : a;

  function queuePage(payload: Record<string, unknown>): string {
    const plugin = { name: "holiday-campaign", displayName: "Holiday campaign", version: "0.1.0" } as Installed["manifest"];
    const approvalId = queueApproval(plugin, "pages.publish", payload);
    const a = approvals.find((x) => x.approvalId === approvalId)!;
    if (a.payload.preview === undefined) a.payload = { ...payload, preview: `/api/pages/preview/${approvalId}` };
    return approvalId;
  }

  async function segmentRoutes(request: Request, path: string, role: string): Promise<Response> {
    const wrap = (text: string, source = "form") => ({ kind: "untrusted_text", text, source });
    const FIELD = { key: "salon-walkin.tier", plugin: "salon-walkin", displayName: wrap("Salon walk-ins", "plugin"), title: wrap("Membership", "plugin"), type: "choice", options: [wrap("silver", "plugin"), wrap("gold", "plugin")] };
    const decl = (k: string) => (k === FIELD.key ? { type: "choice" as const, options: ["silver", "gold"] } : null);
    const check = (rule: unknown): { rule: SegmentRule } | { problems: string[] } => {
      const r = readRule(rule);
      if (!r.rule) return { problems: r.problems };
      const p = ruleProblems(r.rule, decl);
      return p.length ? { problems: p } : { rule: r.rule };
    };
    const view = (x: FakeKernel["segments"][number]) => ({ id: x.id, name: wrap(x.name), rule: { kind: "untrusted_data", value: x.rule, source: "form" }, description: describeRule(x.rule).map((t) => wrap(t)), plugin: x.plugin, createdBy: x.plugin ? null : users[0].id, createdAt: iso(), updatedAt: iso() });
    const editor = role === "owner" || role === "marketer";
    const body = request.method === "POST" ? ((await request.json().catch(() => ({}))) as Record<string, unknown>) : {};
    if (request.method === "GET" && path === "/api/segments") return json(200, { segments: segments.map(view) as never, fields: [FIELD] as never });
    if (request.method === "POST" && path === "/api/segments") {
      if (!editor) return error(403, "auth.forbidden", "Owners and Marketers only.");
      const c = check(body.rule);
      if ("problems" in c) return error(400, "segment.invalid", c.problems.join(" "));
      if (typeof body.name !== "string" || !body.name.trim()) return error(400, "segment.invalid", "name must be 1 to 80 characters");
      const x = { id: `seg-${segments.length + 1}`, name: body.name.trim(), rule: c.rule, plugin: null };
      segments.push(x);
      return json(201, { segment: view(x) as never });
    }
    if (request.method === "POST" && path === "/api/segments/count") {
      const saved = typeof body.segmentId === "string" ? segments.find((x) => x.id === body.segmentId) : undefined;
      if (body.segmentId !== undefined && !saved) return error(404, "segment.unknown", "No such segment.");
      const c = check(saved ? saved.rule : body.rule);
      if ("problems" in c) return error(400, "segment.invalid", c.problems.join(" "));
      const consent = c.rule.all.find((x) => x.type === "consent");
      const audience = consent ? { channel: consent.channel, matched: 3, sendable: 2, excluded: { noAddress: 0, suppressed: 0, doNotContact: 0, noConsent: { none: 1, withdrawn: 0, pending: 0, expired: 0 } } } : null;
      return json(200, { count: consent ? 2 : 3, audience, evaluatedAt: iso(), description: describeRule(c.rule), sample: [{ id: "c-1", name: wrap("Example Client", "plugin") }] } as never);
    }
    const del = request.method === "POST" ? /^\/api\/segments\/([^/]+)\/delete$/.exec(path) : null;
    if (del) {
      if (!editor) return error(403, "auth.forbidden", "Owners and Marketers only.");
      const i = segments.findIndex((x) => x.id === decodeURIComponent(del[1]));
      if (i < 0) return error(404, "segment.unknown", "No such segment.");
      segments.splice(i, 1);
      return json(200, { ok: true });
    }
    return error(404, "route.unknown", "No such route.");
  }

  async function pagesRoutes(request: Request, path: string): Promise<Response | null> {
    const role = users[0].role;
    if (request.method === "GET" && path === "/api/pages") return json(200, { publicOrigin: "https://example.com", pages: livePages as never });
    if (request.method === "GET" && path === "/api/pages/previews") {
      if (role !== "owner" && role !== "marketer") return error(403, "auth.forbidden", "Owners and Marketers only.");
      return json(200, { previews: draftPreviews as never });
    }
    if (request.method === "POST" && path === "/api/pages/unpublish") {
      if (role !== "owner" && role !== "marketer") return error(403, "auth.forbidden", "Owners and Marketers only.");
      const body = (await request.json().catch(() => ({}))) as { path?: unknown };
      const i = livePages.findIndex((p) => p.path === body.path);
      if (i < 0) return error(404, "page.unknown", "No page is live at this path.");
      const [gone] = livePages.splice(i, 1);
      unpublished.push(gone.path);
      return json(200, { ok: true, path: gone.path, plugin: gone.plugin });
    }
    // Issue #218: contacts in the app. Like the kernel, any role adds and
    // corrects a contact and reads its consent, recording follows the
    // kernel's role rules, and the suppression list is the Owner's.
    type Listed = FakeKernel["contacts"][number];
    type Channel = "email" | "sms";
    const addressOf = (c: Listed, channel: Channel) => (channel === "email" ? c.email : c.phone);
    const standing = (c: Listed, channel: Channel): FakeConsent => {
      const address = addressOf(c, channel);
      if (address && doNotContact.has(address.toLowerCase())) return { consent: { valid: false, status: "do_not_contact", at: "2026-12-10T10:00:00.000Z" }, withdrawal: null };
      return contactConsents.get(`${c.id}:${channel}`) ?? { consent: { valid: false, status: "none", at: null }, withdrawal: null };
    };
    const words = (channel: Channel) => (channel === "sms" ? (["text messages", "phone number"] as const) : (["email", "email address"] as const));
    // The kernel's sentence for why the contact has no address on the channel
    // that "agreed" could be recorded for, or null (consent.ts noAddressFor).
    // The fixture has no default country, so a phone number is an address
    // only when it starts with "+".
    const noAddressFor = (c: Listed, channel: Channel): string | null => {
      const address = addressOf(c, channel);
      const [messages, what] = words(channel);
      if (!address) return `This contact has no ${what}, so consent to marketing ${messages} has nothing to be recorded for.`;
      if (channel === "sms" && !address.startsWith("+")) return "This contact's phone number is not in full international form, and no default country is set to complete it, so there is no address to record consent to marketing text messages for.";
      return null;
    };
    // The list (issue #221). Like the kernel, each contact carries where a
    // marketing message may go now: a channel with an address (a phone
    // number in full international form), no entry on the suppression list
    // and consent that counts; and whether the person asked to stop on a
    // channel. Like the kernel, the search ignores case and the answer holds
    // at most `limit` contacts (50 when none is given).
    if (request.method === "GET" && path === "/api/contacts") {
      const asked = new URL(request.url).searchParams;
      const text = (asked.get("text") ?? "").toLowerCase();
      const limit = Number(asked.get("limit") ?? 50);
      const open = (c: Listed, channel: Channel) => {
        if (noAddressFor(c, channel) !== null) return false;
        return !suppressions.some((s) => s.channel === channel && s.address === addressOf(c, channel)) && standing(c, channel).consent.valid === true;
      };
      const marketing = (c: Listed) => ({ channels: (["email", "sms"] as const).filter((channel) => open(c, channel)), withdrawn: (["email", "sms"] as const).some((channel) => contactConsents.get(`${c.id}:${channel}`)?.consent.status === "withdrawn") });
      const found = listedContacts.filter((c) => text === "" || (c.name?.text ?? "").toLowerCase().includes(text) || (c.email ?? "").toLowerCase().includes(text)).slice(0, limit);
      return json(200, { contacts: found.map((c) => ({ ...c, marketing: marketing(c) })) as never });
    }
    // The kernel's contact write for a workspace user in the app (worker/
    // kernel/contact-save.ts). With `target`, that contact is changed: a
    // field left out keeps what is stored. An Owner may change the address
    // of a contact who asked to stop on that channel; for a Marketer or
    // Staff another address is refused, and a number that is the stored one
    // written another way leaves the stored number as it is (`phoneKept`).
    // Without `target` a contact is added, and one that the email or the
    // phone finds is never changed: the answer is that contact and what
    // found it.
    // A number as the kernel keeps and finds it while no default country is
    // set (worker/kernel/phone.ts): "+" and the digits when it was typed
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
      let phoneKept = false;
      if (role !== "owner") {
        const stopped = (channel: Channel) => standing(existing, channel).consent.status === "withdrawn";
        const refuse = (channel: Channel) => {
          const [messages, address] = words(channel);
          return error(409, "contact.stop-kept", `This contact asked to stop getting marketing ${messages}, and that is kept with the contact. Only an Owner can change their ${address}. Nothing was saved.`);
        };
        if (existing.email !== null && next.email !== existing.email && stopped("email")) return refuse("email");
        if (phone && existing.phone !== null && next.phone !== existing.phone && stopped("sms")) {
          if (!phoneForms(phone).includes(existing.phone)) return refuse("sms");
          next.phone = existing.phone;
          phoneKept = true;
        }
      }
      const changed = next.name !== (existing.name?.text ?? null) || next.email !== existing.email || next.phone !== existing.phone;
      if (changed) {
        existing.name = next.name === null ? null : { kind: "untrusted_text", text: next.name, source: "plugin" };
        existing.email = next.email;
        existing.phone = next.phone;
        existing.updatedAt = iso();
      }
      return json(200, { contact: existing, changed, ...(phoneKept ? { phoneKept: true } : {}) } as never);
    };
    if (request.method === "POST" && path === "/api/contacts") return saveContact(null);
    const oneContact = /^\/api\/contacts\/([^/]+)$/.exec(path);
    if (oneContact) {
      const c = listedContacts.find((x) => x.id === decodeURIComponent(oneContact[1]));
      if (!c) return error(404, "contact.unknown", "No such contact.");
      if (request.method === "GET") return json(200, { contact: c, history: [], deals: [] } as never);
      if (request.method === "POST") return saveContact(c);
    }
    const consentOf = /^\/api\/contacts\/([^/]+)\/consent$/.exec(path);
    if (consentOf) {
      const c = listedContacts.find((x) => x.id === decodeURIComponent(consentOf[1]));
      if (!c) return error(404, "contact.unknown", "No such contact.");
      if (request.method === "GET") {
        const stops = (channel: Channel) => {
          const address = addressOf(c, channel);
          // Like the kernel: a bounce first, then the newest.
          const entries = suppressions
            .filter((s) => s.channel === channel && address !== null && s.address === address)
            .sort((a, b) => Number(b.reason === "hard_bounce") - Number(a.reason === "hard_bounce") || (a.createdAt < b.createdAt ? 1 : -1));
          // Only an Owner is sent an entry's id.
          return { withdrawal: standing(c, channel).withdrawal, suppressions: entries.map((s) => ({ ...(role === "owner" ? { id: s.id } : {}), reason: s.reason, text: suppressedText(s.reason, channel), since: s.createdAt })), noAddress: noAddressFor(c, channel) };
        };
        return json(200, { consent: { marketing: { email: standing(c, "email").consent, sms: standing(c, "sms").consent } }, stops: { email: stops("email"), sms: stops("sms") } } as never);
      }
      if (request.method === "POST") {
        const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
        const channel = body.channel;
        if (channel !== "email" && channel !== "sms") return error(400, "input.invalid", "channel must be email or sms");
        if (body.basis !== "express" && body.basis !== "withdrawn") return error(400, "input.invalid", "basis must be express or withdrawn");
        const [messages, address] = words(channel);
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
        if (now.status === "do_not_contact") return error(403, "consent.refused", `This contact's ${address} belonged to a contact deleted on request and is on the do-not-contact list, so a marketing message cannot be sent to it.`);
        if (role !== "owner" && now.status === "withdrawn") {
          return error(403, "consent.refused", `This contact withdrew consent to marketing ${messages}. Only an Owner can record that they asked for these messages again, or the contact can sign up again through a form and confirm it.`);
        }
        const why = noAddressFor(c, channel);
        if (why !== null) return error(403, "consent.refused", why);
        const consentId = id("cns");
        contactConsents.set(`${c.id}:${channel}`, { consent: { valid: true, basis: "express", consentId, givenAt: at, source: "core", how: "recorded by a workspace user", confirmedAt: null, recordedBy: by }, withdrawal: null });
        return json(200, { consentId });
      }
    }
    if (path === "/api/suppressions" || path.startsWith("/api/suppressions/")) {
      if (role !== "owner") return error(403, "auth.forbidden", "Owners only.");
      if (request.method === "GET" && path === "/api/suppressions") {
        const address = new URL(request.url).searchParams.get("address")?.trim().toLowerCase();
        const list = suppressions.filter((s) => address === undefined || s.address === address).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
        return json(200, {
          suppressions: list.map((s) => {
            const c = s.address === null ? undefined : listedContacts.find((x) => addressOf(x, s.channel) === s.address);
            return { ...s, text: suppressedText(s.reason, s.channel), contact: c ? { id: c.id, name: c.name?.text ?? null } : null };
          }) as never,
        });
      }
      const entry = request.method === "DELETE" ? /^\/api\/suppressions\/([^/]+)$/.exec(path) : null;
      if (entry) {
        const i = suppressions.findIndex((s) => s.id === decodeURIComponent(entry[1]));
        if (i < 0) return error(404, "suppression.unknown", "No such entry on the suppression list.");
        suppressions.splice(i, 1);
        return json(200, { ok: true });
      }
    }
    const del = request.method === "POST" ? /^\/api\/contacts\/([^/]+)\/delete$/.exec(path) : null;
    if (del) {
      if (role !== "owner") return error(403, "auth.forbidden", "Owners only.");
      const i = listedContacts.findIndex((c) => c.id === decodeURIComponent(del[1]));
      if (i < 0) return error(404, "contact.unknown", "No such contact.");
      // Like the kernel: the deleted contact's addresses go on the
      // do-not-contact list.
      const [gone] = listedContacts.splice(i, 1);
      for (const address of [gone.email, gone.phone]) if (address) doNotContact.add(address.toLowerCase());
      const d = {
        id: `deletion-${contactDeletions.length + 1}`,
        deletedBy: users[0].id,
        deletedAt: iso(),
        counts: { timelineEntries: 2, deals: 0, consentRecords: 1, approvalsWithdrawn: 1, sendsEnded: 0, approvalsCleaned: 1 },
        plugins: [
          { plugin: "salon-walkin", status: "not_subscribed", updatedAt: iso() },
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
      const channel = address.includes("@") ? "email" : "sms";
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
    if (path === "/api/segments" || path.startsWith("/api/segments/")) return segmentRoutes(request, path, role);
    if (request.method === "GET" && path === "/api/settings/sending") {
      return json(200, { settings: { ...state.sending, updatedAt: null, updatedBy: null }, sentToday: opts.demo ? 398 : 12, ...(role === "owner" ? { changes: state.sendingChanges } : {}) });
    }
    if (request.method === "POST" && path === "/api/settings/sending") {
      if (role !== "owner") return error(403, "auth.forbidden", "Owners only.");
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      for (const [key, v] of Object.entries(body)) {
        if (!(key in state.sending)) return error(400, "input.invalid", `unknown field ${key}`);
        if (!Number.isInteger(v) || (v as number) < 1) return error(400, "input.invalid", `${key} must be a whole number from 1`);
      }
      for (const [key, v] of Object.entries(body) as [keyof FakeKernel["sending"], number][]) {
        if (state.sending[key] !== v) state.sendingChanges.unshift({ at: iso(), by: users[0].id, byName: "Owner", setting: key, from: state.sending[key], to: v, raised: v > state.sending[key] });
        state.sending[key] = v;
      }
      return json(200, { settings: { ...state.sending, updatedAt: iso(), updatedBy: users[0].id }, sentToday: 12, changes: state.sendingChanges });
    }
    let match: RegExpMatchArray | null;
    // The stored document under the preview CSP, for a look in a browser.
    if (request.method === "GET" && (match = path.match(/^\/api\/pages\/preview\/([^/]+)$/))) {
      const a = approvals.find((x) => x.approvalId === decodeURIComponent(match![1]) && x.payload.kind === "page_publish");
      if (!a) return error(404, "preview.unknown", "No such page preview.");
      return new Response(String(a.payload.document), {
        headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'self'; sandbox" },
      });
    }
    return null;
  }

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    requests.push(`${request.method} ${url.pathname}${url.search}`);
    const path = url.pathname.replace(/\/+$/, "");
    const m = (re: RegExp) => path.match(re);
    let match: RegExpMatchArray | null;
    if (/^\/api\/(setup|login|logout|me|users|invites|mcp)(\/|$)/.test(path)) {
      if (request.method === "POST" && !(request.headers.get("content-type") ?? "").startsWith("application/json")) return error(415, "content_type", "Send application/json.");
      const r = await identity(request, path);
      if (r) return r;
    }
    if (/^\/api\/(pages|settings|contacts|contact-deletions|do-not-contact|suppressions|segments)(\/|$)/.test(path)) {
      // Like the kernel, every request that changes something carries JSON,
      // and these routes answer only someone who is signed in.
      if (request.method !== "GET" && !(request.headers.get("content-type") ?? "").startsWith("application/json")) return error(415, "content_type", "Send application/json.");
      if (!signedIn) return error(401, "auth.required", "Sign in first.");
      const r = await pagesRoutes(request, path);
      if (r) return r;
    }
    if (opts.demo && request.method === "GET" && path === "/api/campaigns") return json(200, { campaigns: demoCampaigns as never });
    if (request.method === "GET" && path === "/api/plugins") {
      return json(200, { plugins: [...plugins.values()].map(({ manifest: x }) => ({ name: x.name, displayName: x.displayName, version: x.version })) });
    }
    // Issue #166: the fake keeps no data of uninstalled plugins and does not
    // uninstall; the real kernel's routes are tested in scripts/uninstall.test.ts.
    if (request.method === "GET" && path === "/api/kept-data") return json(200, { kept: [] });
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
      // The fake Owner asked for nothing and ran no plugin action that queued a send.
      if (url.searchParams.get("view") === "requested") return json(200, { approvals: [] });
      const list = approvals.filter((a) => (state === "all" || a.state === state) && (!plugin || a.plugin.name === plugin));
      // Like the kernel (issue #93): a page sign-off is listed as a summary.
      return json(200, { approvals: [...list].reverse().map(pageSummary) as never });
    }
    if (request.method === "GET" && (match = m(/^\/api\/approvals\/([^/]+)$/))) {
      const a = approvals.find((x) => x.approvalId === decodeURIComponent(match![1]));
      if (!a) return error(404, "approval.unknown", "No such approval.");
      return json(200, { approval: a as never });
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
      if (a.state === "approved" && a.payload.kind === "page_publish") {
        const p = a.payload as { path: string; url: string; title: string; forms: { id: string }[] };
        const i = livePages.findIndex((x) => x.path === p.path);
        if (i >= 0) livePages.splice(i, 1);
        livePages.push({ path: p.path, url: p.url, plugin: a.plugin.name, title: p.title, publishedAt: iso(), approvalId: a.approvalId, approvedBy: users[0].id, forms: p.forms.map((f) => f.id) });
      }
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

  const demoCampaigns: Record<string, unknown>[] = [];
  if (opts.demo) {
    // The example plugin's first page in the menu under Sales, and its
    // number on Home, to show how a plugin's entries look.
    const walkin = plugins.get("salon-walkin");
    if (walkin) {
      const ui = structuredClone(walkin.ui) as { pages: { group?: string; components: { type: string; home?: boolean }[] }[] };
      ui.pages[0].group = "sales";
      for (const c of ui.pages[0].components) if (c.type === "StatCard") c.home = true;
      walkin.ui = ui;
    }
    state.identity = { name: "Nail Studio", address: "418 Alder Street, Unit 2, Fairview", updatedAt: iso(), updatedBy: users[0].id };
    state.emailSender = { fromAddress: "hello@example.com", fromName: "Nail Studio", replyTo: null, updatedAt: iso(), updatedBy: users[0].id };
    state.emailCarrier = "cloudflare-email";
    const people: [string, string, string | null][] = [
      ["Sample Client", "sample.client@example.com", "+12025550142"],
      ["Walk In", "walk.in@example.com", "+12025550117"],
      ["Regular Guest", "regular.guest@example.com", "+12025550163"],
      ["New Visitor", "new.visitor@example.com", null],
      ["Refill Due", "refill.due@example.com", "+12025550108"],
      ["Gift Card", "gift.card@example.com", "+12025550175"],
      ["Sample Visitor", "sample.visitor@example.com", null],
    ];
    people.forEach(([name, email, phone], i) => listedContacts.push({ id: `demo-contact-${i + 1}`, name: { kind: "untrusted_text", text: name, source: "form" }, email, phone, updatedAt: new Date(now().getTime() - i * 3 * 86_400_000).toISOString() }));
    // Issue #218: the states a contact's page can show, on the contacts
    // above. The rest have nothing recorded.
    const at = (days: number) => new Date(now().getTime() - days * 86_400_000).toISOString();
    const byOwner = { userId: users[0].id, name: users[0].name };
    const agreed = (n: number, days: number): FakeConsent => ({ consent: { valid: true, basis: "express", consentId: `demo-consent-${n}`, givenAt: at(days), source: "core", how: "recorded by a workspace user", confirmedAt: null, recordedBy: byOwner }, withdrawal: null });
    const stopped = (days: number, how: string): FakeConsent => ({ consent: { valid: false, status: "withdrawn", at: at(days) }, withdrawal: { at: at(days), how, recordedBy: null } });
    // Sample Client agreed to email in person, and bought something.
    contactConsents.set("demo-contact-1:email", agreed(1, 40));
    contactConsents.set("demo-contact-1:sms", { consent: { valid: true, basis: "implied", consentId: "demo-consent-2", givenAt: at(12), source: "salon-walkin", how: "purchase", expiresAt: at(-718), recordedBy: null }, withdrawal: null });
    // Walk In pressed the unsubscribe link in a campaign email.
    contactConsents.set("demo-contact-2:email", stopped(2, "unsubscribe link"));
    // Regular Guest marked an email as spam: a stop, and an entry on the
    // suppression list.
    contactConsents.set("demo-contact-3:email", stopped(6, "spam complaint"));
    contactConsents.set("demo-contact-3:sms", agreed(3, 90));
    // New Visitor signed up on a form and has not confirmed yet.
    contactConsents.set("demo-contact-4:email", { consent: { valid: false, status: "pending", at: at(1) }, withdrawal: null });
    // Refill Due agreed on a form, then their mailbox bounced; they replied
    // STOP to a text message.
    contactConsents.set("demo-contact-5:email", { consent: { valid: true, basis: "express", consentId: "demo-consent-4", givenAt: at(70), source: "pages", how: "public form", confirmedAt: at(70), recordedBy: null }, withdrawal: null });
    contactConsents.set("demo-contact-5:sms", stopped(20, "STOP reply"));
    suppressions.push(
      { id: "demo-suppression-1", channel: "email", address: "regular.guest@example.com", reason: "complaint", source: "generic", createdAt: at(6) },
      { id: "demo-suppression-2", channel: "email", address: "refill.due@example.com", reason: "hard_bounce", source: "generic", createdAt: at(3) },
      { id: "demo-suppression-3", channel: "sms", address: "+12025550108", reason: "stop", source: "generic", createdAt: at(20) },
    );
    const counts = (o: Record<string, number>) => ({ queued: 0, sending: 0, sent: 0, skipped: 0, failed: 0, unknown: 0, cancelled: 0, total: 0, ...o });
    const campaign = (n: number, name: string, channel: string, state: string, daysAgo: number, k: Record<string, number>) => ({
      campaignId: `00000000-0000-4000-8000-00000000000${n}`,
      approvalId: null,
      name: { kind: "untrusted_text", text: name, source: "form" },
      channel,
      message: { body: { kind: "untrusted_text", text: "Hi {{ contact.firstName | there }}", source: "form" } },
      openTracking: { on: false, active: false },
      state,
      reason: null,
      createdBy: users[0].id,
      createdAt: new Date(now().getTime() - daysAgo * 86_400_000).toISOString(),
      approvedBy: state === "pending" ? null : users[0].id,
      approvedAt: state === "pending" ? null : new Date(now().getTime() - daysAgo * 86_400_000 + 3_600_000).toISOString(),
      stoppedBy: null,
      finishedAt: null,
      waitingUntil: null,
      counts: counts(k),
    });
    demoCampaigns.push(
      campaign(1, "Holiday gel sets", "email", "pending", 0, { queued: 412, total: 412 }),
      campaign(2, "December refill reminder", "email", "sending", 1, { sent: 388, skipped: 9, failed: 1, queued: 242, total: 640 }),
      campaign(3, "November newsletter", "email", "done", 23, { sent: 506, skipped: 11, failed: 2, total: 519 }),
      campaign(4, "Black Friday text", "sms", "stopped", 14, { sent: 117, skipped: 4, cancelled: 180, total: 301 }),
    );
  }

  return {
    handle,
    fetch: (input, init) => handle(new Request(input, init)),
    sent,
    workflows,
    events,
    approvals,
    queuePage,
    livePages,
    unpublished,
    draftPreviews,
    contacts: listedContacts,
    doNotContact,
    dncRemovals,
    consents: contactConsents,
    suppressions,
    contactDeletions,
    segments,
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
    requests,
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

// A made-up version 1.4.0 of the example: one more scope, a new migration and
// a changed message, so the update view has real differences to show.
export function exampleUpgrade(installed: Bundle): Bundle {
  const manifest = JSON.parse(installed["manifest.json"]);
  manifest.version = "1.4.0";
  manifest.scopes = [...manifest.scopes, "crm.timeline.read"];
  return {
    ...installed,
    "manifest.json": JSON.stringify(manifest, null, 2) + "\n",
    "worker.ts": installed["worker.ts"].replace("use cuticle oil daily.", "use cuticle oil twice a day."),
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

// A page sign-off payload in the kernel's shape (docs/kernel.md section 14),
// made up for tests: a holiday landing page with an off-site link, a mailto
// and a tel link, a same-site link to a page that is not published, a form
// with consent text and an image. `live` is the page at that path now.
export function examplePagePayload(o: { fragment?: string; css?: string; title?: string; live?: Record<string, unknown> | null; hidden?: { field: string; line: number; column: number; marker: string }[]; hiddenCount?: number } = {}): Record<string, unknown> {
  const fragment =
    o.fragment ??
    [
      "<h1>Holiday nails</h1>",
      "<p>20% off gel sets until Dec 24.</p>",
      '<p><a href="https://booking.example.net/salon" rel="noopener noreferrer">Book online</a></p>',
      '<p><a href="mailto:hello@example.com">Email us</a> or <a href="tel:+15550101">call</a>.</p>',
      '<p><a href="/gift-cards">Gift cards</a> <a href="/about">About us</a></p>',
      '<os-form ref="signup"></os-form>',
      '<img src="/_os/a/asset_banner" alt="Banner">',
    ].join("\n");
  const css = o.css ?? "h1 { color: #b3261e; }";
  const title = o.title ?? "Holiday nails";
  const hidden = o.hidden ?? [];
  return {
    kind: "page_publish",
    url: "https://example.com/holidays",
    path: "/holidays",
    title,
    description: "Holiday offers",
    document: `<!doctype html><html><head><title>${title}</title><style>${css}</style></head><body>\n${fragment}\n</body></html>`,
    fragment,
    css,
    links: [
      { kind: "off-site", url: "https://booking.example.net/salon", host: "booking.example.net" },
      { kind: "mailto", url: "mailto:hello@example.com" },
      { kind: "tel", url: "tel:+15550101" },
      { kind: "same-site", path: "/gift-cards" },
      { kind: "same-site", path: "/about" },
    ],
    offSiteHosts: ["booking.example.net"],
    sameSiteNotPublished: ["/gift-cards"],
    assets: [{ assetId: "asset_banner", contentType: "image/png", sha256: "a".repeat(64) }],
    forms: [
      {
        id: "signup",
        declaration: {
          id: "signup",
          title: "Holiday offer sign-up",
          submitLabel: "Send",
          fields: [{ name: "email", type: "email", label: "Email", required: true, contactField: "email" }],
          consent: { purpose: "marketing", text: "Send me holiday offers by email." },
          event: "holiday-campaign.signup_submitted",
        },
      },
    ],
    businessIdentity: { name: "Example Salon", address: "1 Example Street" },
    live: o.live === undefined ? null : o.live,
    hiddenCharacters: hidden,
    hiddenCharacterCount: o.hiddenCount ?? hidden.length,
  };
}
