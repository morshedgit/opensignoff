// The shell's only way to talk to the kernel. docs/shell.md section 4
// documents these routes; the kernel serves them (worker/kernel/api.ts) and
// the test fixture (scripts/fixtures/fake-kernel.ts) answers the same API.
import type { ApprovalItem, ApprovalState, ContactMessage, HttpSendRequest } from "../../contract/v0/types.ts";
import { CONTRACT_DIGEST, CONTRACT_HEADER } from "../../contract/digest.ts";
import type { TemplateVar } from "./template.ts";
import type { SegmentRule } from "./segment-rule.ts";

// A transactional class's title and description are the plugin's text.
export type MessagePurpose = { readonly kind: "marketing" } | { readonly kind: "transactional"; readonly class: string; readonly title: string; readonly description: string };
// recordedBy: the workspace user who recorded it, with their name (PR #175).
export type ConsentRecorder = { readonly userId: string; readonly name: string | null } | null;
export type MessageConsent =
  | { readonly valid: true; readonly basis: "express"; readonly consentId: string; readonly givenAt: string; readonly source: string; readonly how: string; readonly confirmedAt: string | null; readonly recordedBy?: ConsentRecorder }
  | { readonly valid: true; readonly basis: "implied"; readonly consentId: string; readonly givenAt: string; readonly source: string; readonly how: string; readonly expiresAt: string; readonly recordedBy?: ConsentRecorder };

export type PluginSummary = {
  readonly name: string;
  readonly displayName: string;
  readonly version: string;
};

// GET /api/plugins/:name/ui. `ui` is the plugin's ui.json as stored; the
// shell validates it again before rendering.
export type PluginUi = PluginSummary & { readonly ui: unknown };

// A bundle as validate.ts takes it: relative path to file text.
export type BundleFiles = Record<string, string>;

// An approval asset carries a URL the shell can load, served by the kernel.
export type ShellApprovalItem =
  | Exclude<ApprovalItem, { kind: "asset" }>
  | { readonly kind: "asset"; readonly label: string; readonly assetId: string; readonly url: string; readonly contentType: string };

// What the approver is asked to sign off, as raw material. The shell builds
// every view from this and never shows a summary in its place (risk 3).
export type ApprovalPayload =
  // notify.contact: the exact message the kernel will send.
  | {
      readonly kind: "contact_message";
      readonly message: ContactMessage;
      readonly recipient: { readonly contactId: string; readonly name: string | null; readonly email: string | null; readonly phone: string | null };
      // Contract 0.3 (issues #157, #161): what the message is for, and the
      // consent a marketing message relies on (null for a transactional one),
      // both as the kernel found them when the ticket was created.
      readonly purpose: MessagePurpose;
      readonly consent: MessageConsent | null;
      // Contract 0.4 (issue #159): the template the kernel rendered the
      // message from, and each placeholder's value. The card renders it
      // again and offers Approve only when that gives `message`.
      readonly template?: { readonly subject?: string; readonly body: string; readonly vars: readonly TemplateVar[] };
      // Issue #190: for an email, the footer opensignoff adds (the business as
      // it was when the ticket was made) and the subject used when the
      // message has none. The send is refused if the business changed since.
      // Issue #199: for a marketing text message, the opt-out line it ends
      // with (fallbackSubject null); refused if the business name changed.
      readonly footer?: { readonly business: { readonly name: string; readonly address: string } | null; readonly text: string; readonly fallbackSubject: string | null };
      // Contract 0.4 (issue #167): the message named an automation whose
      // approval did not cover it; `reason` is the kernel's text.
      readonly automation?: { readonly name: string; readonly reason: string };
    }
  // kernel.automation (issue #167): turning on an automation. Everything it
  // covers is here: the trigger, the workflow's steps, every exact message,
  // the daily cap and the end date. `sameAsInstalled` and `replaces` are set
  // only while the ticket waits.
  | AutomationPayload
  // kernel.campaign (issue #160): one message to a frozen list of contacts.
  | CampaignPayload
  // http.write: the exact request the gateway will send. The secret is never
  // included; `credential` only names it.
  | { readonly kind: "http_send"; readonly request: HttpSendRequest }
  // approvals.request: the plugin's items (text, link, diff, asset).
  | { readonly kind: "request"; readonly title: string; readonly items: readonly ShellApprovalItem[] }
  // Kernel install and upgrade: the full bundles. The shell diffs them and
  // reads consent text from its own copy of contract/v0/scopes.json.
  // `keptData` (issue #166): a reinstall over the kept database of an
  // uninstalled plugin of the same name, and whether it restores it.
  | { readonly kind: "plugin_install"; readonly next: BundleFiles; readonly keptData?: KeptDataLabel }
  // Kernel uninstall (issue #166). The live facts (pages, waiting sign-offs,
  // runs, keys) are present only while the ticket waits.
  | {
      readonly kind: "plugin_uninstall";
      readonly fromVersion: string;
      readonly deleteData: boolean;
      readonly keepDays: number;
      readonly installedVersion?: string | null;
      readonly sameVersion?: boolean;
      readonly livePages?: readonly string[];
      readonly pendingTickets?: number;
      readonly runningWorkflows?: number;
      readonly credentials?: readonly string[];
    }
  // `rollback` is set by the kernel when the update restores an earlier
  // version's code (MCP rollback_plugin). `newerMigrations` are the applied
  // migrations the restored code was not written for; they stay applied.
  // `affectedPages` (issue #76): the live pages that place a form this
  // update removes. Present only when there are some.
  | { readonly kind: "plugin_upgrade"; readonly installed: BundleFiles; readonly next: BundleFiles; readonly rollback?: RollbackLabel; readonly affectedPages?: readonly AffectedPage[] }
  // pages.publish (docs/kernel.md section 14): the page exactly as it will be
  // served and the page live at that path now. Only from GET
  // /api/approvals/:id; the list carries page_publish_summary instead.
  | PagePublishPayload
  // The inbox list's stand-in for a page sign-off (issue #93). The card
  // loads the full payload when it is opened; Approve is never offered here.
  | { readonly kind: "page_publish_summary"; readonly url: string; readonly path: string; readonly title: string };

export type AffectedPage = { readonly path: string; readonly forms: readonly string[] };

// Issue #167. The texts, titles and descriptions are the plugin's.
export type AutomationTriggerLabel = { readonly action: string } | { readonly event: string } | { readonly cron: string };
export type AutomationMessageLabel = { readonly action: string; readonly channel: "email" | "sms"; readonly subject?: string; readonly body?: string; readonly template?: { readonly subject?: string; readonly body: string }; readonly messageClass?: string };
export type AutomationStep = { readonly sleep: string } | { readonly call: string };
export type AutomationPayload = {
  readonly kind: "automation";
  readonly automation: string;
  readonly title: string;
  readonly description: string;
  readonly workflow: string;
  readonly trigger: AutomationTriggerLabel;
  readonly steps: readonly AutomationStep[];
  readonly messages: readonly AutomationMessageLabel[];
  readonly messageClasses: readonly { readonly name: string; readonly title: string; readonly description: string }[];
  readonly dailyCap: number;
  readonly endsAt: string;
  readonly pluginVersion: string;
  readonly sameAsInstalled?: boolean;
  readonly replaces?: { readonly approvalId: string; readonly state: string; readonly dailyCap: number; readonly endsAt: string };
};
// Issue #160. `samples` are the message rendered for the first few frozen
// recipients (from the name and address they were frozen with); the card
// renders the template again from each sample's values and offers Approve
// only when it matches. `recipientsDigest` is the kernel's hash of the
// frozen list (ids, addresses, names), so the approval covers exactly it.
export type CampaignExcluded = { readonly noAddress: number; readonly suppressed: number; readonly doNotContact: number; readonly noConsent: { readonly none: number; readonly withdrawn: number; readonly pending: number; readonly expired: number } };
export type CampaignPayload = {
  readonly kind: "campaign";
  readonly campaignId: string;
  readonly name: string;
  readonly channel: "email" | "sms";
  readonly purpose: { readonly kind: "marketing" };
  readonly template: { readonly subject?: string; readonly body: string };
  readonly segment: { readonly id: string; readonly name: string; readonly rule: SegmentRule; readonly description: readonly string[] };
  readonly audience: { readonly recipients: number; readonly frozen: number; readonly removed: number; readonly matched: number; readonly excluded: CampaignExcluded; readonly templateRefused: number; readonly evaluatedAt: string };
  readonly recipientsDigest: string;
  readonly samples: readonly { readonly contactId: string; readonly name: string | null; readonly address: string; readonly message: { readonly subject?: string; readonly body: string } | null; readonly vars: readonly TemplateVar[] }[];
  readonly business: { readonly name: string; readonly address: string } | null;
  readonly footer?: { readonly business: { readonly name: string; readonly address: string } | null; readonly text: string; readonly fallbackSubject: string | null };
  readonly openTracking: { readonly on: boolean; readonly active: boolean };
  readonly limits: { readonly campaignRecipients: number; readonly refusal: string | null; readonly dailyMessages: number; readonly days: number };
  readonly channelConnected: boolean;
  // Issue #214: of the recipients frozen with the campaign, how many relied
  // on consent a workspace user recorded through an MCP client, per
  // recorder. `name` is that user's own text (null when the user is gone).
  // Left out when there are none.
  readonly consentThroughMcp?: readonly { readonly userId: string; readonly name: string | null; readonly recipients: number }[];
};
// GET /api/campaigns and /api/campaigns/:id. Name and message were written
// by a workspace user: shown as text.
export type CampaignState = "pending" | "sending" | "done" | "stopped" | "rejected" | "expired" | "withdrawn" | "failed";
export type CampaignRecipientStatus = "queued" | "sending" | "sent" | "skipped" | "failed" | "unknown" | "cancelled";
export type CampaignInfo = {
  readonly campaignId: string;
  readonly approvalId: string | null;
  readonly name: Wrapped;
  readonly channel: "email" | "sms";
  readonly message: { readonly subject?: Wrapped; readonly body: Wrapped };
  readonly openTracking: { readonly on: boolean; readonly active: boolean };
  readonly state: CampaignState;
  readonly reason: string | null;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly approvedBy: string | null;
  readonly approvedAt: string | null;
  readonly stoppedBy: string | null;
  readonly finishedAt: string | null;
  readonly waitingUntil: string | null;
  readonly counts: Readonly<Record<CampaignRecipientStatus, number>> & { readonly total: number };
};
export type CampaignRecipientInfo = { readonly contactId: string; readonly name: Wrapped | null; readonly address: string; readonly status: CampaignRecipientStatus; readonly reason: string | null; readonly at: string | null };

// GET /api/plugins/:name/automations.
export type AutomationInfo = {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly workflow: string;
  readonly trigger: AutomationTriggerLabel;
  readonly steps: readonly AutomationStep[];
  readonly messages: readonly AutomationMessageLabel[];
  readonly current: { readonly approvalId: string; readonly state: "active" | "paused" | "stopped" | "ended"; readonly dailyCap: number; readonly endsAt: string; readonly approvedBy: string; readonly approvedAt: string; readonly sentToday: number; readonly sameAsInstalled: boolean; readonly covers: boolean } | null;
  readonly pendingApprovalId: string | null;
};

export type PageLink =
  | { readonly kind: "same-site"; readonly path: string }
  | { readonly kind: "off-site"; readonly url: string; readonly host: string }
  | { readonly kind: "mailto"; readonly url: string }
  | { readonly kind: "tel"; readonly url: string };

export type PageHiddenCharacter = { readonly field: string; readonly line: number; readonly column: number; readonly marker: string };

export type PagePublishPayload = {
  readonly kind: "page_publish";
  readonly url: string;
  readonly path: string;
  readonly title: string;
  readonly description: string | null;
  readonly document: string;
  readonly fragment: string;
  readonly css: string;
  readonly links: readonly PageLink[];
  readonly offSiteHosts: readonly string[];
  readonly sameSiteNotPublished: readonly string[];
  readonly assets: readonly { readonly assetId: string; readonly contentType: string; readonly sha256: string }[];
  // `declaration` is the installed manifest's form (Owners only; other
  // viewers get the id alone), or null when the installed version does not
  // declare it.
  readonly forms: readonly { readonly id: string; readonly declaration?: Record<string, unknown> | null }[];
  readonly businessIdentity?: { readonly name: string; readonly address: string };
  readonly live: {
    readonly plugin: string;
    readonly title: string;
    readonly description: string | null;
    readonly fragment: string;
    readonly css: string;
    readonly document: string;
    readonly approvalId: string;
    readonly publishedAt: string;
  } | null;
  // At most 200 listed; hiddenCharacterCount is the total.
  readonly hiddenCharacters: readonly PageHiddenCharacter[];
  readonly hiddenCharacterCount: number;
  readonly preview: string;
};

// GET /api/pages: the live public pages.
export type LivePageInfo = {
  readonly path: string;
  readonly url: string | null;
  readonly plugin: string;
  readonly title: string;
  readonly publishedAt: string;
  readonly approvalId: string;
  readonly approvedBy: string;
  readonly forms: readonly string[];
};
export type LivePages = { readonly publicOrigin: string | null; readonly pages: readonly LivePageInfo[] };

// GET /api/pages/previews (Owner or Marketer): the unexpired one-hour draft
// previews the caller may open. `preview` is the kernel's preview route.
export type DraftPreviewInfo = {
  readonly id: string;
  readonly plugin: string;
  readonly path: string;
  readonly createdBy: string | null;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly preview: string;
};

// The business name and address shown under every consent form. Null until
// an Owner sets them.
export type BusinessIdentity = { readonly name: string; readonly address: string; readonly updatedAt: string; readonly updatedBy: string };

// GET and POST /api/settings/email (issues #156, #214). `sender` is what
// every email is sent from: null until an Owner sets it. `carrier` is what
// would carry an email now: "plugin:<name>" for the provider plugin an Owner
// picked, "cloudflare-email", "test-email" on a test deploy, or null when no
// email can be sent. `connected` says only whether the deploy has the
// Cloudflare Email Service binding.
export type EmailSender = { readonly fromAddress: string; readonly fromName: string | null; readonly replyTo: string | null; readonly updatedAt: string; readonly updatedBy: string };
export type EmailSettings = { readonly sender: EmailSender | null; readonly connected: boolean; readonly carrier?: string | null };

// A contact as GET /api/contacts lists it. The name was written by a plugin
// or a visitor, so it comes wrapped as untrusted text.
export type ContactSummary = {
  readonly id: string;
  readonly name: { readonly kind: "untrusted_text"; readonly text: string; readonly source: string } | null;
  readonly email: string | null;
  readonly phone: string | null;
  readonly updatedAt: string;
  // Contract 0.4 (issue #168): details installed plugins keep on the
  // contact. Display name, title and value are plugin text.
  readonly fields?: readonly ContactFieldInfo[];
  // Only in the list (issue #221): the channels a marketing message may go
  // to now, by the send path's own checks, and whether the person asked to
  // stop on at least one channel.
  readonly marketing?: ContactMarketing;
};
export type ContactMarketing = { readonly channels: readonly ("email" | "sms")[]; readonly withdrawn: boolean };
// The list asks for at most this many contacts, the kernel's own maximum;
// they are the most recently changed ones (GET /api/contacts).
export const CONTACT_LIST_MAX = 100;
export type ContactFieldInfo = {
  readonly plugin: string;
  readonly displayName: { readonly kind: "untrusted_text"; readonly text: string; readonly source: string };
  readonly name: string;
  readonly title: { readonly kind: "untrusted_text"; readonly text: string; readonly source: string };
  readonly type: "text" | "number" | "boolean" | "date" | "choice";
  readonly value: { readonly kind: "untrusted_data"; readonly value: unknown; readonly source: string };
  readonly updatedAt: string;
};

// A contact's page (issue #218). `consent` is the decision a send relies on,
// per channel, as GET /api/contacts/:id/consent answers it. `withdrawal` is
// the stop that stands (how it was made is the kernel's own reason, who
// recorded it a workspace user or null), and `suppressions` the suppression
// list's entries for the contact's address on that channel, each with the
// kernel's words; an entry's id is sent to an Owner only. `noAddress` is the
// kernel's sentence for why the contact has no address on the channel that
// a message can go to and "agreed" can be recorded for (none, or a phone
// number the kernel cannot put in full international form); null when it
// has one.
export type ContactConsentState = MessageConsent | { readonly valid: false; readonly status: "none" | "withdrawn" | "pending" | "expired" | "do_not_contact"; readonly at: string | null };
export type ContactStop = { readonly at: string; readonly how: string; readonly recordedBy: ConsentRecorder };
export type SuppressionReason = "hard_bounce" | "complaint" | "stop";
export type ContactSuppression = { readonly id?: string; readonly reason: SuppressionReason; readonly text: string; readonly since: string };
export type ChannelConsent = { readonly consent: ContactConsentState; readonly withdrawal: ContactStop | null; readonly suppressions: readonly ContactSuppression[]; readonly noAddress: string | null };
export type ContactConsent = { readonly email: ChannelConsent; readonly sms: ChannelConsent };
// What a person may type for a contact in the app: a field left out keeps
// what is stored.
export type ContactFieldsInput = { readonly name?: string; readonly email?: string; readonly phone?: string };
// The suppression list (GET /api/suppressions, Owner only). `address` is null
// once its contact was deleted on request; `text` is the kernel's sentence
// for the reason; the contact's name is a person's or a plugin's text.
export type SuppressionInfo = {
  readonly id: string;
  readonly channel: "email" | "sms";
  readonly address: string | null;
  readonly reason: SuppressionReason;
  readonly text: string;
  readonly source: string;
  readonly createdAt: string;
  readonly contact: { readonly id: string; readonly name: string | null } | null;
};

// The do-not-contact list (issue #189): the Owner types an address, the kernel
// says whether it is listed. Never a list of addresses.
export type DoNotContactEntry = { readonly channel: "email" | "sms"; readonly listed: boolean; readonly addedAt: string | null };
export type DoNotContactRemoval = { readonly id: string; readonly channel: "email" | "sms"; readonly listedAt: string; readonly removedBy: string; readonly removedByName: string | null; readonly removedAt: string };

// Segments (issue #158, docs/kernel.md section 24). Name and rule were
// written by people or plugins: shown as text.
type Wrapped = { readonly kind: "untrusted_text"; readonly text: string; readonly source: string };
export type SegmentFieldInfo = {
  readonly key: string;
  readonly plugin: string;
  readonly displayName: Wrapped;
  readonly title: Wrapped;
  readonly type: "text" | "number" | "boolean" | "date" | "choice";
  readonly options?: readonly Wrapped[];
};
export type SegmentInfo = {
  readonly id: string;
  readonly name: Wrapped;
  readonly rule: { readonly kind: "untrusted_data"; readonly value: SegmentRule; readonly source: string };
  readonly description: readonly Wrapped[];
  readonly plugin: string | null;
  readonly createdBy: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
};
export type SegmentAudienceInfo = {
  readonly channel: "email" | "sms";
  readonly matched: number;
  readonly sendable: number;
  readonly excluded: { readonly noAddress: number; readonly suppressed: number; readonly doNotContact: number; readonly noConsent: { readonly none: number; readonly withdrawn: number; readonly pending: number; readonly expired: number } };
};
export type SegmentCountInfo = {
  readonly count: number;
  readonly audience: SegmentAudienceInfo | null;
  readonly evaluatedAt: string;
  readonly sample: readonly { readonly id: string; readonly name: Wrapped | null }[];
};

// A contact deletion on request (issue #163). No personal detail: who, when,
// counts, and per plugin whether it confirmed.
export type ContactDeletionStatus = "waiting" | "confirmed" | "failed" | "not_subscribed" | "kept_data";
export type ContactDeletionInfo = {
  readonly id: string;
  readonly deletedBy: string;
  readonly deletedAt: string;
  readonly counts: { readonly timelineEntries: number; readonly deals: number; readonly consentRecords: number; readonly approvalsWithdrawn: number; readonly sendsEnded?: number; readonly approvalsCleaned: number };
  readonly plugins: readonly { readonly plugin: string; readonly status: ContactDeletionStatus; readonly updatedAt: string }[];
  readonly warning?: string;
};

// GET /api/settings/sending (issue #164). `changes` (newest first) is sent
// to Owners only.
export type SendingSettingName = "campaignRecipients" | "dailyMessages" | "pendingPerPlugin";
export type SendingLimitChange = { readonly at: string; readonly by: string; readonly byName: string | null; readonly setting: SendingSettingName; readonly from: number; readonly to: number; readonly raised: boolean };
export type SendingLimits = {
  readonly settings: Readonly<Record<SendingSettingName, number>> & { readonly updatedAt: string | null; readonly updatedBy: string | null };
  readonly sentToday: number;
  readonly changes?: readonly SendingLimitChange[];
};

export type RollbackLabel = { readonly restoredVersion: string; readonly fromVersion: string; readonly newerMigrations: readonly string[] };

// The workspace user who asked for an ad-hoc sign-off, from the kernel's
// users table. `you` is true when the signed-in user asked for it.
export type Requester = { readonly userId: string; readonly email: string | null; readonly name: string | null; readonly role: string | null; readonly you: boolean; readonly disabled?: boolean };

export type ShellApproval = {
  readonly approvalId: string;
  readonly state: ShellApprovalState;
  // Scope that created it; null for kernel actions (install, upgrade).
  readonly scope: string | null;
  // Plugin that asked; for install and upgrade, the plugin being installed.
  readonly plugin: PluginSummary;
  readonly createdAt: string;
  readonly decidedAt?: string;
  readonly decidedBy?: { readonly userId: string };
  readonly comment?: string;
  // Who asked for the sign-off: a workspace user over MCP (plugin "core"), or
  // the person whose plugin action called APPROVALS.request.
  readonly requestedBy?: Requester;
  // Who ran the plugin action that queued this gated send (issue #52). Shown
  // as "Action run by"; it does not block anyone from approving.
  readonly runBy?: Requester;
  readonly payload: ApprovalPayload;
  // An approved ticket whose action then failed (issue #50). `reason` is kernel
  // text; `detail` is quoted data.
  readonly failure?: { readonly reason: string; readonly detail?: { readonly kind: "untrusted_text"; readonly text: string; readonly source: string } };
  // An approved send waiting for the daily sending limit (issue #164): it
  // goes out after this time (UTC). Nothing has been sent yet.
  readonly deferredUntil?: string;
  // Kernel text: why the kernel withdrew the ticket (issue #166).
  readonly withdrawnReason?: string;
};

// The contract's states plus the kernel's "withdrawn" (issue #166): the
// ticket's plugin was uninstalled before anyone decided it.
export type ShellApprovalState = ApprovalState | "withdrawn";

// GET /api/kept-data (Owner): the databases uninstalled plugins left behind.
export type KeptDataInfo = { readonly name: string; readonly displayName: string; readonly version: string; readonly uninstalledAt: string; readonly deleteAfter: string; readonly uninstalledBy: string };

// The kept-data part of an install sign-off (issue #166). `choice` is null
// when the request was made before the plugin's data was kept. `exists` and
// the rest are read live while the ticket waits; a decided ticket has only
// `choice`.
export type KeptDataLabel = { readonly choice: "restore" | "clean" | null; readonly exists?: boolean; readonly version?: string; readonly uninstalledAt?: string; readonly deleteAfter?: string; readonly displayName?: string; readonly author?: string | null; readonly sameCode?: boolean; readonly missedDeletions?: { readonly count: number; readonly dates: readonly string[] } };

export type Decision = "approve" | "reject" | "request_changes";
// `view`: "decide" (default) lists what the user may decide; "requested"
// lists, read only, what they asked for or what their plugin action queued
// (issue #52).
export type ApprovalFilter = { readonly state?: ShellApprovalState | "all"; readonly plugin?: string; readonly view?: "decide" | "requested" };

// Identity (docs/kernel.md section 2). Owner, Marketer or Staff.
export type Role = "owner" | "marketer" | "staff";
// `active`: has a password and is not disabled. `disabled`: an Owner turned
// the account off. Neither: invited, has not set a password yet.
export type WorkspaceUser = {
  readonly id: string;
  readonly email: string;
  readonly name: string;
  readonly role: Role;
  readonly createdAt: string;
  readonly active: boolean;
  readonly disabled: boolean;
};
// A one-time code from the kernel: an invite token or an MCP token. Shown
// once and never stored by the shell.
export type Invite = { readonly user: WorkspaceUser; readonly inviteToken: string; readonly expiresAt: string };
export type McpTokenInfo = { readonly id: string; readonly userId: string; readonly label: string; readonly createdBy: string; readonly createdAt: string; readonly lastUsedAt: string | null; readonly revokedAt: string | null };
export type SetupInput = { readonly token: string; readonly email: string; readonly name: string; readonly password: string };

// The store (docs/store.md). Text a person or a plugin wrote arrives
// wrapped ({ kind: "untrusted_text" } or "untrusted_data").
export type KindFieldInfo = { key: string; name: string; title: string; type: "text" | "longtext" | "html" | "number" | "boolean" | "choice" | "date" | "link" | "json"; required?: boolean; options?: string[]; to?: string; plugin?: string; description?: string };
export type KindInfo = { name: string; title: string; plural: string; owner?: string; description?: string; fields: readonly KindFieldInfo[] };
export type ThingInfo = { id: string; kind: string; owner: string; name: unknown; data: Record<string, unknown>; revision: number; updatedAt: string; updatedBy: string | null };
export type ThingRead = { thing: ThingInfo; links: { field: string; id: string; kind: string; name: unknown }[]; linkedFrom: { id: string; kind: string; field: string }[] };

export interface KernelClient {
  // The signed-in user. Rejects with status 401 when nobody is signed in.
  me(): Promise<WorkspaceUser>;
  // Each of these sets or clears the session cookie (HttpOnly; the shell
  // never sees the session token).
  login(email: string, password: string): Promise<WorkspaceUser>;
  logout(): Promise<void>;
  setup(input: SetupInput): Promise<WorkspaceUser>;
  acceptInvite(token: string, password: string): Promise<WorkspaceUser>;
  // Owner only.
  listUsers(): Promise<WorkspaceUser[]>;
  inviteUser(input: { email: string; name: string; role: Role }): Promise<Invite>;
  reissueInvite(userId: string): Promise<Invite>;
  // Ends every session of the user and revokes their MCP tokens.
  disableUser(userId: string): Promise<{ user: WorkspaceUser; sessionsEnded: number; tokensRevoked: number }>;
  // Clears a disable. Old sessions and tokens stay ended.
  enableUser(userId: string): Promise<WorkspaceUser>;
  listMcpTokens(): Promise<McpTokenInfo[]>;
  createMcpToken(userId: string, label: string): Promise<{ token: string; info: McpTokenInfo }>;
  revokeMcpToken(id: string): Promise<void>;
  listPlugins(): Promise<PluginSummary[]>;
  getPluginUi(plugin: string): Promise<PluginUi>;
  // Issue #166, Owner only. Asks for an uninstall: resolves with the ticket
  // id; nothing changes until an Owner approves it in the inbox.
  requestUninstall(plugin: string, deleteData: boolean): Promise<{ approvalId: string }>;
  listKeptData(): Promise<readonly KeptDataInfo[]>;
  deleteKeptData(plugin: string): Promise<void>;
  // Query and command actions alike. Resolves with the action's result.
  runAction(plugin: string, action: string, input: Record<string, unknown>): Promise<unknown>;
  listApprovals(filter?: ApprovalFilter): Promise<ShellApproval[]>;
  // One ticket in full (issue #93): the inbox opens a page sign-off with it.
  getApproval(approvalId: string): Promise<ShellApproval>;
  // Public pages (docs/kernel.md section 14). Unpublish: Owner or Marketer;
  // the identity is read by anyone and set by an Owner.
  listPages(): Promise<LivePages>;
  listDraftPreviews(): Promise<readonly DraftPreviewInfo[]>;
  unpublishPage(path: string): Promise<{ path: string; plugin: string }>;
  getBusinessIdentity(): Promise<BusinessIdentity | null>;
  setBusinessIdentity(input: { name: string; address: string }): Promise<BusinessIdentity>;
  // The sender of every email (issue #214): read by anyone, set by an Owner.
  // A save replaces all three values, so the form sends all three.
  getEmailSettings(): Promise<EmailSettings>;
  setEmailSender(input: { fromAddress: string; fromName: string; replyTo: string }): Promise<EmailSettings>;
  // Contacts (issue #163). Any role lists them; only an Owner deletes one on
  // request, and only an Owner reads the deletions.
  findContacts(text?: string): Promise<readonly ContactSummary[]>;
  // Contacts in the app (issue #218). Any role adds a contact and corrects
  // one by its id. Adding never changes a contact: when the email or the
  // phone finds one, `created` is false, `contact` is the one that is
  // already there, untouched, and `matched` says what found it. Any role
  // reads a contact and its consent; recording follows the kernel's rules (a
  // stop: any role; "agreed": an Owner or a Marketer, and after a stop an
  // Owner). Only an Owner changes the email or phone of a contact who asked
  // to stop on that channel: a Marketer or Staff is refused, and
  // `phoneKept` says that a number of theirs, the stored one written another
  // way, was left as it is stored.
  addContact(input: ContactFieldsInput): Promise<{ contact: ContactSummary; created: boolean; matched: readonly ("email" | "phone")[] }>;
  updateContact(contactId: string, input: ContactFieldsInput): Promise<{ contact: ContactSummary; changed: boolean; phoneKept?: boolean }>;
  getContact(contactId: string): Promise<ContactSummary>;
  getContactConsent(contactId: string): Promise<ContactConsent>;
  recordConsent(contactId: string, channel: "email" | "sms", basis: "express" | "withdrawn"): Promise<void>;
  // The suppression list, Owner only. Removing an entry gives no consent.
  listSuppressions(): Promise<readonly SuppressionInfo[]>;
  removeSuppression(id: string): Promise<void>;
  deleteContact(contactId: string): Promise<ContactDeletionInfo>;
  listContactDeletions(): Promise<readonly ContactDeletionInfo[]>;
  // The do-not-contact list (issue #189), Owner only.
  checkDoNotContact(address: string): Promise<readonly DoNotContactEntry[]>;
  removeDoNotContact(address: string): Promise<readonly DoNotContactEntry[]>;
  listDoNotContactRemovals(): Promise<readonly DoNotContactRemoval[]>;
  // Segments (issue #158): anyone lists and counts them; an Owner or a
  // Marketer saves and deletes them.
  listSegments(): Promise<{ segments: readonly SegmentInfo[]; fields: readonly SegmentFieldInfo[] }>;
  // The store (docs/store.md): every kind, the same calls. Anyone reads; an
  // Owner or a Marketer saves, deletes, sends a campaign and asks to publish
  // a page.
  listKinds(): Promise<readonly KindInfo[]>;
  listThings(kind: string, o?: { text?: string; after?: string }): Promise<{ things: readonly ThingInfo[]; next: string | null }>;
  getThing(kind: string, id: string): Promise<ThingRead>;
  saveThing(kind: string, input: { id?: string; name?: string; data?: Record<string, unknown>; revision?: number }): Promise<ThingRead>;
  deleteThing(kind: string, id: string): Promise<void>;
  sendCampaignThing(id: string): Promise<{ campaignId: string; recipients: number; ticket: { approvalId: string } }>;
  publishPageThing(id: string): Promise<{ ticket: { approvalId: string } }>;
  countSegment(input: { segmentId?: string; rule?: SegmentRule; channel?: "email" | "sms" }): Promise<SegmentCountInfo>;
  saveSegment(input: { id?: string; name: string; rule: SegmentRule }): Promise<SegmentInfo>;
  deleteSegment(id: string): Promise<void>;
  // Sending limits (issue #164): anyone reads them; an Owner sets them and
  // sees every change.
  getSendingLimits(): Promise<SendingLimits>;
  setSendingLimits(input: Partial<Record<SendingSettingName, number>>): Promise<SendingLimits>;
  // Automations (issue #167): an Owner or a Marketer lists a plugin's,
  // asks to turn one on (a ticket), and pauses, resumes or stops one.
  listAutomations(plugin: string): Promise<readonly AutomationInfo[]>;
  requestAutomation(plugin: string, automation: string, input: { dailyCap: number; endsAt: string }): Promise<{ approvalId: string }>;
  changeAutomation(approvalId: string, change: "pause" | "resume" | "stop"): Promise<{ state: string }>;
  // Campaigns (issue #160): an Owner or a Marketer makes one (a ticket),
  // follows its progress and stops it.
  listCampaigns(): Promise<readonly CampaignInfo[]>;
  createCampaign(input: { name: string; segmentId: string; channel: "email" | "sms"; subject?: string; body: string; openTracking?: boolean }): Promise<{ campaignId: string; recipients: number; ticket: { approvalId: string } }>;
  getCampaign(campaignId: string): Promise<CampaignInfo>;
  campaignRecipients(campaignId: string, after?: string): Promise<{ recipients: readonly CampaignRecipientInfo[]; next: string | null }>;
  stopCampaign(campaignId: string): Promise<CampaignInfo>;
  // `shownDigest` is payloadDigest() of the payload the approver saw
  // (src/shell/digest.ts); the kernel refuses the decision if it differs.
  decide(approvalId: string, decision: Decision, comment?: string, shownDigest?: string): Promise<ShellApproval>;
  // The contract digest the kernel sent with its last answer
  // (x-opensignoff-contract), or null when it sent none. docs/deploy.md
  // section 1.
  kernelContract(): string | null;
}

export type Issue = { readonly path: string; readonly message: string };

export class KernelApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly issues: readonly Issue[];
  constructor(status: number, code: string, message: string, issues: readonly Issue[] = []) {
    super(message);
    this.name = "KernelApiError";
    this.status = status;
    this.code = code;
    this.issues = issues;
  }
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

// `base` is the API root, for example "/api" or "http://127.0.0.1:8787/api".
export function httpClient(base: string, fetchImpl: FetchLike = (input, init) => fetch(input, init)): KernelClient {
  const root = base.replace(/\/+$/, "");
  const seg = encodeURIComponent;
  let kernelContract: string | null = null;

  async function call<T>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await fetchImpl(root + path, {
        method,
        // The shell's own contract digest: the kernel refuses a
        // state-changing request built for another contract.
        headers: body === undefined ? { accept: "application/json", [CONTRACT_HEADER]: CONTRACT_DIGEST } : { accept: "application/json", "content-type": "application/json", [CONTRACT_HEADER]: CONTRACT_DIGEST },
        body: body === undefined ? undefined : JSON.stringify(body),
        credentials: "same-origin",
      });
    } catch (err) {
      throw new KernelApiError(0, "network", `Could not reach the kernel API: ${(err as Error).message}`);
    }
    kernelContract = res.headers.get(CONTRACT_HEADER);
    let parsed: unknown = undefined;
    const raw = await res.text();
    try {
      parsed = raw ? JSON.parse(raw) : undefined;
    } catch {
      throw new KernelApiError(res.status, "bad_response", `The kernel API answered ${res.status} with a body that is not JSON.`);
    }
    if (!res.ok) {
      const e = (parsed as { error?: { code?: unknown; message?: unknown; issues?: unknown } } | undefined)?.error;
      const issues = Array.isArray(e?.issues) ? (e!.issues as unknown[]).filter(isIssue) : [];
      throw new KernelApiError(res.status, typeof e?.code === "string" ? e.code : "http_" + res.status, typeof e?.message === "string" ? e.message : `Request failed with status ${res.status}.`, issues);
    }
    return parsed as T;
  }

  return {
    kernelContract: () => kernelContract,
    async me() {
      return (await call<{ user: WorkspaceUser }>("GET", "/me")).user;
    },
    async login(email, password) {
      return (await call<{ user: WorkspaceUser }>("POST", "/login", { email, password })).user;
    },
    async logout() {
      // Every POST carries a JSON object (the kernel's CSRF rule).
      await call("POST", "/logout", {});
    },
    async setup(input) {
      return (await call<{ user: WorkspaceUser }>("POST", "/setup", { token: input.token, email: input.email, name: input.name, password: input.password })).user;
    },
    async acceptInvite(token, password) {
      return (await call<{ user: WorkspaceUser }>("POST", "/invites/accept", { token, password })).user;
    },
    async listUsers() {
      return (await call<{ users: WorkspaceUser[] }>("GET", "/users")).users;
    },
    async inviteUser(input) {
      return call<Invite>("POST", "/users", { email: input.email, name: input.name, role: input.role });
    },
    async reissueInvite(userId) {
      return call<Invite>("POST", `/users/${seg(userId)}/invite`, {});
    },
    async disableUser(userId) {
      return call<{ user: WorkspaceUser; sessionsEnded: number; tokensRevoked: number }>("POST", `/users/${seg(userId)}/disable`, {});
    },
    async enableUser(userId) {
      return (await call<{ user: WorkspaceUser }>("POST", `/users/${seg(userId)}/enable`, {})).user;
    },
    async listMcpTokens() {
      return (await call<{ tokens: McpTokenInfo[] }>("GET", "/mcp/tokens")).tokens;
    },
    async createMcpToken(userId, label) {
      return call<{ token: string; info: McpTokenInfo }>("POST", "/mcp/tokens", { userId, label });
    },
    async revokeMcpToken(id) {
      await call("POST", `/mcp/tokens/${seg(id)}/revoke`, {});
    },
    async listPlugins() {
      return (await call<{ plugins: PluginSummary[] }>("GET", "/plugins")).plugins;
    },
    async getPluginUi(plugin) {
      return call<PluginUi>("GET", `/plugins/${seg(plugin)}/ui`);
    },
    async requestUninstall(plugin, deleteData) {
      return (await call<{ ticket: { approvalId: string } }>("POST", `/plugins/${seg(plugin)}/uninstall`, { deleteData })).ticket;
    },
    async listKeptData() {
      return (await call<{ kept: KeptDataInfo[] }>("GET", "/kept-data")).kept;
    },
    async deleteKeptData(plugin) {
      await call("POST", `/kept-data/${seg(plugin)}/delete`, {});
    },
    async runAction(plugin, action, input) {
      return (await call<{ result: unknown }>("POST", `/plugins/${seg(plugin)}/actions/${seg(action)}`, { input })).result;
    },
    async listApprovals(filter = {}) {
      const q = new URLSearchParams();
      if (filter.state) q.set("state", filter.state);
      if (filter.plugin) q.set("plugin", filter.plugin);
      if (filter.view && filter.view !== "decide") q.set("view", filter.view);
      const qs = q.toString();
      return (await call<{ approvals: ShellApproval[] }>("GET", `/approvals${qs ? "?" + qs : ""}`)).approvals;
    },
    async getApproval(approvalId) {
      return (await call<{ approval: ShellApproval }>("GET", `/approvals/${seg(approvalId)}`)).approval;
    },
    async listPages() {
      return call<LivePages>("GET", "/pages");
    },
    async listDraftPreviews() {
      return (await call<{ previews: DraftPreviewInfo[] }>("GET", "/pages/previews")).previews;
    },
    async unpublishPage(path) {
      return call<{ path: string; plugin: string }>("POST", "/pages/unpublish", { path });
    },
    async findContacts(text) {
      const q = text !== undefined && text !== "" ? `?text=${seg(text)}&limit=${CONTACT_LIST_MAX}` : `?limit=${CONTACT_LIST_MAX}`;
      return (await call<{ contacts: ContactSummary[] }>("GET", `/contacts${q}`)).contacts;
    },
    async addContact(input) {
      return call<{ contact: ContactSummary; created: boolean; matched: ("email" | "phone")[] }>("POST", "/contacts", input);
    },
    async updateContact(contactId, input) {
      return call<{ contact: ContactSummary; changed: boolean; phoneKept?: boolean }>("POST", `/contacts/${seg(contactId)}`, input);
    },
    async getContact(contactId) {
      return (await call<{ contact: ContactSummary }>("GET", `/contacts/${seg(contactId)}`)).contact;
    },
    async getContactConsent(contactId) {
      type Stops = { withdrawal: ContactStop | null; suppressions: ContactSuppression[]; noAddress: string | null };
      const r = await call<{ consent: { marketing: Record<"email" | "sms", ContactConsentState> }; stops: Record<"email" | "sms", Stops> }>("GET", `/contacts/${seg(contactId)}/consent`);
      const of = (channel: "email" | "sms"): ChannelConsent => ({ consent: r.consent.marketing[channel], ...r.stops[channel] });
      return { email: of("email"), sms: of("sms") };
    },
    async recordConsent(contactId, channel, basis) {
      await call("POST", `/contacts/${seg(contactId)}/consent`, { channel, basis });
    },
    async listSuppressions() {
      return (await call<{ suppressions: SuppressionInfo[] }>("GET", "/suppressions")).suppressions;
    },
    async removeSuppression(id) {
      // Every request that changes something carries a JSON object.
      await call("DELETE", `/suppressions/${seg(id)}`, {});
    },
    async deleteContact(contactId) {
      return (await call<{ deletion: ContactDeletionInfo }>("POST", `/contacts/${seg(contactId)}/delete`, {})).deletion;
    },
    async listContactDeletions() {
      return (await call<{ deletions: ContactDeletionInfo[] }>("GET", "/contact-deletions")).deletions;
    },
    async checkDoNotContact(address) {
      return (await call<{ entries: DoNotContactEntry[] }>("POST", "/do-not-contact/check", { address })).entries;
    },
    async removeDoNotContact(address) {
      return (await call<{ removed: DoNotContactEntry[] }>("POST", "/do-not-contact/remove", { address })).removed;
    },
    async listDoNotContactRemovals() {
      return (await call<{ removals: DoNotContactRemoval[] }>("GET", "/do-not-contact/removals")).removals;
    },
    async getBusinessIdentity() {
      return (await call<{ identity: BusinessIdentity | null }>("GET", "/settings/business")).identity;
    },
    async setBusinessIdentity(input) {
      return (await call<{ identity: BusinessIdentity }>("POST", "/settings/business", { name: input.name, address: input.address })).identity;
    },
    async getEmailSettings() {
      return call<EmailSettings>("GET", "/settings/email");
    },
    async setEmailSender(input) {
      return call<EmailSettings>("POST", "/settings/email", { fromAddress: input.fromAddress, fromName: input.fromName, replyTo: input.replyTo });
    },
    async listKinds() {
      return (await call<{ kinds: KindInfo[] }>("GET", "/kinds")).kinds;
    },
    async listThings(kind, o = {}) {
      const q = new URLSearchParams();
      if (o.text) q.set("text", o.text);
      if (o.after) q.set("after", o.after);
      const qs = q.toString();
      return call<{ things: ThingInfo[]; next: string | null }>("GET", `/store/${seg(kind)}${qs ? `?${qs}` : ""}`);
    },
    async getThing(kind, id) {
      return call<ThingRead>("GET", `/store/${seg(kind)}/${seg(id)}`);
    },
    async saveThing(kind, input) {
      const { id, ...body } = input;
      return call<ThingRead>("POST", id ? `/store/${seg(kind)}/${seg(id)}` : `/store/${seg(kind)}`, body);
    },
    async deleteThing(kind, id) {
      await call("POST", `/store/${seg(kind)}/${seg(id)}/delete`, {});
    },
    async sendCampaignThing(id) {
      return call("POST", `/store/campaign/${seg(id)}/send`, {});
    },
    async publishPageThing(id) {
      return call("POST", `/store/page/${seg(id)}/publish`, {});
    },
    async listSegments() {
      return call<{ segments: SegmentInfo[]; fields: SegmentFieldInfo[] }>("GET", "/segments");
    },
    async countSegment(input) {
      return call<SegmentCountInfo>("POST", "/segments/count", input);
    },
    async saveSegment(input) {
      return (await call<{ segment: SegmentInfo }>("POST", "/segments", input)).segment;
    },
    async deleteSegment(id) {
      await call("POST", `/segments/${seg(id)}/delete`, {});
    },
    async getSendingLimits() {
      return call<SendingLimits>("GET", "/settings/sending");
    },
    async listAutomations(plugin) {
      return (await call<{ automations: AutomationInfo[] }>("GET", `/plugins/${encodeURIComponent(plugin)}/automations`)).automations;
    },
    async requestAutomation(plugin, automation, input) {
      return (await call<{ ticket: { approvalId: string } }>("POST", `/plugins/${encodeURIComponent(plugin)}/automations/${encodeURIComponent(automation)}/request`, input)).ticket;
    },
    async changeAutomation(approvalId, change) {
      return call<{ state: string }>("POST", `/automations/${encodeURIComponent(approvalId)}/${change}`, {});
    },
    async listCampaigns() {
      return (await call<{ campaigns: CampaignInfo[] }>("GET", "/campaigns")).campaigns;
    },
    async createCampaign(input) {
      return call<{ campaignId: string; recipients: number; ticket: { approvalId: string } }>("POST", "/campaigns", input);
    },
    async getCampaign(campaignId) {
      return (await call<{ campaign: CampaignInfo }>("GET", `/campaigns/${encodeURIComponent(campaignId)}`)).campaign;
    },
    async campaignRecipients(campaignId, after) {
      return call<{ recipients: CampaignRecipientInfo[]; next: string | null }>("GET", `/campaigns/${encodeURIComponent(campaignId)}/recipients?limit=100${after ? `&after=${encodeURIComponent(after)}` : ""}`);
    },
    async stopCampaign(campaignId) {
      return (await call<{ campaign: CampaignInfo }>("POST", `/campaigns/${encodeURIComponent(campaignId)}/stop`, {})).campaign;
    },
    async setSendingLimits(input) {
      return call<SendingLimits>("POST", "/settings/sending", input);
    },
    async decide(approvalId, decision, comment, shownDigest) {
      const body: Record<string, string> = { decision };
      if (comment !== undefined && comment !== "") body.comment = comment;
      if (shownDigest !== undefined) body.shownDigest = shownDigest;
      return (await call<{ approval: ShellApproval }>("POST", `/approvals/${seg(approvalId)}/decision`, body)).approval;
    },
  };
}

function isIssue(v: unknown): v is Issue {
  return typeof v === "object" && v !== null && typeof (v as Issue).path === "string" && typeof (v as Issue).message === "string";
}
