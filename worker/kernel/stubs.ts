// The core stubs a plugin finds in ctx.env. Each class is a WorkerEntrypoint
// in the kernel; the supervisor mints one per granted binding with
// `this.ctx.exports.<Class>({ props })` (spike point 2 and 5). The plugin only
// holds the stub and never sees the props.
//
// One class serves every scope that shares a binding (CRM serves four scopes),
// so every public method starts with `admit()`. It checks the method
// against the methods of the scopes actually granted (props.methods, from
// contract `bindingsFor`): a method that is not in the plugin's scopes is
// rejected even though the class implements it. It also checks that the call
// the stub was minted for is still running (issue #23): stubs are minted per
// call, and one a plugin kept after its call ended is refused.
//
// Methods of scopes with requiresApproval (GATE.ask, GATE.publish,
// HTTP.send) never perform anything: they store the exact request in the
// approval queue and return a ticket. approvals.ts performs it after
// sign-off. GATE.send sends only under an item a person already approved
// (sends.ts).
//
// Every stub is backed by the real kernel modules: crm.ts, events.ts,
// workflows.ts, assets.ts, sends.ts, pages.ts, things.ts. FakeCore
// (test-only) only logs calls.
import { WorkerEntrypoint } from "cloudflare:workers";
import type { PlaceholderReport, TriggerCatalogueEntry, ShareApprovalStatus, ShareLink, ActivityFinish, ActivityProgress, ActivityStart, ApprovalRequest, ApprovalState, ApprovalStatus, ApprovalTicket, ConsentRecordInput, ConsentWithdrawInput, ContactFieldValue, ContactInput, ContactQuery, ContactSearch, FileFieldValue, HistoryInput, ItemApprovalStatus, JsonObject, SendResult, SendStatus, WorkflowStatus } from "../../contract/v0/types.ts";
import { approvalQueue, isKernelScope, toStatus } from "./approvals.ts";
import { plugins, type KernelEnv } from "./env.ts";
import { errorMessage } from "./env.ts";
import { CALL_LIMIT_MS, callLimitMs } from "./call-limit.ts";
import { database } from "./schema.ts";
import { checkApprovalRequest } from "./assets.ts";
import * as crm from "./crm.ts";
import { searchContacts } from "./contact-search.ts";
import { getOwnFields, setOwnFields } from "./contact-fields.ts";
import * as things from "./things.ts";
import { getThing, listOptionsProblem, listThings } from "./store.ts";
import { validateSchema, type JsonSchema } from "../../contract/v0/jsonschema.ts";
import { eventDataProblem, type EventDataDecl } from "../../contract/v0/event-data.ts";
import { effectiveScopes, type Manifest } from "../../contract/v0/validate.ts";
import { emitEvent, pluginLog, type Cause } from "./events.ts";
import { cancelRun, runStatus, startRun, type Step } from "./workflows.ts";
import { fakeCore, fakeCoreOn } from "./fake-core.ts";
import { gatewayFetch, gatewayTransfer, ownWebsite, prepareRequest, type GatewayRequest, type HttpConfig, type TransferRequest } from "./gateway.ts";
import { askItem, itemStatus, queueSend, sendStatusOf, sendUnder, shareLinkFor } from "./sends.ts";
import { triggerCatalogue } from "./triggers.ts";
import { checkPlaceholders, placeholderCheckOf } from "../../contract/v0/placeholders.ts";
import { eventMayCarryVisitorText } from "../../contract/v0/internal.ts";
import { askPublish, unpublishPage } from "./pages.ts";
import { ActivityInputError, finishActivity, progressActivity, startActivity } from "./activity.ts";
import { getFile, importFile, listFiles, MediaInputError } from "./media.ts";
import { getOwnFileFields, setFileFields } from "./file-fields.ts";
import { recordByPlugin, withdrawByPlugin } from "./consent.ts";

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
  // events.emits data by event type, where the manifest declares it (issue #416).
  emitData?: Record<string, EventDataDecl>;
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
  // Issue #341: set on stubs handed to the manifest's inbound action when
  // a call from outside runs it (/_os/h/, inbound.ts): the system principal
  // `inbound`, no person. `inboundAuth` says how the kernel let the call in:
  // a key an Owner created, or a call without a key from an allowed origin
  // (untrusted). Only on that call's own stubs: a workflow or an event the
  // call starts runs with its own origin and without these.
  invokedBy?: "inbound";
  inboundAuth?: "key" | "public";
  // Issue #361: "site-worker" when a site Worker made the call through
  // the Hooks binding, without a key (inbound.ts); inboundAuth is
  // then "key".
  via?: "site-worker";
  // Issue #342: who the call is for, when it may record consent
  // (consentCallerOf below); absent otherwise.
  consentCaller?: ConsentCaller;
  // Issue #351: set only on the stubs of a destination plugin's backup
  // handler (PluginSupervisor.callBackup), which the kernel runs for an
  // approved destination. HTTP.transfer works only then. "check" (issue
  // #353): the connection check of a place not yet approved, whose
  // transfer may only read.
  backupCall?: true | "check";
  // The one call (action, handler, cron, approvalDecided) these stubs were
  // minted for. The supervisor marks it ended when the call returns, and
  // `admit` refuses the stub from then on (issue #23), or once the call has
  // run past the call time limit (issue #46).
  call: string;
};

// Binding name to the kernel class that serves it.
export const STUB_CLASSES: Record<string, string> = {
  CRM: "CrmStub",
  EVENTS: "EventsStub",
  WORKFLOWS: "WorkflowsStub",
  APPROVALS: "ApprovalsStub",
  GATE: "GateStub",
  HTTP: "HttpStub",
  STORE: "StoreStub",
  ACTIVITY: "ActivityStub",
  MEDIA: "MediaStub",
};

// Issue #342: CRM.recordConsent and withdrawConsent run only while the
// plugin handles a command action an Owner or a Marketer ran themselves (the
// app's Run, call_plugin_action, preview_call_action), so generated code
// cannot record consent nobody gave: never from a query, a View, a sample or
// a frame that runs when something is opened, a workflow step (even one such
// an action started), an event handler, a cron or an approval outcome. The
// supervisor works the caller out once per call from what the kernel knows
// of it (callAction's meta and personRun flag, the action's kind), never
// from the plugin, and puts it in the stubs' props.
//
// The inbound endpoint (issue #341) is the other caller allowed: a call
// from outside to the plugin's inbound action (origin "inbound", which only
// PluginSupervisor.callInbound sets), marked here as "inbound".
export type ConsentCaller = "user" | "inbound";
export function consentCallerOf(meta: { origin: string; actor?: { role: string } }): ConsentCaller | undefined {
  if (meta.origin === "inbound") return "inbound";
  if ((meta.origin === "ui" || meta.origin === "mcp") && (meta.actor?.role === "owner" || meta.actor?.role === "marketer")) return "user";
  return undefined;
}
export function consentCallAllowed(props: Pick<StubProps, "consentCaller" | "plugin">, method: string): void {
  if (props.consentCaller === undefined) {
    throw new Error(`CRM.${method} was refused: plugin ${props.plugin} may record consent only while it handles a command an Owner or a Marketer runs themselves, or while answering a call to its inbound endpoint, never from a query, a View or a frame that runs when something is opened, a workflow step, an event handler or a cron.`);
  }
}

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
  // One search over tags, contact fields and timeline entries: ids and a
  // count, never the people (contact-search.ts).
  async searchContacts(search: ContactSearch) {
    await admit(this.env, this.ctx.props, "CRM", "searchContacts");
    await spy(this.env, this.ctx.props, "CRM", "searchContacts", [search ?? null]);
    return searchContacts(this.env, search, { plugin: this.ctx.props.plugin, timeline: this.ctx.props.methods.includes("getHistory") });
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
  // crm.fields.write: only the fields the installed manifest declares, under
  // this plugin's name (contact-fields.ts).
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
  // crm.consent.write (issue #342): under the core's consent rules
  // (consent.ts), and only for the callers consentCallAllowed lets in.
  async recordConsent(input: ConsentRecordInput) {
    await admit(this.env, this.ctx.props, "CRM", "recordConsent");
    consentCallAllowed(this.ctx.props, "recordConsent");
    await spy(this.env, this.ctx.props, "CRM", "recordConsent", [input]);
    return recordByPlugin(this.env, this.ctx.props.plugin, input);
  }
  async withdrawConsent(input: ConsentWithdrawInput) {
    await admit(this.env, this.ctx.props, "CRM", "withdrawConsent");
    consentCallAllowed(this.ctx.props, "withdrawConsent");
    await spy(this.env, this.ctx.props, "CRM", "withdrawConsent", [input]);
    return withdrawByPlugin(this.env, this.ctx.props.plugin, input);
  }
}

async function installedManifest(env: KernelEnv, plugin: string): Promise<Manifest> {
  const m = await plugins(env, plugin).manifest();
  if (!m) throw new Error(`plugin ${plugin} is not installed`);
  return m;
}

// The checks of an emitted payload, for EVENTS.emit and the preview's: the
// payloadSchema (without `data`), then the declared values in `data` (issue
// #416). An event that declares no data carries none.
export function checkEmitPayload(props: Pick<StubProps, "emitSchemas" | "emitData">, type: string, payload: JsonObject): void {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error(`${type}: payload must be an object`);
  const { data, ...rest } = payload;
  const schema = props.emitSchemas[type];
  if (schema !== undefined) {
    const errors = validateSchema(schema as JsonSchema, rest);
    if (errors.length > 0) throw new Error(`payload does not match the payloadSchema of ${type}: ${errors.map((e) => `${e.path || "/"} ${e.message}`).join("; ")}`);
  }
  if (data === undefined) return;
  const decl = props.emitData?.[type];
  if (!decl) throw new Error(`${type} declares no data in events.emits, so its payload cannot carry data`);
  const problem = eventDataProblem(decl, data);
  if (problem) throw new Error(`the data of ${type} is refused: ${problem}`);
}

export class EventsStub extends WorkerEntrypoint<KernelEnv, StubProps> {
  async emit(type: string, payload: JsonObject) {
    await admit(this.env, this.ctx.props, "EVENTS", "emit");
    if (!this.ctx.props.emits.includes(type)) throw new Error(`event type ${type} is not listed in events.emits of plugin ${this.ctx.props.plugin}`);
    checkEmitPayload(this.ctx.props, type, payload);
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
    return startRun(this.env, this.ctx.props.plugin, this.ctx.props.workflows, name, input, options, this.ctx.props.cause, this.ctx.props.actor ?? this.ctx.props.startedBy ?? null);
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

// The gate (gate.send, gate.publish): sends.ts freezes the item asked for
// and pages.ts the exact page in a ticket; nothing goes out before a yes, and
// a send goes only under an approved item. The person whose action
// (or workflow run) asked may follow the ticket; it does not decide who may
// approve.
export class GateStub extends WorkerEntrypoint<KernelEnv, StubProps> {
  private runBy() {
    return this.ctx.props.actor ?? this.ctx.props.startedBy ?? null;
  }
  // Asks for one approval of an item of this plugin's approvable kinds.
  async ask(request: unknown): Promise<ApprovalTicket> {
    await admit(this.env, this.ctx.props, "GATE", "ask");
    await spy(this.env, this.ctx.props, "GATE", "ask", [request]);
    return askItem(this.env, this.ctx.props.plugin, request, this.runBy());
  }
  // One email to one contact under an approved item. The form post that
  // fired an item's trigger comes from this call's cause, never from the
  // input.
  async send(request: unknown): Promise<SendResult> {
    await admit(this.env, this.ctx.props, "GATE", "send");
    await spy(this.env, this.ctx.props, "GATE", "send", [request]);
    return sendUnder(this.env, this.ctx.props.plugin, request, this.ctx.props.cause);
  }
  async status(item: string): Promise<ItemApprovalStatus | ShareApprovalStatus | null> {
    await admit(this.env, this.ctx.props, "GATE", "status");
    return itemStatus(this.env, this.ctx.props.plugin, item);
  }
  // Issue #350 (gate.share): a signed link to one file of an approved item of
  // this plugin's share kinds. The plugin is the stub's, never the input's.
  async shareLink(item: string, fileId: string): Promise<ShareLink> {
    await admit(this.env, this.ctx.props, "GATE", "shareLink");
    await spy(this.env, this.ctx.props, "GATE", "shareLink", [item, fileId]);
    return shareLinkFor(this.env, this.ctx.props.plugin, item, fileId);
  }
  // Issue #344: the trigger catalogue as this plugin may use it now.
  async triggers(): Promise<TriggerCatalogueEntry[]> {
    await admit(this.env, this.ctx.props, "GATE", "triggers");
    const m = await plugins(this.env, this.ctx.props.plugin).manifest();
    return m ? triggerCatalogue(this.env, m) : [];
  }
  // Issue #463: the placeholders of an email the plugin fills itself,
  // checked by the one checker the kernel uses for its own (placeholders.ts),
  // against the trigger catalogue as this plugin may use it now. Read-only.
  async checkPlaceholders(request: unknown): Promise<PlaceholderReport> {
    await admit(this.env, this.ctx.props, "GATE", "checkPlaceholders");
    const req = placeholderCheckOf(request);
    if (typeof req === "string") throw new Error(`GATE.checkPlaceholders: ${req}`);
    let row: TriggerCatalogueEntry | null = null;
    if (req.event) {
      const m = await plugins(this.env, this.ctx.props.plugin).manifest();
      row = (m ? await triggerCatalogue(this.env, m) : []).find((r) => r.event === req.event) ?? null;
    }
    return checkPlaceholders(req, row, req.event ? eventMayCarryVisitorText(req.event) : false);
  }
  // Issue #412: how one of this plugin's own sends stands now. The plugin
  // is the stub's, never the input's. Read-only.
  async sendStatus(sendId: unknown): Promise<SendStatus | null> {
    await admit(this.env, this.ctx.props, "GATE", "sendStatus");
    return sendStatusOf(this.env, this.ctx.props.plugin, sendId);
  }
  async publish(request: unknown): Promise<ApprovalTicket> {
    await admit(this.env, this.ctx.props, "GATE", "publish");
    await spy(this.env, this.ctx.props, "GATE", "publish", [request]);
    return askPublish(this.env, this.ctx.props.plugin, request, this.runBy());
  }
  async unpublish(path: string): Promise<boolean> {
    await admit(this.env, this.ctx.props, "GATE", "unpublish");
    await spy(this.env, this.ctx.props, "GATE", "unpublish", [path]);
    return unpublishPage(this.env, String(path), this.ctx.props.plugin, `plugin ${this.ctx.props.plugin}`);
  }
}

export class HttpStub extends WorkerEntrypoint<KernelEnv, StubProps> {
  async get(request: { url: string; headers?: Record<string, string>; credential?: string }) {
    await admit(this.env, this.ctx.props, "HTTP", "get");
    const req: GatewayRequest = { url: request?.url, method: "GET", headers: request?.headers, credential: request?.credential };
    // The website an Owner named (manifest http.website) may be read, and
    // only read: send, transfer and MEDIA.import keep to allowedHosts.
    const { plugin, http } = this.ctx.props;
    const own = await ownWebsite(this.env, plugin, http);
    return gatewayFetch(this.env, plugin, own ? { ...http!, allowedHosts: [...http!.allowedHosts, new URL(own).hostname] } : http, req);
  }
  async website(): Promise<string | null> {
    await admit(this.env, this.ctx.props, "HTTP", "website");
    return ownWebsite(this.env, this.ctx.props.plugin, this.ctx.props.http);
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
      runBy: this.ctx.props.actor ?? this.ctx.props.startedBy ?? null,
    });
  }
  // Issue #351 (backup.destination): a request to the plugin's declared
  // hosts with the gateway's checks and credentials, a body of bytes, and no
  // ticket. Only inside a backup handler the kernel runs for the approved
  // destination (backups.ts checked the approval before the call).
  async transfer(request: TransferRequest) {
    await admit(this.env, this.ctx.props, "HTTP", "transfer");
    if (this.ctx.props.backupCall !== true && this.ctx.props.backupCall !== "check") throw new Error("HTTP.transfer works only inside a backup handler the kernel runs (put, get, list, delete)");
    // Issue #353: the place is not approved yet, so the check only reads.
    if (this.ctx.props.backupCall === "check" && !["GET", "HEAD"].includes(String(request?.method))) throw new Error("HTTP.transfer may only read (GET or HEAD) while the kernel checks a place that is not approved yet");
    return gatewayTransfer(this.env, this.ctx.props.plugin, this.ctx.props.http, request);
  }
}

// The STORE binding (store.read, store.write; docs/store.md). A plugin reads
// every kind, and writes things of its own kinds, with the same checks as
// the app.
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
    let canReadMedia = kind.owner === this.ctx.props.plugin;
    if (!canReadMedia) {
      const m = await plugins(this.env, this.ctx.props.plugin).manifest();
      canReadMedia = !!m && effectiveScopes(m.scopes).includes("media.read");
    }
    return { id: t.id, kind: t.kind, owner: t.owner, name: t.name, data: things.plainData(t, kind, this.ctx.props.plugin, canReadMedia), revision: t.revision, updatedAt: t.updatedAt };
  }
  async list(kind: string, options?: { text?: string; where?: Record<string, string | number | boolean>; linkedTo?: string; after?: string; limit?: number }) {
    await admit(this.env, this.ctx.props, "STORE", "list");
    await spy(this.env, this.ctx.props, "STORE", "list", [kind, options ?? {}]);
    const problem = listOptionsProblem(options);
    if (problem) throw new Error(`store.list-options: ${problem}`);
    return storeCall(async () => {
      await things.kindNamed(this.env, kind);
      const r = await listThings(this.env, kind, { order: "updated", ...(options ?? {}), limit: Math.min(options?.limit ?? 50, 100) });
      const shown = [];
      for (const t of r.things) shown.push(await this.plain(t));
      return { things: shown, next: r.next };
    });
  }
  async get(kind: string, id: string) {
    await admit(this.env, this.ctx.props, "STORE", "get");
    await spy(this.env, this.ctx.props, "STORE", "get", [kind, id]);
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

// ACTIVITY (activity.report, issue #261; activity.ts): the plugin reports
// how its longer work goes. A handle belongs to the plugin that started it,
// and is used from later calls (a workflow step, an event, a cron): the
// record outlives the call that started it.
async function activityCall<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ActivityInputError) throw new Error(`ACTIVITY: ${err.message}`);
    throw err;
  }
}
export class ActivityStub extends WorkerEntrypoint<KernelEnv, StubProps> {
  async start(work: ActivityStart): Promise<string> {
    await admit(this.env, this.ctx.props, "ACTIVITY", "start");
    await spy(this.env, this.ctx.props, "ACTIVITY", "start", [work ?? null]);
    // The person whose action (or workflow run) this is.
    return activityCall(() => startActivity(this.env, this.ctx.props.plugin, work, this.ctx.props.actor ?? this.ctx.props.startedBy ?? null));
  }
  async progress(handle: string, progress: ActivityProgress): Promise<void> {
    await admit(this.env, this.ctx.props, "ACTIVITY", "progress");
    await spy(this.env, this.ctx.props, "ACTIVITY", "progress", [handle, progress ?? null]);
    await activityCall(() => progressActivity(this.env, this.ctx.props.plugin, handle, progress));
  }
  async finish(handle: string, result: ActivityFinish): Promise<void> {
    await admit(this.env, this.ctx.props, "ACTIVITY", "finish");
    await spy(this.env, this.ctx.props, "ACTIVITY", "finish", [handle, result ?? null]);
    await activityCall(() => finishActivity(this.env, this.ctx.props.plugin, handle, result));
  }
}

// MEDIA (media.read, media.import; issue #262, media.ts): the workspace's
// files. Details only, never bytes. An import goes through the gateway's
// checks for this plugin's http.allowedHosts.
async function mediaCall<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof MediaInputError) throw new Error(`MEDIA: ${err.message}`);
    throw err;
  }
}
export class MediaStub extends WorkerEntrypoint<KernelEnv, StubProps> {
  async list(options?: { text?: string; type?: string; after?: string; limit?: number }) {
    await admit(this.env, this.ctx.props, "MEDIA", "list");
    await spy(this.env, this.ctx.props, "MEDIA", "list", [options ?? null]);
    return mediaCall(() => listFiles(this.env, options ?? {}));
  }
  async get(id: string) {
    await admit(this.env, this.ctx.props, "MEDIA", "get");
    await spy(this.env, this.ctx.props, "MEDIA", "get", [id]);
    return getFile(this.env, String(id));
  }
  async import(request: { url: string; name?: string }) {
    await admit(this.env, this.ctx.props, "MEDIA", "import");
    await spy(this.env, this.ctx.props, "MEDIA", "import", [request ?? null]);
    return mediaCall(() => importFile(this.env, this.ctx.props.plugin, this.ctx.props.http, request));
  }
  // media.fields (issue #295): only the file fields the installed manifest
  // declares, under this plugin's name (file-fields.ts).
  async getFileFields(fileId: string) {
    await admit(this.env, this.ctx.props, "MEDIA", "getFileFields");
    await spy(this.env, this.ctx.props, "MEDIA", "getFileFields", [fileId]);
    return mediaCall(async () => getOwnFileFields(this.env, await installedManifest(this.env, this.ctx.props.plugin), fileId));
  }
  async setFileFields(fileId: string, values: Record<string, FileFieldValue | null>) {
    await admit(this.env, this.ctx.props, "MEDIA", "setFileFields");
    await spy(this.env, this.ctx.props, "MEDIA", "setFileFields", [fileId, values]);
    return mediaCall(async () => setFileFields(this.env, await installedManifest(this.env, this.ctx.props.plugin), fileId, values, null));
  }
}
