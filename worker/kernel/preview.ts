// Plugin previews (issue #7, docs/mcp.md section 4).
//
// A preview installs a bundle into its own PluginSupervisor, addressed by a
// kernel-made name `preview:<uuid>` that is outside the plugin name grammar,
// so no /api route, event delivery, cron or approval performer can reach it.
// The supervisor knows it is a preview from its own `_os_preview` row, which
// is written before any code is loaded, and then:
//
// - mints these Preview*Stub classes instead of the real ones (stubs.ts). They
//   never import the CRM, events, workflows, notify, gateway or approval queue
//   modules. Every call is recorded as an "effect" and answered from a small
//   throwaway store in the preview supervisor's own SQLite (not the facet, so
//   plugin code cannot edit it): no real CRM, asset or user data is read or
//   written (APPROVALS.request is checked for shape only), nothing
//   is sent, no ticket is created, no event is delivered, no workflow runs;
// - is not written to the D1 plugin registry, so it is never "installed";
// - loads its code under its own Worker Loader id (`preview:<uuid>:<hash>`),
//   so a later real install of the same bundle never reuses the preview's
//   Worker and its env;
// - deletes itself (facet and storage) with an alarm after PREVIEW_TTL_MS.
import { pluginRuleProblems, readRule, ruleProblems, SEGMENT_NAME_MAX, type SegmentRule } from "../../src/shell/segment-rule.ts";
import { WorkerEntrypoint } from "cloudflare:workers";
import type { ApprovalRequest, ContactInput, ContactMessage, ContactQuery, DealInput, DealQuery, HistoryInput, JsonObject, TemplateMessage } from "../../contract/v0/types.ts";
import { readTemplateMessage, renderTemplate, TemplateError, templateRefusal, templateVersionProblem } from "../../src/shell/template.ts";
import { validateSchema, type JsonSchema } from "../../contract/v0/jsonschema.ts";
import { contactFieldProblem, type ContactFieldDecl } from "../../contract/v0/validate.ts";
import type { KernelEnv, Remote } from "./env.ts";
import { checkApprovalShape } from "./assets.ts";
import { normalizePhone } from "./crm.ts";
import { prepareRequest } from "./gateway.ts";
import { normalizeEmail } from "./identity.ts";
import { allow, takeDownRefusal, type StubProps } from "./stubs.ts";
import { checkPageInput } from "./page-check.ts";
import type { PluginSupervisor } from "./supervisor.ts";

export const PREVIEW_TTL_MS = 60 * 60 * 1000;
export const PREVIEW_PREFIX = "preview:";
export const previewName = (id: string) => `${PREVIEW_PREFIX}${id}`;
const PREVIEW_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const isPreviewId = (id: unknown): id is string => typeof id === "string" && PREVIEW_ID.test(id);

export const previewSupervisor = (env: KernelEnv, id: string) => env.PLUGINS.getByName(previewName(id)) as unknown as Remote<PluginSupervisor>;

// Binding name to the preview class that serves it in a preview.
export const PREVIEW_STUB_CLASSES: Record<string, string> = {
  CRM: "PreviewCrmStub",
  EVENTS: "PreviewEventsStub",
  WORKFLOWS: "PreviewWorkflowsStub",
  APPROVALS: "PreviewApprovalsStub",
  NOTIFY: "PreviewNotifyStub",
  HTTP: "PreviewHttpStub",
  PAGES: "PreviewPagesStub",
  STORE: "PreviewStoreStub",
};

// Recorded with every APPROVALS.request in a preview.
export const PREVIEW_SKIPPED_LOOKUPS = "In a preview, asset ids and the approver are checked for shape only; they are looked up when the installed plugin makes the request.";

export type PreviewEffect = { seq: number; binding: string; method: string; args: unknown; result: unknown; at: string };

// ---------------------------------------------------------------------------
// The throwaway store, kept in the preview supervisor's own SQLite.
// ---------------------------------------------------------------------------

export function previewTables(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS _os_pv_contacts (id TEXT PRIMARY KEY, name TEXT, email TEXT UNIQUE, phone TEXT UNIQUE, notes TEXT, tags TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS _os_pv_timeline (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, contact_id TEXT NOT NULL, source TEXT NOT NULL, kind TEXT NOT NULL, summary TEXT NOT NULL, data TEXT, at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS _os_pv_deals (id TEXT PRIMARY KEY, contact_id TEXT NOT NULL, title TEXT NOT NULL, stage TEXT NOT NULL, amount INTEGER, currency TEXT, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS _os_pv_fields (contact_id TEXT NOT NULL, field TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (contact_id, field));
    CREATE TABLE IF NOT EXISTS _os_pv_effects (seq INTEGER PRIMARY KEY AUTOINCREMENT, binding TEXT NOT NULL, method TEXT NOT NULL, args TEXT NOT NULL, result TEXT NOT NULL, at TEXT NOT NULL);
  `);
}

const wrap = (text: string | null) => (text === null ? null : { kind: "untrusted_text" as const, text, source: "plugin" as const });

type ContactRow = { id: string; name: string | null; email: string | null; phone: string | null; notes: string | null; tags: string; created_at: string; updated_at: string };
const contact = (r: ContactRow) => ({ id: r.id, name: wrap(r.name), email: r.email, phone: r.phone, notes: wrap(r.notes), tags: JSON.parse(r.tags) as string[], createdAt: r.created_at, updatedAt: r.updated_at });
type HistoryRow = { id: string; contact_id: string; source: string; kind: string; summary: string; data: string | null; at: string };
const history = (r: HistoryRow) => ({
  id: r.id,
  contactId: r.contact_id,
  source: r.source,
  kind: r.kind,
  summary: { kind: "untrusted_text" as const, text: r.summary, source: "plugin" as const },
  data: r.data === null ? null : { kind: "untrusted_data" as const, value: JSON.parse(r.data), source: "plugin" as const },
  at: r.at,
});
type DealRow = { id: string; contact_id: string; title: string; stage: string; amount: number | null; currency: string | null; updated_at: string };
const deal = (r: DealRow) => ({ id: r.id, contactId: r.contact_id, title: wrap(r.title)!, stage: r.stage, amount: r.amount, currency: r.currency, updatedAt: r.updated_at });

const obj = (v: unknown, what: string): Record<string, unknown> => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error(`${what} must be an object`);
  return v as Record<string, unknown>;
};
const limitOf = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 100 ? v : 50);
const previewTicket = () => ({ status: "pending_approval" as const, approvalId: `preview-${crypto.randomUUID()}` });
// A preview reads no real settings, so business.name and business.address
// render as these stand-ins (issue #159).
export const PREVIEW_BUSINESS = { name: "Example Business (preview)", address: "1 Example Street (preview)" };

// One stub call in a preview. `plugin` is the previewed plugin's name. The
// rules are a simplified copy of the real CRM's (crm.ts): enough to exercise
// a plugin, not a second business graph.
// `fields`: the previewed manifest's contactFields (contract 0.4).
export function previewOp(sql: SqlStorage, plugin: string, binding: string, method: string, args: unknown[], fields: readonly ContactFieldDecl[] = [], scopes: readonly string[] = []): unknown {
  const now = new Date().toISOString();
  const result = run();
  sql.exec("INSERT INTO _os_pv_effects (binding, method, args, result, at) VALUES (?, ?, ?, ?, ?)", binding, method, JSON.stringify(args ?? []), JSON.stringify(result ?? null), now);
  return result;

  function run(): unknown {
    const key = `${binding}.${method}`;
    switch (key) {
      case "CRM.getContact": {
        const r = sql.exec<ContactRow>("SELECT * FROM _os_pv_contacts WHERE id = ?", String(args[0])).toArray()[0];
        return r ? contact(r) : null;
      }
      case "CRM.findContacts": {
        const q = obj(args[0] ?? {}, "query") as ContactQuery;
        const rows = sql.exec<ContactRow>("SELECT * FROM _os_pv_contacts ORDER BY updated_at DESC").toArray();
        const email = q.email !== undefined ? normalizeEmail(q.email) : undefined;
        const phone = q.phone !== undefined ? normalizePhone(q.phone) : undefined;
        const text = typeof q.text === "string" ? q.text.toLowerCase() : undefined;
        return rows
          .filter((r) => (email === undefined || r.email === email) && (phone === undefined || r.phone === phone) && (text === undefined || `${r.name ?? ""} ${r.email ?? ""}`.toLowerCase().includes(text)))
          .slice(0, limitOf(q.limit))
          .map(contact);
      }
      case "CRM.upsertContact": {
        const input = obj(args[0], "input") as ContactInput;
        const email = input.email !== undefined && input.email !== "" ? normalizeEmail(input.email) : null;
        if (input.email !== undefined && input.email !== "" && !email) throw new Error("email is not a valid address");
        const phone = input.phone !== undefined ? normalizePhone(input.phone) : null;
        if (input.phone !== undefined && !phone) throw new Error("phone must be 7 to 15 digits");
        if (!email && !phone) throw new Error("a contact needs an email or a phone");
        const found =
          (email ? sql.exec<ContactRow>("SELECT * FROM _os_pv_contacts WHERE email = ?", email).toArray()[0] : undefined) ??
          (phone ? sql.exec<ContactRow>("SELECT * FROM _os_pv_contacts WHERE phone = ?", phone).toArray()[0] : undefined);
        const tags = [...new Set([...(found ? (JSON.parse(found.tags) as string[]) : []), ...(input.tags ?? [])])];
        if (found) {
          sql.exec(
            "UPDATE _os_pv_contacts SET name = ?, email = ?, phone = ?, notes = ?, tags = ?, updated_at = ? WHERE id = ?",
            input.name ?? found.name,
            email ?? found.email,
            phone ?? found.phone,
            input.notes ?? found.notes,
            JSON.stringify(tags),
            now,
            found.id,
          );
          return { contact: contact(sql.exec<ContactRow>("SELECT * FROM _os_pv_contacts WHERE id = ?", found.id).one()), created: false };
        }
        const id = crypto.randomUUID();
        sql.exec("INSERT INTO _os_pv_contacts VALUES (?, ?, ?, ?, ?, ?, ?, ?)", id, input.name ?? null, email, phone, input.notes ?? null, JSON.stringify(tags), now, now);
        return { contact: contact(sql.exec<ContactRow>("SELECT * FROM _os_pv_contacts WHERE id = ?", id).one()), created: true };
      }
      case "CRM.appendHistory": {
        const contactId = String(args[0]);
        const entry = obj(args[1], "entry") as unknown as HistoryInput;
        if (sql.exec("SELECT 1 FROM _os_pv_contacts WHERE id = ?", contactId).toArray().length === 0) throw new Error(`contact ${contactId} does not exist`);
        if (typeof entry.kind !== "string" || typeof entry.summary !== "string" || entry.summary === "") throw new Error("an entry needs kind and summary");
        const id = crypto.randomUUID();
        sql.exec("INSERT INTO _os_pv_timeline (id, contact_id, source, kind, summary, data, at) VALUES (?, ?, ?, ?, ?, ?, ?)", id, contactId, plugin, entry.kind, entry.summary, entry.data === undefined ? null : JSON.stringify(entry.data), entry.at ?? now);
        return history(sql.exec<HistoryRow>("SELECT * FROM _os_pv_timeline WHERE id = ?", id).one());
      }
      case "CRM.getHistory": {
        const o = (args[1] ?? {}) as { limit?: number };
        return sql.exec<HistoryRow>("SELECT * FROM _os_pv_timeline WHERE contact_id = ? ORDER BY at DESC, seq DESC LIMIT ?", String(args[0]), limitOf(o.limit)).toArray().map(history);
      }
      case "CRM.getDeal": {
        const r = sql.exec<DealRow>("SELECT * FROM _os_pv_deals WHERE id = ?", String(args[0])).toArray()[0];
        return r ? deal(r) : null;
      }
      case "CRM.findDeals": {
        const q = obj(args[0] ?? {}, "query") as DealQuery;
        return sql
          .exec<DealRow>("SELECT * FROM _os_pv_deals ORDER BY updated_at DESC")
          .toArray()
          .filter((r) => (q.contactId === undefined || r.contact_id === q.contactId) && (q.stage === undefined || r.stage === q.stage))
          .slice(0, limitOf(q.limit))
          .map(deal);
      }
      case "CRM.upsertDeal": {
        const input = obj(args[0], "input") as unknown as DealInput;
        if (sql.exec("SELECT 1 FROM _os_pv_contacts WHERE id = ?", String(input.contactId)).toArray().length === 0) throw new Error(`contact ${input.contactId} does not exist`);
        const id = input.id ?? crypto.randomUUID();
        sql.exec("INSERT OR REPLACE INTO _os_pv_deals VALUES (?, ?, ?, ?, ?, ?, ?)", id, input.contactId, String(input.title), String(input.stage), input.amount ?? null, input.currency ?? null, now);
        return deal(sql.exec<DealRow>("SELECT * FROM _os_pv_deals WHERE id = ?", id).one());
      }
      // Contract 0.3: recorded with a made-up id; the expiry is not computed
      // because a preview reads no real settings.
      case "CRM.recordImpliedConsent":
        return { consentId: `preview-${crypto.randomUUID()}`, expiresAt: now };
      // Contract 0.4 (issue #168): the same field checks as the real CRM
      // (contactFieldProblem), against the previewed manifest.
      case "CRM.getContactFields": {
        const id = String(args[0]);
        if (sql.exec("SELECT 1 FROM _os_pv_contacts WHERE id = ?", id).toArray().length === 0) return null;
        return previewFields(id);
      }
      case "CRM.setContactFields": {
        const id = String(args[0]);
        const values = obj(args[1], "values");
        if (Object.keys(values).length === 0) throw new Error("values names no field");
        for (const [name, v] of Object.entries(values)) {
          const decl = fields.find((f) => f.name === name);
          if (!decl) throw new Error(`${name} is not one of the contact fields this plugin declares (${fields.map((f) => f.name).join(", ") || "none"})`);
          const problem = v === null ? null : contactFieldProblem(decl, v);
          if (problem) throw new Error(problem);
        }
        if (sql.exec("SELECT 1 FROM _os_pv_contacts WHERE id = ?", id).toArray().length === 0) throw new Error(`contact ${id} does not exist`);
        for (const [name, v] of Object.entries(values)) {
          if (v === null) sql.exec("DELETE FROM _os_pv_fields WHERE contact_id = ? AND field = ?", id, name);
          else sql.exec("INSERT OR REPLACE INTO _os_pv_fields (contact_id, field, value) VALUES (?, ?, ?)", id, name, JSON.stringify(v));
        }
        return previewFields(id);
      }
      // Contract 0.4 (issue #158): a preview never evaluates a rule against
      // real contacts, and keeps no segment. A rule gets the same checks as
      // a real save (its shape, the plugin's own fields as previewed, what
      // its scopes let it read); a count is 0 over the preview's stand-ins.
      case "CRM.listSegments":
        return [];
      case "CRM.countSegment": {
        if (typeof args[0] === "string") throw new Error(`no segment ${args[0]} that this plugin may read (a preview keeps no segments)`);
        const o = args[1];
        if (o !== undefined && o !== null && (typeof o !== "object" || Object.keys(o).length > 0)) throw new Error("countSegment takes no options: a plugin cannot ask who may get marketing");
        previewRule(args[0]);
        return { count: 0, evaluatedAt: now, preview: true };
      }
      case "CRM.saveSegment": {
        const input = obj(args[0], "input");
        if (typeof input.name !== "string" || input.name.trim() === "" || input.name.trim().length > SEGMENT_NAME_MAX) throw new Error(`The segment was refused: name must be 1 to ${SEGMENT_NAME_MAX} characters`);
        if (input.id !== undefined) throw new Error(`no segment ${String(input.id)} that this plugin saved (a preview keeps no segments)`);
        const rule = previewRule(input.rule);
        return { id: `preview-${crypto.randomUUID()}`, name: { kind: "untrusted_text", text: input.name.trim(), source: "plugin" }, rule, plugin, createdAt: now, updatedAt: now };
      }
      case "CRM.deleteSegment":
        return false;
      case "EVENTS.emit":
        return { eventId: `preview-${crypto.randomUUID()}` };
      case "WORKFLOWS.start":
        return { instanceId: `preview-${crypto.randomUUID()}` };
      case "WORKFLOWS.get":
        return null;
      case "WORKFLOWS.cancel":
        return null;
      case "NOTIFY.contact": {
        const m = obj(args[0], "message");
        let tpl;
        try {
          tpl = readTemplateMessage(m);
        } catch (err) {
          throw err instanceof TemplateError ? new Error(templateRefusal(err)) : err;
        }
        if (!tpl) return previewTicket();
        const r = sql.exec<ContactRow>("SELECT * FROM _os_pv_contacts WHERE id = ?", String(m.contactId)).toArray()[0];
        if (!r) throw new Error(`contact ${String(m.contactId)} does not exist`);
        try {
          // Contract 0.4 (issue #168): the plugin's own fields in the preview store.
          const own = fields.length ? previewFields(r.id) : null;
          const tf = own ? Object.fromEntries(fields.map((f) => [f.name, f.name in own ? (typeof own[f.name] === "boolean" ? (own[f.name] ? "yes" : "no") : String(own[f.name])) : null])) : undefined;
          const out = renderTemplate(tpl.template, { contact: { name: r.name }, business: PREVIEW_BUSINESS, values: tpl.values, ...(tf ? { fields: tf } : {}) });
          // The effect shows the message as it would be queued.
          args[0] = { ...m, rendered: { ...(out.subject !== undefined ? { subject: out.subject } : {}), body: out.body, vars: out.vars }, businessIsStandIn: true };
        } catch (err) {
          throw err instanceof TemplateError ? new Error(templateRefusal(err)) : err;
        }
        return previewTicket();
      }
      case "APPROVALS.request":
      case "HTTP.send":
        return previewTicket();
      case "APPROVALS.get":
        return null;
      case "APPROVALS.list":
        return [];
      case "NOTIFY.team":
        return null;
      // PAGES (issue #76): the stub ran the pure checks and passes their
      // outcome in; nothing here reads or writes a page.
      case "PAGES.check":
        return obj(args[0], "call").result;
      case "PAGES.requestPublish": {
        const refused = obj(args[0], "call").refused;
        return refused ?? previewTicket();
      }
      case "PAGES.list":
        return [];
      case "PAGES.unpublish":
        return obj(args[0], "call").refused ?? null;
      // STORE (contract 0.5): a preview reads nothing real and keeps nothing.
      case "STORE.list":
        return { things: [], next: null };
      case "STORE.get":
        return null;
      case "STORE.save": {
        const input = (args[1] ?? {}) as { id?: unknown; name?: unknown; data?: unknown };
        return { id: typeof input.id === "string" ? input.id : `preview-${crypto.randomUUID()}`, kind: String(args[0]), owner: plugin, name: typeof input.name === "string" ? input.name : "", data: input.data ?? {}, revision: 1, updatedAt: new Date().toISOString() };
      }
      case "STORE.delete":
        return null;
      default:
        throw new Error(`${key} is not available in a preview`);
    }
  }

  function previewRule(input: unknown): SegmentRule {
    const read = readRule(input);
    if (!read.rule) throw new Error(`The segment was refused: ${read.problems.join(" ")}`);
    const own = new Map(fields.map((f) => [`${plugin}.${f.name}`, f]));
    const problems = [...pluginRuleProblems({ name: plugin, scopes: [...scopes] }, read.rule), ...ruleProblems(read.rule, (k) => own.get(k) ?? null)];
    if (problems.length) throw new Error(`The segment was refused: ${problems.join(" ")}`);
    return read.rule;
  }

  function previewFields(id: string): Record<string, unknown> {
    return Object.fromEntries(sql.exec<{ field: string; value: string }>("SELECT field, value FROM _os_pv_fields WHERE contact_id = ? ORDER BY field", id).toArray().map((r) => [r.field, JSON.parse(r.value)]));
  }
}

export function previewEffects(sql: SqlStorage, afterSeq = 0): PreviewEffect[] {
  return sql
    .exec<{ seq: number; binding: string; method: string; args: string; result: string; at: string }>("SELECT * FROM _os_pv_effects WHERE seq > ? ORDER BY seq LIMIT 200", afterSeq)
    .toArray()
    .map((r) => ({ seq: r.seq, binding: r.binding, method: r.method, args: JSON.parse(r.args), result: JSON.parse(r.result), at: r.at }));
}

// ---------------------------------------------------------------------------
// The preview stubs. Same method names and the same scope check (`allow`) as
// the real stubs; every call goes to the preview supervisor's store.
// ---------------------------------------------------------------------------

export type PreviewStubProps = StubProps & { preview: string };

abstract class PreviewStub extends WorkerEntrypoint<KernelEnv, PreviewStubProps> {
  protected op(binding: string, method: string, args: unknown[]): Promise<unknown> {
    allow(this.ctx.props, binding, method);
    // The preview supervisor also refuses a stub whose call has ended.
    return (this.env.PLUGINS.getByName(this.ctx.props.preview) as unknown as Remote<PluginSupervisor>).previewCall(binding, method, args, this.ctx.props.call);
  }
}

export class PreviewCrmStub extends PreviewStub {
  getContact(id: string) {
    return this.op("CRM", "getContact", [id]);
  }
  findContacts(query: ContactQuery) {
    return this.op("CRM", "findContacts", [query ?? {}]);
  }
  upsertContact(input: ContactInput) {
    return this.op("CRM", "upsertContact", [input]);
  }
  getHistory(contactId: string, options?: { limit?: number; before?: string }) {
    return this.op("CRM", "getHistory", [contactId, options ?? {}]);
  }
  appendHistory(contactId: string, entry: HistoryInput) {
    return this.op("CRM", "appendHistory", [contactId, entry]);
  }
  getDeal(id: string) {
    return this.op("CRM", "getDeal", [id]);
  }
  findDeals(query: DealQuery) {
    return this.op("CRM", "findDeals", [query ?? {}]);
  }
  upsertDeal(input: DealInput) {
    return this.op("CRM", "upsertDeal", [input]);
  }
  recordImpliedConsent(input: unknown) {
    return this.op("CRM", "recordImpliedConsent", [input]);
  }
  getContactFields(contactId: string) {
    return this.op("CRM", "getContactFields", [contactId]);
  }
  setContactFields(contactId: string, values: unknown) {
    return this.op("CRM", "setContactFields", [contactId, values]);
  }
  listSegments() {
    return this.op("CRM", "listSegments", []);
  }
  countSegment(segment: unknown, options?: unknown) {
    return this.op("CRM", "countSegment", options === undefined ? [segment] : [segment, options]);
  }
  saveSegment(input: unknown) {
    return this.op("CRM", "saveSegment", [input]);
  }
  deleteSegment(id: string) {
    return this.op("CRM", "deleteSegment", [id]);
  }
}

export class PreviewEventsStub extends PreviewStub {
  // The same checks as EventsStub.emit; the event is recorded, not stored or
  // delivered.
  emit(type: string, payload: JsonObject) {
    allow(this.ctx.props, "EVENTS", "emit");
    if (!this.ctx.props.emits.includes(type)) throw new Error(`event type ${type} is not listed in events.emits of plugin ${this.ctx.props.plugin}`);
    const schema = this.ctx.props.emitSchemas[type];
    if (schema !== undefined) {
      const errors = validateSchema(schema as JsonSchema, payload);
      if (errors.length > 0) throw new Error(`payload does not match the payloadSchema of ${type}: ${errors.map((e) => `${e.path || "/"} ${e.message}`).join("; ")}`);
    }
    return this.op("EVENTS", "emit", [type, payload]);
  }
}

export class PreviewWorkflowsStub extends PreviewStub {
  // Recorded, never started.
  start(name: string, input: JsonObject, options?: { key?: string }) {
    allow(this.ctx.props, "WORKFLOWS", "start");
    if (!this.ctx.props.workflows.some((w) => w.name === name)) throw new Error(`workflow ${name} is not declared in the manifest of plugin ${this.ctx.props.plugin}`);
    return this.op("WORKFLOWS", "start", [name, input, options ?? null]);
  }
  get(instanceId: string) {
    return this.op("WORKFLOWS", "get", [instanceId]);
  }
  cancel(instanceId: string) {
    return this.op("WORKFLOWS", "cancel", [instanceId]);
  }
}

export class PreviewApprovalsStub extends PreviewStub {
  // The request's shape is checked as a real one would be, then recorded. No
  // ticket is created. Asset ids and the approver are not looked up: a
  // preview reads nothing from the real assets or users tables (issue #27),
  // so the recorded effect says the lookups were skipped.
  request(request: ApprovalRequest) {
    allow(this.ctx.props, "APPROVALS", "request");
    const r = checkApprovalShape(request);
    return this.op("APPROVALS", "request", [{ title: r.title, items: r.items, approver: r.approver, notChecked: PREVIEW_SKIPPED_LOOKUPS }]);
  }
  get(approvalId: string) {
    return this.op("APPROVALS", "get", [approvalId]);
  }
  list(filter?: unknown) {
    return this.op("APPROVALS", "list", [filter ?? null]);
  }
}

export class PreviewNotifyStub extends PreviewStub {
  team(message: unknown) {
    return this.op("NOTIFY", "team", [message]);
  }
  // Recorded with the exact message; nothing is queued or sent. A template
  // message (contract 0.4, issue #159) is rendered by the kernel's renderer
  // against the preview contact, and the effect records what it rendered.
  contact(message: ContactMessage | TemplateMessage) {
    allow(this.ctx.props, "NOTIFY", "contact");
    const older = templateVersionProblem(this.ctx.props.contractVersion, message);
    if (older) return Promise.reject(new Error(older));
    return this.op("NOTIFY", "contact", [message]);
  }
}

export class PreviewHttpStub extends PreviewStub {
  // No network in a preview, not even reads.
  get(_request: unknown): Promise<never> {
    allow(this.ctx.props, "HTTP", "get");
    return Promise.reject(new Error("HTTP.get is not available in a preview: nothing leaves the preview"));
  }
  // Checked like a real send (host allowlist, credential names), recorded,
  // never sent.
  send(request: { url: string; method: "POST" | "PUT" | "PATCH" | "DELETE"; headers?: Record<string, string>; body?: string; credential?: string; purpose: string }) {
    allow(this.ctx.props, "HTTP", "send");
    const { host: _host, ...prepared } = prepareRequest(this.ctx.props.plugin, this.ctx.props.http, request);
    return this.op("HTTP", "send", [{ ...prepared, purpose: request?.purpose }]);
  }
}

// Contract 0.2: PAGES in a preview (issue #76). The pure checks run as for a
// real call (input shape, path, public origin, the sanitizer); nothing is
// read from the real store, manifest, assets or settings, so declared forms,
// images, the business identity, thanksPath and who holds the path are not
// checked, and the recorded effect says so. No preview row and no ticket is
// created; nothing is published or taken down.
export const PREVIEW_PAGES_NOT_CHECKED = "In a preview, only the page itself is checked. Declared forms, images, the business identity, thanksPath and who holds the path are checked when the installed plugin makes the call.";

export const PREVIEW_UNPUBLISH_NOT_CHECKED = "In a preview, only the role of the person who ran the action is checked (Owner or Marketer). Whether a page is live at the path is checked when the installed plugin makes the call.";

export class PreviewPagesStub extends PreviewStub {
  async check(input: unknown) {
    allow(this.ctx.props, "PAGES", "check");
    const r = await checkPageInput(this.env, input);
    const result = r.ok ? { ok: true, html: r.page.document, previewId: `preview-${crypto.randomUUID()}` } : { ok: false, problems: r.problems };
    return this.op("PAGES", "check", [{ input, notChecked: PREVIEW_PAGES_NOT_CHECKED, result }]);
  }
  list() {
    return this.op("PAGES", "list", []);
  }
  // The role rule is the real one (issue #119): the user who ran the action
  // is read from the real users table. Whether a page is live at the path is
  // not looked up.
  async unpublish(path: unknown) {
    allow(this.ctx.props, "PAGES", "unpublish");
    const refused = await takeDownRefusal(this.env, this.ctx.props.actor ?? null);
    return this.op("PAGES", "unpublish", [{ path, notChecked: PREVIEW_UNPUBLISH_NOT_CHECKED, ...(refused ? { refused } : {}) }]);
  }
  async requestPublish(input: unknown) {
    allow(this.ctx.props, "PAGES", "requestPublish");
    const r = await checkPageInput(this.env, input);
    return this.op("PAGES", "requestPublish", [{ input, notChecked: PREVIEW_PAGES_NOT_CHECKED, ...(r.ok ? {} : { refused: { ok: false, problems: r.problems } }) }]);
  }
}

// Contract 0.5: STORE in a preview reads nothing real and writes nothing; the
// call is recorded with what it was given.
export class PreviewStoreStub extends PreviewStub {
  list(kind: unknown, options?: unknown) {
    return this.op("STORE", "list", [kind, options ?? {}]);
  }
  get(kind: unknown, id: unknown) {
    return this.op("STORE", "get", [kind, id]);
  }
  save(kind: unknown, input: unknown) {
    return this.op("STORE", "save", [kind, input]);
  }
  delete(kind: unknown, id: unknown) {
    return this.op("STORE", "delete", [kind, id]);
  }
}
