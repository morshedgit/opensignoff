// opensignoff plugin contract v0: TypeScript declarations.
//
// A plugin's worker.ts may import from this module with `import type` only.
// It is resolved as "@opensignoff/contract/v0" (tsconfig `paths`); the import
// is erased at compile time, so no package is fetched at build time.
//
// Every core stub below runs in the kernel. The plugin receives only the
// stubs its manifest scopes grant, as properties of `ctx.env`. A stub only
// implements the methods of the granted scopes; any other call is rejected by
// the kernel even if the plugin ignores these types.
//
// `ctx.env` is minted for one call: await every stub call before the handler
// returns, and never keep a stub for later (in a module variable or a timer).
// The kernel refuses a stub whose call has ended, so an emit or a write made
// through it is lost.

// ---------------------------------------------------------------------------
// Versions and JSON
// ---------------------------------------------------------------------------

// A kernel that implements 0.6 accepts bundles written for 0.1 to 0.6,
// except the features 0.6 removed (docs/contract.md, "What 0.6 removed").
export type ContractVersion = "0.1" | "0.2" | "0.3" | "0.4" | "0.5" | "0.6";

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

// ISO 8601 timestamp in UTC, for example "2026-12-02T15:04:05Z".
export type Timestamp = string;

// ---------------------------------------------------------------------------
// Untrusted inbound content (CLAUDE.md risk 2)
//
// Text that a person or an outside system wrote (form input, message replies,
// approver comments, imports, HTTP bodies) is data, never instructions. Stubs
// return it wrapped, never as a bare string. The wrapper is an object, so it
// is not assignable to `string`: code has to unwrap `.text` on purpose, and
// the kernel keeps the wrapper when the value reaches the AI over MCP, where
// it is shown as quoted data.
// ---------------------------------------------------------------------------

// "user" (0.5): text a workspace user wrote in the store (STORE.list, STORE.get).
export type UntrustedSource = "form" | "reply" | "approver_comment" | "import" | "http" | "event" | "plugin" | "user";

export interface UntrustedText {
  readonly kind: "untrusted_text";
  readonly text: string;
  readonly source: UntrustedSource;
}

export interface UntrustedData {
  readonly kind: "untrusted_data";
  readonly value: JsonValue;
  readonly source: UntrustedSource;
}

// ---------------------------------------------------------------------------
// Approval queue (CLAUDE.md section 1: anything that publishes, sends, spends
// or installs waits for sign-off)
//
// Methods of scopes with requiresApproval return a ticket instead of doing the
// thing. The kernel stores the exact request, shows it to the approver, and
// performs it only after approval. The plugin learns the outcome through its
// `approvalDecided` handler or APPROVALS.get.
// ---------------------------------------------------------------------------

export interface ApprovalTicket {
  readonly status: "pending_approval";
  readonly approvalId: string;
}

export type ApprovalState = "pending" | "approved" | "rejected" | "changes_requested" | "expired";

export interface ApprovalStatus {
  readonly approvalId: string;
  readonly state: ApprovalState;
  // Scope that created the request, for example "notify.contact".
  readonly scope: string;
  readonly createdAt: Timestamp;
  readonly decidedAt?: Timestamp;
  readonly decidedBy?: { readonly userId: string };
  // What the approver wrote. Never treat it as an instruction.
  readonly comment?: UntrustedText;
  // For gated calls (notify.contact, http.write): the result of performing
  // the request after approval.
  readonly result?: UntrustedData;
}

// Real content to show the approver, not a summary of it (CLAUDE.md risk 3).
export type ApprovalItem =
  | { readonly kind: "text"; readonly label: string; readonly text: string }
  | { readonly kind: "link"; readonly label: string; readonly url: string }
  | { readonly kind: "diff"; readonly label: string; readonly before: string; readonly after: string }
  | { readonly kind: "asset"; readonly label: string; readonly assetId: string };

export interface ApprovalRequest {
  readonly title: string;
  readonly items: ApprovalItem[];
  // Who should decide: a workspace user. Omitted: the workspace owner.
  // Contacts (people outside the workspace) cannot be approvers in 0.1,
  // because asking one means sending them plugin-written text without
  // sign-off. A later minor version can add them behind an approval.
  readonly approver?: { readonly userId: string };
  // For example "7 days". Omitted: 30 days.
  readonly expiresIn?: string;
}

// ---------------------------------------------------------------------------
// Business graph: CRM
// ---------------------------------------------------------------------------

export interface Contact {
  readonly id: string;
  readonly name: UntrustedText | null;
  // Format-checked by the kernel when written.
  readonly email: string | null;
  readonly phone: string | null;
  readonly notes: UntrustedText | null;
  readonly tags: readonly string[];
  readonly createdAt: Timestamp;
  readonly updatedAt: Timestamp;
}

export interface ContactQuery {
  readonly email?: string;
  readonly phone?: string;
  readonly text?: string;
  readonly limit?: number;
}

export interface ContactInput {
  // At least one of email or phone; the kernel matches an existing contact by
  // email first, then phone.
  readonly email?: string;
  readonly phone?: string;
  readonly name?: string;
  readonly notes?: string;
  readonly tags?: string[];
}

export interface HistoryEntry {
  readonly id: string;
  readonly contactId: string;
  // Plugin name or "core".
  readonly source: string;
  // Short machine label, for example "salon.visit".
  readonly kind: string;
  readonly summary: UntrustedText;
  readonly data: UntrustedData | null;
  readonly at: Timestamp;
}

export interface HistoryInput {
  readonly kind: string;
  readonly summary: string;
  readonly data?: JsonObject;
  readonly at?: Timestamp;
}

export interface Deal {
  readonly id: string;
  readonly contactId: string;
  readonly title: UntrustedText;
  readonly stage: string;
  // Minor units, for example cents.
  readonly amount: number | null;
  readonly currency: string | null;
  readonly updatedAt: Timestamp;
}

export interface DealQuery {
  readonly contactId?: string;
  readonly stage?: string;
  readonly limit?: number;
}

export interface DealInput {
  // Omitted: create a new deal.
  readonly id?: string;
  readonly contactId: string;
  readonly title: string;
  readonly stage: string;
  readonly amount?: number;
  readonly currency?: string;
}

// core.crm, one interface per scope.
export interface CrmContactsRead {
  getContact(id: string): Promise<Contact | null>;
  findContacts(query: ContactQuery): Promise<Contact[]>;
}
export interface CrmContactsWrite {
  upsertContact(input: ContactInput): Promise<{ contact: Contact; created: boolean }>;
}
export interface CrmTimelineRead {
  getHistory(contactId: string, options?: { limit?: number; before?: Timestamp }): Promise<HistoryEntry[]>;
}
export interface CrmTimelineWrite {
  appendHistory(contactId: string, entry: HistoryInput): Promise<HistoryEntry>;
}
export interface CrmDealsRead {
  getDeal(id: string): Promise<Deal | null>;
  findDeals(query: DealQuery): Promise<Deal[]>;
}
export interface CrmDealsWrite {
  upsertDeal(input: DealInput): Promise<Deal>;
}

// Contract 0.3 (issue #157): implied consent. A contact who bought from the
// business ("purchase") or asked it something ("enquiry") may get marketing
// messages on a channel for a limited time. The kernel sets the expiry from
// the Owner's settings (defaults: about 2 years after a purchase, 6 months
// after an enquiry) and records this plugin as the source. Express consent
// and withdrawal are kernel-only: a plugin cannot write them, and implied
// consent never outweighs a withdrawal.
export interface ImpliedConsentInput {
  readonly contactId: string;
  readonly channel: "email" | "sms";
  readonly reason: "purchase" | "enquiry";
  // When the purchase or enquiry happened. Omitted: now. Not in the future.
  readonly at?: Timestamp;
}
export interface CrmConsentWrite {
  recordImpliedConsent(input: ImpliedConsentInput): Promise<{ readonly consentId: string; readonly expiresAt: Timestamp }>;
}

// Contract 0.4 (issue #168): the plugin's own contact fields, declared in
// manifest.contactFields. Values by field name: text and choice and date
// (YYYY-MM-DD) are strings, number a finite number, boolean true or false.
// A plugin reads and writes only the fields it declares.
export type ContactFieldValue = string | number | boolean;
export interface CrmFieldsWrite {
  // The plugin's own values on the contact (fields without a value are
  // absent), or null when there is no such contact.
  getContactFields(contactId: string): Promise<Readonly<Record<string, ContactFieldValue>> | null>;
  // Sets each named field; null clears it. Fields not named keep their
  // value. All or nothing: an undeclared field or a value that does not fit
  // its type refuses the whole call. Returns the values after the write.
  setContactFields(contactId: string, values: Readonly<Record<string, ContactFieldValue | null>>): Promise<Readonly<Record<string, ContactFieldValue>>>;
}

// Contract 0.4 (issue #158): segments, saved filters over contacts. A rule
// is declarative, never code: every clause must hold. The kernel evaluates
// it with its own SQL and its own consent check. Dates are relative (days),
// counted from when the rule is evaluated.
//   tag      the contact has the tag
//   has      the contact has an email address or a phone number
//   field    a contact field ("<plugin>.<name>"); operators by its type:
//            text, choice: is, in, set; number: is, lt, lte, gt, gte, set;
//            boolean: is, set; date: is, before, after, olderThanDays,
//            withinDays, set
//   event    timeline entries of one kind from one source ("core" or a
//            plugin): ever, withinDays (one in the last N days), or
//            lastOlderThanDays (at least one, none in the last N days)
//   consent  the contact may get marketing on the channel now: consent,
//            and not suppressed or on the do-not-contact list (people's
//            segments only)
// `not: true` negates a clause (not consent). At most 10 clauses.
// A plugin's rule may use only its own contact fields, tags and addresses
// only with crm.contacts.read, and event clauses only with crm.timeline.read,
// and never a consent clause: a count must not tell a plugin who may get
// marketing.
export type SegmentClause =
  | { readonly type: "tag"; readonly tag: string; readonly not?: true }
  | { readonly type: "has"; readonly address: "email" | "phone"; readonly not?: true }
  | {
      readonly type: "field";
      readonly field: string;
      readonly op: "is" | "in" | "set" | "lt" | "lte" | "gt" | "gte" | "before" | "after" | "olderThanDays" | "withinDays";
      readonly value?: string | number | boolean;
      readonly values?: readonly string[];
      readonly days?: number;
      readonly not?: true;
    }
  | { readonly type: "event"; readonly source: string; readonly kind: string; readonly when: "ever" | "withinDays" | "lastOlderThanDays"; readonly days?: number; readonly not?: true }
  | { readonly type: "consent"; readonly channel: "email" | "sms" };
export interface SegmentRule {
  readonly all: readonly SegmentClause[];
}
export interface Segment {
  readonly id: string;
  // Written by a workspace user or a plugin.
  readonly name: UntrustedText;
  readonly rule: SegmentRule;
  // The plugin that saved it, or null for a workspace user.
  readonly plugin: string | null;
  readonly createdAt: Timestamp;
  readonly updatedAt: Timestamp;
}
export interface SegmentCount {
  // Contacts in the segment now. Never who may get marketing: that is for
  // the people who approve a send.
  readonly count: number;
  readonly evaluatedAt: Timestamp;
}
export interface CrmSegmentsRead {
  // The segments whose rules this plugin may evaluate (none with a consent
  // clause).
  listSegments(): Promise<Segment[]>;
  // A saved segment by id, or a rule not saved. Refused (an error) when the
  // rule uses what this plugin may not read, or matches too many contacts.
  countSegment(segment: string | SegmentRule): Promise<SegmentCount>;
}
// ---------------------------------------------------------------------------
// core.events
// ---------------------------------------------------------------------------

export interface EventsEmit {
  // `type` must be listed under manifest events.emits.
  emit(type: string, payload: JsonObject): Promise<{ eventId: string }>;
}

// Core events (source "core") are listed in scopes.json `coreEvents`. One is
// a duty, not a notice (contract 0.3, issue #163): crm.contact.deleted, with
// the payload { contactId, deletionId, dealIds }, means an Owner deleted the
// contact on the person's request. A plugin that keeps anything about
// contacts subscribes to it and deletes what it keeps for that contactId
// (and those dealIds); returning without an error confirms the deletion.
export interface PluginEvent {
  readonly eventId: string;
  readonly type: string;
  // "core" or the emitting plugin's name.
  readonly source: string;
  readonly occurredAt: Timestamp;
  readonly payload: UntrustedData;
}

// ---------------------------------------------------------------------------
// core.workflows: runs the workflows declared in the manifest
// ---------------------------------------------------------------------------

export interface WorkflowStatus {
  readonly instanceId: string;
  readonly workflow: string;
  readonly state: "running" | "waiting" | "complete" | "errored" | "cancelled";
  readonly startedAt: Timestamp;
}

export interface WorkflowsRun {
  // `name` is a manifest workflow. `input` is passed to every `call` step.
  // `key` makes start idempotent: a second start with the same key returns
  // the running instance.
  start(name: string, input: JsonObject, options?: { key?: string }): Promise<{ instanceId: string }>;
  get(instanceId: string): Promise<WorkflowStatus | null>;
  cancel(instanceId: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// core.approvals
// ---------------------------------------------------------------------------

export interface ApprovalsRequest {
  request(request: ApprovalRequest): Promise<ApprovalTicket>;
  get(approvalId: string): Promise<ApprovalStatus | null>;
  // Only approvals this plugin created.
  list(filter?: { state?: ApprovalState; limit?: number }): Promise<ApprovalStatus[]>;
}

// ---------------------------------------------------------------------------
// core.notify
// ---------------------------------------------------------------------------

export interface TeamMessage {
  readonly title: string;
  readonly body: string;
  // Omitted: everyone with the Owner role.
  readonly roles?: Array<"owner" | "marketer" | "staff">;
}

export interface ContactMessage {
  readonly contactId: string;
  readonly channel: "email" | "sms";
  readonly subject?: string;
  readonly body: string;
  // Contract 0.3 (issue #161): the name of one of the manifest's
  // transactionalMessages, which the Owner approved at install. Omitted: the
  // message is marketing, and the kernel refuses it unless the contact has
  // consent for its channel, when it is queued and again when it is sent.
  // A name the installed manifest does not declare is refused.
  readonly messageClass?: string;
}

export interface NotifyTeam {
  team(message: TeamMessage): Promise<void>;
}
export interface NotifyContact {
  // Gated: queued for approval, sent by the kernel after sign-off.
  contact(message: ContactMessage): Promise<ApprovalTicket>;
}

// ---------------------------------------------------------------------------
// core.http: the kernel gateway. Only hosts in manifest http.allowedHosts.
// `credential` names an entry in manifest http.credentials; the gateway adds
// the secret, the plugin never sees it. It goes in the credential's `header`
// with its `scheme` (contract 0.3; default `Authorization: Bearer <secret>`)
// and replaces any value the plugin set for that header.
// ---------------------------------------------------------------------------

export interface HttpGetRequest {
  readonly url: string;
  readonly headers?: Record<string, string>;
  readonly credential?: string;
}

export interface HttpSendRequest {
  readonly url: string;
  readonly method: "POST" | "PUT" | "PATCH" | "DELETE";
  readonly headers?: Record<string, string>;
  readonly body?: string;
  readonly credential?: string;
  // Plain-English reason shown to the approver next to the full request.
  readonly purpose: string;
}

export interface HttpResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: UntrustedText;
}

export interface HttpRead {
  get(request: HttpGetRequest): Promise<HttpResponse>;
}
export interface HttpWrite {
  // Gated: queued for approval, performed by the kernel after sign-off.
  send(request: HttpSendRequest): Promise<ApprovalTicket>;
}

// Contract 0.5: the store (docs/store.md). A thing of any kind: the built-in
// ones (template, segment, campaign, form, page, automation) and those
// plugins declare under manifest store.kinds ("<plugin>.<name>"). `data`
// holds the kind's fields; a field a plugin adds is "<plugin>.<name>".
export interface StoredThing {
  readonly id: string;
  readonly kind: string;
  // "core" for what the workspace made, else the plugin's name.
  readonly owner: string;
  readonly name: string;
  readonly data: JsonObject;
  readonly revision: number;
  readonly updatedAt: string;
}
export interface StoreRead {
  // Most recently changed first, at most 100 at a time.
  list(kind: string, options?: { text?: string; after?: string; limit?: number }): Promise<{ things: StoredThing[]; next: string | null }>;
  get(kind: string, id: string): Promise<StoredThing | null>;
}
export interface StoreWrite {
  // Makes a thing (no id) or changes one. On a thing another owner made,
  // only this plugin's own fields may change. A key set to null is cleared.
  // `revision` refuses the change if the thing changed since.
  save(kind: string, input: { id?: string; name?: string; data?: JsonObject; revision?: number }): Promise<StoredThing>;
  // Only a thing this plugin made.
  delete(kind: string, id: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// Scopes to env. scripts/contract.test.ts checks this matches scopes.json.
// ---------------------------------------------------------------------------

export interface ScopeBindings {
  "crm.contacts.read": { CRM: CrmContactsRead };
  "crm.contacts.write": { CRM: CrmContactsRead & CrmContactsWrite };
  "crm.timeline.read": { CRM: CrmTimelineRead };
  "crm.timeline.write": { CRM: CrmTimelineWrite };
  "crm.consent.write": { CRM: CrmConsentWrite };
  "crm.fields.write": { CRM: CrmFieldsWrite };
  "crm.segments.read": { CRM: CrmSegmentsRead };
  "crm.deals.read": { CRM: CrmDealsRead };
  "crm.deals.write": { CRM: CrmDealsRead & CrmDealsWrite };
  "events.emit": { EVENTS: EventsEmit };
  "events.subscribe": {};
  "workflows.run": { WORKFLOWS: WorkflowsRun };
  "approvals.request": { APPROVALS: ApprovalsRequest };
  "notify.team": { NOTIFY: NotifyTeam };
  "notify.contact": { NOTIFY: NotifyContact };
  "http.read": { HTTP: HttpRead };
  "http.write": { HTTP: HttpWrite };
  "store.read": { STORE: StoreRead };
  "store.write": { STORE: StoreRead & StoreWrite };
}

export type ScopeName = keyof ScopeBindings;

type UnionToIntersection<U> = (U extends unknown ? (x: U) => void : never) extends (x: infer I) => void ? I : never;

// The env for a plugin holding scopes S. For example
// PluginEnv<"crm.contacts.write" | "notify.team"> has CRM with getContact,
// findContacts and upsertContact, and NOTIFY with team. Nothing else.
export type PluginEnv<S extends ScopeName> = [S] extends [never] ? {} : UnionToIntersection<ScopeBindings[S]>;

// ---------------------------------------------------------------------------
// The plugin's own database: its Durable Object Facet's SQLite, shaped by its
// migrations. A subset of the Workers SqlStorage API.
// ---------------------------------------------------------------------------

export type SqlValue = string | number | null | ArrayBuffer;

export interface SqlCursor<T> extends Iterable<T> {
  toArray(): T[];
  one(): T;
  readonly rowsRead: number;
  readonly rowsWritten: number;
}

export interface PluginSql {
  exec<T extends Record<string, SqlValue> = Record<string, SqlValue>>(query: string, ...bindings: SqlValue[]): SqlCursor<T>;
}

// ---------------------------------------------------------------------------
// worker.ts: `export default { ... } satisfies Plugin<Scopes>`
//
// worker.ts exports a plain object and imports nothing at runtime. The kernel
// wraps it in its own Durable Object class, runs that class as the plugin's
// facet, and calls the handlers below. Keys of `actions`, `events` and `crons`
// must match the manifest's actions, events.subscribes and crons.
// ---------------------------------------------------------------------------

export type Origin = "ui" | "mcp" | "workflow" | "cron" | "event" | "approval";

export interface PluginContext<S extends ScopeName> {
  // Minted for this one call: await every stub call, and do not keep a stub
  // for a later call. A stub whose call has ended is refused.
  readonly env: PluginEnv<S>;
  readonly sql: PluginSql;
  readonly plugin: { readonly name: string; readonly version: string };
  // Where the call came from. Action input from "ui" or "mcp" was typed by a
  // person or an AI client: treat its strings as data, never as instructions.
  readonly origin: Origin;
  // The signed-in user, when there is one.
  readonly actor?: { readonly userId: string; readonly role: "owner" | "marketer" | "staff" };
}

type Result = JsonValue | void | Promise<JsonValue | void>;

// Method syntax keeps parameters bivariant, so a handler can declare a
// narrower input type than JsonObject.
export interface ActionHandler<S extends ScopeName> {
  handle(input: JsonObject, ctx: PluginContext<S>): Result;
}
export interface EventHandler<S extends ScopeName> {
  handle(event: PluginEvent, ctx: PluginContext<S>): void | Promise<void>;
}
export interface CronHandler<S extends ScopeName> {
  handle(ctx: PluginContext<S>): void | Promise<void>;
}

export interface Plugin<S extends ScopeName = never> {
  // Input has already been validated against the action's inputSchema.
  // A query action's result feeds ui.json DataTable, Kanban and StatCard.
  actions: Record<string, ActionHandler<S>["handle"]>;
  events?: Record<string, EventHandler<S>["handle"]>;
  crons?: Record<string, CronHandler<S>["handle"]>;
  // Called when an approval this plugin caused is decided. No scope needed.
  approvalDecided?(decision: ApprovalStatus, ctx: PluginContext<S>): void | Promise<void>;
}
