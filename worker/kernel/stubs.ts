// The core stubs a plugin finds in ctx.env. Each class is a WorkerEntrypoint
// in the kernel; the supervisor mints one per granted binding with
// `this.ctx.exports.<Class>({ props })` (spike point 2 and 5). The plugin only
// holds the stub and never sees the props.
//
// One class serves every scope that shares a binding (CRM serves six scopes),
// so every public method starts with `admit()`. It checks the method
// against the methods of the scopes actually granted (props.methods, from
// contract `bindingsFor`): a method that is not in the plugin's scopes is
// rejected even though the class implements it. It also checks that the call
// the stub was minted for is still running (issue #23): stubs are minted per
// call, and one a plugin kept after its call ended is refused.
//
// Methods of scopes with requiresApproval (NOTIFY.contact, HTTP.send,
// PAGES.requestPublish) never
// perform anything: they store the exact request in the approval queue and
// return a ticket. approvals.ts performs it after sign-off.
//
// Every stub is backed by the real kernel modules: crm.ts, events.ts,
// workflows.ts, assets.ts, notify.ts, pages.ts. FakeCore (test-only) only logs calls.
import { WorkerEntrypoint } from "cloudflare:workers";
import type { ApprovalRequest, ApprovalState, ApprovalStatus, ApprovalTicket, AutomatedSend, ContactFieldValue, ContactInput, ContactMessage, ContactQuery, DealInput, DealQuery, HistoryInput, ImpliedConsentInput, TemplateMessage, JsonObject, PageCheck, PublishedPage, PublishInput, PublishRefused, TeamMessage, WorkflowStatus } from "../../contract/v0/types.ts";
import { approvalQueue, isKernelScope, PENDING_LIMIT_ERROR, toStatus } from "./approvals.ts";
import { errorMessage, plugins, testMode, type KernelEnv } from "./env.ts";
import { CALL_LIMIT_MS, callLimitMs } from "./call-limit.ts";
import { database } from "./schema.ts";
import { checkApprovalRequest } from "./assets.ts";
import * as crm from "./crm.ts";
import { recordImplied } from "./consent.ts";
import { getOwnFields, setOwnFields } from "./contact-fields.ts";
import * as segments from "./segments.ts";
import * as things from "./things.ts";
import { getThing, listThings } from "./store.ts";
import type { SegmentRule } from "../../contract/v0/types.ts";
import { validateSchema, type JsonSchema } from "../../contract/v0/jsonschema.ts";
import type { Manifest } from "../../contract/v0/validate.ts";
import { emitEvent, pluginLog, type Cause } from "./events.ts";
import { notifyTeam, prepareContactMessage } from "./notify.ts";
import { coverage, sendUnderAutomation, type RunStep, type RunTrigger } from "./automations.ts";
import { templateVersionProblem } from "../../src/shell/template.ts";
import { cancelRun, runStatus, startRun, type Step } from "./workflows.ts";
import { fakeCore, fakeCoreOn } from "./fake-core.ts";
import { gatewayFetch, prepareRequest, type GatewayRequest, type HttpConfig } from "./gateway.ts";
import { getUser } from "./identity.ts";
import { createDraftPreview, livePages, MAX_PENDING_PUBLISH, preparePage, PUBLISH_SCOPE, unpublishPage } from "./pages.ts";
import { noticePendingCap, pendingCapText, SEND_SCOPES, sendingSettings } from "./send-limits.ts";

export type StubProps = {
  plugin: string;
  // Methods of the granted scopes for this binding.
  methods: string[];
  http: HttpConfig | null;
  // Event types the manifest lists under events.emits.
  emits: string[];
  // The manifest's workflows, with their steps.
  workflows: { name: string; steps: Step[] }[];
  // events.emits payloadSchema by event type, where the manifest gives one.
  emitSchemas: Record<string, unknown>;
  // Set on stubs handed to one event handler call, or to a workflow step
  // whose run a handler started: what caused this call (events.ts).
  cause: Cause | null;
  // The workspace user who ran the action this call belongs to (UI or MCP),
  // set by the supervisor. Null for workflows, events, crons and previews.
  actor?: string | null;
  // Set on stubs handed to a workflow step: the workspace user whose action
  // started the run (issue #165 review). It only fills run_by on a gated
  // send, so that person can follow a send their check-in queued days
  // later. It is not the actor: the step is not a person's command, so it
  // neither names a requester (issue #27) nor allows a take-down (#109).
  startedBy?: string | null;
  // Issue #167: what this call is, as the kernel knows it (the action, the
  // event handler or the cron). WORKFLOWS.start records it as the run's
  // trigger. Absent for approvalDecided and previews.
  entry?: RunTrigger | null;
  // Issue #167: set only on the stubs of one workflow call step: the run,
  // its workflow, the step and its action, and what started the run. A
  // message naming an automation is covered only in such a call.
  run?: RunStep | null;
  // The one call (action, handler, cron, approvalDecided) these stubs were
  // minted for. The supervisor marks it ended when the call returns, and
  // `admit` refuses the stub from then on (issue #23), or once the call has
  // run past the call time limit (issue #46).
  call: string;
  // The manifest's contractVersion: a template message needs 0.4 (issue
  // #159). Missing counts as older than 0.4.
  contractVersion?: string;
};

// Binding name to the kernel class that serves it.
export const STUB_CLASSES: Record<string, string> = {
  CRM: "CrmStub",
  EVENTS: "EventsStub",
  WORKFLOWS: "WorkflowsStub",
  APPROVALS: "ApprovalsStub",
  NOTIFY: "NotifyStub",
  HTTP: "HttpStub",
  PAGES: "PagesStub",
  STORE: "StoreStub",
};

export function allow(props: StubProps, binding: string, method: string): void {
  if (!props.methods.includes(method)) throw new Error(`${binding}.${method} is not granted to plugin ${props.plugin}`);
}

export { CALL_LIMIT_MS, callLimitMs };
const CALL_LIMIT_MINUTES = CALL_LIMIT_MS / 60_000;

// What the supervisor knows of the call a stub was minted for.
export type CallState = "running" | "ended" | "overtime";

export function refusedCallError(state: Exclude<CallState, "running">, props: Pick<StubProps, "plugin">, binding: string, method: string): Error {
  return state === "overtime"
    ? new Error(`${binding}.${method} was refused: this stub belongs to a call of plugin ${props.plugin} that has run longer than the call time limit of ${CALL_LIMIT_MINUTES} minutes. Split long work into shorter calls.`)
    : new Error(`${binding}.${method} was refused: this stub belongs to a call of plugin ${props.plugin} that has ended. Use ctx.env of the call that is running.`);
}

// `allow`, then: is the call this stub was minted for still running, and
// inside the call time limit? The supervisor of the plugin keeps the running
// calls in memory, so a supervisor restart ends them all (fails closed).
export async function admit(env: KernelEnv, props: StubProps, binding: string, method: string): Promise<void> {
  allow(props, binding, method);
  const state: CallState = typeof props.call === "string" ? await plugins(env, props.plugin).callState(props.call) : "ended";
  if (state !== "running") {
    await logRefusal(env, props.plugin, binding, method, state);
    throw refusedCallError(state, props, binding, method);
  }
}

// A routine line on the plugin's log, so the Owner can see why an emit or a
// write went missing (CLAUDE.md risk 1). At most one line per plugin a
// minute, so a plugin retrying a kept stub in a loop does not flood the log.
// A failure to write it never changes the refusal.
export const STUB_REFUSED_KIND = "stub.refused";
const REFUSAL_REASON: Record<Exclude<CallState, "running">, string> = {
  ended: "it used a stub from a call that had already ended, so nothing was done. The plugin's code kept ctx.env for later or did not await a stub call.",
  overtime: `its call had run longer than the call time limit of ${CALL_LIMIT_MINUTES} minutes, so nothing was done. The plugin's code did too much in one call or waited too long; long work belongs in shorter calls or a workflow.`,
};
async function logRefusal(env: KernelEnv, plugin: string, binding: string, method: string, state: Exclude<CallState, "running">): Promise<void> {
  try {
    const db = await database(env);
    const since = new Date(Date.now() - 60_000).toISOString();
    if (await db.prepare("SELECT 1 FROM plugin_log WHERE plugin = ? AND kind = ? AND at > ? LIMIT 1").bind(plugin, STUB_REFUSED_KIND, since).first()) return;
    await pluginLog(env, plugin, STUB_REFUSED_KIND, `A call to ${binding}.${method} was refused because ${REFUSAL_REASON[state]}`, { binding, method, reason: state });
  } catch (err) {
    console.error(`could not log a refused stub for ${plugin}: ${errorMessage(err)}`);
  }
}

// Test-only call log for stubs backed by real modules: records the call in
// FakeCore when the harness turned it on, and does nothing otherwise. It never
// changes what the stub does.
async function spy(env: KernelEnv, props: StubProps, binding: string, method: string, args: unknown[]): Promise<void> {
  if (fakeCoreOn(env)) await fakeCore(env).record(props.plugin, binding, method, args);
}

export class CrmStub extends WorkerEntrypoint<KernelEnv, StubProps> {
  // The real business graph in D1 (crm.ts). The source of every write is the
  // plugin name from props, never from the input.
  async getContact(id: string) {
    await admit(this.env, this.ctx.props, "CRM", "getContact");
    await spy(this.env, this.ctx.props, "CRM", "getContact", [id]);
    return crm.getContact(this.env, id);
  }
  async findContacts(query: ContactQuery) {
    await admit(this.env, this.ctx.props, "CRM", "findContacts");
    await spy(this.env, this.ctx.props, "CRM", "findContacts", [query ?? null]);
    return crm.findContacts(this.env, query);
  }
  async upsertContact(input: ContactInput) {
    await admit(this.env, this.ctx.props, "CRM", "upsertContact");
    await spy(this.env, this.ctx.props, "CRM", "upsertContact", [input]);
    return crm.upsertContact(this.env, this.ctx.props.plugin, input, this.ctx.props.cause);
  }
  async getHistory(contactId: string, options?: { limit?: number; before?: string }) {
    await admit(this.env, this.ctx.props, "CRM", "getHistory");
    await spy(this.env, this.ctx.props, "CRM", "getHistory", [contactId, options ?? null]);
    return crm.getHistory(this.env, contactId, options);
  }
  async appendHistory(contactId: string, entry: HistoryInput) {
    await admit(this.env, this.ctx.props, "CRM", "appendHistory");
    await spy(this.env, this.ctx.props, "CRM", "appendHistory", [contactId, entry]);
    return crm.appendHistory(this.env, this.ctx.props.plugin, contactId, entry, this.ctx.props.cause);
  }
  async getDeal(id: string) {
    await admit(this.env, this.ctx.props, "CRM", "getDeal");
    await spy(this.env, this.ctx.props, "CRM", "getDeal", [id]);
    return crm.getDeal(this.env, id);
  }
  async findDeals(query: DealQuery) {
    await admit(this.env, this.ctx.props, "CRM", "findDeals");
    await spy(this.env, this.ctx.props, "CRM", "findDeals", [query ?? null]);
    return crm.findDeals(this.env, query);
  }
  async upsertDeal(input: DealInput) {
    await admit(this.env, this.ctx.props, "CRM", "upsertDeal");
    await spy(this.env, this.ctx.props, "CRM", "upsertDeal", [input]);
    return (await crm.upsertDeal(this.env, this.ctx.props.plugin, input, this.ctx.props.cause)).deal;
  }
  // Contract 0.3 (crm.consent.write, issue #157): implied consent only,
  // labelled with this plugin; the kernel sets the expiry (consent.ts).
  async recordImpliedConsent(input: ImpliedConsentInput) {
    await admit(this.env, this.ctx.props, "CRM", "recordImpliedConsent");
    await spy(this.env, this.ctx.props, "CRM", "recordImpliedConsent", [input]);
    return recordImplied(this.env, this.ctx.props.plugin, input);
  }
  // Contract 0.4 (crm.fields.write, issue #168): only the fields the
  // installed manifest declares, under this plugin's name
  // (contact-fields.ts).
  async getContactFields(contactId: string) {
    await admit(this.env, this.ctx.props, "CRM", "getContactFields");
    await spy(this.env, this.ctx.props, "CRM", "getContactFields", [contactId]);
    return getOwnFields(this.env, await installedManifest(this.env, this.ctx.props.plugin), contactId);
  }
  async setContactFields(contactId: string, values: Record<string, ContactFieldValue | null>) {
    await admit(this.env, this.ctx.props, "CRM", "setContactFields");
    await spy(this.env, this.ctx.props, "CRM", "setContactFields", [contactId, values]);
    return setOwnFields(this.env, await installedManifest(this.env, this.ctx.props.plugin), contactId, values, this.ctx.props.cause);
  }
  // Contract 0.4 (crm.segments.read and crm.segments.write, issue #158):
  // a plugin sees and counts only segments whose rules use what it may read
  // (segments.ts pluginRuleProblems), and changes only its own. Counts only:
  // no contact list leaves through these methods.
  async listSegments() {
    await admit(this.env, this.ctx.props, "CRM", "listSegments");
    await spy(this.env, this.ctx.props, "CRM", "listSegments", []);
    const m = await installedManifest(this.env, this.ctx.props.plugin);
    return (await segments.listSegments(this.env)).filter((s) => segments.pluginRuleProblems(m, s.rule).length === 0).map(pluginSegment);
  }
  async countSegment(segment: string | SegmentRule, options?: unknown) {
    await admit(this.env, this.ctx.props, "CRM", "countSegment");
    await spy(this.env, this.ctx.props, "CRM", "countSegment", [segment, options ?? null]);
    const m = await installedManifest(this.env, this.ctx.props.plugin);
    // No channel and no audience for a plugin: per contact, they would tell
    // it who may get marketing (docs/kernel.md section 24).
    if (options !== undefined && options !== null && (typeof options !== "object" || Object.keys(options).length > 0)) throw new Error("countSegment takes no options: a plugin cannot ask who may get marketing");
    let rule: unknown = segment;
    if (typeof segment === "string") {
      const s = await segments.getSegment(this.env, segment);
      if (!s || segments.pluginRuleProblems(m, s.rule).length > 0) throw new Error(`no segment ${segment} that this plugin may read`);
      rule = s.rule;
    }
    return segmentCall(async () => {
      const checked = await segments.checkRule(this.env, rule);
      const p = segments.pluginRuleProblems(m, checked);
      if (p.length) throw new segments.SegmentInputError(p);
      const r = await segments.countRule(this.env, checked);
      return { count: r.count, evaluatedAt: r.evaluatedAt };
    });
  }
  async saveSegment(input: { id?: string; name: string; rule: SegmentRule }) {
    await admit(this.env, this.ctx.props, "CRM", "saveSegment");
    await spy(this.env, this.ctx.props, "CRM", "saveSegment", [input]);
    const m = await installedManifest(this.env, this.ctx.props.plugin);
    const s = await segmentCall(() => segments.saveSegment(this.env, input, { kind: "plugin", manifest: m }));
    if (!s) throw new Error(`no segment ${String((input as { id?: unknown }).id)} that this plugin saved`);
    return pluginSegment(s);
  }
  async deleteSegment(id: string) {
    await admit(this.env, this.ctx.props, "CRM", "deleteSegment");
    await spy(this.env, this.ctx.props, "CRM", "deleteSegment", [id]);
    return segments.deleteSegment(this.env, id, { kind: "plugin", plugin: this.ctx.props.plugin });
  }
}

// A segment as a plugin sees it: the name is text a person or a plugin wrote.
const pluginSegment = (s: segments.Segment) => ({
  id: s.id,
  name: { kind: "untrusted_text" as const, text: s.name, source: s.plugin ? ("plugin" as const) : ("form" as const) },
  rule: s.rule,
  plugin: s.plugin,
  createdAt: s.createdAt,
  updatedAt: s.updatedAt,
});

// Segment refusals reach the plugin as one error with every problem.
async function segmentCall<T>(f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (err) {
    if (err instanceof segments.SegmentInputError) throw new Error(`The segment was refused: ${err.problems.join(" ")}`);
    if (err instanceof segments.SegmentTooBroad) throw new Error(err.message);
    throw err;
  }
}

async function installedManifest(env: KernelEnv, plugin: string): Promise<Manifest> {
  const m = await plugins(env, plugin).manifest();
  if (!m) throw new Error(`plugin ${plugin} is not installed`);
  return m;
}

export class EventsStub extends WorkerEntrypoint<KernelEnv, StubProps> {
  async emit(type: string, payload: JsonObject) {
    await admit(this.env, this.ctx.props, "EVENTS", "emit");
    if (!this.ctx.props.emits.includes(type)) throw new Error(`event type ${type} is not listed in events.emits of plugin ${this.ctx.props.plugin}`);
    const schema = this.ctx.props.emitSchemas[type];
    if (schema !== undefined) {
      const errors = validateSchema(schema as JsonSchema, payload);
      if (errors.length > 0) throw new Error(`payload does not match the payloadSchema of ${type}: ${errors.map((e) => `${e.path || "/"} ${e.message}`).join("; ")}`);
    }
    await spy(this.env, this.ctx.props, "EVENTS", "emit", [type, payload]);
    const r = await emitEvent(this.env, this.ctx.props.plugin, type, payload, this.ctx.props.plugin, this.ctx.props.cause);
    // A cut event is stored and logged but not delivered; the plugin is told.
    if (r.cut) throw new Error(r.cut);
    return { eventId: r.eventId };
  }
}

export class WorkflowsStub extends WorkerEntrypoint<KernelEnv, StubProps> {
  // Only workflows the manifest declares; the steps come from the manifest
  // the stub was minted for, never from the plugin's call.
  async start(name: string, input: JsonObject, options?: { key?: string }) {
    await admit(this.env, this.ctx.props, "WORKFLOWS", "start");
    await spy(this.env, this.ctx.props, "WORKFLOWS", "start", [name, input, options ?? null]);
    // The person whose action starts the run (or, for a run a step starts,
    // the person who started that run) is kept with the run (issue #165).
    // What started the run (issue #167): this call's own entry, never input.
    return startRun(this.env, this.ctx.props.plugin, this.ctx.props.workflows, name, input, options, this.ctx.props.cause, this.ctx.props.actor ?? this.ctx.props.startedBy ?? null, this.ctx.props.entry ?? null);
  }
  // Only this plugin's own runs.
  async get(instanceId: string): Promise<WorkflowStatus | null> {
    await admit(this.env, this.ctx.props, "WORKFLOWS", "get");
    const r = await runStatus(this.env, this.ctx.props.plugin, instanceId);
    if (!r) return null;
    // Exactly the contract's WorkflowStatus; the run's outcome is kernel-only.
    return { instanceId: r.instanceId, workflow: r.workflow, state: r.state, startedAt: r.startedAt };
  }
  async cancel(instanceId: string) {
    await admit(this.env, this.ctx.props, "WORKFLOWS", "cancel");
    await cancelRun(this.env, this.ctx.props.plugin, instanceId);
  }
}

export class ApprovalsStub extends WorkerEntrypoint<KernelEnv, StubProps> {
  // Checked at creation: item kinds and fields, same-origin assets, and an
  // approver who is an active workspace user (assets.ts).
  async request(request: ApprovalRequest): Promise<ApprovalTicket> {
    await admit(this.env, this.ctx.props, "APPROVALS", "request");
    const r = await checkApprovalRequest(this.env, request);
    return approvalQueue(this.env).create({
      plugin: this.ctx.props.plugin,
      scope: "approvals.request",
      title: r.title,
      request: { title: r.title, items: r.items },
      approver: r.approver,
      // Issue #27: the person who ran the action is the requester; it
      // does not decide who may approve (issue #213).
      requestedBy: this.ctx.props.actor ?? null,
      expiresInMs: r.expiresInMs,
    });
  }
  // Only approvals this plugin's own calls created; not the kernel's install
  // and upgrade tickets, and nothing of other plugins.
  async get(approvalId: string): Promise<ApprovalStatus | null> {
    await admit(this.env, this.ctx.props, "APPROVALS", "get");
    const a = await approvalQueue(this.env).get(approvalId);
    return a && a.plugin === this.ctx.props.plugin && !isKernelScope(a.scope) ? toStatus(a) : null;
  }
  async list(filter?: { state?: ApprovalState; limit?: number }): Promise<ApprovalStatus[]> {
    await admit(this.env, this.ctx.props, "APPROVALS", "list");
    const rows = await approvalQueue(this.env).list({ plugin: this.ctx.props.plugin, state: filter?.state, limit: filter?.limit, pluginCreated: true });
    return rows.map(toStatus);
  }
}

// A gated send (notify.contact, http.write) goes into the queue only while
// the plugin has fewer send requests waiting than the Owner's cap (issue
// #164). Over it the call throws the kernel's reason, nothing is queued, and
// the Owners get one notice per plugin per UTC day.
async function queueSend(env: KernelEnv, ticket: { plugin: string; scope: string; title: string; request: unknown; runBy: string | null }): Promise<ApprovalTicket> {
  const cap = (await sendingSettings(env)).pendingPerPlugin;
  try {
    return await approvalQueue(env).create({ ...ticket, maxPending: cap, pendingScopes: SEND_SCOPES });
  } catch (err) {
    if (!errorMessage(err).includes(PENDING_LIMIT_ERROR)) throw err;
    await noticePendingCap(env, ticket.plugin, cap);
    throw new Error(pendingCapText(ticket.plugin, cap));
  }
}

export class NotifyStub extends WorkerEntrypoint<KernelEnv, StubProps> {
  // In-app notification to workspace users (default: Owners).
  async team(message: TeamMessage) {
    await admit(this.env, this.ctx.props, "NOTIFY", "team");
    await spy(this.env, this.ctx.props, "NOTIFY", "team", [message]);
    await notifyTeam(this.env, this.ctx.props.plugin, message as unknown as Record<string, unknown>);
  }
  // Gated (notify.contact requires approval): resolve the recipient, queue
  // the exact message and recipient, send nothing.
  async contact(message: ContactMessage | TemplateMessage): Promise<ApprovalTicket | AutomatedSend> {
    await admit(this.env, this.ctx.props, "NOTIFY", "contact");
    const older = templateVersionProblem(this.ctx.props.contractVersion, message);
    if (older) throw new Error(older);
    // The installed manifest: only a class the Owner approved at install
    // makes a message transactional (issue #161).
    const manifest = await plugins(this.env, this.ctx.props.plugin).manifest();
    // Consent, suppression and the address first, as for every message: a
    // message refused here gets neither a send nor a ticket.
    let stored = await prepareContactMessage(this.env, message, manifest);
    // Contract 0.4 (issue #167): a message naming an automation is sent
    // under its approval when that covers it exactly; otherwise it gets its
    // own ticket, which says why.
    if (message.automation !== undefined) {
      const cov = await coverage(this.env, this.ctx.props.plugin, manifest, message.automation, stored, this.ctx.props.run ?? null);
      let reason = cov.covered ? null : cov.reason;
      if (cov.covered) {
        const sent = await sendUnderAutomation(this.env, this.ctx.props.plugin, stored, cov, this.ctx.props.run!, manifest!);
        if (!("ticket" in sent)) return sent;
        reason = sent.ticket;
      }
      stored = { ...stored, automation: { name: message.automation, reason: reason! } };
    }
    return queueSend(this.env, {
      plugin: this.ctx.props.plugin,
      scope: "notify.contact",
      title: `Send ${stored.purpose?.kind === "transactional" ? "transactional" : "marketing"} ${stored.message.channel} to contact ${stored.message.contactId}`,
      request: stored,
      // Issue #52: the person who ran the action (or whose action started
      // the workflow run, issue #165) may follow the ticket. It does not decide who may
      // approve (issue #213).
      runBy: this.ctx.props.actor ?? this.ctx.props.startedBy ?? null,
    });
  }
}

export class HttpStub extends WorkerEntrypoint<KernelEnv, StubProps> {
  async get(request: { url: string; headers?: Record<string, string>; credential?: string }) {
    await admit(this.env, this.ctx.props, "HTTP", "get");
    const req: GatewayRequest = { url: request?.url, method: "GET", headers: request?.headers, credential: request?.credential };
    return gatewayFetch(this.env, this.ctx.props.plugin, this.ctx.props.http, req);
  }
  // Gated (http.write requires approval): check and normalize it, queue
  // exactly the request that will be sent, send nothing.
  async send(request: { url: string; method: "POST" | "PUT" | "PATCH" | "DELETE"; headers?: Record<string, string>; body?: string; credential?: string; purpose: string }): Promise<ApprovalTicket> {
    await admit(this.env, this.ctx.props, "HTTP", "send");
    if (!["POST", "PUT", "PATCH", "DELETE"].includes(request?.method)) throw new Error("method must be POST, PUT, PATCH or DELETE");
    if (typeof request.purpose !== "string" || request.purpose === "") throw new Error("purpose is required");
    const { host: _host, ...prepared } = prepareRequest(this.ctx.props.plugin, this.ctx.props.http, request);
    return queueSend(this.env, {
      plugin: this.ctx.props.plugin,
      scope: "http.write",
      title: `${prepared.method} ${prepared.url}`,
      request: { ...prepared, purpose: request.purpose },
      // Issue #52: as for notify.contact above.
      runBy: this.ctx.props.actor ?? this.ctx.props.startedBy ?? null,
    });
  }
}

// The role rule for PAGES.unpublish, shared with the preview stub (issue #119):
// null when the user who ran the action is an active Owner or Marketer,
// otherwise the refusal.
export async function takeDownRefusal(env: KernelEnv, actor: string | null): Promise<PublishRefused | null> {
  const user = actor === null ? null : await getUser(env, actor);
  if (user && user.active && (user.role === "owner" || user.role === "marketer")) return null;
  return { ok: false, problems: [{ code: "role.not-allowed", message: "Only an Owner or a Marketer can take a page down. This action was not run by one.", where: "actor" }] };
}

// Contract 0.2: the PAGES binding (pages.manage, pages.publish; issue #76,
// docs/public.md sections 6 and 9a). A page outside the allowlist, or one that
// fails a store check, is refused with its problems and no ticket; a page
// that passes becomes a ticket and nothing live. list and unpublish see only
// the plugin's own pages; unpublish is immediate.
export class PagesStub extends WorkerEntrypoint<KernelEnv, StubProps> {
  async check(input: PublishInput): Promise<PageCheck> {
    await admit(this.env, this.ctx.props, "PAGES", "check");
    await spy(this.env, this.ctx.props, "PAGES", "check", [input]);
    const r = await preparePage(this.env, this.ctx.props.plugin, input);
    if (!r.ok) return { ok: false, problems: r.problems };
    // A one-hour preview the person who ran the action, or an Owner, can open.
    const previewId = await createDraftPreview(this.env, this.ctx.props.plugin, this.ctx.props.actor ?? null, r.page);
    return { ok: true, html: r.page.document, previewId };
  }
  async list(): Promise<PublishedPage[]> {
    await admit(this.env, this.ctx.props, "PAGES", "list");
    return (await livePages(this.env, { plugin: this.ctx.props.plugin })).map((p) => ({ path: p.path, title: p.title, publishedAt: p.publishedAt }));
  }
  // Issue #109 (owner, 2026-12-09: "Yes (recommended)."): only an Owner or
  // a Marketer may take a page down, as with the kernel's own unpublish,
  // although any workspace user may run a plugin action. An allowlist on the
  // user who ran the action, read now: Staff, a disabled or unknown user, and
  // a call with no actor (an event handler, a workflow step) are refused with
  // the page left live. The log records who ran it.
  async unpublish(path: string): Promise<void | PublishRefused> {
    await admit(this.env, this.ctx.props, "PAGES", "unpublish");
    await spy(this.env, this.ctx.props, "PAGES", "unpublish", [path]);
    const refused = await takeDownRefusal(this.env, this.ctx.props.actor ?? null);
    if (refused) return refused;
    const user = (await getUser(this.env, this.ctx.props.actor!))!;
    const done = await unpublishPage(this.env, path, { plugin: this.ctx.props.plugin, actor: user.id });
    if (!done) throw new Error(`plugin ${this.ctx.props.plugin} has no live page at ${typeof path === "string" ? path : "that path"}`);
  }
  // Gated (pages.publish requires approval): check, queue the exact page,
  // publish nothing.
  async requestPublish(input: PublishInput): Promise<ApprovalTicket | PublishRefused> {
    await admit(this.env, this.ctx.props, "PAGES", "requestPublish");
    await spy(this.env, this.ctx.props, "PAGES", "requestPublish", [input]);
    const r = await preparePage(this.env, this.ctx.props.plugin, input);
    if (!r.ok) return { ok: false, problems: r.problems };
    try {
      return await approvalQueue(this.env).create({
        plugin: this.ctx.props.plugin,
        scope: PUBLISH_SCOPE,
        title: `Publish ${r.page.path}`,
        request: { page: r.page },
        // As for gated sends (issue #52): the person who ran the action may
        // follow the ticket, and an Owner may approve a page their own action
        // asked for (owner decision 5, docs/public.md section 13).
        runBy: this.ctx.props.actor ?? null,
        maxPending: MAX_PENDING_PUBLISH,
      });
    } catch (err) {
      if (!errorMessage(err).includes(PENDING_LIMIT_ERROR)) throw err;
      return {
        ok: false,
        problems: [{ code: "page.too-many-pending", message: `This plugin already has ${MAX_PENDING_PUBLISH} pages waiting for sign-off. Wait until they are decided before asking for another.`, where: "plugin" }],
      };
    }
  }
}

// Contract 0.5: the STORE binding (store.read, store.write; docs/store.md
// section 5). A plugin reads every kind, and writes its own things and its
// own fields on any thing, with the same checks as the app.
type StoreThing = { id: string; kind: string; owner: string; name: string; data: Record<string, unknown>; revision: number; updatedAt: string };
async function storeCall<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof things.ThingError) throw new Error(`${err.code}: ${err.message}`);
    throw err;
  }
}
export class StoreStub extends WorkerEntrypoint<KernelEnv, StubProps> {
  private async plain(t: { id: string; kind: string; owner: string; name: string; revision: number; updatedAt: string } & Parameters<typeof things.plainData>[0]): Promise<StoreThing> {
    const kind = await things.kindNamed(this.env, t.kind);
    return { id: t.id, kind: t.kind, owner: t.owner, name: t.name, data: things.plainData(t, kind), revision: t.revision, updatedAt: t.updatedAt };
  }
  async list(kind: string, options?: { text?: string; after?: string; limit?: number }) {
    await admit(this.env, this.ctx.props, "STORE", "list");
    await spy(this.env, this.ctx.props, "STORE", "list", [kind, options ?? {}]);
    // Segments reach a plugin through CRM.listSegments, which leaves out the
    // rules it may not read.
    if (kind === "segment") throw new Error("store.forbidden: a plugin reads segments through CRM.listSegments (crm.segments.read)");
    return storeCall(async () => {
      await things.kindNamed(this.env, kind);
      const r = await listThings(this.env, kind, { order: "updated", ...(options ?? {}), limit: Math.min(options?.limit ?? 50, 100) });
      return { things: await Promise.all(r.things.map((t) => this.plain(t))), next: r.next };
    });
  }
  async get(kind: string, id: string) {
    await admit(this.env, this.ctx.props, "STORE", "get");
    await spy(this.env, this.ctx.props, "STORE", "get", [kind, id]);
    if (kind === "segment") throw new Error("store.forbidden: a plugin reads segments through CRM.listSegments (crm.segments.read)");
    const t = await getThing(this.env, id, kind);
    return t ? this.plain(t) : null;
  }
  async save(kind: string, input: { id?: string; name?: string; data?: Record<string, unknown>; revision?: number }) {
    await admit(this.env, this.ctx.props, "STORE", "save");
    await spy(this.env, this.ctx.props, "STORE", "save", [kind, input]);
    const m = await installedManifest(this.env, this.ctx.props.plugin);
    return storeCall(async () => this.plain(await things.saveThing(this.env, kind, input ?? {}, { kind: "plugin", manifest: m })));
  }
  async delete(kind: string, id: string) {
    await admit(this.env, this.ctx.props, "STORE", "delete");
    await spy(this.env, this.ctx.props, "STORE", "delete", [kind, id]);
    const m = await installedManifest(this.env, this.ctx.props.plugin);
    await storeCall(() => things.removeThing(this.env, kind, id, { kind: "plugin", manifest: m }));
  }
}
