// Plugin previews (issue #7, docs/mcp.md section 4).
//
// A preview installs a bundle into its own PluginSupervisor, addressed by a
// kernel-made name `preview:<uuid>` that is outside the plugin name grammar,
// so no /api route, event delivery, cron or approval performer can reach it.
// The supervisor knows it is a preview from its own `_os_preview` row, which
// is written before any code is loaded, and then:
//
// - mints these Preview*Stub classes instead of the real ones (stubs.ts). They
//   never import the CRM, events, workflows, gate, gateway or approval queue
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
import { WorkerEntrypoint } from "cloudflare:workers";
import type { ApprovalRequest, ContactInput, ContactQuery, HistoryInput, JsonObject } from "../../contract/v0/types.ts";
import { contactFieldProblem, effectiveScopes, fileFieldProblem, type ContactFieldDecl, type FileFieldDecl } from "../../contract/v0/validate.ts";
import { matchesSearch, parseSearch } from "./contact-search.ts";
import { listOptionsProblem } from "./store.ts";
import type { KernelEnv, Remote } from "./env.ts";
import { checkApprovalShape } from "./assets.ts";
import { normalizePhone } from "./crm.ts";
import { prepareRequest } from "./gateway.ts";
import { normalizeEmail } from "./identity.ts";
import { allow, checkEmitPayload, consentCallAllowed, type StubProps } from "./stubs.ts";
import { NO_ADDRESS, PLUGIN_NO_LIFT, pluginConsentInput } from "./consent-input.ts";
import { sleepFromProblem } from "./time.ts";
import { checkPlaceholders, placeholderCheckOf } from "../../contract/v0/placeholders.ts";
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
  GATE: "PreviewGateStub",
  HTTP: "PreviewHttpStub",
  STORE: "PreviewStoreStub",
  ACTIVITY: "PreviewActivityStub",
  MEDIA: "PreviewMediaStub",
};

// Recorded with every APPROVALS.request in a preview.
export const PREVIEW_SKIPPED_LOOKUPS = "In a preview, asset ids and the approver are checked for shape only; they are looked up when the installed plugin makes the request.";

export type PreviewEffect = { seq: number; binding: string; method: string; args: unknown; result: unknown; at: string };

// The id of a thing a preview's store made. A preview reads no real
// table, so a real id is never one.
export const PREVIEW_MADE_ID = /^preview-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// A contact or a file of the preview's own store (CRM.upsertContact or
// MEDIA.import there), never a real one (issue #295).
export function previewContactExists(sql: SqlStorage, id: string): boolean {
  previewTables(sql);
  return sql.exec("SELECT 1 FROM _os_pv_contacts WHERE id = ?", id).toArray().length > 0;
}
export function previewFileExists(sql: SqlStorage, id: string): boolean {
  previewTables(sql);
  return sql.exec("SELECT 1 FROM _os_pv_files WHERE id = ?", id).toArray().length > 0;
}

// ---------------------------------------------------------------------------
// The throwaway store, kept in the preview supervisor's own SQLite.
// ---------------------------------------------------------------------------

export function previewTables(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS _os_pv_contacts (id TEXT PRIMARY KEY, name TEXT, email TEXT UNIQUE, phone TEXT UNIQUE, notes TEXT, tags TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS _os_pv_timeline (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, contact_id TEXT NOT NULL, source TEXT NOT NULL, kind TEXT NOT NULL, summary TEXT NOT NULL, data TEXT, at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS _os_pv_fields (contact_id TEXT NOT NULL, field TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (contact_id, field));
    CREATE TABLE IF NOT EXISTS _os_pv_files (id TEXT PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS _os_pv_consents (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, contact_id TEXT NOT NULL, basis TEXT NOT NULL, address TEXT, text TEXT, source TEXT NOT NULL, at TEXT NOT NULL);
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

const obj = (v: unknown, what: string): Record<string, unknown> => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error(`${what} must be an object`);
  return v as Record<string, unknown>;
};
const bad = (m: string): never => {
  throw new Error(m);
};
const limitOf = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 100 ? v : 50);
const previewTicket = () => ({ status: "pending_approval" as const, approvalId: `preview-${crypto.randomUUID()}` });

// One stub call in a preview. `plugin` is the previewed plugin's name. The
// rules are a simplified copy of the real CRM's (crm.ts): enough to exercise
// a plugin, not a second business graph.
// `fields`: the previewed manifest's contactFields (contract 0.4);
// `fileFields`: its media.fields (issue #295).
export function previewOp(sql: SqlStorage, plugin: string, binding: string, method: string, args: unknown[], fields: readonly ContactFieldDecl[] = [], scopes: readonly string[] = [], fileFields: readonly FileFieldDecl[] = []): unknown {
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
      // As the real CRM: matched by `id` when given (one of this preview's
      // own contacts), else by email, then phone; null clears name, notes
      // or phone.
      case "CRM.upsertContact": {
        const input = obj(args[0], "input") as ContactInput & Record<string, unknown>;
        for (const k of Object.keys(input)) if (!["id", "email", "phone", "name", "notes", "tags", "removeTags"].includes(k)) throw new Error(`unknown field ${k}`);
        const id = input.id === undefined ? undefined : typeof input.id === "string" && input.id.trim() !== "" && input.id.length <= 100 ? input.id.trim() : bad("id must be a contact id");
        const email = input.email !== undefined && input.email !== "" ? normalizeEmail(input.email) : null;
        if (input.email !== undefined && input.email !== "" && !email) throw new Error("email is not a valid address");
        const phone = input.phone !== undefined && input.phone !== null ? normalizePhone(input.phone) : null;
        if (input.phone !== undefined && input.phone !== null && !phone) throw new Error("phone must be 7 to 15 digits");
        if (id === undefined && !email && !phone) throw new Error("a contact needs an email or a phone");
        const byEmail = email ? sql.exec<ContactRow>("SELECT * FROM _os_pv_contacts WHERE email = ?", email).toArray()[0] : undefined;
        const byPhone = phone ? sql.exec<ContactRow>("SELECT * FROM _os_pv_contacts WHERE phone = ?", phone).toArray()[0] : undefined;
        let found = byEmail ?? byPhone;
        if (id !== undefined) {
          found = sql.exec<ContactRow>("SELECT * FROM _os_pv_contacts WHERE id = ?", id).toArray()[0] ?? bad("no such contact");
          if (byEmail && byEmail.id !== id) bad("another contact has this email");
          if (byPhone && byPhone.id !== id) bad("another contact has this phone");
        } else if (byEmail && byPhone && byEmail.id !== byPhone.id) bad("the email and the phone belong to two different contacts");
        const tags = [...new Set([...(found ? (JSON.parse(found.tags) as string[]) : []), ...(input.tags ?? [])])].filter((t) => !(input.removeTags ?? []).includes(t));
        if (found) {
          const next = {
            name: input.name === null ? null : (input.name ?? found.name),
            email: email ?? found.email,
            phone: input.phone === null ? null : (phone ?? found.phone),
            notes: input.notes === null ? null : (input.notes ?? found.notes),
          };
          if (next.email === null && next.phone === null) bad("a contact needs an email or a phone");
          sql.exec("UPDATE _os_pv_contacts SET name = ?, email = ?, phone = ?, notes = ?, tags = ?, updated_at = ? WHERE id = ?", next.name, next.email, next.phone, next.notes, JSON.stringify(tags), now, found.id);
          return { contact: contact(sql.exec<ContactRow>("SELECT * FROM _os_pv_contacts WHERE id = ?", found.id).one()), created: false };
        }
        const made = crypto.randomUUID();
        sql.exec("INSERT INTO _os_pv_contacts VALUES (?, ?, ?, ?, ?, ?, ?, ?)", made, input.name ?? null, email, phone, input.notes ?? null, JSON.stringify(tags), now, now);
        return { contact: contact(sql.exec<ContactRow>("SELECT * FROM _os_pv_contacts WHERE id = ?", made).one()), created: true };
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
      // The real search's checks (contact-search.ts parseSearch), applied
      // to the preview's stand-in contacts, their fields and their timeline.
      // Another plugin's contact field is not looked up (a preview reads no
      // real registry or values), so a condition on one matches no one.
      case "CRM.searchContacts": {
        const own = new Map(fields.map((f) => [`${plugin}.${f.name}`, f]));
        const spec = parseSearch(args[0] ?? {}, (key) => own.get(key) ?? (key.startsWith(`${plugin}.`) ? undefined : null), { timeline: effectiveScopes(scopes).includes("crm.timeline.read") });
        const matched = sql
          .exec<ContactRow>("SELECT * FROM _os_pv_contacts ORDER BY id")
          .toArray()
          .filter((r) =>
            matchesSearch(
              spec,
              { email: r.email, phone: r.phone, tags: JSON.parse(r.tags) as string[], createdAt: r.created_at },
              (p) => (p === plugin ? previewFields(r.id) : {}),
              sql.exec<HistoryRow>("SELECT * FROM _os_pv_timeline WHERE contact_id = ?", r.id).toArray(),
            ),
          )
          .map((r) => r.id);
        return { ids: matched.slice(0, spec.limit), count: matched.length, more: matched.length > spec.limit };
      }
      // The same field checks as the real CRM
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
      // Issue #342: the real input checks (consent-input.ts), on this
      // preview's own contacts only; a real contact id is unknown here. A
      // stop recorded in the preview is never lifted by it, and consent
      // needs the contact's email address, as for the real CRM; the lists
      // a preview cannot read (suppression, do-not-contact) are not checked.
      case "CRM.recordConsent":
      case "CRM.withdrawConsent": {
        const agreed = method === "recordConsent" ? pluginConsentInput(args[0], true) : null;
        const i = agreed ?? pluginConsentInput(args[0], false);
        const c = sql.exec<ContactRow>("SELECT * FROM _os_pv_contacts WHERE id = ?", i.contactId).toArray()[0];
        if (!c) throw new Error(`contact ${i.contactId} does not exist in this preview: a preview records consent only for contacts it made`);
        const id = `preview-${crypto.randomUUID()}`;
        if (!agreed) {
          sql.exec("INSERT INTO _os_pv_consents (id, contact_id, basis, address, text, source, at) VALUES (?, ?, 'withdrawn', ?, NULL, ?, ?)", id, c.id, c.email, i.source, now);
          return { state: "withdrawn", consentId: id };
        }
        const last = sql.exec<{ basis: string }>("SELECT basis FROM _os_pv_consents WHERE contact_id = ? ORDER BY seq DESC LIMIT 1", c.id).toArray()[0];
        if (last?.basis === "withdrawn") return { state: "not-recorded", reason: PLUGIN_NO_LIFT };
        if (!c.email) return { state: "not-recorded", reason: NO_ADDRESS };
        sql.exec("INSERT INTO _os_pv_consents (id, contact_id, basis, address, text, source, at) VALUES (?, ?, 'express', ?, ?, ?, ?)", id, c.id, c.email, agreed.text, agreed.source, now);
        return { state: "recorded", consentId: id };
      }
      case "EVENTS.emit":
        return { eventId: `preview-${crypto.randomUUID()}` };
      case "WORKFLOWS.start":
        return { instanceId: `preview-${crypto.randomUUID()}` };
      case "WORKFLOWS.get":
        return null;
      case "WORKFLOWS.cancel":
        return null;
      case "GATE.ask":
      case "GATE.publish":
      case "APPROVALS.request":
      case "HTTP.send":
        return previewTicket();
      // A preview approves nothing: a send is recorded, and nothing goes.
      case "GATE.send":
        return { sendId: `preview-${crypto.randomUUID()}`, status: "skipped", reason: "A preview sends nothing." };
      case "GATE.status":
        return null;
      // Issue #412: a preview sends nothing, so it has no sends to read.
      case "GATE.sendStatus":
        return null;
      // A preview has no catalogue: nothing is installed in it.
      case "GATE.triggers":
        return [];
      // Issue #463: the same check, against that empty catalogue.
      case "GATE.checkPlaceholders": {
        const req = placeholderCheckOf(args[0]);
        if (typeof req === "string") throw new Error(`GATE.checkPlaceholders: ${req}`);
        return checkPlaceholders(req, null, false);
      }
      case "GATE.unpublish":
        return false;
      // Issue #350: nothing in a preview is approved, so no link is made.
      case "GATE.shareLink":
        throw new Error("GATE.shareLink: a preview gives no links; nothing in a preview is approved. Installed, the plugin gets a link once an Owner or a Marketer approves the item.");
      case "APPROVALS.get":
        return null;
      case "APPROVALS.list":
        return [];
      // STORE: a preview reads nothing real and keeps nothing. Its list
      // options (where, linkedTo) are checked like a real list's.
      case "STORE.list": {
        const problem = listOptionsProblem(args[1]);
        if (problem) throw new Error(`store.list-options: ${problem}`);
        return { things: [], next: null };
      }
      case "STORE.get":
        return null;
      case "STORE.save": {
        const input = (args[1] ?? {}) as { id?: unknown; name?: unknown; data?: unknown };
        return { id: typeof input.id === "string" ? input.id : `preview-${crypto.randomUUID()}`, kind: String(args[0]), owner: plugin, name: typeof input.name === "string" ? input.name : "", data: input.data ?? {}, revision: 1, updatedAt: new Date().toISOString() };
      }
      case "STORE.delete":
        return null;
      // ACTIVITY: the report is recorded; nothing is shown anywhere.
      case "ACTIVITY.start":
        return `preview-${crypto.randomUUID()}`;
      case "ACTIVITY.progress":
      case "ACTIVITY.finish":
        return null;
      // MEDIA: no real file is read, fetched or stored.
      case "MEDIA.list":
        return { files: [], next: null };
      case "MEDIA.get":
        return null;
      // Issue #295: no real file is read, so a file has no values ({}); a write
      // is checked against the previewed declarations (fileFieldProblem)
      // and stores nothing.
      case "MEDIA.getFileFields":
        return {};
      case "MEDIA.setFileFields": {
        const values = obj(args[1], "values");
        if (Object.keys(values).length === 0) throw new Error("values names no field");
        const out: Record<string, unknown> = {};
        for (const [name, v] of Object.entries(values)) {
          const decl = fileFields.find((f) => f.name === name);
          if (!decl) throw new Error(`${name} is not one of the file fields ${plugin} declares (${fileFields.map((f) => f.name).join(", ") || "none"})`);
          const problem = v === null ? null : fileFieldProblem(decl, v);
          if (problem) throw new Error(problem);
          if (v !== null) out[name] = v;
        }
        return out;
      }
      case "MEDIA.import": {
        const r = (args[0] ?? {}) as { url: string; name?: string };
        const name = (r.name ?? new URL(r.url).pathname.split("/").pop() ?? "file").replace(/[^A-Za-z0-9._-]+/g, "-") || "file";
        // Recorded (name only) so an action of this preview can take it as
        // a fileId or an image input; no bytes are fetched or kept.
        const id = crypto.randomUUID();
        sql.exec("INSERT INTO _os_pv_files (id, name) VALUES (?, ?)", id, name);
        return { id, name, contentType: "image/png", size: 0, source: "import", plugin, sourceUrl: r.url, addedBy: null, addedAt: now, previewUrl: "", version: 1, publicPath: `/_os/m/${id}/v1/${name}`, public: false, preview: "A preview fetches and stores nothing." };
      }
      default:
        throw new Error(`${key} is not available in a preview`);
    }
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
  searchContacts(search: unknown) {
    return this.op("CRM", "searchContacts", [search]);
  }
  getContactFields(contactId: string) {
    return this.op("CRM", "getContactFields", [contactId]);
  }
  setContactFields(contactId: string, values: unknown) {
    return this.op("CRM", "setContactFields", [contactId, values]);
  }
  // Issue #342: the same callers as the real stub (stubs.ts), on the
  // preview's own contacts only.
  recordConsent(input: unknown) {
    allow(this.ctx.props, "CRM", "recordConsent");
    consentCallAllowed(this.ctx.props, "recordConsent");
    return this.op("CRM", "recordConsent", [input]);
  }
  withdrawConsent(input: unknown) {
    allow(this.ctx.props, "CRM", "withdrawConsent");
    consentCallAllowed(this.ctx.props, "withdrawConsent");
    return this.op("CRM", "withdrawConsent", [input]);
  }
}

export class PreviewEventsStub extends PreviewStub {
  // The same checks as EventsStub.emit; the event is recorded, not stored or
  // delivered.
  emit(type: string, payload: JsonObject) {
    allow(this.ctx.props, "EVENTS", "emit");
    if (!this.ctx.props.emits.includes(type)) throw new Error(`event type ${type} is not listed in events.emits of plugin ${this.ctx.props.plugin}`);
    checkEmitPayload(this.ctx.props, type, payload);
    return this.op("EVENTS", "emit", [type, payload]);
  }
}

export class PreviewWorkflowsStub extends PreviewStub {
  // Checked like a real start (time.ts sleepFromProblem), recorded, never
  // started.
  start(name: string, input: JsonObject, options?: { key?: string }) {
    allow(this.ctx.props, "WORKFLOWS", "start");
    const wf = this.ctx.props.workflows.find((w) => w.name === name);
    if (!wf) throw new Error(`workflow ${name} is not declared in the manifest of plugin ${this.ctx.props.plugin}`);
    if (typeof input !== "object" || input === null || Array.isArray(input)) throw new Error("input must be an object");
    const waits = sleepFromProblem(wf.steps, input);
    if (waits) throw new Error(waits);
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

// Recorded with the exact request; nothing is queued, sent or published.
export class PreviewGateStub extends PreviewStub {
  ask(request: unknown) {
    return this.op("GATE", "ask", [request]);
  }
  send(request: unknown) {
    return this.op("GATE", "send", [request]);
  }
  status(item: unknown) {
    return this.op("GATE", "status", [item]);
  }
  triggers() {
    return this.op("GATE", "triggers", []);
  }
  checkPlaceholders(request: unknown) {
    return this.op("GATE", "checkPlaceholders", [request]);
  }
  sendStatus(sendId: unknown) {
    return this.op("GATE", "sendStatus", [sendId]);
  }
  publish(request: unknown) {
    return this.op("GATE", "publish", [request]);
  }
  unpublish(path: unknown) {
    return this.op("GATE", "unpublish", [path]);
  }
  shareLink(item: unknown, fileId: unknown) {
    return this.op("GATE", "shareLink", [item, fileId]);
  }
}

export class PreviewHttpStub extends PreviewStub {
  // No network in a preview, not even reads.
  get(_request: unknown): Promise<never> {
    allow(this.ctx.props, "HTTP", "get");
    return Promise.reject(new Error("HTTP.get is not available in a preview: nothing leaves the preview"));
  }
  website(): Promise<null> {
    allow(this.ctx.props, "HTTP", "website");
    return Promise.resolve(null);
  }
  // Checked like a real send (host allowlist, credential names), recorded,
  // never sent.
  send(request: { url: string; method: "POST" | "PUT" | "PATCH" | "DELETE"; headers?: Record<string, string>; body?: string; credential?: string; purpose: string }) {
    allow(this.ctx.props, "HTTP", "send");
    const { host: _host, ...prepared } = prepareRequest(this.ctx.props.plugin, this.ctx.props.http, request);
    return this.op("HTTP", "send", [{ ...prepared, purpose: request?.purpose }]);
  }
  // Issue #351: a preview never runs a backup handler, and nothing leaves it.
  transfer(_request: unknown): Promise<never> {
    allow(this.ctx.props, "HTTP", "transfer");
    return Promise.reject(new Error("HTTP.transfer is not available in a preview: nothing leaves the preview"));
  }
}

// STORE in a preview reads nothing real and writes nothing; the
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

// ACTIVITY in a preview records the report; start answers a preview handle.
export class PreviewActivityStub extends PreviewStub {
  start(work: unknown) {
    return this.op("ACTIVITY", "start", [work ?? null]);
  }
  progress(handle: unknown, progress: unknown) {
    return this.op("ACTIVITY", "progress", [handle, progress ?? null]);
  }
  finish(handle: unknown, result: unknown) {
    return this.op("ACTIVITY", "finish", [handle, result ?? null]);
  }
}

// MEDIA in a preview reads no real file, and an import fetches nothing and
// stores nothing: the URL is checked like a real import (https, an allowed
// host) and the call is recorded.
export class PreviewMediaStub extends PreviewStub {
  list(options?: unknown) {
    return this.op("MEDIA", "list", [options ?? null]);
  }
  get(id: unknown) {
    return this.op("MEDIA", "get", [id]);
  }
  getFileFields(fileId: unknown) {
    return this.op("MEDIA", "getFileFields", [fileId]);
  }
  setFileFields(fileId: unknown, values: unknown) {
    return this.op("MEDIA", "setFileFields", [fileId, values]);
  }
  import(request: { url: string; name?: string }) {
    allow(this.ctx.props, "MEDIA", "import");
    const { url } = prepareRequest(this.ctx.props.plugin, this.ctx.props.http, { url: request?.url, method: "GET" });
    return this.op("MEDIA", "import", [{ url, ...(request?.name !== undefined ? { name: request.name } : {}) }]);
  }
}
