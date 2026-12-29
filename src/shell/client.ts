// The shell's only way to talk to the kernel. docs/shell.md section 4
// documents these routes; the kernel serves them (worker/kernel/api.ts) and
// the test fixture (scripts/fixtures/fake-kernel.ts) answers the same API.
import type { ScreensDecl } from "../../contract/v0/screens.ts";
import type { ApprovalItem, ApprovalState, FrozenTrigger, HttpSendRequest, KeepRule } from "../../contract/v0/types.ts";
import type { ThemeMode } from "../../contract/v0/theme.ts";
import type { Format } from "./ui.ts";
import { CONTRACT_DIGEST, CONTRACT_HEADER } from "../../contract/digest.ts";

// recordedBy: the workspace user who recorded it, with their name (PR #175).
// label: a plugin's own label for where the consent came from, and text the
// exact statement agreed to (a form's box, a plugin's record), when there
// are (issue #342). Both are written by a plugin, so shown as plain text.
export type ConsentRecorder = { readonly userId: string; readonly name: string | null } | null;
export type MessageConsent =
  | { readonly valid: true; readonly basis: "express"; readonly consentId: string; readonly givenAt: string; readonly source: string; readonly how: string; readonly recordedBy?: ConsentRecorder; readonly label?: string | null; readonly text?: string | null };

// Issue #270: `icon` is the kernel address of the plugin's icon, or null;
// `updateWaiting` an upgrade waiting for sign-off; `failing` a failed
// workflow run or approved action in its log in the last day.
export type PluginSummary = {
  readonly name: string;
  readonly displayName: string;
  readonly version: string;
  readonly icon?: string | null;
  readonly updateWaiting?: boolean;
  readonly failing?: boolean;
};

// GET /api/plugins/:name/ui. `ui` is the plugin's ui.json as stored; the
// shell validates it again before rendering. `scopes` are the manifest's.
// `worksWith` and `usedBy` (issue #349): the plugins it uses, and the
// installed plugins that use it.
export type PluginUi = PluginSummary & { readonly description?: string; readonly ui: unknown; readonly scopes?: readonly string[]; readonly worksWith?: readonly WorksWithEntry[]; readonly usedBy?: readonly UsedByEntry[] };

// GET /api/plugins/:name/log (Owner): the plugin's run log, newest first.
export type PluginLogLine = { readonly id: string; readonly at: string; readonly kind: string; readonly message: string; readonly data: unknown };

// Issue #341: calls from outside to a plugin (GET /api/plugins/:name/inbound).
// `declared` is null when the plugin takes none; `endpoint` is null until the
// public host (PUBLIC_ORIGIN) is set. A key's secret is never in here: only the
// answer that creates it carries it, once.
export type InboundKeyInfo = { readonly id: string; readonly label: string; readonly createdAt: string; readonly createdBy: string; readonly lastUsedAt: string | null };
export type InboundPublic = { readonly enabled: boolean; readonly origins: readonly string[]; readonly updatedAt: string | null; readonly updatedBy: string | null };
export type InboundInfo = {
  readonly declared: { readonly action: string; readonly public: boolean } | null;
  readonly endpoint: string | null;
  readonly keys: readonly InboundKeyInfo[];
  readonly public: InboundPublic;
};

// A key the plugin's manifest declares (GET /api/plugins/:name/credentials).
// `kind` and the `fields` the Owner connects (a plain key is `secret` with
// the one field `secret`); `oauth2` with its token address for an OAuth 2.0
// client (issue #352).
export type CredentialInfo = {
  readonly name: string;
  readonly description: string;
  readonly hosts: readonly string[];
  readonly sentAs: string;
  readonly kind: string;
  readonly fields: readonly string[];
  readonly oauth2?: { readonly tokenUrl: string };
  // kind "website" (manifest http.website): an example, and the address now.
  readonly example?: string;
  readonly address?: string | null;
  readonly connected: boolean;
  readonly updatedAt?: string;
};

// A bundle as validate.ts takes it: relative path to file text.
export type BundleFiles = Record<string, string>;

// An approval asset carries a URL the shell can load, served by the kernel.
export type ShellApprovalItem =
  | Exclude<ApprovalItem, { kind: "asset" }>
  | { readonly kind: "asset"; readonly label: string; readonly assetId: string; readonly url: string; readonly contentType: string };

// What the approver is asked to sign off, as raw material. The shell builds
// every view from this and never shows a summary in its place (risk 3).
export type ApprovalPayload =
  // gate.send: one item of a plugin's approvable kind. Approving it lets the
  // plugin email each person it covers, once, with no further sign-off.
  | EmailItemPayload
  // Issue #350 (gate.share): an item whose approval lets its plugin give
  // anyone a short-lived download link to the files shown, at their version.
  | ShareItemPayload
  // Issue #367 (gate.internal, Owner only): an item that, once approved,
  // makes opensignoff email the team shown each time its trigger fires.
  | InternalItemPayload
  // Issue #258: a sender identity to add (kernel.sender, Owner only).
  | SenderAddPayload
  // Issue #351: the place backups are kept (kernel.backup, Owner only).
  | BackupDestinationPayload
  // gate.publish: the page exactly as it will be served. The list leaves
  // `document` out.
  | PagePublishPayload
  // http.write: the exact request the gateway will send. The secret is never
  // included; `credential` only names it.
  | { readonly kind: "http_send"; readonly request: HttpSendRequest }
  // approvals.request: the plugin's items (text, link, diff, asset).
  | { readonly kind: "request"; readonly title: string; readonly items: readonly ShellApprovalItem[] }
  // Kernel install and upgrade: the full bundles. The shell diffs them and
  // reads consent text from its own copy of contract/v0/scopes.json.
  // `keptData` (issue #166): a reinstall over the kept database of an
  // uninstalled plugin of the same name, and whether it restores it.
  // `worksWith` (issue #349): the plugins its manifest uses, read while the
  // ticket waits.
  | { readonly kind: "plugin_install"; readonly next: BundleFiles; readonly keptData?: KeptDataLabel; readonly catalog?: CatalogLabel; review?: PluginReviewLabel; readonly worksWith?: readonly WorksWithEntry[]; readonly providedLists?: unknown }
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
      // Issue #255: its active send approvals, which the uninstall ends.
      readonly activeSendApprovals?: number;
      readonly credentials?: readonly string[];
      // Issue #349: the installed plugins that use it.
      readonly usedBy?: readonly UsedByEntry[];
    }
  // `rollback` is set by the kernel when the update restores an earlier
  // version's code (MCP rollback_plugin). `newerMigrations` are the applied
  // migrations the restored code was not written for; they stay applied.
  // `worksWith` and `usesLosses` (issue #349): the plugins the new version
  // uses, and what the installed plugins that use this one lose with it.
  | {
      readonly kind: "plugin_upgrade";
      readonly installed: BundleFiles;
      readonly next: BundleFiles;
      readonly rollback?: RollbackLabel;
      readonly sendApprovals?: { readonly stay: number; readonly end: number };
      readonly catalog?: CatalogLabel; review?: PluginReviewLabel;
      readonly worksWith?: readonly WorksWithEntry[];
      readonly usesLosses?: readonly UsesLossEntry[];
      // Issue #436: the lists it provides, and the automation approvals the
      // update ends.
      readonly providedLists?: unknown;
      readonly listEnds?: unknown;
    };

// Issue #349: plugin dependencies, as the kernel reads them (worker/kernel/uses.ts).
export type WorksWithEntry = {
  readonly plugin: string;
  readonly displayName: string | null;
  readonly installed: boolean;
  readonly version: string | null;
  readonly required: boolean;
  readonly kinds: readonly string[];
  readonly events: readonly string[];
  readonly catalog: boolean;
  readonly waiting: boolean;
};
export type UsedByEntry = { readonly plugin: string; readonly displayName: string; readonly required: boolean; readonly kinds: readonly string[]; readonly events: readonly string[] };
export type UsesLossEntry = UsedByEntry & { readonly fields: readonly { readonly kind: string; readonly field: string }[] };

// The business name and address the email's footer carries.
export type EmailBusiness = { readonly name: string; readonly address: string };
export type EmailItemPayload = {
  readonly kind: "email_item";
  readonly item: { readonly id: string; readonly kind: string; readonly kindTitle: string; readonly name: string };
  readonly purpose: "marketing" | "transactional";
  // The item's trigger as the ask froze it (issue #276): the contact
  // of each later form post that matches it. Null for an audience.
  readonly on: FrozenTrigger | null;
  // The fields the kind lists on the card, with their values as asked.
  readonly fields: readonly { readonly name: string; readonly title: string; readonly type: string; readonly value: unknown }[];
  // Whether the plugin's samples View is shown (GET /api/approvals/:id/samples).
  readonly samples: boolean;
  readonly recipients: number;
  // Contacts in the audience that have no email address: left out.
  readonly leftOut: number;
  // Ids in the audience whose contact no longer exists: skipped.
  readonly missing: number;
  // The contact search the audience is, as the plugin wrote it, or null.
  readonly search: unknown;
  readonly sample: readonly { readonly contactId: string; readonly name: string | null; readonly email: string }[];
  readonly business: EmailBusiness;
  // Issue #258: who it is sent from, frozen at the ask: the identity the
  // item names, or the channel's default. Null (or absent on an older
  // ticket) when no sender was set and the channel needs none.
  readonly sender?: FrozenSender | null;
  // Issue #219: the kernel's words when the frozen sender no longer holds.
  readonly senderChanged?: string;
  // Issue #262: the files the item uses; the yes makes exactly these public.
  readonly files?: readonly CardFile[];
  // Issue #309: whether its emails' links go through the click redirect.
  readonly trackClicks: boolean;
  // Issue #335: whether its HTML emails carry the open image.
  readonly trackOpens: boolean;
  // Issue #336: whether tracking on transactional email was on at the ask.
  readonly trackTransactional: boolean;
  // Issue #307: the item's flow as the ask froze it, with the most emails one
  // person can get and the most days it waits; null without one. The card
  // shows every email in full and each step in plain words.
  readonly flow?: { readonly flow: unknown; readonly maxEmails: number; readonly maxDays: number; readonly lists?: unknown; readonly events?: unknown; readonly ownValues?: unknown } | null;
  // Issue #436: what each list the flow's emails show gave at the ask (a
  // preview), by "<plugin>.<name>".
  readonly listsPreview?: unknown;
};
// A file a page or an item uses, as the ticket froze it.
export type CardFile = { readonly id: string; readonly name: string; readonly contentType: string; readonly size: number; readonly previewUrl: string; readonly publicPath: string };
export type ShareItemPayload = {
  readonly kind: "share_item";
  readonly item: { readonly id: string; readonly kind: string; readonly kindTitle: string; readonly name: string };
  readonly fields: readonly { readonly name: string; readonly title: string; readonly type: string; readonly value: unknown }[];
  // Each file at the version the ask froze, with the field that named it.
  readonly share: readonly (CardFile & { readonly version: number; readonly field: string; readonly fieldTitle: string })[];
  // Issue #461: how long each link works, in minutes, frozen at the ask.
  readonly minutes: number;
};
// Issue #367: who is told (every fixed address and role, and who held each
// role at the ask), the email as written (the kernel fills it in from each
// event, as plain text), the trigger and the most notices a day.
export type InternalItemPayload = {
  readonly kind: "internal_item";
  readonly item: { readonly id: string; readonly kind: string; readonly kindTitle: string; readonly name: string };
  readonly purpose: "internal";
  readonly on: FrozenTrigger;
  readonly fields: readonly { readonly name: string; readonly title: string; readonly type: string; readonly value: unknown }[];
  readonly team: { readonly addresses: readonly string[]; readonly roles: readonly string[] };
  readonly members: readonly { readonly role: string; readonly name: string; readonly email: string }[];
  readonly template: { readonly subject: string; readonly text: string };
  readonly perDay: number;
  readonly business: { readonly name: string; readonly address: string };
  readonly sender: FrozenSender | null;
  readonly senderChanged?: string;
};
export type FrozenSender = { readonly id: string; readonly channel: string; readonly address: string; readonly name: string | null; readonly replyTo: string | null; readonly default: boolean; readonly checked: string };
export type SenderAddPayload = {
  readonly kind: "sender_add";
  readonly channel: string;
  readonly address: string;
  readonly name: string | null;
  readonly replyTo: string | null;
  // The users it is limited to, by their email; null: everyone.
  readonly users: readonly { readonly id: string; readonly email: string | null }[] | null;
  readonly domain: string;
  readonly checked: string;
  // How the domain was checked, in the kernel's words.
  readonly checkedText: string;
};
// Issue #351: a backup destination to approve once. `sameAsInstalled`
// (pending only): the plugin still has the version and web addresses shown.
export type BackupDestinationPayload = {
  readonly kind: "backup_destination";
  readonly destination: "r2" | "plugin";
  readonly plugin: string | null;
  readonly version: string | null;
  readonly target: string;
  readonly hosts: readonly string[];
  readonly sameAsInstalled?: boolean;
};
// GET /api/backups (issue #351, Owner only): Settings, Backups.
export type BackupRun = {
  readonly id: string;
  readonly kind: "backup" | "dryrun" | "restore";
  readonly backupId: string;
  readonly trigger: string;
  readonly state: "running" | "done" | "failed";
  readonly stage: string;
  readonly parts: number;
  readonly bytes: number;
  readonly selfCheck: boolean;
  readonly report: BackupReport | null;
  readonly error: string | null;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  // Issue #400: a restore over this workspace: its safety backup.
  readonly safetyBackup?: string | null;
};
export type BackupReport = {
  readonly ok?: boolean;
  readonly canRestore?: boolean;
  readonly counts?: Readonly<Record<string, number>>;
  readonly checks?: readonly { readonly name: string; readonly ok: boolean; readonly detail: string }[];
  readonly differences?: readonly string[];
  readonly recreate?: readonly string[];
  // A restore: the people of the backup, back without a password.
  readonly reinvite?: readonly { readonly id: string; readonly name: string; readonly email: string; readonly role: string }[];
  readonly selfCheck?: string;
  readonly retention?: string;
  // A restore: whether the backup held the files, and how many have no contents.
  readonly files?: { readonly included: boolean; readonly missing: number };
  // Issue #400: a dry run says which restore it would be ("empty": into an
  // empty workspace; "over": only over this one), and for "over" what it
  // replaces and keeps; a restore over says its safety backup.
  readonly kind?: "empty" | "over";
  readonly replaces?: Readonly<Record<string, number>>;
  readonly keeps?: Readonly<Record<string, number>>;
  readonly safetyBackup?: string | null;
  // A restore over: the stop records made here after the backup, applied again.
  readonly reapplied?: { readonly withdrawals: number; readonly withoutContact: number; readonly deletions: number } | null;
  // A safety backup: the restore it started, or (issue #422) why it did not.
  readonly restore?: string | null;
  readonly restoreRefused?: string;
  // Issue #427: a dry run over this workspace: the backup's send approvals
  // and pages stopped here after it, which stay stopped; a restore over:
  // the ones it kept stopped.
  readonly staysStopped?: BackupStopped;
  readonly stopped?: BackupStopped;
  // Issue #427: rows of the backup the load left out, per table.
  readonly leftOut?: { readonly orphans: Readonly<Record<string, number>>; readonly repeats: Readonly<Record<string, number>> };
};
// `capped` (issue #433): only the newest `max` approvals ended, or pages
// taken down, here after the backup were looked at, as there were more.
export type BackupStopped = { readonly approvals: number; readonly pages: number; readonly approvalIds: readonly string[]; readonly paths: readonly string[]; readonly capped?: { readonly approvals: boolean; readonly pages: boolean; readonly max: number } };
export type BackupFrequency = "daily" | "weekly" | "monthly";
export type BackupNextPlace = {
  readonly kind: "r2" | "plugin";
  readonly plugin: string | null;
  readonly target: string;
  readonly hosts: readonly string[];
  readonly approvalId: string;
  readonly requestedAt: string;
  readonly state: "pending" | "approved" | "rejected" | "changes_requested" | "withdrawn" | "expired" | "failed";
  readonly reason: string | null;
};
export type BackupOverview = {
  // `canSign` (issue #425): false when backups cannot be signed with the key (replace it).
  readonly key: { readonly set: boolean; readonly createdAt: string | null; readonly canSign?: boolean };
  readonly schedule: { readonly enabled: boolean; readonly frequency: BackupFrequency; readonly day: number; readonly time: string; readonly timeZone: string };
  // Issue #351: whether a backup holds the files' contents (default on).
  readonly includeFiles?: boolean;
  readonly retention: { readonly daily: number; readonly weekly: number; readonly monthly: number; readonly yearly: number };
  // The approved place, or one whose approval ended (its plugin changed or
  // was removed).
  readonly destination: { readonly kind: "r2" | "plugin"; readonly plugin: string | null; readonly target: string; readonly hosts: readonly string[]; readonly state: "active" | "ended"; readonly approvalId: string | null; readonly approvedAt: string | null } | null;
  // Issue #366: the place asked for since, kept apart until it is approved,
  // and where its ticket stands; `reason` when an approval could not be
  // applied.
  readonly next?: BackupNextPlace | null;
  // Issue #366: `placeLabel` and `placeExample`, how a plugin names its place.
  readonly available: { readonly r2: boolean; readonly plugins: readonly { readonly name: string; readonly displayName: string; readonly version: string; readonly hosts: readonly string[]; readonly placeLabel?: string | null; readonly placeExample?: string | null }[] };
  readonly lastGood: { readonly id: string; readonly finishedAt: string; readonly parts: number; readonly bytes: number } | null;
  readonly missedAt: string | null;
  readonly selfCheck: { readonly at: string; readonly backupId: string; readonly ok: boolean; readonly message: string } | null;
  readonly runs: readonly BackupRun[];
  readonly backups: readonly { readonly id: string; readonly created_at: string; readonly trigger: string; readonly parts: number; readonly bytes: number; readonly verified?: number }[];
  readonly changes: readonly { readonly at: string; readonly by: string | null; readonly what: string }[];
  // Issue #425: the vault keys taken over from backups, by their checks
  // (never a key), and how many the ring may hold (own key included).
  readonly vaultKeys?: { readonly own: string; readonly taken: readonly { readonly check: string; readonly addedAt: string; readonly opens: boolean }[]; readonly max: number };
};
export type BackupSettingsInput = { enabled?: boolean; includeFiles?: boolean; frequency?: BackupFrequency; day?: number; time?: string; timeZone?: string; keepDaily?: number; keepWeekly?: number; keepMonthly?: number; keepYearly?: number };
// GET /api/senders (issue #258): the sender identities this user may use
// (an Owner: all of them, with whom each is limited to).
export type SenderIdentity = { readonly id: string; readonly channel: string; readonly address: string; readonly name: string | null; readonly replyTo: string | null; readonly users: readonly string[] | null; readonly default: boolean; readonly checked: string };
export type PagePublishPayload = {
  readonly kind: "page_publish";
  readonly path: string;
  readonly title: string;
  readonly document?: string;
  // What a form on the page records (contract PublishRequest.form): the
  // consent statement, tags, where the visitor goes after, and values kept
  // onto the contact. `keep` may be absent on a ticket made before it existed.
  readonly form: { readonly consentText: string | null; readonly tags: readonly string[]; readonly thanksPath: string | null; readonly keep?: readonly KeepRule[] };
  // The page live at this path now, which this one replaces; null when none.
  readonly replaces: { readonly approvalId: string; readonly plugin: string } | null;
  // Issue #262: the files the page uses; the yes makes exactly these public.
  readonly files?: readonly CardFile[];
};

// The business name and address every email's footer carries. Null until an
// Owner sets them.
export type BusinessIdentity = { readonly name: string; readonly address: string; readonly updatedAt: string; readonly updatedBy: string };

// GET and POST /api/settings/email (issues #156, #214). `sender` is what
// every email is sent from: null until an Owner sets it. `carrier` is what
// would carry an email now: "cloudflare-email", "test-email" on a test
// deploy, or null when no email can be sent. `connected` says only whether
// the deploy has the Cloudflare Email Service binding.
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
};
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
// kernel's sentence for why the contact has no email address that a message
// can go to and "agreed" can be recorded for; null when it has one.
export type ContactConsentState = MessageConsent | { readonly valid: false; readonly status: "none" | "withdrawn" | "do_not_contact"; readonly at: string | null };
// source: the plugin that recorded the stop, or "core"; label its own label
// for where (issue #342).
export type ContactStop = { readonly at: string; readonly how: string; readonly recordedBy: ConsentRecorder; readonly source?: string; readonly label?: string | null };
export type SuppressionReason = "hard_bounce" | "complaint";
export type ContactSuppression = { readonly id?: string; readonly reason: SuppressionReason; readonly text: string; readonly since: string };
export type ChannelConsent = { readonly consent: ContactConsentState; readonly withdrawal: ContactStop | null; readonly suppressions: readonly ContactSuppression[]; readonly noAddress: string | null };
export type ContactConsent = { readonly email: ChannelConsent };
// What a person may type for a contact in the app: a field left out keeps
// what is stored.
export type ContactFieldsInput = { readonly name?: string; readonly email?: string; readonly phone?: string };
// The suppression list (GET /api/suppressions, Owner only). `address` is null
// once its contact was deleted on request; `text` is the kernel's sentence
// for the reason; the contact's name is a person's or a plugin's text.
export type SuppressionInfo = {
  readonly id: string;
  readonly channel: "email";
  readonly address: string | null;
  readonly reason: SuppressionReason;
  readonly text: string;
  readonly source: string;
  readonly createdAt: string;
  readonly contact: { readonly id: string; readonly name: string | null } | null;
};

// An Owner's removal of a suppression entry (issue #224): never the address.
export type SuppressionRemoval = { readonly id: string; readonly channel: "email"; readonly reason: SuppressionReason; readonly listedAt: string; readonly removedBy: string; readonly removedByName: string | null; readonly removedAt: string };

// The do-not-contact list (issue #189): the Owner types an address, the kernel
// says whether it is listed. Never a list of addresses.
export type DoNotContactEntry = { readonly channel: "email"; readonly listed: boolean; readonly addedAt: string | null };
export type DoNotContactRemoval = { readonly id: string; readonly channel: "email"; readonly listedAt: string; readonly removedBy: string; readonly removedByName: string | null; readonly removedAt: string };

// A contact deletion on request (issue #163). No personal detail: who, when,
// counts, and per plugin whether it confirmed.
export type ContactDeletionStatus = "waiting" | "confirmed" | "failed" | "not_subscribed" | "kept_data";
export type ContactDeletionInfo = {
  readonly id: string;
  readonly deletedBy: string;
  readonly deletedAt: string;
  readonly counts: { readonly timelineEntries: number; readonly consentRecords: number; readonly approvalsWithdrawn: number; readonly sendsEnded?: number; readonly approvalsCleaned: number };
  readonly plugins: readonly { readonly plugin: string; readonly status: ContactDeletionStatus; readonly updatedAt: string }[];
  readonly warning?: string;
};

// GET /api/settings/sending (issue #164). `changes` (newest first) is sent
// to Owners only.
// `perPersonDaily` (issue #322): the most emails one person is sent in 24
// hours over everything; 0 is off.
export type SendingSettingName = "sendRecipients" | "dailyMessages" | "pendingPerPlugin" | "perPersonDaily";
// `trackClicks` (issue #309): links in marketing email go through the click
// redirect; `trackOpens` (issue #335): HTML marketing email carries the
// open image; `trackTransactional` (issue #336): transactional email gets
// both too. A change to any is recorded as 1 (on) or 0 (off).
export type SendingSwitchName = "trackClicks" | "trackOpens" | "trackTransactional";
export type SendingLimitChange = { readonly at: string; readonly by: string; readonly byName: string | null; readonly setting: SendingSettingName | SendingSwitchName; readonly from: number; readonly to: number; readonly raised: boolean };
export type SendingLimits = {
  readonly settings: Readonly<Record<SendingSettingName, number>> & { readonly trackClicks: boolean; readonly trackOpens: boolean; readonly trackTransactional: boolean; readonly updatedAt: string | null; readonly updatedBy: string | null };
  readonly sentToday: number;
  readonly changes?: readonly SendingLimitChange[];
};

// Issue #343: an install or upgrade from the plugin catalog. `replacesOwn`:
// it replaces the workspace's own version of the plugin, `basedOn` the
// catalog version that one was based on.
export type CatalogLabel = { readonly version: string; readonly replacesOwn: boolean; readonly basedOn: string | null };
// The review that came with a plugin an AI client asked for
// (worker/kernel/plugin-review.ts). What it says is the reviewer's own words.
export type PluginReviewLabel = { bundleHash: string; reviewer: string; sawPictures: boolean; summary: string; concerns: { principle: number; concern: string; reason: string }[] };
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
  // Kernel text: why the kernel withdrew the ticket (issue #166).
  readonly withdrawnReason?: string;
  // gate.send: whether the item's approval still holds (active), or why it
  // ended (kernel text), and how many emails went out under it.
  readonly standing?: { readonly state: string; readonly reason: string | null; readonly sent: number; readonly links?: number };
  // Issue #331: the facts the heading is written from, the same as the
  // ticket's line in the list.
  readonly summary: ApprovalLine;
};

// Issue #331: what a ticket is, for its one-line heading, from the stored
// request alone (worker/kernel/approval-view.ts lineOf). The list sends
// these, never payloads. An item to send carries what its kind declares for
// the card: its title, the item's name and the card fields (long values cut).
export type ApprovalLine =
  | {
      readonly kind: "email_item";
      readonly item: { readonly id: string; readonly kind: string; readonly kindTitle: string; readonly name: string };
      readonly purpose: string;
      readonly on: FrozenTrigger | null;
      readonly sender: { readonly address: string; readonly name: string | null } | null;
      readonly recipients: number;
      readonly flow: { readonly maxEmails: number } | null;
      readonly fields: readonly { readonly name: string; readonly title: string; readonly type: string; readonly value: unknown; readonly cut?: true }[];
    }
  | {
      readonly kind: "share_item";
      readonly item: { readonly id: string; readonly kind: string; readonly kindTitle: string; readonly name: string };
      readonly files: number;
      readonly fields: readonly { readonly name: string; readonly title: string; readonly type: string; readonly value: unknown; readonly cut?: true }[];
    }
  | {
      readonly kind: "internal_item";
      readonly item: { readonly id: string; readonly kind: string; readonly kindTitle: string; readonly name: string };
      readonly on: FrozenTrigger | null;
      readonly addresses: number;
      readonly roles: readonly string[];
      readonly fields: readonly { readonly name: string; readonly title: string; readonly type: string; readonly value: unknown; readonly cut?: true }[];
    }
  | { readonly kind: "page_publish"; readonly path: string; readonly title: string }
  | { readonly kind: "http_send"; readonly method: string; readonly url: string }
  | { readonly kind: "request" }
  | { readonly kind: "plugin_install"; readonly version: string | null; readonly keptData: "restore" | "clean" | null }
  | { readonly kind: "plugin_upgrade"; readonly version: string | null; readonly installedVersion: string | null; readonly rollback: { readonly restoredVersion: string; readonly fromVersion: string } | null }
  | { readonly kind: "plugin_uninstall"; readonly fromVersion: string; readonly deleteData: boolean }
  | { readonly kind: "sender_add"; readonly channel: string; readonly address: string; readonly everyone: boolean }
  | { readonly kind: "backup_destination"; readonly destination: string; readonly plugin: string | null; readonly target: string }
  | { readonly kind: `unknown:${string}` };

// Issue #331: one ticket in the approval list: its line, who asked and
// when, its state and how it ended. Never its payload: nothing is approved
// from a summary. The card loads the full ticket (getApproval) when opened.
export type ShellApprovalSummary = Omit<ShellApproval, "payload" | "standing"> & {
  readonly title: { readonly kind: "untrusted_text"; readonly text: string; readonly source: string };
};

// Issue #331: how many tickets of a view are in each state, and the waiting
// ones by kind.
export type ApprovalCounts = { readonly counts: Readonly<Record<ShellApprovalState, number>>; readonly pendingByKind: Readonly<Record<string, number>> };
export type ApprovalPage = { approvals: ShellApprovalSummary[]; next: string | null };

// The contract's states plus the kernel's "withdrawn" (issue #166): the
// ticket's plugin was uninstalled before anyone decided it.
export type ShellApprovalState = ApprovalState | "withdrawn";

// GET /api/kept-data (Owner): the databases uninstalled plugins left behind.
// Issue #343: one plugin of the catalog shipped with the release, and what
// this workspace has of it (worker/kernel/catalog.ts CatalogEntry). `offer`
// and `blocked` are an Owner's; other roles get null.
export type CatalogPlugin = {
  readonly name: string;
  readonly displayName: string;
  readonly description: string;
  readonly version: string;
  readonly author: string;
  readonly scopes: readonly { readonly name: string; readonly title: string; readonly needsApproval: boolean }[];
  readonly icon: string | null;
  readonly readme: string;
  readonly state: "available" | "catalog" | "update" | "own";
  readonly installedVersion: string | null;
  readonly basedOn: string | null;
  readonly offer: "install" | "upgrade" | null;
  readonly blocked: string | null;
  readonly waiting: boolean;
  // Issue #444: its pending ticket, for a link straight to it.
  readonly waitingId?: string | null;
  // Issue #349.
  readonly uses: readonly WorksWithEntry[];
  readonly usedBy: readonly { readonly plugin: string; readonly displayName: string; readonly required: boolean; readonly installed: boolean }[];
};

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
// `limit`: how many, newest first (the kernel's default is 50, at most 200).
export type ApprovalFilter = { readonly state?: ShellApprovalState | "all"; readonly plugin?: string; readonly view?: "decide" | "requested"; readonly limit?: number };

// Identity (docs/kernel.md section 2). Owner, Marketer or Staff.
export type Role = "owner" | "marketer" | "staff";
// `active`: has joined (a password or a linked sign-in provider) and is not
// disabled. `disabled`: an Owner turned the account off. Neither: invited,
// has not joined yet.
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
// clientId: set for an AI app that signed in with OAuth (issue #406).
export type McpTokenInfo = { readonly id: string; readonly userId: string; readonly label: string; readonly createdBy: string; readonly createdAt: string; readonly lastUsedAt: string | null; readonly revokedAt: string | null; readonly mayApprove: boolean; readonly mayBuild?: boolean; readonly clientId: string | null };
// What the OAuth consent page shows (issue #406). clientName is what the
// app says it is called; clientDomain is set only for an app whose identity
// was checked.
export type OAuthConsentInfo = { readonly clientId: string; readonly clientName: string; readonly clientDomain: string | null; readonly redirectHost: string; readonly redirectIsLoopback: boolean; readonly user: { readonly name: string; readonly email: string; readonly role: Role } };
export type SetupInput = { readonly token: string; readonly email: string; readonly name: string; readonly password: string };

// Sign-in providers (issue #375, docs/kernel.md section 37). A provider is
// data: its kind and the fields CONFIG_FIELDS describes, all from the kernel.
export type SigninChoice = { readonly id: string; readonly label: string };
// `screens`: how the active layout arranges the pages before sign-in.
export type SigninOptions = { readonly passwords: boolean; readonly providers: readonly SigninChoice[]; readonly screens?: ScreensDecl | null };
export type SigninConfig = { readonly kind: "oidc" | "oauth2"; readonly [field: string]: string | undefined };
export type SigninField = { readonly key: string; readonly kinds: readonly ("oidc" | "oauth2")[]; readonly label: string; readonly help: string; readonly required?: boolean; readonly options?: readonly { value: string; label: string }[] };
export type SigninPreset = { readonly id: string; readonly label: string; readonly config: SigninConfig; readonly trustEmails: boolean; readonly custom?: boolean; readonly note: string };
export type SigninProvider = {
  readonly id: string;
  readonly label: string;
  readonly config: SigninConfig;
  readonly clientId: string;
  readonly trustEmails: boolean;
  readonly enabled: boolean;
  readonly secretSet: boolean;
  readonly linked: number;
  // Null without an app host (APP_HOST): no provider can be used.
  readonly callbackUrl: string | null;
};
export type SigninStranded = { readonly id: string; readonly name: string; readonly email: string; readonly role: string };
export type SigninSettings = {
  readonly passwords: boolean;
  readonly providers: readonly SigninProvider[];
  readonly presets: readonly SigninPreset[];
  readonly fields: readonly SigninField[];
  // False without an app host (APP_HOST): providers cannot be used, and the
  // sign-in page and Profile list none.
  readonly available: boolean;
  readonly callbackPattern: string | null;
  // Who would have no way to sign in with password sign-in off.
  readonly strandedIfOff: readonly SigninStranded[];
};
export type SigninProviderInput = { id?: string; label?: string; config?: SigninConfig; clientId?: string; clientSecret?: string; trustEmails?: boolean; enabled?: boolean };
export type MySignin = {
  readonly hasPassword: boolean;
  readonly passwords: boolean;
  readonly logins: readonly { providerId: string; label: string; email: string | null; linkedAt: string }[];
  readonly providers: readonly SigninChoice[];
};

// The store (docs/store.md). Text a person or a plugin wrote arrives
// wrapped ({ kind: "untrusted_text" } or "untrusted_data").
// A kind is named "<plugin>.<name>"; its titles are the plugin's text.
// `image` (issue #288): the id of a raster image in the workspace's files.
export type KindFieldInfo = { name: string; title: string; type: "text" | "longtext" | "html" | "number" | "boolean" | "choice" | "date" | "link" | "json" | "image" | "file"; required?: boolean; options?: string[]; to?: string; description?: string };
// `menu` places the kind in a top-level menu section; `list` is what its list
// shows besides the name: field columns, a status field for filter tabs, and
// the plugin's actions as a button on each row (docs/store.md section 1).
// `under`: a tab on the list of that kind (a short name, of the same owner).
export type MenuPlace = { section: string; order?: number; under?: string };
// `input` (issue #289): the fields a dialog asks for before it runs.
export type KindListAction = { name: string; title: string; roles?: readonly string[]; input?: readonly KindFieldInfo[] };
// `view` (issue #259): table, board (lanes by `status`) or cards; the kernel
// resolves the active layout's choice into it.
// Issue #288: `cover` (an image field at the top of each card), `meta` (up
// to 3 fields as chips) and `people` (contact ids as avatars, or a count).
// Issue #301: `card`, the plugin's query action that draws each card (the
// kernel sanitizes it, POST /api/kinds/:kind/cards); `empty`, a View shown
// in place of an empty list.
export type KindList = { columns: readonly string[]; status?: string; actions: readonly KindListAction[]; view?: "table" | "board" | "cards"; cover?: string; meta?: readonly string[]; people?: string; card?: string; empty?: string };
// GET /api/appearance (issue #259): the active theme and layout (null: the
// app's own), and the installed plugins that declare one, for the Owner.
export type AppearanceInfo = {
  theme: { plugin: string; displayName: string; key?: string; logo?: string; mode?: ThemeMode } | null;
  layout: { plugin: string; displayName: string; sections?: readonly { name: string; icon?: string }[]; home?: readonly string[] } | null;
  themes: readonly { name: string; displayName: string }[];
  layouts: readonly { name: string; displayName: string }[];
  // `app`: it covers the app's own screens too.
  kit?: { plugin: string; displayName: string; version: string; app?: boolean } | null;
  kits?: readonly { name: string; displayName: string }[];
  // The kit's components the active layout draws pieces with.
  components?: { parts: Record<string, CardNode[]>; css: string } | null;
};
// `approval.sender` (issue #258): the field that holds an approvable item's
// sender address; the edit form offers the identities the user may use.
// `build` (issue #301): the plugin's version and install, which its cards
// are kept by.
export type KindInfo = { name: string; title: string; plural: string; owner: string; description?: string; build?: string; menu?: MenuPlace; list?: KindList; approval?: { sender?: string }; detail?: KindDetail; stats?: readonly string[]; fields: readonly KindFieldInfo[] };
// Issue #260 (docs/store.md section 1): how a thing's screen is laid out.
// Issue #289: related records and the screen's action buttons.
// Issue #301: `view`, the plugin's View that is a saved thing's main
// content (the form behind Edit); `code`, the fields behind the Code button.
export type KindDetail = { readonly summary?: readonly string[]; readonly groups?: readonly { readonly title: string; readonly fields: readonly string[]; readonly open?: boolean }[]; readonly related?: readonly KindRelated[]; readonly actions?: readonly KindListAction[]; readonly view?: string; readonly panel?: string; readonly code?: readonly string[] };
// Issue #301: a kind's cards as the kernel checked them: each card that
// passed (the kernel's own markup and its CSS apart), why the others are
// not shown, and the plugin install they are from.
// A card is a tree: text, or [tag, attributes, children] (card-host.ts
// builds it with createElement and checks it again).
export type CardNode = string | readonly [string, readonly (readonly [string, string])[], readonly CardNode[]];
// `kit`: the active design kit's stylesheet, adopted before the card's own.
export type CardContent = { readonly nodes: readonly CardNode[]; readonly css: string; readonly kit?: string };
export type CardsAnswer = { readonly build: string; readonly kit?: string; readonly cards: Readonly<Record<string, CardContent>>; readonly refused: Readonly<Record<string, string>>; readonly error?: string };
export type KindRelated = { readonly title: string; readonly source: string; readonly columns: readonly { readonly field: string; readonly label: string; readonly format?: Format }[]; readonly empty?: string };
export type ThingInfo = { id: string; kind: string; owner: string; name: unknown; data: Record<string, unknown>; revision: number; updatedAt: string; updatedBy: string | null };
// Issue #324: `approval`, an approvable item's latest approval (null when
// never asked), for the header on its screen.
export type ThingApproval = { readonly state: "pending" | "active" | "rejected" | "expired" | "withdrawn" | "changed" | "replaced"; readonly approvalId?: string };
export type ThingRead = { thing: ThingInfo; links: { field: string; id: string; kind: string; name: unknown }[]; linkedFrom: { id: string; kind: string; field: string }[]; refs?: ThingRefs; approval?: ThingApproval | null };
// Issue #288: what the kernel resolved for the things it answered with: each
// image's file (a raster image still kept; one not here is gone), the names
// of the things meta links point at, the people of `list.people` by name.
export type ThingRefs = {
  readonly files: Readonly<Record<string, { readonly id: string; readonly name: string; readonly contentType: string; readonly size: number }>>;
  readonly things: Readonly<Record<string, unknown>>;
  readonly contacts: Readonly<Record<string, { readonly name: unknown }>>;
};
export type ThingList = { things: readonly ThingInfo[]; next: string | null; refs?: ThingRefs };

// A file the kernel stored (POST /api/files, worker/kernel/media.ts).
export type UploadedFile = { readonly id: string; readonly name: string; readonly contentType: string; readonly size: number; readonly previewUrl: string; readonly publicPath: string };
// Issue #288: a file as the Media screen lists it (GET /api/files), and
// where one is used (GET /api/files/:id/info).
export type MediaFile = UploadedFile & { readonly source: "upload" | "import"; readonly plugin: string | null; readonly sourceUrl: string | null; readonly addedBy: string | null; readonly addedAt: string; readonly public: boolean; readonly version?: number; readonly missing?: true };
export type FileUses = {
  readonly pages: readonly { readonly path: string; readonly title: unknown; readonly plugin: string }[];
  readonly things: readonly { readonly id: string; readonly kind: string; readonly owner: string; readonly name: unknown; readonly approval: "pending" | "active" | null }[];
  readonly inUse: string | null;
  // Issue #297: the versions kept, newest first, and the places that use an
  // older one than the current.
  readonly versions?: readonly FileVersion[];
  readonly older?: {
    readonly pages: readonly { readonly path: string; readonly title: unknown; readonly plugin: string; readonly version: number }[];
    readonly items: readonly { readonly approvalId: string; readonly itemId: string; readonly kind: string; readonly name: unknown; readonly state: "pending" | "active"; readonly version: number }[];
    readonly waitingPages: readonly { readonly approvalId: string; readonly path: string; readonly version: number }[];
  };
};
export type FileVersion = { readonly version: number; readonly name: string; readonly contentType: string; readonly size: number; readonly addedBy: string | null; readonly plugin: string | null; readonly addedAt: string; readonly current: boolean; readonly public: boolean; readonly previewUrl: string; readonly publicPath: string; readonly missing?: true };
export type UseLatestResult = { readonly asked: readonly { readonly what: string; readonly approvalId: string }[]; readonly refused: readonly { readonly what: string; readonly reason: string }[] };
// Issue #295: the details installed plugins keep on a file (GET
// /api/files/:id/info `fields`), each plugin with every field it declares
// and the value it holds (null: none). Names, titles, options and values
// are plugin text.
export type FileFieldType = "text" | "longtext" | "number" | "boolean" | "date" | "choice" | "tags";
export type FileFieldInfo = { readonly name: string; readonly title: string; readonly description?: string; readonly type: FileFieldType; readonly options?: readonly string[]; readonly min?: number; readonly max?: number; readonly value: string | number | boolean | readonly string[] | null };
export type PluginFileFields = { readonly plugin: string; readonly displayName: string; readonly fields: readonly FileFieldInfo[] };
// Issue #295: an action a plugin puts on a file or a contact (GET
// /api/mounts/media and /api/mounts/contacts), with its input fields.
export type MountAction = { readonly plugin: string; readonly displayName: string; readonly name: string; readonly title: string; readonly roles?: readonly string[]; readonly input?: readonly KindFieldInfo[] };
// A filter the list's bar offers: a plugin's field (`<plugin>.<field>`) and
// the values to choose from.
export type FieldFilter = { readonly plugin: string; readonly displayName: string; readonly field: string; readonly title: string; readonly values: readonly string[]; readonly type?: "choice" | "tags" };
export type MediaMounts = { readonly filters: readonly FieldFilter[]; readonly actions: readonly MountAction[] };
export type ContactMounts = { readonly filters: { readonly tags: readonly string[]; readonly fields: readonly FieldFilter[] }; readonly actions: readonly MountAction[] };

// Issue #296: an experience frame of an installed plugin (GET
// /api/experiences). Titles and names are plugin text.
export type ExperienceMount = "media.view" | "contacts.view" | "kind.view" | "file.panel" | "contact.panel" | "thing.panel" | "file.editor" | "contact.editor" | "page";
export type ExperienceInfo = { readonly plugin: string; readonly displayName: string; readonly id: string; readonly title: string; readonly mount: ExperienceMount; readonly kind?: string; readonly menu?: { readonly section: string; readonly order?: number } };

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
  createMcpToken(userId: string, label: string, mayApprove?: boolean, mayBuild?: boolean): Promise<{ token: string; info: McpTokenInfo }>;
  revokeMcpToken(id: string): Promise<void>;
  // Issue #406: OAuth sign-in for MCP clients.
  oauthConsent(handle: string): Promise<OAuthConsentInfo>;
  decideOAuthConsent(handle: string, decision: "allow" | "deny"): Promise<{ redirectTo: string }>;
  listMcpGrants(): Promise<McpTokenInfo[]>;
  revokeMcpGrant(id: string): Promise<void>;
  setMcpTokenMayApprove(id: string, mayApprove: boolean): Promise<McpTokenInfo>;
  // Daily work only (false), or building plugins too.
  setMcpTokenMayBuild(id: string, mayBuild: boolean): Promise<McpTokenInfo>;
  // Sign-in providers (issue #375). Each start resolves with the provider's
  // address for the browser to open.
  signinOptions(): Promise<SigninOptions>;
  startSignin(providerId: string, inviteToken?: string, next?: string): Promise<{ url: string }>;
  recoverSignin(input: { token: string; email: string; password?: string; provider?: string }): Promise<{ user: WorkspaceUser } | { url: string }>;
  mySignin(): Promise<MySignin>;
  linkProvider(providerId: string): Promise<{ url: string }>;
  unlinkProvider(providerId: string): Promise<void>;
  // Owner only.
  signinSettings(): Promise<SigninSettings>;
  setPasswordSignin(on: boolean): Promise<void>;
  addSigninProvider(input: SigninProviderInput): Promise<SigninProvider>;
  updateSigninProvider(id: string, input: SigninProviderInput): Promise<SigninProvider>;
  removeSigninProvider(id: string): Promise<{ unlinked: number }>;
  listPlugins(): Promise<PluginSummary[]>;
  getPluginUi(plugin: string): Promise<PluginUi>;
  // Owner only: the newest page of the plugin's log (issue #270 shows it on
  // the plugin's own page).
  getPluginLog(plugin: string): Promise<readonly PluginLogLine[]>;
  // Issue #166, Owner only. Asks for an uninstall: resolves with the ticket
  // id; nothing changes until an Owner approves it in the inbox.
  requestUninstall(plugin: string, deleteData: boolean): Promise<{ approvalId: string }>;
  // Issue #341, Owner only: the plugin's keys for calls from outside and
  // its calls without a key. createInboundKey's secret is shown once.
  getInbound?(plugin: string): Promise<InboundInfo>;
  createInboundKey?(plugin: string, label: string): Promise<{ key: InboundKeyInfo; secret: string }>;
  revokeInboundKey?(plugin: string, id: string): Promise<void>;
  setInboundPublic?(plugin: string, enabled: boolean, origins: readonly string[]): Promise<InboundPublic>;
  // Owner only: the keys the plugin's manifest declares and whether each is
  // connected, and connecting one: a value for each of its kind's fields
  // (issue #352). Never returns a secret.
  getCredentials?(plugin: string): Promise<CredentialInfo[]>;
  connectCredential?(plugin: string, credential: string, value: Readonly<Record<string, string>>): Promise<void>;
  // Sender identities (issue #258): the ones this user may use, and asking
  // an Owner to add one.
  listSenders(): Promise<readonly SenderIdentity[]>;
  requestSender(input: { address: string; name: string; replyTo: string; users: string[] | null }): Promise<{ approvalId: string }>;
  listKeptData(): Promise<readonly KeptDataInfo[]>;
  // Issue #343: the plugin catalog (any role), and an Owner's request for a
  // catalog plugin: the install or upgrade ticket, which waits for sign-off.
  listCatalog(): Promise<readonly CatalogPlugin[]>;
  requestFromCatalog(plugin: string, keptData?: "restore" | "clean"): Promise<{ approvalId: string; mode: "install" | "upgrade" }>;
  deleteKeptData(plugin: string): Promise<void>;
  // Issue #262, Owner or Marketer: adds a file to the workspace's files and
  // resolves with it (a plugin Form's file field passes its id on).
  uploadFile(file: Blob, name: string): Promise<UploadedFile>;
  // Issue #288: the workspace's files, newest first (any role); one file
  // with where it is used; and deleting one (Owner or Marketer), refused
  // while a live page or an approved email uses it.
  // Issue #295: `fields` filters by plugins' file fields
  // ("<plugin>.<field>": a choice value or a tag), and the text also
  // matches their values.
  listFiles(o?: { text?: string; type?: string; after?: string; limit?: number; fields?: Readonly<Record<string, string>> }): Promise<{ files: readonly MediaFile[]; next: string | null }>;
  fileInfo(id: string): Promise<{ file: MediaFile; uses: FileUses; fields?: readonly PluginFileFields[] }>;
  deleteFile(id: string): Promise<void>;
  // Issue #296: every installed plugin's experience frames; one call from a
  // frame, forwarded ({ op, args } or { action, input }); and a frame the app
  // gave up on, for the plugin's log.
  experiences(): Promise<readonly ExperienceInfo[]>;
  experienceCall(plugin: string, id: string, body: Record<string, unknown>): Promise<unknown>;
  experienceFailed(plugin: string, id: string, reason: string, message: string): Promise<void>;
  // Issue #297: a file editor saves a new version of the file it was opened
  // on (Owner or Marketer); "Use the new version in N places"; a contact
  // merge the person confirmed in the app's dialog (Owner or Marketer),
  // naming the contact editor that asked, if one did.
  experienceSaveFile(plugin: string, id: string, fileId: string, file: Blob): Promise<unknown>;
  // Issue #297: a file's current bytes, read by the app (same origin, the
  // session cookie) for an editor, which gets them over the channel.
  fileBytes(fileId: string): Promise<{ contentType: string; bytes: ArrayBuffer }>;
  useLatestVersion(fileId: string): Promise<UseLatestResult>;
  mergeContacts(keep: string, other: string, asker?: { plugin: string; experience: string }): Promise<unknown>;
  // Issue #295: a person saves one plugin's fields on a file (Owner or
  // Marketer); null clears one. Resolves with every plugin's fields.
  setFileFields(id: string, plugin: string, values: Readonly<Record<string, unknown>>): Promise<readonly PluginFileFields[]>;
  // Issue #295: what plugins add to Media and Contacts.
  mediaMounts(): Promise<MediaMounts>;
  contactMounts(): Promise<ContactMounts>;
  // Query and command actions alike. Resolves with the action's result.
  runAction(plugin: string, action: string, input: Record<string, unknown>): Promise<unknown>;
  // Issue #266: a page's query actions in one request, each run with `{}`.
  // Resolves with each source's result, or the KernelApiError it failed
  // with. Optional: a view without it runs each query on its own.
  runQueries?(plugin: string, sources: readonly string[]): Promise<Record<string, QueryOutcome>>;
  // Issue #289: a kind's related queries for one thing, each run with
  // { id } through the same route; the kernel says which rows' contactId
  // are contacts.
  runRelated(plugin: string, sources: readonly string[], id: string): Promise<RelatedOutcome>;
  // Issue #331: summaries, never payloads; approvalCounts builds nothing.
  listApprovals(filter?: ApprovalFilter): Promise<ShellApprovalSummary[]>;
  // One page and where the next starts (null on the last): the inbox
  // follows `next` as `cursor` to reach every ticket.
  listApprovalPage(filter?: ApprovalFilter & { cursor?: string }): Promise<ApprovalPage>;
  approvalCounts(view?: "decide" | "requested"): Promise<ApprovalCounts>;
  // One ticket in full (issue #93): the inbox opens an email or a page
  // sign-off with it.
  getApproval(approvalId: string): Promise<ShellApproval>;
  // The business name and address: read by anyone, set by an Owner.
  getBusinessIdentity(): Promise<BusinessIdentity | null>;
  setBusinessIdentity(input: { name: string; address: string }): Promise<BusinessIdentity>;
  // The sender of every email (issue #214): read by anyone, set by an Owner.
  // A save replaces all three values, so the form sends all three.
  getEmailSettings(): Promise<EmailSettings>;
  setEmailSender(input: { fromAddress: string; fromName: string; replyTo: string }): Promise<EmailSettings>;
  // Contacts (issue #163). Any role lists them; only an Owner deletes one on
  // request, and only an Owner reads the deletions.
  // Issue #295: `filters` keeps the contacts with a tag, or a value of a
  // plugin's choice field ("<plugin>.<field>").
  findContacts(text?: string, filters?: { tag?: string; fields?: Readonly<Record<string, string>> }): Promise<readonly ContactSummary[]>;
  // Contacts in the app (issue #218). Any role adds a contact and corrects
  // one by its id. Adding never changes a contact: when the email or the
  // phone finds one, `created` is false, `contact` is the one that is
  // already there, untouched, and `matched` says what found it. Any role
  // reads a contact and its consent; recording follows the kernel's rules (a
  // stop: any role; "agreed": an Owner or a Marketer, and after a stop an
  // Owner). Only an Owner changes the email of a contact who asked to stop:
  // a Marketer or Staff is refused.
  addContact(input: ContactFieldsInput): Promise<{ contact: ContactSummary; created: boolean; matched: readonly ("email" | "phone")[] }>;
  updateContact(contactId: string, input: ContactFieldsInput): Promise<{ contact: ContactSummary; changed: boolean }>;
  getContact(contactId: string): Promise<ContactSummary>;
  getContactConsent(contactId: string): Promise<ContactConsent>;
  recordConsent(contactId: string, channel: "email", basis: "express" | "withdrawn"): Promise<void>;
  // The suppression list, Owner only. Removing an entry gives no consent.
  // With `address`, only that address's entries (the kernel lists at most
  // 500 without it). Removals are kept for good: who and when, never the
  // address (issue #224).
  listSuppressions(address?: string): Promise<readonly SuppressionInfo[]>;
  listSuppressionRemovals(): Promise<readonly SuppressionRemoval[]>;
  removeSuppression(id: string): Promise<void>;
  deleteContact(contactId: string): Promise<ContactDeletionInfo>;
  listContactDeletions(): Promise<readonly ContactDeletionInfo[]>;
  // The do-not-contact list (issue #189), Owner only.
  checkDoNotContact(address: string): Promise<readonly DoNotContactEntry[]>;
  removeDoNotContact(address: string): Promise<readonly DoNotContactEntry[]>;
  listDoNotContactRemovals(): Promise<readonly DoNotContactRemoval[]>;
  // The store (docs/store.md): the kinds plugins declare, the same calls for
  // each. Anyone reads; an Owner or a Marketer saves and deletes.
  listKinds(): Promise<readonly KindInfo[]>;
  listThings(kind: string, o?: { text?: string; after?: string }): Promise<ThingList>;
  getThing(kind: string, id: string): Promise<ThingRead>;
  saveThing(kind: string, input: { id?: string; name?: string; data?: Record<string, unknown>; revision?: number }): Promise<ThingRead>;
  deleteThing(kind: string, id: string): Promise<void>;
  // Issue #301: the plugin's cards for up to 50 things of a kind.
  getCards(kind: string, ids: readonly string[]): Promise<CardsAnswer>;
  // Sending limits (issue #164): anyone reads them; an Owner sets them and
  // sees every change.
  getSendingLimits(): Promise<SendingLimits>;
  // Backups (issue #351), Owner only. The key comes back once, from
  // createBackupKey, and never again.
  getBackups(): Promise<BackupOverview>;
  createBackupKey(replace: boolean): Promise<{ key: string }>;
  setBackupSettings(input: BackupSettingsInput): Promise<BackupOverview>;
  requestBackupDestination(input: { kind: "r2" | "plugin"; plugin?: string; target: string }): Promise<{ approvalId: string }>;
  startBackup(): Promise<{ runId: string }>;
  listBackupsAtDestination(): Promise<readonly { readonly id: string }[]>;
  startBackupDryRun(backupId: string, key: string): Promise<{ runId: string }>;
  // `over` (issue #400): restore over this workspace, after a safety backup
  // (the run started; the restore follows it).
  // `anyway`: past the refusal to restore before an unfinished restore's
  // safety backup (backup.restore_safety_first), an Owner's explicit choice.
  startRestore(backupId: string, key: string, over?: boolean, anyway?: boolean): Promise<{ runId: string; safetyBackupId?: string }>;
  getBackupRun(id: string): Promise<BackupRun>;
  stopBackupRun(id: string): Promise<BackupRun>;
  removeVaultKey(check: string, confirm: boolean): Promise<{ removed: string }>;
  setSendingLimits(input: Partial<Record<SendingSettingName, number>> & Partial<Record<SendingSwitchName, boolean>>): Promise<SendingLimits>;
  // Issue #259: the active theme and layout; an Owner chooses them (null:
  // the app's own).
  getAppearance(): Promise<AppearanceInfo>;
  setAppearance(slot: "theme" | "layout" | "kit", plugin: string | null): Promise<void>;
  // `shownDigest` is payloadDigest() of the payload the approver saw
  // (src/shell/digest.ts); the kernel refuses the decision if it differs.
  decide(approvalId: string, decision: Decision, comment?: string, shownDigest?: string): Promise<ShellApproval>;
  // An Owner or a Marketer withdraws an active send approval.
  withdraw(approvalId: string): Promise<ShellApproval>;
  // Activity (issue #261, docs/kernel.md section 24): work running and what
  // finished lately, newest first, with the running count; `items` keeps
  // those store things' (the rows on screen, at most 100). The summary is for the menu on every render: the running
  // count, how many move (the app polls only while one does) and the user's
  // unread notices about work that ended.
  listActivity(items?: readonly string[]): Promise<{ activity: readonly ActivityInfo[]; running: number }>;
  activitySummary(): Promise<ActivitySummary>;
  // Marks one of the user's own notices read.
  dismissNotice(id: string): Promise<void>;
  // The contract digest the kernel sent with its last answer
  // (x-opensignoff-contract), or null when it sent none. docs/deploy.md
  // section 1.
  kernelContract(): string | null;
}

export type ActivityState = "queued" | "running" | "waiting" | "done" | "failed";
// `title` and `message` may quote a plugin or a person: shown as text.
export type ActivityInfo = {
  readonly id: string;
  readonly kind: "plugin" | "send" | "workflow" | "approval";
  readonly plugin: string | null;
  readonly title: string;
  readonly state: ActivityState;
  readonly done: number | null;
  readonly total: number | null;
  readonly message: string | null;
  readonly item: string | null;
  readonly startedBy: string | null;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly finishedAt: string | null;
  readonly link: string | null;
};
export type ActivityNotice = { readonly id: string; readonly title: string; readonly body: string; readonly createdAt: string };
export type ActivitySummary = { readonly running: number; readonly moving: number; readonly notices: readonly ActivityNotice[] };

export type Issue = { readonly path: string; readonly message: string };

export type QueryOutcome = { readonly ok: true; readonly result: unknown } | { readonly ok: false; readonly error: KernelApiError };
// Issue #289: a thing's related records, and which rows' contactId the kernel
// found to be contacts.
export type RelatedOutcome = { readonly outcomes: Record<string, QueryOutcome>; readonly contacts: readonly string[] };
type QueryAnswer = { result?: unknown; error?: { code?: unknown; message?: unknown; issues?: unknown } };
function outcomes(sources: readonly string[], results: Record<string, QueryAnswer> | undefined): Record<string, QueryOutcome> {
  const out: Record<string, QueryOutcome> = {};
  for (const source of sources) {
    const a = results?.[source];
    if (a && "result" in a) out[source] = { ok: true, result: a.result };
    else {
      const e = a?.error;
      const issues = Array.isArray(e?.issues) ? (e!.issues as unknown[]).filter(isIssue) : [];
      out[source] = { ok: false, error: new KernelApiError(422, typeof e?.code === "string" ? e.code : "bad_response", typeof e?.message === "string" ? e.message : "The kernel gave no answer for this query.", issues) };
    }
  }
  return out;
}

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

  // `file`: an upload (issue #262), the bytes themselves as the body.
  async function call<T>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown, file?: Blob): Promise<T> {
    let res: Response;
    try {
      res = await fetchImpl(root + path, {
        method,
        // The shell's own contract digest: the kernel refuses a
        // state-changing request built for another contract.
        headers:
          file !== undefined
            ? { accept: "application/json", "content-type": "application/octet-stream", "x-file-type": file.type, [CONTRACT_HEADER]: CONTRACT_DIGEST }
            : body === undefined
              ? { accept: "application/json", [CONTRACT_HEADER]: CONTRACT_DIGEST }
              : { accept: "application/json", "content-type": "application/json", [CONTRACT_HEADER]: CONTRACT_DIGEST },
        body: file !== undefined ? file : body === undefined ? undefined : JSON.stringify(body),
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

  async function approvalPage(filter: ApprovalFilter & { cursor?: string } = {}): Promise<ApprovalPage> {
    const q = new URLSearchParams();
    if (filter.state) q.set("state", filter.state);
    if (filter.plugin) q.set("plugin", filter.plugin);
    if (filter.view && filter.view !== "decide") q.set("view", filter.view);
    if (filter.limit !== undefined) q.set("limit", String(filter.limit));
    if (filter.cursor) q.set("cursor", filter.cursor);
    const qs = q.toString();
    const page = await call<ApprovalPage>("GET", `/approvals${qs ? "?" + qs : ""}`);
    return { approvals: page.approvals, next: page.next ?? null };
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
    async signinOptions() {
      return call<SigninOptions>("GET", "/signin/providers");
    },
    async startSignin(providerId, inviteToken, next) {
      return call<{ url: string }>("POST", `/signin/${seg(providerId)}/start`, { ...(inviteToken ? { purpose: "invite", inviteToken } : {}), ...(next ? { next } : {}) });
    },
    async recoverSignin(input) {
      return call<{ user: WorkspaceUser } | { url: string }>("POST", "/signin/recover", input);
    },
    async mySignin() {
      return call<MySignin>("GET", "/me/signin");
    },
    async linkProvider(providerId) {
      return call<{ url: string }>("POST", `/me/signin/${seg(providerId)}/link`, {});
    },
    async unlinkProvider(providerId) {
      await call("DELETE", `/me/signin/${seg(providerId)}`, {});
    },
    async signinSettings() {
      return call<SigninSettings>("GET", "/settings/signin");
    },
    async setPasswordSignin(on) {
      await call("POST", "/settings/signin/passwords", { on });
    },
    async addSigninProvider(input) {
      return (await call<{ provider: SigninProvider }>("POST", "/settings/signin/providers", input)).provider;
    },
    async updateSigninProvider(id, input) {
      return (await call<{ provider: SigninProvider }>("POST", `/settings/signin/providers/${seg(id)}`, input)).provider;
    },
    async removeSigninProvider(id) {
      return call<{ unlinked: number }>("DELETE", `/settings/signin/providers/${seg(id)}`, {});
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
    async createMcpToken(userId, label, mayApprove = false, mayBuild = true) {
      return call<{ token: string; info: McpTokenInfo }>("POST", "/mcp/tokens", { userId, label, mayApprove, mayBuild });
    },
    async revokeMcpToken(id) {
      await call("POST", `/mcp/tokens/${seg(id)}/revoke`, {});
    },
    async oauthConsent(handle) {
      return call<OAuthConsentInfo>("GET", `/oauth/consent/${seg(handle)}`);
    },
    async decideOAuthConsent(handle, decision) {
      return call<{ redirectTo: string }>("POST", "/oauth/consent", { handle, decision });
    },
    async listMcpGrants() {
      return (await call<{ grants: McpTokenInfo[] }>("GET", "/mcp/grants")).grants;
    },
    async revokeMcpGrant(id) {
      await call("POST", `/mcp/grants/${seg(id)}/revoke`, {});
    },
    async setMcpTokenMayBuild(id, mayBuild) {
      return (await call<{ info: McpTokenInfo }>("POST", `/mcp/tokens/${seg(id)}/build-switch`, { mayBuild })).info;
    },
    async setMcpTokenMayApprove(id, mayApprove) {
      return (await call<{ info: McpTokenInfo }>("POST", `/mcp/tokens/${seg(id)}/approve-switch`, { mayApprove })).info;
    },
    async listPlugins() {
      return (await call<{ plugins: PluginSummary[] }>("GET", "/plugins")).plugins;
    },
    async getPluginUi(plugin) {
      return call<PluginUi>("GET", `/plugins/${seg(plugin)}/ui`);
    },
    async getPluginLog(plugin) {
      return (await call<{ log: PluginLogLine[] }>("GET", `/plugins/${seg(plugin)}/log`)).log;
    },
    async requestUninstall(plugin, deleteData) {
      return (await call<{ ticket: { approvalId: string } }>("POST", `/plugins/${seg(plugin)}/uninstall`, { deleteData })).ticket;
    },
    async getInbound(plugin) {
      return call<InboundInfo>("GET", `/plugins/${seg(plugin)}/inbound`);
    },
    async createInboundKey(plugin, label) {
      return call<{ key: InboundKeyInfo; secret: string }>("POST", `/plugins/${seg(plugin)}/inbound/keys`, { label });
    },
    async revokeInboundKey(plugin, id) {
      await call("DELETE", `/plugins/${seg(plugin)}/inbound/keys/${seg(id)}`, {});
    },
    async setInboundPublic(plugin, enabled, origins) {
      return (await call<{ public: InboundPublic }>("POST", `/plugins/${seg(plugin)}/inbound/public`, { enabled, origins })).public;
    },
    async getCredentials(plugin) {
      return (await call<{ credentials: CredentialInfo[] }>("GET", `/plugins/${seg(plugin)}/credentials`)).credentials;
    },
    async connectCredential(plugin, credential, value) {
      await call("POST", `/plugins/${seg(plugin)}/credentials/${seg(credential)}`, value);
    },
    async listKeptData() {
      return (await call<{ kept: KeptDataInfo[] }>("GET", "/kept-data")).kept;
    },
    async listCatalog() {
      return (await call<{ plugins: CatalogPlugin[] }>("GET", "/catalog")).plugins;
    },
    async requestFromCatalog(plugin, keptData) {
      const r = await call<{ ticket: { approvalId: string }; mode: "install" | "upgrade" }>("POST", `/catalog/${seg(plugin)}/request`, keptData ? { keptData } : {});
      return { approvalId: r.ticket.approvalId, mode: r.mode };
    },
    async deleteKeptData(plugin) {
      await call("POST", `/kept-data/${seg(plugin)}/delete`, {});
    },
    async uploadFile(file, name) {
      return (await call<{ file: UploadedFile }>("POST", `/files?name=${seg(name)}`, undefined, file)).file;
    },
    async listFiles(o = {}) {
      const q = new URLSearchParams();
      if (o.text) q.set("text", o.text);
      if (o.type) q.set("type", o.type);
      if (o.after) q.set("after", o.after);
      if (o.limit !== undefined) q.set("limit", String(o.limit));
      for (const [k, v] of Object.entries(o.fields ?? {})) if (v) q.set(`f.${k}`, v);
      const qs = q.toString();
      return call<{ files: MediaFile[]; next: string | null }>("GET", `/files${qs ? `?${qs}` : ""}`);
    },
    async fileInfo(id) {
      return call<{ file: MediaFile; uses: FileUses; fields?: PluginFileFields[] }>("GET", `/files/${seg(id)}/info`);
    },
    async deleteFile(id) {
      await call("POST", `/files/${seg(id)}/delete`, {});
    },
    async experiences() {
      return (await call<{ experiences: ExperienceInfo[] }>("GET", "/experiences")).experiences;
    },
    async experienceCall(plugin, id, body) {
      return (await call<{ result: unknown }>("POST", `/plugins/${seg(plugin)}/experiences/${seg(id)}/call`, body)).result;
    },
    async experienceFailed(plugin, id, reason, message) {
      await call("POST", `/plugins/${seg(plugin)}/experiences/${seg(id)}/failed`, { reason, message });
    },
    async experienceSaveFile(plugin, id, fileId, file) {
      return (await call<{ file: unknown }>("POST", `/plugins/${seg(plugin)}/experiences/${seg(id)}/files/${seg(fileId)}`, undefined, file)).file;
    },
    async fileBytes(fileId) {
      let res: Response;
      try {
        res = await fetchImpl(`${root}/files/${seg(fileId)}`, { method: "GET", credentials: "same-origin" });
      } catch (err) {
        throw new KernelApiError(0, "network", `Could not reach the kernel API: ${(err as Error).message}`);
      }
      if (!res.ok) throw new KernelApiError(res.status, "http_" + res.status, `Could not read the file (status ${res.status}).`);
      return { contentType: (res.headers.get("content-type") ?? "").split(";")[0].trim(), bytes: await res.arrayBuffer() };
    },
    async useLatestVersion(fileId) {
      return call<UseLatestResult>("POST", `/files/${seg(fileId)}/use-latest`, {});
    },
    async mergeContacts(keep, other, asker) {
      return call<unknown>("POST", `/contacts/${seg(keep)}/merge`, { other, ...(asker ?? {}) });
    },
    async setFileFields(id, plugin, values) {
      return (await call<{ fields: PluginFileFields[] }>("POST", `/files/${seg(id)}/fields`, { plugin, values })).fields;
    },
    async mediaMounts() {
      return call<MediaMounts>("GET", "/mounts/media");
    },
    async runAction(plugin, action, input) {
      return (await call<{ result: unknown }>("POST", `/plugins/${seg(plugin)}/actions/${seg(action)}`, { input })).result;
    },
    async runQueries(plugin, sources) {
      const { results } = await call<{ results: Record<string, QueryAnswer> }>("POST", `/plugins/${seg(plugin)}/queries`, { sources });
      return outcomes(sources, results);
    },
    async runRelated(plugin, sources, id) {
      const r = await call<{ results: Record<string, QueryAnswer>; contacts?: unknown }>("POST", `/plugins/${seg(plugin)}/queries`, { sources, input: { id } });
      return { outcomes: outcomes(sources, r.results), contacts: Array.isArray(r.contacts) ? r.contacts.filter((c): c is string => typeof c === "string") : [] };
    },
    async listApprovals(filter = {}) {
      return (await approvalPage(filter)).approvals;
    },
    listApprovalPage: approvalPage,
    async approvalCounts(view = "decide") {
      return call<ApprovalCounts>("GET", `/approvals/counts${view !== "decide" ? `?view=${view}` : ""}`);
    },
    async getApproval(approvalId) {
      return (await call<{ approval: ShellApproval }>("GET", `/approvals/${seg(approvalId)}`)).approval;
    },
    async findContacts(text, filters = {}) {
      const q = new URLSearchParams();
      if (text !== undefined && text !== "") q.set("text", text);
      if (filters.tag) q.set("tag", filters.tag);
      for (const [k, v] of Object.entries(filters.fields ?? {})) if (v) q.set(`f.${k}`, v);
      q.set("limit", String(CONTACT_LIST_MAX));
      return (await call<{ contacts: ContactSummary[] }>("GET", `/contacts?${q.toString()}`)).contacts;
    },
    async contactMounts() {
      return call<ContactMounts>("GET", "/mounts/contacts");
    },
    async addContact(input) {
      return call<{ contact: ContactSummary; created: boolean; matched: ("email" | "phone")[] }>("POST", "/contacts", input);
    },
    async updateContact(contactId, input) {
      return call<{ contact: ContactSummary; changed: boolean }>("POST", `/contacts/${seg(contactId)}`, input);
    },
    async getContact(contactId) {
      return (await call<{ contact: ContactSummary }>("GET", `/contacts/${seg(contactId)}`)).contact;
    },
    async getContactConsent(contactId) {
      type Stops = { withdrawal: ContactStop | null; suppressions: ContactSuppression[]; noAddress: string | null };
      const r = await call<{ consent: { marketing: { email: ContactConsentState } }; stops: { email: Stops } }>("GET", `/contacts/${seg(contactId)}/consent`);
      return { email: { consent: r.consent.marketing.email, ...r.stops.email } };
    },
    async recordConsent(contactId, channel, basis) {
      await call("POST", `/contacts/${seg(contactId)}/consent`, { channel, basis });
    },
    async listSuppressions(address) {
      const q = address === undefined || address === "" ? "" : `?${new URLSearchParams({ address }).toString()}`;
      return (await call<{ suppressions: SuppressionInfo[] }>("GET", `/suppressions${q}`)).suppressions;
    },
    async listSuppressionRemovals() {
      return (await call<{ removals: SuppressionRemoval[] }>("GET", "/suppressions/removals")).removals;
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
      return call<ThingList>("GET", `/store/${seg(kind)}${qs ? `?${qs}` : ""}`);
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
    async getCards(kind, ids) {
      return call<CardsAnswer>("POST", `/kinds/${seg(kind)}/cards`, { ids });
    },
    async getSendingLimits() {
      return call<SendingLimits>("GET", "/settings/sending");
    },
    async getBackups() {
      return call<BackupOverview>("GET", "/backups");
    },
    async createBackupKey(replace) {
      return call<{ key: string }>("POST", "/backups/key", { replace });
    },
    async setBackupSettings(input) {
      return call<BackupOverview>("POST", "/backups/settings", input);
    },
    async requestBackupDestination(input) {
      return call<{ approvalId: string }>("POST", "/backups/destination", input);
    },
    async startBackup() {
      return call<{ runId: string }>("POST", "/backups/run", {});
    },
    async listBackupsAtDestination() {
      return (await call<{ backups: { id: string }[] }>("GET", "/backups/available")).backups;
    },
    async startBackupDryRun(backupId, key) {
      return call<{ runId: string }>("POST", "/backups/dry-run", { backupId, key });
    },
    async startRestore(backupId, key, over, anyway) {
      return call<{ runId: string; safetyBackupId?: string }>("POST", "/backups/restore", { backupId, key, ...(over ? { over: true } : {}), ...(anyway ? { anyway: true } : {}) });
    },
    async getBackupRun(id) {
      return (await call<{ run: BackupRun }>("GET", `/backups/runs/${encodeURIComponent(id)}`)).run;
    },
    async stopBackupRun(id) {
      return (await call<{ run: BackupRun }>("POST", `/backups/runs/${encodeURIComponent(id)}/stop`, {})).run;
    },
    // Issue #425: `confirm` false answers 409 backup.confirm with the warning.
    async removeVaultKey(check, confirm) {
      return call<{ removed: string }>("POST", "/backups/vault-keys/remove", { check, ...(confirm ? { confirm: true } : {}) });
    },
    async setSendingLimits(input) {
      return call<SendingLimits>("POST", "/settings/sending", input);
    },
    async getAppearance() {
      return call<AppearanceInfo>("GET", "/appearance");
    },
    async setAppearance(slot, plugin) {
      await call<unknown>("POST", "/appearance", { slot, plugin });
    },
    async decide(approvalId, decision, comment, shownDigest) {
      const body: Record<string, string> = { decision };
      if (comment !== undefined && comment !== "") body.comment = comment;
      if (shownDigest !== undefined) body.shownDigest = shownDigest;
      return (await call<{ approval: ShellApproval }>("POST", `/approvals/${seg(approvalId)}/decision`, body)).approval;
    },
    async listSenders() {
      return (await call<{ senders: SenderIdentity[] }>("GET", "/senders")).senders;
    },
    async requestSender(input) {
      return (await call<{ ticket: { approvalId: string } }>("POST", "/senders", { address: input.address, name: input.name, replyTo: input.replyTo, users: input.users })).ticket;
    },
    async withdraw(approvalId) {
      return (await call<{ approval: ShellApproval }>("POST", `/approvals/${seg(approvalId)}/withdraw`, {})).approval;
    },
    async listActivity(items) {
      return call<{ activity: ActivityInfo[]; running: number }>("GET", `/activity${items ? `?${items.length ? items.map((i) => `item=${seg(i)}`).join("&") : "item="}` : ""}`);
    },
    async activitySummary() {
      return call<ActivitySummary>("GET", "/activity/summary");
    },
    async dismissNotice(id) {
      await call("POST", `/notifications/${seg(id)}/read`, {});
    },
  };
}

function isIssue(v: unknown): v is Issue {
  return typeof v === "object" && v !== null && typeof (v as Issue).path === "string" && typeof (v as Issue).message === "string";
}
