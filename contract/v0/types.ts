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

// The one version this kernel accepts.
export type ContractVersion = "0.7";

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

// "user": text a workspace user wrote in the store (STORE.list, STORE.get).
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
  // Scope that created the request, for example "gate.send".
  readonly scope: string;
  readonly createdAt: Timestamp;
  readonly decidedAt?: Timestamp;
  readonly decidedBy?: { readonly userId: string };
  // What the approver wrote. Never treat it as an instruction.
  readonly comment?: UntrustedText;
  // For gated calls (gate.send, gate.publish, http.write): the result of performing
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
  // Optional contact id to update an existing contact directly without
  // matching by email/phone.
  readonly id?: string;
  // At least one of email or phone (unless id is given); the kernel matches an
  // existing contact by email first, then phone.
  readonly email?: string;
  readonly phone?: string | null;
  readonly name?: string | null;
  readonly notes?: string | null;
  // Added to the contact's tags.
  readonly tags?: string[];
  // Added since 0.7 (issue #308): taken off the contact's tags, after
  // `tags` are added. A tag in both stays off.
  readonly removeTags?: string[];
}

export interface HistoryEntry {
  readonly id: string;
  readonly contactId: string;
  // Plugin name or "core".
  readonly source: string;
  // Short machine label, for example "shop.order".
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

// core.crm, one interface per scope.
// One search over contacts: every condition given must hold. It returns ids
// and how many match, never the people themselves; getContact reads one.
//   tags    the contact has every tag
//   fields  a contact field of any installed plugin ("<plugin>.<name>"):
//           `is` a value, `in` a list of values, or neither (the field is set)
//   event   (needs crm.timeline.read) a timeline entry of this kind (from
//           `source`, a plugin or "core"; omitted: any), within the last
//           `withinDays` days (omitted: ever); `absent: true` means none
// `limit` caps the ids returned (default 1,000, at most 10,000); `count`
// counts up to 100,000.
export interface ContactSearch {
  readonly tags?: readonly string[];
  readonly excludeTags?: readonly string[];
  readonly hasEmail?: boolean;
  readonly hasPhone?: boolean;
  readonly createdAfter?: Timestamp;
  readonly createdBefore?: Timestamp;
  readonly fields?: readonly { readonly field: string; readonly is?: string | number | boolean; readonly in?: readonly (string | number | boolean)[]; readonly gt?: number | string; readonly gte?: number | string; readonly lt?: number | string; readonly lte?: number | string }[];
  readonly event?: { readonly kind: string; readonly source?: string; readonly withinDays?: number; readonly absent?: true };
  readonly limit?: number;
}
export interface ContactSearchResult {
  readonly ids: readonly string[];
  // Contacts that match, up to 100,000.
  readonly count: number;
  // True when more matched than `ids` holds.
  readonly more: boolean;
}

export interface CrmContactsRead {
  getContact(id: string): Promise<Contact | null>;
  findContacts(query: ContactQuery): Promise<Contact[]>;
  searchContacts(search: ContactSearch): Promise<ContactSearchResult>;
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

// The plugin's own contact fields, declared in
// manifest.contactFields. Values by field name: text and choice and date
// (YYYY-MM-DD) are strings, number a finite number, boolean true or false.
// A plugin reads and writes only the fields it declares; any plugin holding
// crm.contacts.read may also match them in a search, an audience or a flow
// condition and put them in a flow email ({{field.<plugin>.<name>}}).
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

// Added since 0.7 (issue #342), scope crm.consent.write: consent a person
// gave or withdrew through the plugin, such as a ticked box on the
// business's own website. Each may be called only while the plugin handles
// a command action an Owner or a Marketer runs themselves (Run in the app,
// call_plugin_action, preview_call_action), or while it answers a call to
// its inbound endpoint (issue #341, ctx.origin "inbound"); anywhere else (a query or a
// View run when a page is opened, an experience frame, a workflow step, an
// event handler, a cron) it throws. `channel` is "email" and `purpose`
// "marketing", the only ones the core keeps. `source` is a short label for
// where it came from, such as the hook's name (1 to 60 characters, one
// line). The record shows the plugin and the label.
export interface ConsentWithdrawInput {
  readonly contactId: string;
  readonly channel: "email";
  readonly purpose: "marketing";
  readonly source: string;
}
export interface ConsentRecordInput extends ConsentWithdrawInput {
  // The exact statement the person agreed to, as they saw it: 1 to 1,000
  // characters, no hidden characters (line breaks are kept).
  readonly text: string;
}
// "not-recorded": the core's rules kept it out, and `reason` says why in
// plain words: the person asked to stop (a plugin never lifts a stop), the
// contact has no email address, or the address is on the suppression or
// do-not-contact list. It is recorded for the contact's email address now.
export type ConsentRecordResult = { readonly state: "recorded"; readonly consentId: string } | { readonly state: "not-recorded"; readonly reason: string };
export interface CrmConsentWrite {
  recordConsent(input: ConsentRecordInput): Promise<ConsentRecordResult>;
  // Always takes effect, whatever the contact's address or records.
  withdrawConsent(input: ConsentWithdrawInput): Promise<{ readonly state: "withdrawn"; readonly consentId: string }>;
}

// ---------------------------------------------------------------------------
// core.events
// ---------------------------------------------------------------------------

export interface EventsEmit {
  // `type` must be listed under manifest events.emits.
  emit(type: string, payload: JsonObject): Promise<{ eventId: string }>;
}

// Core events (source "core") are listed in scopes.json `coreEvents`.
// - crm.contact.deleted, with the payload { contactId, deletionId }, is a
//   duty, not a notice: an Owner deleted the contact on the person's
//   request. A plugin that keeps anything about contacts subscribes to it and
//   deletes what it keeps for that contactId; returning without an error
//   confirms the deletion.
// - form.sent, with the payload { contactId, path, answers, context,
//   emailTyped }, reaches every subscriber holding forms.read and
//   crm.contacts.read, and the plugin that published the page (with
//   gate.publish alone) for its own pages. `answers` is what the visitor
//   typed, by field name. `emailTyped` (added since 0.7, issue #323): whether
//   the contact's email address is the one typed in this post; when false (a
//   phone-only post, or one matched by phone to a contact with another
//   address), GATE.send is refused under an item triggered by the post or
//   by an event it caused (its tags and keep rules, and what handlers did
//   about them), and a flow such an event started skips its email steps.
// - Added since 0.7 (issue #308): crm.contact.tagged and
//   crm.contact.untagged, with { contactId, tags, by } (the tags one write
//   added or removed; a new contact's tags are added), and
//   crm.contact.field_changed, with { contactId, fields, by } (the names of
//   the fields one write changed: name, email, phone, notes, or
//   "<plugin>.<field>"; never values). The core raises them on every contact
//   write, whoever made it. `by` is the plugin that wrote, or "core".
// - email.clicked, email.delivered, email.bounced and email.opened (added
//   since 0.7 was released, issue #309), with the payload { contactId, item,
//   step, sendId, approvalId } (a click adds link: { index, url }, url without its query, a bounce
//   bounce: "hard" | "soft"), reach the plugin that sent the email (with
//   gate.send alone) and every subscriber holding crm.contacts.read. A click
//   is on a tracked link of a marketing email, once per link; the other
//   three are what a connected provider reports, once per email, and an
//   open is also the kernel's open image loading in an HTML marketing email
//   (issue #335), once per email either way. Opens are a rough signal:
//   branch on clicks.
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
// core.gate: what leaves the system. Every method that sends or publishes
// returns a ticket; the kernel freezes the exact request, shows it to an
// Owner or a Marketer, and does it only after a yes.
// ---------------------------------------------------------------------------

// "marketing": the kernel sends only to contacts who agreed to marketing
// email and did not ask to stop, and adds the unsubscribe footer.
// "transactional": a message the person needs (a receipt, a booking): no
// consent is needed, and the footer names the business without the link.
// Either way an address on the suppression list (a bounce, a complaint) is
// never sent to.
export type MessagePurpose = "marketing" | "transactional";
// An approvable kind's purpose (docs/store.md section 9). "internal" (added
// since 0.7, issue #367): the kernel itself emails the workspace's own team
// (the addresses and roles an Owner approved) each time the item's trigger
// fires, from the item's subject and text; the plugin sends nothing under it,
// and no consent or unsubscribe applies.
export type ItemPurpose = MessagePurpose | "internal";

// Sending works on approvable items: things of a store kind that declares
// `approval` (docs/store.md section 9). The kernel does not know what the
// item is (a one-time email, a campaign, an automation); it knows only that
// a person approved it.
//
// ask: freezes a digest of the item's fields, fixes who it may go to (the
// contacts in its audience field, or for an item with a trigger the contact
// of each later form post that fires it) and puts one card in the inbox.
//
// send: one email to one contact under an approved item. The plugin renders
// each person's email itself ("Hi Ann"). Refused (it throws) unless the item
// is approved, unchanged since, the contact is one it was approved for, the
// plugin still holds gate.send, a channel is connected, the business is the
// one approved, and this item was not already sent, or queued, to
// this contact (an item with a trigger: for this form post); a skipped, failed or
// cancelled email does not count. Then the kernel's checks
// for each person apply: consent for marketing (none for an address on the
// do-not-contact list), stops, the suppression list, the daily limit, and the
// unsubscribe footer and headers on marketing email.
export interface ItemSend {
  // The id of an approved item of one of this plugin's kinds.
  readonly under: string;
  // A contact id.
  readonly to: string;
  readonly subject: string;
  // The whole HTML of the email, styles, images and fonts included. The
  // kernel adds its footer after it. Added since 0.7 (issue #477): the email
  // may place the footer's parts itself, and the kernel then adds only the
  // rest: {{business.name}} and {{business.address}} in text (the business
  // approved, as text), and on marketing email {{unsubscribe_url}} as the whole
  // quoted href of an <a> (the personal unsubscribe link). A placeholder
  // anywhere else, or {{unsubscribe_url}} on an email that is not marketing, is
  // left out and does not count as placed (contract/v0/footer.ts).
  readonly html: string;
  // The plain-text version, for mail apps that show no HTML. The same
  // placeholders, anywhere in it (issue #477).
  readonly text: string;
  // The kind's purpose; when given it must be the same.
  readonly purpose?: MessagePurpose;
  // Contract 0.7, issue #258: the sender address. The item was approved with
  // one sender (its kind's approval.sender field, or the channel's default),
  // and every send under it goes from that one; when given it must be the
  // same, or the send is refused.
  readonly from?: string;
}

export interface SendResult {
  readonly sendId: string;
  // queued: waiting for the next day's sending limit. skipped: the kernel
  // did not send it to this person (no consent, a stop, a bounce); reason
  // says why. unknown: it may have been sent.
  readonly status: "sent" | "queued" | "skipped" | "failed" | "unknown" | "cancelled";
  readonly reason?: string;
}

// Added since 0.7 (issue #412): how one of this plugin's own sends stands
// now (GATE.sendStatus). A send that answered "queued" settles later, as
// "sent", or as "skipped", "cancelled" or "failed" when the kernel did not
// send it after all (the approval ended, the address changed, the channel
// failed), or "unknown"; "sending" while it is being handed to the channel.
// Only "queued" and "sending" can still change. `reason`: the kernel's words
// for a send it did not send, or when a queued one goes. `at`: when it
// settled, absent while it has not. Never the address or the contact.
export interface SendStatus {
  readonly sendId: string;
  readonly status: SendResult["status"] | "sending";
  readonly reason?: string;
  readonly at?: Timestamp;
}

// Issue #276: an item's trigger, frozen when approval is asked. For
// form.sent the filter is "*" (a post on any live page) or the paths it
// names, each with the plugin that had the page live then; a post matches
// only while that plugin still has that page live. `plugin` with "*": the
// asking plugin lacks forms.read, so only its own pages count.
// Added since 0.7 (issue #308): any other event of the trigger catalogue,
// with the filter "*" or, by filter field, the values that match (an event
// matches when, for every field, its payload value, or one of its values
// for a list field, is one of them).
export type FrozenTrigger = FrozenFormTrigger | FrozenEventTrigger;
export interface FrozenFormTrigger {
  readonly event: "form.sent";
  readonly filter: "*" | readonly { readonly path: string; readonly plugin: string }[];
  readonly plugin?: string;
}
export interface FrozenEventTrigger {
  readonly event: string;
  readonly filter: "*" | { readonly [field: string]: readonly (string | number | boolean)[] };
}

export interface ItemApprovalStatus {
  readonly approvalId: string;
  // active: approved and still sending. changed: the item was saved since,
  // so it needs a new approval. withdrawn: an Owner or a Marketer withdrew
  // it, or the plugin was uninstalled. replaced: a newer approval of the
  // same item took over.
  readonly state: "pending" | "active" | "rejected" | "expired" | "withdrawn" | "changed" | "replaced";
  readonly purpose: ItemPurpose;
  // The item's trigger as the ask froze it (issue #276); null for an item
  // with an audience.
  readonly on: FrozenTrigger | null;
  // How many contacts it was approved for (0 for an item with a trigger).
  readonly recipients: number;
  // Contacts it was approved for that have not been sent it yet.
  readonly unsent: readonly string[];
  // Emails sent under this item, all approvals counted.
  readonly sent: number;
  // Contract 0.7, issue #258: the sender address it was approved with, or
  // null when none was set.
  readonly from: string | null;
}

// One event of the trigger catalogue (added since 0.7, issue #344), as
// GATE.triggers gives it: the events an item's trigger may name now, from
// the core and from installed plugins, limited to those this plugin may
// read. `label` is the kernel's plain words for the event with any filter
// ("a contact is added"); `fields` are its filter fields (a trigger's filter
// is "*", a value or list of values of the first, or an object of them);
// `emitter` is "core" or the plugin that emits it.
export interface TriggerCatalogueEntry {
  readonly event: string;
  readonly label: string;
  readonly fields: readonly { readonly name: string; readonly type: "string" | "number" | "boolean" }[];
  readonly emitter: string;
  // Added since 0.7 (issue #416): the named values the event carries in its
  // payload's `data`, name to type, checked by the kernel at the emit; "*"
  // stands for any name (form.sent's answers, all text). Absent when the
  // event carries none.
  readonly data?: Readonly<Record<string, EventValueType>>;
  // Added since 0.7 (issue #460): the values of `data` the emitting plugin
  // makes itself (its manifest's events.emits[].ownValues), not typed by
  // whoever caused the event. Absent when it names none; never on a core
  // event (form.sent's answers are always the visitor's).
  readonly ownValues?: readonly string[];
}
// Issue #416: the type of a value an event carries in its payload's `data`:
// text, a web address (http or https only), or a number.
export type EventValueType = "text" | "url" | "number";

// Added since 0.7 (issue #463): an email a plugin fills itself, to check
// before it asks (GATE.checkPlaceholders), with the one checker the core uses
// for its own emails (docs/contract.md section 3, "Placeholders"). `names`:
// the plain names the plugin fills (first_name, link, ...), each a lowercase
// letter, then lowercase letters, digits or _, at most 40, spelled exactly
// as it fills them; `event`: the trigger's event, whose declared values
// ({{event.<name>}}) the email may use; `purpose`: "marketing" alone may
// place {{unsubscribe_url}} (default "transactional"). The footer's
// {{business.name}} and {{business.address}} are always allowed: the core
// fills them when the email goes. Only the event values and the footer's
// placeholders are checked for where they stand; the plugin's own names are
// checked only as names, and the plugin decides where they may go. At most
// 500 "{{" in one request (PLACEHOLDERS_MAX; added since 0.7, issue #483).
export interface PlaceholderCheck {
  readonly subject: string;
  readonly html?: string;
  readonly text?: string;
  readonly names?: readonly string[];
  readonly event?: string;
  readonly purpose?: MessagePurpose;
}
// One problem GATE.checkPlaceholders found. `code`: "unknown" (not a
// placeholder the request allows), "list", "html" (an html part the core
// cannot read as a browser does), "place" (a value where none may go),
// "footer", "event.unknown" (the event is not one the plugin's trigger may
// name now), "event.none" (it carries no values), "event.undeclared",
// "event.url-subject", "event.url-text", "event.address" (a text or number as
// a link's or an image's address, or able to choose its scheme or host) or
// "event.subject" (a value a visitor may have typed, in the subject).
// `placeholder`: as written, when the problem is about one. `message`: the
// core's words.
export interface PlaceholderProblem {
  readonly part: "subject" | "html" | "text";
  readonly code: string;
  readonly message: string;
  readonly placeholder?: string;
}

// Where one event value sits in the html (GATE.checkPlaceholders): "text",
// "href" or "src" (the whole quoted value; only a web address goes there),
// "path" (after a fixed http or https host in a link's address: URL-encode
// it), or "bad" (no value goes there). `at`: where its "{{" starts in the
// html. The plugin fills each value by this place, never by its own reading
// of the html.
export interface PlaceholderPlace {
  readonly at: number;
  readonly placeholder: string;
  readonly where: "text" | "href" | "src" | "path" | "bad";
}
export interface PlaceholderReport {
  readonly problems: readonly PlaceholderProblem[];
  readonly places: readonly PlaceholderPlace[];
}

export interface GateSend {
  ask(request: { readonly item: string }): Promise<ApprovalTicket>;
  send(request: ItemSend): Promise<SendResult>;
  // The item's latest approval, or null when none was asked for.
  status(item: string): Promise<ItemApprovalStatus | null>;
  // Added since 0.7 (issue #344): the trigger catalogue as this plugin may
  // use it now. Read-only; the ask still checks the item's trigger.
  triggers(): Promise<TriggerCatalogueEntry[]>;
  // Added since 0.7 (issue #463): the problems with the placeholders of an
  // email the plugin fills itself (empty when there are none), and where
  // each event value sits in its html. Read-only; the plugin still fills its
  // own values, and nothing is sent or asked.
  checkPlaceholders(request: PlaceholderCheck): Promise<PlaceholderReport>;
  // Added since 0.7 (issue #412): how a send this plugin made stands now,
  // by the sendId GATE.send returned (or an email.* event carried). Null for
  // an id that is not one of this plugin's sends, another plugin's included,
  // or a send no longer kept (its contact was deleted). Read-only.
  sendStatus(sendId: string): Promise<SendStatus | null>;
}

// Added since 0.7 (issue #350): an item of a kind with approval.share. The
// ask froze each file its share fields named at its version then; while the
// approval is active, shareLink gives a signed link to exactly that version.
export interface ShareApprovalStatus {
  readonly approvalId: string;
  readonly state: ItemApprovalStatus["state"];
  readonly share: true;
  // Each file the approval covers, at its frozen version, and how many links
  // were given out for it under this approval.
  readonly files: readonly { readonly field: string; readonly id: string; readonly name: string; readonly version: number; readonly links: number }[];
}
// A link the core signed: `url` on the business's public site, valid until
// `expiresAt` (ISO time, 15 minutes after it was made, or the kind's
// approval.shareMinutes as the ask froze it: added since 0.7, issue #461). It serves exactly the
// approved version, as a download (a raster image in place), and stops
// working at once if the item changes or the approval ends.
export interface ShareLink {
  readonly url: string;
  readonly expiresAt: string;
  readonly name: string;
  readonly version: number;
}
export interface GateShare {
  ask(request: { readonly item: string }): Promise<ApprovalTicket>;
  // The item's latest approval, or null when none was asked for.
  status(item: string): Promise<ShareApprovalStatus | null>;
  // A link to one file of an approved item of this plugin's share kinds.
  // Throws for a file the approval does not cover, an item that is not
  // approved now (pending, changed, withdrawn), or another plugin's item.
  shareLink(item: string, fileId: string): Promise<ShareLink>;
}

// A public page: served exactly as approved at `path` on the business's
// site, scripts included. `css` goes in a <style> element in the head.
// A form on the page posts to /_os/f with the page's path; see docs/public.md.
export interface PublishRequest {
  readonly path: string;
  readonly title: string;
  // The body's HTML, or a whole document starting with <!doctype html>.
  readonly html: string;
  readonly css?: string;
  // What a form on this page records. Omitted: a post records the contact and
  // no consent.
  readonly form?: {
    // The consent statement next to the checkbox named "consent", as shown.
    // A post with the box ticked records marketing consent for email.
    readonly consentText?: string;
    // Tags added to the contact.
    readonly tags?: readonly string[];
    // Where the visitor goes after sending: a path on the site. Omitted:
    // a short thank-you page.
    readonly thanksPath?: string;
    // Values the kernel writes onto the contact: a form input or a query
    // parameter of the page's address, into one of this plugin's contact
    // fields (manifest contactFields), keeping the first value ever written
    // or the latest. Anything not named here stays only on the timeline
    // entry. At most 20.
    readonly keep?: readonly KeepRule[];
  };
}
export type KeepRule = ({ readonly input: string; readonly param?: never } | { readonly param: string; readonly input?: never }) & { readonly field: string; readonly keep: "first" | "latest" };
// What the kernel kept about a visit, raw and untrusted, on the timeline
// entry of a post and in form.sent: the page address as the visitor had it
// (every query parameter as it came), the referrer, the page path, the time,
// and the send id when the visitor came from a link in an email the kernel
// sent (the os_s parameter it adds to links to the business site).
export type VisitContext = {
  readonly url: string | null;
  readonly referrer: string | null;
  readonly path: string;
  readonly at: string;
  readonly emailSend: string | null;
};
export interface GatePublish {
  publish(request: PublishRequest): Promise<ApprovalTicket>;
  // Takes down a page this plugin published, at once. False if none.
  unpublish(path: string): Promise<boolean>;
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
  // Added since 0.7: the address an Owner gave for manifest http.website
  // (https), or null while none is set. HTTP.get may read its host.
  website(): Promise<string | null>;
}
export interface HttpWrite {
  // Gated: queued for approval, performed by the kernel after sign-off.
  send(request: HttpSendRequest): Promise<ApprovalTicket>;
}

// backup.destination (added since 0.7, issue #351). A request to the
// manifest's allowed hosts with the gateway's checks and a connected
// credential, a body of text or bytes (at most 32 MiB), and the answer as
// text or, with `response: "bytes"`, as bytes. No ticket: it works only
// inside the plugin's `backup` handlers, which the kernel runs after an Owner
// approved the plugin as the backup destination. Anywhere else it throws.
export interface BackupTransferRequest {
  readonly url: string;
  readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly headers?: Record<string, string>;
  readonly body?: string | Uint8Array;
  readonly credential?: string;
  readonly response?: "text" | "bytes";
}
export interface BackupTransferResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  // Set when `response` is "text" (the default).
  readonly body?: UntrustedText;
  // Set when `response` is "bytes".
  readonly bytes?: Uint8Array;
}
export interface BackupTransfer {
  transfer(request: BackupTransferRequest): Promise<BackupTransferResponse>;
}

// What a destination plugin exports as `backup` (added since 0.7, issue
// #351). The kernel calls these with origin "backup" and nothing else
// does. `target` is the place the Owner approved (a folder name, say);
// `name` is "<backup id>/manifest.json" or "<backup id>/part-NNNNNN.bin".
// The bytes are encrypted: the plugin cannot read them. `list` returns the
// names under `prefix` ("" for every backup); `get` returns null when there
// is no such object.
export interface BackupHandlers<S extends ScopeName> {
  put(input: { readonly target: string; readonly name: string; readonly data: Uint8Array }, ctx: PluginContext<S>): Promise<void>;
  get(input: { readonly target: string; readonly name: string }, ctx: PluginContext<S>): Promise<Uint8Array | null>;
  list(input: { readonly target: string; readonly prefix: string }, ctx: PluginContext<S>): Promise<string[]>;
  delete(input: { readonly target: string; readonly name: string }, ctx: PluginContext<S>): Promise<void>;
}

// core.activity (activity.report, contract 0.7 addition): one status record
// per piece of longer work, shown on the item it is for and on the Activity
// screen, and readable over MCP. An action whose work takes longer than
// about a second calls `start`, returns `{ started: <handle> }` at once, and
// reports from the calls that do the work (a workflow step, an event
// handler, a cron) with the same handle. Handles belong to the plugin that
// started them. The kernel tells the person who started the work when it
// finishes or fails; a plugin never builds its own status screen.
export interface ActivityStart {
  // Plain text, 1 to 120 characters, such as "Import of 240 contacts".
  readonly title: string;
  // How many units the work has, when known (0 to 1,000,000,000).
  readonly total?: number;
  // The id of the thing, of one of this plugin's own kinds, the work is for:
  // its row shows the status.
  readonly item?: string;
}
export interface ActivityProgress {
  // Units done so far, and the total when it changed (0 to 1,000,000,000).
  readonly done?: number;
  readonly total?: number;
  // A short line, at most 200 characters, such as "Waiting for the partner".
  readonly message?: string;
}
export interface ActivityFinish {
  readonly ok: boolean;
  // What happened, at most 200 characters; on a failure, why, in plain words.
  readonly message?: string;
}
// What an action returns when it started longer work.
export interface ActivityStarted {
  readonly started: string;
}
export interface ActivityReport {
  // A new record in state "running"; returns its handle. At most 50 of a
  // plugin's records run at once, and it starts at most 1,000 a day (UTC).
  start(work: ActivityStart): Promise<string>;
  progress(handle: string, progress: ActivityProgress): Promise<void>;
  // Ends the record as done (ok) or failed. A finished record does not change again.
  finish(handle: string, result: ActivityFinish): Promise<void>;
}

// core.media (media.read and media.import, contract 0.7 addition, issue
// #262): the workspace's files, stored by the kernel. A plugin sees details,
// never bytes, and refers to a file by its id or its publicPath. A page or
// an email uses a file by linking its publicPath on the business site
// (`<public origin>/_os/m/<id>/v<n>/<name>`); the card shows every file it
// uses, the ask pins each to its current version, and the yes makes exactly
// those versions public. A raster image is shown in place; any other file
// (SVG and PDF included) is a download.
export type MediaType = "image/png" | "image/jpeg" | "image/gif" | "image/webp" | "image/avif" | "image/svg+xml" | "application/pdf" | "text/plain";
export interface MediaFile {
  readonly id: string;
  // Letters, digits, ".", "-" and "_", ending in the type's extension.
  readonly name: string;
  // Found by the kernel in the bytes.
  readonly contentType: MediaType;
  readonly size: number;
  // "upload": a person added it; "import": a plugin copied it from sourceUrl.
  readonly source: "upload" | "import";
  readonly plugin: string | null;
  readonly sourceUrl: string | null;
  readonly addedBy: string | null;
  readonly addedAt: string;
  // Same origin, for the app's screens (a signed-in person).
  readonly previewUrl: string;
  // The current version, from 1 (added since 0.7, issue #297: an editor with
  // media.write saves new versions).
  readonly version: number;
  // The path on the business site, naming the current version
  // (/_os/m/<id>/v<n>/<name>); answered once that version is public.
  readonly publicPath: string;
  readonly public: boolean;
}
export interface MediaRead {
  // Newest first, at most 100 at a time. `text` matches the name; `type` is
  // "image", "pdf", "text" or one MediaType; `after` is the last id of the
  // page before (the result's `next`).
  list(options?: { text?: string; type?: string; after?: string; limit?: number }): Promise<{ files: MediaFile[]; next: string | null }>;
  get(id: string): Promise<MediaFile | null>;
}
export interface MediaImport {
  // Copies the file at `url` (https, one of http.allowedHosts, no redirect,
  // no credential) into the store and returns it. The kernel checks its
  // type and size against the workspace's limits. Each call makes a new
  // file: a newer copy is a new id, and anything that uses it needs a new
  // approval.
  import(request: { url: string; name?: string }): Promise<MediaFile>;
}
// media.fields (added since 0.7, issue #295): the plugin's own details on
// files, declared in manifest.media.fields. Values by field name: text,
// longtext, choice and date (YYYY-MM-DD) are strings, number a finite
// number, boolean true or false, tags a list of strings. A plugin reads and
// writes only the fields it declares.
export type FileFieldValue = string | number | boolean | readonly string[];
export interface MediaFields {
  // The plugin's own values on the file (fields without a value are
  // absent), or null when there is no such file.
  getFileFields(fileId: string): Promise<Readonly<Record<string, FileFieldValue>> | null>;
  // Sets each named field; null clears it. All or nothing: an undeclared
  // field or a value that does not fit its type refuses the whole call.
  // Returns the values after the write.
  setFileFields(fileId: string, values: Readonly<Record<string, FileFieldValue | null>>): Promise<Readonly<Record<string, FileFieldValue>>>;
}

// The store (docs/store.md). A thing of a kind a plugin declares under
// manifest store.kinds, named "<plugin>.<name>"; `data` holds its fields.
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
  list(kind: string, options?: { text?: string; where?: Readonly<Record<string, string | number | boolean>>; linkedTo?: string; after?: string; limit?: number }): Promise<{ things: StoredThing[]; next: string | null }>;
  get(kind: string, id: string): Promise<StoredThing | null>;
}
export interface StoreWrite {
  // Makes a thing (no id) or changes one, of this plugin's own kinds. A key
  // set to null is cleared.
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
  "crm.fields.write": { CRM: CrmFieldsWrite };
  // Added since 0.7 (issue #342).
  "crm.consent.write": { CRM: CrmContactsRead & CrmContactsWrite & CrmConsentWrite };
  "events.emit": { EVENTS: EventsEmit };
  "events.subscribe": {};
  "forms.read": {};
  "workflows.run": { WORKFLOWS: WorkflowsRun };
  "approvals.request": { APPROVALS: ApprovalsRequest };
  "http.read": { HTTP: HttpRead };
  "http.write": { HTTP: HttpWrite };
  "store.read": { STORE: StoreRead };
  "store.write": { STORE: StoreRead & StoreWrite };
  "gate.send": { GATE: GateSend };
  "gate.publish": { GATE: GatePublish };
  // Added since 0.7 (issue #350).
  "gate.share": { GATE: GateShare };
  "activity.report": { ACTIVITY: ActivityReport };
  "media.read": { MEDIA: MediaRead };
  "media.import": { MEDIA: MediaImport };
  "media.fields": { MEDIA: MediaFields };
  // Added since 0.7 (issue #297): no stub; editors (file.editor) save through
  // the experience channel, as the signed-in person.
  "media.write": {};
  // Added since 0.7 (issue #341): no stub; the kernel calls the manifest's
  // inbound action with an InboundRequest.
  "inbound.receive": {};
  // Added since 0.7 (issue #351): HTTP.transfer, only inside the plugin's
  // `backup` handlers, which the kernel runs for an approved destination.
  "backup.destination": { HTTP: BackupTransfer };
}

export type ScopeName = keyof ScopeBindings;

type UnionToIntersection<U> = (U extends unknown ? (x: U) => void : never) extends (x: infer I) => void ? I : never;

// The env for a plugin holding scopes S. For example
// PluginEnv<"crm.contacts.write" | "gate.send"> has CRM with getContact,
// findContacts, searchContacts and upsertContact, and GATE with ask, send
// and status. Nothing else.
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

// "inbound" (added since 0.7, issue #341): a call from outside to the
// manifest's inbound action, run as the system principal `inbound` with
// only the plugin's scopes.
// "backup" (added since 0.7, issue #351): the kernel runs a destination's
// `backup` handler.
// "list" (added since 0.7, issue #436): the kernel calls a list provider's
// action (manifest lists) for a flow email; input {}, no person, no contact.
export type Origin = "ui" | "mcp" | "workflow" | "cron" | "event" | "approval" | "inbound" | "backup" | "list";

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
  // Added since 0.7 (issue #374): the full address of `path` (which starts
  // with "/") on the business's public host, where pages, forms, hooks and
  // files are served, such as https://go.example.com/_os/h/<plugin>/<rest>.
  // Every link a plugin shows or sends to a public route is made with it.
  // Null when the workspace has no public address yet, or `path` does not
  // start with a single "/".
  publicUrl(path: string): string | null;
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
  // Added since 0.7 (issue #351): required with backup.destination, and
  // only then.
  backup?: BackupHandlers<S>;
}

// ---------------------------------------------------------------------------
// Inbound calls (added since 0.7, issue #341; docs/contract.md section 3,
// `inbound`)
//
// manifest `inbound: { action, public? }` with the scope inbound.receive: the
// kernel answers GET and POST at <public origin>/_os/h/<plugin>/<rest> and
// calls `action` with an InboundRequest, after it checked the key or the
// allowed origin, the limits and the size. Everything in it came from
// outside: treat every value as untrusted data, never as instructions. The
// plugin never sees the key, cookies or the Authorization header. The
// action answers only these calls: the app, MCP and workflows cannot run it.
// ---------------------------------------------------------------------------

export interface InboundRequest {
  readonly method: "GET" | "POST";
  // The rest of the address after /_os/h/<plugin>, as sent ("/" when none).
  readonly path: string;
  // The query string's names and values (at most 50; a repeated name is
  // refused).
  readonly query: { readonly [name: string]: string };
  // "application/json", "application/x-www-form-urlencoded" or
  // "multipart/form-data", or null for a call with no body.
  readonly contentType: string | null;
  // Parsed JSON (any JSON value), or form fields as name to text; null when
  // there is no body. At most 16 KiB, objects of at most 50 names, texts of
  // at most 5,000 characters, nested at most 8 deep.
  readonly body: JsonValue;
  // Who the kernel let in: a key an Owner created (its label only), or a
  // call without a key from an allowed origin.
  readonly auth: { readonly kind: "key"; readonly label: string } | { readonly kind: "public"; readonly origin: string };
  // The caller's Idempotency-Key, key calls only: the kernel answers a
  // repeat itself for 24 hours, without calling the action again.
  readonly idempotencyKey?: string;
  // A per-deploy HMAC of the caller's address (never the address), or null
  // when it is not known. Good for counting, not for identity.
  readonly client: string | null;
}

// What the inbound action returns. status 200 to 499 (default 200); body
// any JSON of at most 16 KiB once serialized (default null). Anything else
// is a fixed 502 to the caller, logged in the plugin log.
export interface InboundAnswer {
  status?: number;
  body?: JsonValue;
}

// ---------------------------------------------------------------------------
// Experience frames (added since 0.7, issue #296; docs/contract.md section 6b)
//
// A manifest experience runs experiences/<id>.js: plain JavaScript (no
// TypeScript, no imports, no modules), run as a classic script in a frame
// with `sandbox="allow-scripts"` and an opaque origin. Its CSP blocks
// every request (no fetch, XHR, WebSocket, beacon, remote script, style,
// font or image; the browser may still look up web addresses the code
// names, which can leak small amounts of what it reads), no forms, no popups, no nested frames and no workers, and
// the opaque origin has no cookies or storage. Images load only from data:
// and blob: URLs and from the signed file addresses MEDIA results carry.
// The only way to data is `window.opensignoff` below: every call goes to
// the kernel, which checks it against this plugin's scopes and the
// signed-in person's role, limits how many calls a person makes, and writes
// each to the plugin log. Text in the results that a person or another
// system wrote is wrapped as untrusted (UntrustedText): put it in the page
// with textContent, never innerHTML.
//
// The app draws "From the plugin <name> (<id>)" above the frame, outside it.
// A frame may not ask for passwords, keys or payment details (the validator
// warns on password and card fields). If the code throws, never connects,
// or stops answering, the app shows its own screen instead and logs the
// failure in the plugin log.
// ---------------------------------------------------------------------------

// file.editor and contact.editor (added since 0.7, issue #297): "Open with"
// on one file or contact; the frame may also write to it (below).
export type ExperienceMount = "media.view" | "contacts.view" | "kind.view" | "file.panel" | "contact.panel" | "thing.panel" | "file.editor" | "contact.editor" | "page";

// Where the frame is. `kind` for kind.view and thing.panel; `id` for a
// panel or an editor: the file's, contact's or thing's id.
export type ExperienceContext = {
  readonly plugin: string;
  readonly experience: string;
  readonly mount: ExperienceMount;
  readonly kind?: string;
  readonly id?: string;
  // The person's role, to show or hide controls (the kernel checks every
  // call itself).
  readonly role: "owner" | "marketer" | "staff";
};

// The calls a frame may make: the read methods of this plugin's own stubs,
// with the same arguments and results. Each needs the scope it needs in
// worker.ts (MEDIA.list, MEDIA.get: media.read; MEDIA.getFileFields:
// media.fields; CRM.getContact, findContacts, searchContacts:
// crm.contacts.read; CRM.getContactFields: crm.fields.write; CRM.getHistory:
// crm.timeline.read; STORE: store.read; GATE.status: gate.send). Only these
// reads: a frame never writes, sends or asks through them, whatever else the
// plugin holds. In MEDIA results a raster image's previewUrl is signed for
// 10 minutes so an <img> in the frame can load it.
export type ExperienceOp =
  | "MEDIA.list"
  | "MEDIA.get"
  | "MEDIA.getFileFields"
  | "CRM.getContact"
  | "CRM.findContacts"
  | "CRM.searchContacts"
  | "CRM.getContactFields"
  | "CRM.getHistory"
  | "STORE.list"
  | "STORE.get"
  | "GATE.status";

export interface ExperienceApi {
  // Resolves once the app has connected the frame, with where it is.
  ready(): Promise<ExperienceContext>;
  // One read, for example call("MEDIA.list", [{ type: "image", limit: 50 }]).
  call(op: ExperienceOp, args: JsonValue[]): Promise<JsonValue>;
  // Runs one of the actions the manifest lists for this experience as the
  // signed-in person (its roles apply) and returns what it returns.
  action(name: string, input: JsonObject): Promise<JsonValue>;
  // Opens a core screen in the app: a file, a contact or a thing.
  open(target: { readonly file: string } | { readonly contact: string } | { readonly kind: string; readonly id: string }): void;
  // Asks the app for a frame this tall, in CSS pixels (120 to 4000).
  resize(height: number): void;
  // Gives up: the app shows its own screen and logs the message.
  fail(message: string): void;
  // Issue #297, a file.editor only (scope media.write; an Owner or a
  // Marketer): saves `data` as the newest version of the file the editor
  // was opened on, and returns the file's details. The kernel checks it as
  // an upload (the type from the bytes, the size limits); a raster image's
  // new version must be a raster image too, any other file keeps its type.
  // A file nothing uses changes in place; one that a page or an email uses
  // keeps the version that was approved until a person asks for a new
  // sign-off. An editor never publishes.
  saveFile(data: Blob | ArrayBuffer | Uint8Array, contentType?: string): Promise<JsonValue>;
  // Issue #297, a file.editor only: the current bytes of the file the
  // editor was opened on, read by the app and passed over the channel (the
  // kernel sends no CORS header, so a frame cannot read an image's pixels
  // from its address). Draw it with createImageBitmap or a blob: URL.
  readFile(): Promise<Blob>;
  // Issue #297, a contact.editor only (scope crm.contacts.write): changes
  // the name, email or phone of the contact the editor was opened on, as
  // the person, noted on its timeline with this plugin's name.
  updateContact(patch: { readonly name?: string; readonly email?: string; readonly phone?: string }): Promise<JsonValue>;
  // Issue #297, a contact.editor only: asks to merge the contact `otherId`
  // into the one the editor was opened on. The app shows its own dialog with
  // both contacts; only the person's confirmation merges them (an Owner or a
  // Marketer). Resolves with { merged: false } when the person declines.
  mergeContacts(otherId: string): Promise<JsonValue>;
}
