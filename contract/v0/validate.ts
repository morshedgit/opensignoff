// Validator for a whole plugin bundle, contract v0. Pure TypeScript with no
// runtime dependencies and no Node or Workers APIs beyond TextEncoder, so the
// kernel can run the same code in workerd and the tests run it in Node.
//
// A bundle is a map of relative POSIX path to file text, the form in which
// plugin source arrives over MCP or from git:
//
//   manifest.json            required
//   ui.json                  required
//   worker.ts                required
//   migrations/NNNN_name.sql zero or more, numbered 0001, 0002, ... with no gaps
//   icon.svg or icon.png     optional, the plugin's icon (issue #270, icon.ts)
//   experiences/<id>.js      one per manifest experience (issue #296)
//
// Every rule reports a stable `code`; tests assert on codes, and the builder
// can show `message` to the AI so it can fix the bundle.
import manifestSchema from "./manifest.schema.json" with { type: "json" };
import uiSchema from "./ui.schema.json" with { type: "json" };
import scopeList from "./scopes.json" with { type: "json" };
import { unsupportedKeywords, validateSchema, type JsonSchema } from "./jsonschema.ts";
import { hasHidden, HIDDEN_CLASS } from "./hidden.ts";
import { fixedStyles, themeProblems, type LayoutDecl, type ListView, type ThemeDecl } from "./theme.ts";
import { ICON_FILES, iconProblems } from "./icon.ts";
import { screenProblems } from "./screens.ts";
import { eventDataDeclProblem, ownValuesProblem, type EventDataDecl } from "./event-data.ts";

// The one contract version this validator (and the kernel that embeds it)
// accepts. Nothing has shipped, so there is no older version to carry.
export const CONTRACT_VERSION = "0.7";
export const CONTRACT_TYPES_MODULE = "@opensignoff/contract/v0";
export const MAX_BUNDLE_BYTES = 1024 * 1024;

export type Bundle = Record<string, string>;

export type BundleError = {
  code: string;
  file: string;
  // JSON Pointer for JSON files, "line N" for source files, "" otherwise.
  path: string;
  message: string;
};

export type Scope = {
  name: string;
  binding: string | null;
  methods: string[];
  implies: string[];
  effect: "read" | "write" | "send" | "spend" | "publish" | "install";
  requiresApproval: boolean;
  title: string;
  consent: string;
};

export const SCOPES: readonly Scope[] = scopeList.scopes as Scope[];
const SCOPE_BY_NAME = new Map(SCOPES.map((s) => [s.name, s]));

// Events the kernel emits. Subscribing to one needs the read scopes for the
// data it carries, so events are not a way around crm.*.read. `own`: the
// scope that alone lets a plugin receive the events it caused itself
// (form.sent on its own pages: gate.publish, issue #276).
// `trigger` (issue #308): the event can fire an item's trigger; see the
// trigger catalogue (triggerEntry, below).
export type CoreEvent = { type: string; requires: string[]; own?: string; description: string; trigger?: CoreTrigger };
export const CORE_EVENTS: readonly CoreEvent[] = scopeList.coreEvents as CoreEvent[];
// Plugin names that would let a plugin's events look like the kernel's.
export const RESERVED_NAMES: readonly string[] = scopeList.reservedNames;

// Minimal manifest shape for the cross-field rules; the JSON Schema is the
// full definition.
// The roles whose people may run an action.
export type ActionRole = "owner" | "marketer" | "staff";
type Action = { name: string; kind: "query" | "command"; inputSchema: Record<string, unknown>; roles?: ActionRole[]; input?: ActionInputDecl[] };
// Issue #289: what a person gives when they run an action from a kind's row
// or detail screen, as fields of a kind's types. Its own type list, so a type
// added to kinds is not an input type until the app can ask for it.
export type ActionInputType = "text" | "longtext" | "html" | "json" | "number" | "boolean" | "choice" | "date" | "link" | "image";
export type ActionInputDecl = { name: string; title: string; type: ActionInputType; description?: string; required?: boolean; max?: number; min?: number; options?: string[]; to?: string };
// `header` and `scheme` say how the gateway sends the secret. Both omitted:
// `Authorization: Bearer <secret>`. `kind` "s3-sigv4" (added since 0.7,
// issue #353): the gateway signs the request with AWS Signature Version 4
// instead, with no header, scheme or oauth2 of the manifest's.
export type CredentialKind = "s3-sigv4";
export const SIGV4_SCHEME = "AWS4-HMAC-SHA256";
type Credential = { name: string; description?: string; hosts: string[]; header?: string; scheme?: string; oauth2?: OAuth2Decl; kind?: CredentialKind };
// Issue #352 (added since 0.7): an OAuth 2.0 credential. The Owner connects a
// client id, client secret and refresh token; the gateway refreshes the
// access token at tokenUrl and sends it. The plugin never sees any of them.
export type OAuth2Decl = { tokenUrl: string; clientAuth?: "body" | "basic" };

// The token URL's problem, or null when it is usable: https on the default
// port, no user info, no fragment.
export function oauth2TokenUrlProblem(tokenUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(tokenUrl);
  } catch {
    return "tokenUrl is not a URL";
  }
  if (url.protocol !== "https:") return "tokenUrl must be an https address";
  if (url.port !== "" || url.username !== "" || url.password !== "" || url.hash !== "") return "tokenUrl must have no port, user info or fragment";
  return null;
}

// How the gateway sends a credential: the header (lower-cased) and the
// scheme before the secret ("" for none). With no `header`, it is
// Authorization; with no `scheme`, it is Bearer for Authorization and none
// for any other header. The validator, the gateway, the consent screens and
// the upgrade diff all use this, so the defaults live in one place.
export function credentialWire(cred: { header?: string; scheme?: string; kind?: CredentialKind }): { header: string; scheme: string } {
  if (cred.kind === "s3-sigv4") return { header: "authorization", scheme: SIGV4_SCHEME };
  const header = (cred.header ?? "Authorization").toLowerCase();
  return { header, scheme: cred.scheme ?? (header === "authorization" ? "Bearer" : "") };
}

// How a credential looks wherever it is shown or stored before sending:
// `Bearer <credential NAME>`, or `<credential NAME>` with no scheme. The
// gateway puts the secret in its place only when sending.
export const credentialPlaceholder = (cred: { name: string; header?: string; scheme?: string; kind?: CredentialKind }): string => {
  const { scheme } = credentialWire(cred);
  return `${scheme ? `${scheme} ` : ""}<credential ${cred.name}>`;
};

// Header names a credential may not use (issue #14), compared lower-cased:
// the Fetch standard's forbidden request headers and prefixes (they frame or
// route the request, or a runtime sets or drops them), plus headers that
// would put a key where it breaks the body or is logged as an ordinary value,
// and the gateway's test header. Plugins already cannot set Authorization,
// Proxy-Authorization, Cookie or Host themselves.
export const FORBIDDEN_CREDENTIAL_HEADERS: readonly string[] = [
  "accept-charset", "accept-encoding", "access-control-request-headers", "access-control-request-method",
  "connection", "content-length", "cookie", "cookie2", "date", "dnt", "expect", "host", "keep-alive",
  "origin", "referer", "set-cookie", "te", "trailer", "transfer-encoding", "upgrade", "via",
  "x-http-method", "x-http-method-override", "x-method-override",
  "content-type", "content-encoding", "user-agent", "forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto",
  "x-test-original-host",
  "x-real-ip", "true-client-ip", "client-ip", "x-original-url", "x-rewrite-url",
  "accept", "range", "if-match", "if-none-match", "if-modified-since",
];
export const FORBIDDEN_CREDENTIAL_HEADER_PREFIXES: readonly string[] = ["proxy-", "sec-", "cf-", "content-", "x-forwarded-"];
export const credentialHeaderForbidden = (header: string): boolean => {
  const h = header.toLowerCase();
  return FORBIDDEN_CREDENTIAL_HEADERS.includes(h) || FORBIDDEN_CREDENTIAL_HEADER_PREFIXES.some((p) => h.startsWith(p));
};
export type ListFieldType = "text" | "url" | "image";
export type ListProviderDecl = { name: string; title: string; fields: { name: string; type: ListFieldType }[]; max: number; action: string };
export type Manifest = {
  contractVersion: string;
  name: string;
  version: string;
  scopes: string[];
  http?: { allowedHosts: string[]; credentials?: Credential[]; website?: { label: string; example?: string } };
  events?: { emits?: EmittedEventDecl[]; subscribes?: string[] };
  crons?: { name: string; schedule: string }[];
  // Issue #341 (added since 0.7): the action that answers calls from
  // outside at /_os/h/<name>/..., and whether an Owner may allow calls
  // without a key.
  inbound?: InboundDecl;
  // Issue #436 (added since 0.7): lists the plugin provides for flow emails'
  // {{#list.<plugin>.<name>}} sections. The kernel calls `action` (a query)
  // with {} when an email goes, checks what it gives against `fields` and
  // `max`, and caches it.
  lists?: ListProviderDecl[];
  // Issue #366 (added since 0.7): how a backup destination names its
  // place, shown on Settings, Backups.
  backup?: BackupDecl;
  actions: Action[];
  workflows?: { name: string; steps: ({ sleep: string } | { sleepFrom: string } | { call: string })[] }[];
  // Details the plugin keeps on contacts.
  contactFields?: ContactFieldDecl[];
  // Issue #295 (added since 0.7): what the plugin adds to the app's Media
  // and Contacts screens: details it keeps on files, and actions on a file
  // or a contact.
  media?: { fields?: FileFieldDecl[]; actions?: string[] };
  contacts?: { actions?: string[] };
  // Its own kinds of thing in the store (docs/store.md).
  store?: StoreDecl;
  // Issue #259: design values for the app, and how the app lays out what
  // plugins add (contract/v0/theme.ts).
  theme?: ThemeDecl;
  layout?: LayoutDecl;
  // The bundle is a design kit: kit.css, given to every plugin's cards,
  // Views and frames (worker/kernel/appearance.ts).
  kit?: true | "app";
  // Issue #296: the plugin's own script on core screens.
  experiences?: ExperienceDecl[];
  // Issue #349: the other plugins it works with, and their kinds and events
  // it uses.
  uses?: UsesDecl[];
};

// Issue #349 (added since 0.7): one plugin this one works with. `kinds` are
// "<plugin>.<kind>" names of that plugin's store kinds, `events` its
// declared event types; `required` (default false): it cannot do its job
// without that plugin.
export type UsesDecl = { plugin: string; kinds?: string[]; events?: string[]; required?: boolean };

export type InboundDecl = { action: string; public?: boolean };

// Issue #366 (added since 0.7): the label and an example of a backup
// destination's place (its `target`), plain text on one line.
export type BackupDecl = { placeLabel?: string; placeExample?: string };

// Issue #296 (added since 0.7): an experience frame and where it mounts. A
// view mode replaces a core list (Media, Contacts, a kind's list); a panel
// is a tab on one file, contact or thing. Its code is experiences/<id>.js.
// Issue #297 (added since 0.7): an editor is "Open with" on one file or
// contact, a frame that may also write to it through the channel.
export type ExperienceMount = "media.view" | "contacts.view" | "kind.view" | "file.panel" | "contact.panel" | "thing.panel" | "file.editor" | "contact.editor" | "page";
export type ExperienceDecl = { id: string; title: string; description?: string; mount: ExperienceMount; kind?: string; menu?: MenuDecl; actions?: string[] };
export const EXPERIENCE_MOUNTS: readonly ExperienceMount[] = ["media.view", "contacts.view", "kind.view", "file.panel", "contact.panel", "thing.panel", "file.editor", "contact.editor", "page"];
// The scope each mount needs: without it the frame could read nothing of
// the screen it sits on; an editor needs the write scope of what it edits.
// A page stands on no screen of the app, so it needs none by itself.
export const EXPERIENCE_MOUNT_SCOPE: Record<ExperienceMount, string | null> = {
  page: null,
  "media.view": "media.read",
  "file.panel": "media.read",
  "contacts.view": "crm.contacts.read",
  "contact.panel": "crm.contacts.read",
  "kind.view": "store.read",
  "thing.panel": "store.read",
  "file.editor": "media.write",
  "contact.editor": "crm.contacts.write",
};
// A design kit's stylesheet (manifest kit).
export const KIT_FILE = "kit.css";
// An example of each of a kit's parts, for the Components page (optional).
export const KIT_PARTS_FILE = "parts.json";
export type KitPart = { name: string; title: string; use?: string; for?: "items"; html: string };
export const experienceFile = (id: string): string => `experiences/${id}.js`;
// Issue #324: titles an experience may not take, in any case: the names of
// the app's own detail tab and list view mode.
export const RESERVED_EXPERIENCE_TITLES: readonly string[] = ["details", "standard"];
// A title as it is compared with those: compatibility-normalized (NFKC, so
// fullwidth letters are plain ones), hidden and format characters removed,
// spaces collapsed, lower case.
const HIDDEN_ALL = new RegExp(HIDDEN_CLASS, "gu");
export const reservedTitleKey = (title: string): string => title.normalize("NFKC").replace(HIDDEN_ALL, "").replace(/\s+/g, " ").trim().toLowerCase();
const EXPERIENCE_FILE = /^experiences\/([a-z][a-zA-Z0-9]{0,47})\.js$/;
export const MAX_EXPERIENCE_BYTES = 256 * 1024;
// The kernel puts the code inside a <script> element: text that would end
// it or open an HTML comment in it is refused, never rewritten.
// NUL is refused too: the HTML parser changes it, so the script's hash in
// the CSP would no longer match.
export const EXPERIENCE_SCRIPT_BREAK = /<\/script|<!--|\u0000/i;
// The kind a kind.view or thing.panel names, as its full name.
export const experienceKind = (plugin: string, kind: string): string => (kind.includes(".") ? kind : `${plugin}.${kind}`);

// The kinds a plugin declares (docs/store.md).
// `image` (added since 0.7, issue #288): the id of a raster image in the
// workspace's files. `file` (added since 0.7, issue #350): the id of any file
// in the workspace's files (an image, a PDF or a text file).
export type StoreFieldType = "text" | "longtext" | "html" | "json" | "number" | "boolean" | "choice" | "date" | "link" | "image" | "file";
export type StoreFieldDecl = { name: string; title: string; type: StoreFieldType; description?: string; required?: boolean; max?: number; min?: number; options?: string[]; to?: string };
export type StoreKindDecl = { name: string; title: string; plural: string; description?: string; stats?: string[]; menu?: KindMenuDecl; list?: ListDecl; approval?: ApprovalDecl; detail?: DetailDecl; fields: StoreFieldDecl[] };
// Items of the kind need a sign-off before anything is sent under them
// (docs/store.md section 9). Exactly one of audience and on.
// `sender` (issue #258): one of the kind's text fields, holding the address
// of a sender identity; empty means the channel's default.
// `share` (added since 0.7, issue #350): instead of sending, the item hands
// out short-lived links to the files its `file` or `image` fields name
// (GATE.shareLink, scope gate.share); such a kind takes no audience, on,
// flow, sender, purpose or samples.
// `shareMinutes` (added since 0.7, issue #461), only with `share`: how long
// each link works, in minutes, from SHARE_MINUTES_MIN (15) to
// SHARE_MINUTES_MAX (30 days). A number fixes it for every item; a string
// names one of the kind's number fields, read and frozen when the item is
// asked for (empty means 15). Without it, links work for 15 minutes.
// `purpose: "internal"` (added since 0.7, issue #367): the kernel emails the
// workspace's team, the addresses and roles the item's `team` json field
// names, each time its trigger (`on`) fires, from the item's `subject` (text)
// and `text` (longtext) fields; an Owner approves it, and the plugin sends
// nothing under it. Such a kind takes no audience, flow, share or samples.
export type ApprovalDecl = { purpose?: "marketing" | "transactional" | "internal"; card: { fields: string[]; samples?: string }; audience?: string; on?: TriggerDecl; flow?: string; sender?: string; share?: string[]; shareMinutes?: number | string; team?: string };
export const SHARE_FIELD_TYPES: readonly StoreFieldType[] = ["file", "image"];
export const SHARE_FIELDS_MAX = 10;
// Issue #461: the bounds of a share link's lifetime, in minutes.
export const SHARE_MINUTES_MIN = 15;
export const SHARE_MINUTES_MAX = 30 * 24 * 60;
// Why a lifetime is not one a share link may have, or null.
export const shareMinutesProblem = (v: unknown): string | null =>
  typeof v === "number" && Number.isInteger(v) && v >= SHARE_MINUTES_MIN && v <= SHARE_MINUTES_MAX ? null : `how long a link works is a whole number of minutes from ${SHARE_MINUTES_MIN} to ${SHARE_MINUTES_MAX} (30 days)`;
// Issue #276: the event that fires an item's trigger and the json field
// holding its filter (for form.sent: a page path, a list of paths, or "*").
// Issue #308: any event of the trigger catalogue (triggerEntry, below).
// Either a fixed event + filter field ({ event, filter }) or a list of
// allowed events + json field holding each item's { event, filter }
// ({ events, field }).
// `events: "*"` (added since 0.7, issue #344): any event of the trigger
// catalogue the plugin may read when an item is asked for; the ask checks
// the event and its read scopes, as for a listed one.
export type TriggerDecl = { event: string; filter: string } | { events: string[] | "*"; field: string };
export const triggerAny = (on: TriggerDecl): boolean => "events" in on && on.events === "*";
// The events a kind lists ([] for "*": see triggerAny).
export const triggerEvents = (on: TriggerDecl): readonly string[] => ("events" in on ? (on.events === "*" ? [] : on.events) : [on.event]);
// Whether `ev` may be an item's trigger event under `on` (the catalogue and
// the read scopes are checked separately, at the ask).
export const triggerAllows = (on: TriggerDecl, ev: string): boolean => triggerAny(on) || triggerEvents(on).includes(ev);
export const triggerField = (on: TriggerDecl): string => ("field" in on ? on.field : on.filter);
// An event a plugin declares. `contact` (issue #308): the payload property
// holding the id of the contact the event is about; with it the event is in
// the trigger catalogue, so it can fire an automation.
// Issue #460: `ownValues`, the values of `data` the plugin makes itself.
export type EmittedEventDecl = { type: string; description?: string; payloadSchema?: Record<string, unknown>; readScopes?: string[]; contact?: string; data?: EventDataDecl; ownValues?: string[] };
export type StoreDecl = { kinds: StoreKindDecl[] };
// Where the app lists a kind or a ui.json page (docs/shell.md section 1).
export type MenuDecl = { section: string; order?: number };
// `under`: a tab on the list of another of the plugin's kinds.
export type KindMenuDecl = MenuDecl & { under?: string };
// What a kind's list shows besides the name (docs/store.md section 1).
// `view` (issue #259): table (the default), board (lanes by `status`) or cards.
// Issue #288 (added since 0.7): `cover`, an image field shown at the top of
// each card; `meta`, up to 3 fields (choice, date, number, link) shown as
// chips; `people`, a json field holding contact ids (avatars) or a number
// field (a count).
// Issue #301 (added since 0.7): `card`, a query action called with { ids }
// that draws each thing's card as sanitized HTML; `empty`, a View shown when
// the list has no things.
export type ListDecl = { columns?: string[]; status?: string; actions?: string[]; view?: ListView; cover?: string; meta?: string[]; people?: string; card?: string; empty?: string };
// The field types a card's meta chips show.
export const META_FIELD_TYPES: readonly StoreFieldType[] = ["choice", "date", "number", "link"];
// How the app lays out one thing's screen (issue #260, docs/store.md section 1):
// summary fields first, then groups that fold, then the rest under "More".
// Issue #289: `related`, tables of records a query action gives for the
// thing ({ id }); `actions`, buttons on the thing's screen.
// Issue #301 (added since 0.7): `view`, a View that is the main content of a
// saved thing's screen (the form moves behind Edit); `code`, fields in no
// group and not in the summary, edited only behind the Code button.
export type DetailDecl = { summary?: string[]; groups?: { title: string; fields: string[]; open?: boolean }[]; related?: RelatedDecl[]; actions?: string[]; view?: string; panel?: string; code?: string[] };
export type RelatedDecl = { title: string; source: string; columns: { field: string; label: string; format?: "text" | "number" | "currency" | "date" | "datetime" | "badge" }[]; empty?: string };

// Why a menu section label cannot be used, or null. A label may hold no
// character a reader cannot see (contract/v0/hidden.ts, the same set the
// app shows as markers): one holding such a character could pass for another.
// Contacts and Media are the app's too, and open: what a plugin puts there is
// listed after the app's own entry and names its plugin on its page.
export const KERNEL_SECTIONS: readonly string[] = ["home", "approvals", "activity", "plugins", "settings"];
// The app's own entries there: a plugin's may not pass for one of them.
const OWN_ENTRIES: readonly string[] = ["contacts", "all contacts", "suppressed", "suppressed contacts", "do not contact", "do-not-contact", "media", "all files"];
export function menuEntryProblem(section: string, label: string): string | null {
  return ["contacts", "media"].includes(section.toLowerCase()) && OWN_ENTRIES.includes(reservedTitleKey(label)) ? `"${label}" is the name of one of the app's own entries under ${section}; give it a name that says what it shows` : null;
}
export function menuLabelProblem(label: string): string | null {
  if (hasHidden(label)) return "the section label has a hidden or control character";
  if (label.trim() !== label) return "the section label has spaces at its start or end";
  // The app's own sections keep their names (issue #259 review): a plugin
  // area called "Approvals" could pass for the kernel's.
  if (KERNEL_SECTIONS.includes(label.toLowerCase())) return `"${label}" is the name of one of the app's own sections`;
  return null;
}

//: a contact field a plugin declares. The kernel
// stores its values under "<plugin>.<name>".
export type ContactFieldType = "text" | "number" | "boolean" | "date" | "choice";
export type ContactFieldDecl = { name: string; title: string; description?: string; type: ContactFieldType; options?: string[] };
export type ContactFieldValue = string | number | boolean;
export const CONTACT_FIELD_TEXT_MAX = 500;

// Why `value` cannot be stored in `field`, or null. Shared by the kernel's CRM
// stub, the preview stub and the upgrade cleanup, so a value that passes once
// passes everywhere.
const isCalendarDay = (v: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const t = Date.parse(`${v}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === v;
};

export function contactFieldProblem(field: ContactFieldDecl, value: unknown): string | null {
  switch (field.type) {
    case "text":
      return typeof value === "string" && value.length >= 1 && value.length <= CONTACT_FIELD_TEXT_MAX ? null : `${field.name} is a text field: 1 to ${CONTACT_FIELD_TEXT_MAX} characters`;
    case "number":
      return typeof value === "number" && Number.isFinite(value) ? null : `${field.name} is a number field: a finite number`;
    case "boolean":
      return typeof value === "boolean" ? null : `${field.name} is a boolean field: true or false`;
    case "date":
      return typeof value === "string" && isCalendarDay(value) ? null : `${field.name} is a date field: a calendar day as YYYY-MM-DD`;
    case "choice":
      return typeof value === "string" && (field.options ?? []).includes(value) ? null : `${field.name} is a choice field: one of ${(field.options ?? []).map((o) => JSON.stringify(o)).join(", ")}`;
    default:
      return `${(field as { name: string }).name} has an unknown type`;
  }
}

// Issue #295 (added since 0.7): a detail a plugin keeps on files, typed like
// a store field, plus `tags` (a list of short labels) for Media's filters.
// The kernel stores the values under "<plugin>.<name>".
export type FileFieldType = "text" | "longtext" | "number" | "boolean" | "date" | "choice" | "tags";
export type FileFieldDecl = { name: string; title: string; description?: string; type: FileFieldType; max?: number; min?: number; options?: string[] };
export type FileFieldValue = string | number | boolean | string[];
export const FILE_FIELD_DEFAULT_MAX: Partial<Record<FileFieldType, number>> = { text: 200, longtext: 2000 };
export const FILE_FIELD_TEXT_CEILING = 5000;
export const FILE_TAGS_MAX = 20;
export const FILE_TAG_MAX = 40;
const LINE_BREAK = /[\r\n\u2028\u2029]/;
const CONTROL_CHAR = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

// Why `value` cannot be stored in `field`, or null. Shared by the kernel's
// MEDIA stub, the app's route and the preview, so a value that passes once
// passes everywhere. A text is never empty: null clears a field.
export function fileFieldProblem(field: FileFieldDecl, value: unknown): string | null {
  const max = field.max ?? FILE_FIELD_DEFAULT_MAX[field.type];
  switch (field.type) {
    case "text":
      return typeof value === "string" && value.trim() !== "" && value.length <= max! && !LINE_BREAK.test(value) && !CONTROL_CHAR.test(value) ? null : `${field.name} is a text field: one line of 1 to ${max} characters`;
    case "longtext":
      return typeof value === "string" && value.trim() !== "" && value.length <= max! && !CONTROL_CHAR.test(value.replace(/[\t\r]/g, "")) ? null : `${field.name} is a longtext field: 1 to ${max} characters`;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) return `${field.name} is a number field: a finite number`;
      if (field.min !== undefined && value < field.min) return `${field.name} must be at least ${field.min}`;
      if (field.max !== undefined && value > field.max) return `${field.name} must be at most ${field.max}`;
      return null;
    case "boolean":
      return typeof value === "boolean" ? null : `${field.name} is a boolean field: true or false`;
    case "date":
      return typeof value === "string" && isCalendarDay(value) ? null : `${field.name} is a date field: a calendar day as YYYY-MM-DD`;
    case "choice":
      return typeof value === "string" && (field.options ?? []).includes(value) ? null : `${field.name} is a choice field: one of ${(field.options ?? []).map((o) => JSON.stringify(o)).join(", ")}`;
    case "tags": {
      const ok =
        Array.isArray(value) &&
        value.length >= 1 &&
        value.length <= FILE_TAGS_MAX &&
        value.every((t) => typeof t === "string" && t.trim() === t && t.length >= 1 && t.length <= FILE_TAG_MAX && !t.includes(",") && !LINE_BREAK.test(t) && !CONTROL_CHAR.test(t)) &&
        new Set(value).size === value.length;
      return ok ? null : `${field.name} is a tags field: a list of 1 to ${FILE_TAGS_MAX} different tags, each one line of 1 to ${FILE_TAG_MAX} characters with no comma and no spaces at either end`;
    }
    default:
      return `${(field as { name: string }).name} has an unknown type`;
  }
}

type Ui = {
  contractVersion: string;
  pages: { id: string; title: string; settings?: boolean; menu?: MenuDecl; components: Record<string, unknown>[] }[];
  // Added since 0.7 (issue #467): shown only where a kind or an approval
  // names them, never as a page.
  components?: Record<string, unknown>[];
};

// The most Home cards one plugin may declare.
export const MAX_HOME_CARDS_PER_PLUGIN = 4;

// The components of a page, those inside a Section included (issue #260). A
// Section holds no Section, so one level is all there is. The validator, the
// kernel (serving a View) and the app all walk a page with this.
export function pageComponents(page: { components: readonly Record<string, unknown>[] }): Record<string, unknown>[] {
  // Runs on bundles not yet validated too (layoutWarnings): anything that
  // is not an object is left out.
  const obj = (c: unknown): c is Record<string, unknown> => !!c && typeof c === "object" && !Array.isArray(c);
  return page.components.filter(obj).flatMap((c) => (c.type === "Section" && Array.isArray(c.components) ? [c, ...(c.components as unknown[]).filter(obj)] : [c]));
}

// Every component of a ui.json: those on its pages (a Section's included)
// and those in its top-level components list (issue #467), which are shown
// only where a kind or an approval names them. The validator, the kernel
// (serving a View) and the app look a component up by id with this. Runs on
// a ui.json not yet validated too: anything that is not an object is left out.
export function uiComponents(ui: unknown): Record<string, unknown>[] {
  const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  if (!obj(ui)) return [];
  const pages = Array.isArray(ui.pages) ? ui.pages.filter((p): p is { components: Record<string, unknown>[] } => obj(p) && Array.isArray(p.components)) : [];
  return [...pages.flatMap(pageComponents), ...(Array.isArray(ui.components) ? ui.components.filter(obj) : [])];
}

// The ids of the components a plugin's kinds and their approvals name
// (docs/store.md sections 1 and 10): Views as a kind's detail.view or
// list.empty or an approval's card.samples, StatCards in a kind's stats.
// Runs on a manifest not yet validated too.
export function namedComponents(kinds: unknown): { views: Set<string>; statCards: Set<string> } {
  const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  const views = new Set<string>();
  const statCards = new Set<string>();
  for (const k of Array.isArray(kinds) ? kinds.filter(obj) : []) {
    const approval = obj(k.approval) ? k.approval : {};
    for (const id of [obj(k.detail) ? k.detail.view : undefined, obj(k.list) ? k.list.empty : undefined, obj(approval.card) ? approval.card.samples : undefined]) if (typeof id === "string") views.add(id);
    for (const id of Array.isArray(k.stats) ? k.stats : []) if (typeof id === "string") statCards.add(id);
  }
  return { views, statCards };
}

// Issue #260: more fields than this in one place, with no grouping, bury
// what matters. The install card warns (it does not refuse), and
// get_contract's guidance names the same number.
export const MAX_UNGROUPED_FIELDS = 6;

// Where a page or a kind shows a long flat list of fields: a Form with more
// than MAX_UNGROUPED_FIELDS fields that no group names, or a kind whose
// screen shows that many without a detail layout's summary or groups.
// Warnings only: a bundle with them is valid and can be approved.
export function layoutWarnings(files: Bundle): string[] {
  const out: string[] = [];
  const parse = (text: string | undefined): unknown => {
    try {
      return JSON.parse(text ?? "");
    } catch {
      return undefined;
    }
  };
  const ui = parse(files["ui.json"]) as { pages?: unknown } | undefined;
  for (const page of Array.isArray(ui?.pages) ? ui.pages : []) {
    if (!page || typeof page !== "object" || !Array.isArray((page as { components?: unknown }).components)) continue;
    for (const c of pageComponents(page as { components: Record<string, unknown>[] })) {
      if (c.type !== "Form" || !Array.isArray(c.fields)) continue;
      const grouped = new Set((Array.isArray(c.groups) ? c.groups : []).flatMap((g: { fields?: unknown }) => (Array.isArray(g?.fields) ? g.fields : [])));
      const flat = c.fields.filter((f: { name?: unknown }) => !grouped.has(f?.name)).length;
      if (flat > MAX_UNGROUPED_FIELDS) out.push(`The form "${String(c.id)}" on the page "${String((page as { id?: unknown }).id)}" shows ${flat} fields with no grouping. Lead with what matters and put the rest in groups (Form groups).`);
    }
  }
  const m = parse(files["manifest.json"]) as { store?: { kinds?: unknown } } | undefined;
  for (const k of Array.isArray(m?.store?.kinds) ? (m.store.kinds as Record<string, unknown>[]) : []) {
    // With a detail layout the screen shows at most 5 summary fields and
    // folds the rest; without one, every field is in one flat list.
    if (!k || typeof k !== "object" || !Array.isArray(k.fields) || k.detail !== undefined) continue;
    if (k.fields.length > MAX_UNGROUPED_FIELDS) out.push(`The kind "${String(k.name)}" shows ${k.fields.length} fields on one screen with no grouping. Give it a detail layout: summary fields, and groups of the rest.`);
  }
  return out;
}

// `warnings` (issue #259) never change `ok`: the install card shows them.
export type BundleWarning = { code: string; file: string; message: string };
export type BundleReport = { ok: boolean; errors: BundleError[]; warnings: BundleWarning[]; manifest?: Manifest };

// ---------------------------------------------------------------------------
// Scope helpers shared with the kernel
// ---------------------------------------------------------------------------

// Declared scopes plus everything they imply.
export function effectiveScopes(declared: readonly string[]): string[] {
  const out = new Set<string>();
  const visit = (name: string) => {
    if (out.has(name)) return;
    out.add(name);
    for (const implied of SCOPE_BY_NAME.get(name)?.implies ?? []) visit(implied);
  };
  declared.forEach(visit);
  return [...out].sort();
}

// The env bindings a plugin receives and the methods each one implements.
// The kernel mints exactly these stubs; nothing else goes in env.
export function bindingsFor(declared: readonly string[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const name of effectiveScopes(declared)) {
    const scope = SCOPE_BY_NAME.get(name);
    if (!scope?.binding) continue;
    out[scope.binding] = [...new Set([...(out[scope.binding] ?? []), ...scope.methods])].sort();
  }
  return out;
}

const APPROVAL_SOURCES = () => SCOPES.filter((s) => s.requiresApproval || s.name === "approvals.request").map((s) => s.name);

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

const MIGRATION_FILE = /^migrations\/(\d{4})_[a-z0-9_]{1,60}\.sql$/;

export function validateBundle(files: Bundle): BundleReport {
  const errors: BundleError[] = [];
  const add = (code: string, file: string, path: string, message: string) => errors.push({ code, file, path, message });

  // Files and size.
  let bytes = 0;
  for (const [file, text] of Object.entries(files)) {
    bytes += new TextEncoder().encode(text).length;
    const base = file.split("/").pop() ?? file;
    if (file.startsWith("/") || file.includes("\\") || file.split("/").some((p) => p === ".." || p === "." || p === "")) {
      add("bundle.path", file, "", "paths must be relative POSIX paths inside the bundle");
    } else if (base === "package.json" || base === "package-lock.json" || file.startsWith("node_modules/")) {
      add("bundle.package-json", file, "", "plugins cannot declare npm dependencies in contract v0; the build would fetch them from the npm registry. Use core stubs instead.");
    } else if (base === "schema.sql") {
      add("bundle.schema-sql", file, "", "contract v0 has no schema.sql; put each schema change in a new migrations/NNNN_name.sql file");
    } else if (file.startsWith("migrations/")) {
      if (!MIGRATION_FILE.test(file)) add("migrations.name", file, "", "migration files are named migrations/NNNN_lowercase_name.sql, for example migrations/0001_init.sql");
    } else if (file.startsWith("experiences/")) {
      if (!EXPERIENCE_FILE.test(file)) add("experience.file", file, "", "experience files are named experiences/<id>.js, after the id of one of the manifest's experiences");
    } else if (!["manifest.json", "ui.json", "worker.ts", KIT_FILE, KIT_PARTS_FILE, ...ICON_FILES].includes(file)) {
      add("bundle.unknown-file", file, "", "a v0 bundle holds only manifest.json, ui.json, worker.ts, migrations/NNNN_name.sql, an optional icon.svg or icon.png, kit.css and parts.json for a design kit, and experiences/<id>.js for each of the manifest's experiences");
    }
  }
  if (bytes > MAX_BUNDLE_BYTES) add("bundle.too-large", "", "", `bundle is ${bytes} bytes; the limit is ${MAX_BUNDLE_BYTES}`);
  for (const required of ["manifest.json", "ui.json", "worker.ts"]) {
    if (typeof files[required] !== "string") add("bundle.missing-file", required, "", `${required} is required`);
  }

  // manifest.json
  const manifest = parseJson(files["manifest.json"], "manifest.json", errors);
  let manifestOk = false;
  if (manifest !== undefined) {
    const schemaErrors = validateSchema(manifestSchema as JsonSchema, manifest);
    for (const e of schemaErrors) add(`schema.${e.keyword}`, "manifest.json", e.path, e.message);
    manifestOk = schemaErrors.length === 0;
    if (manifestOk) {
      checkManifest(manifest as Manifest, add);
      checkUses(manifest as Manifest, files["worker.ts"], add);
    }
  }

  // ui.json
  const ui = parseJson(files["ui.json"], "ui.json", errors);
  if (ui !== undefined) {
    const schemaErrors = validateSchema(uiSchema as JsonSchema, ui);
    for (const e of schemaErrors) {
      add(`schema.${e.keyword}`, "ui.json", e.path, e.message);
    }
    if (schemaErrors.length === 0 && manifestOk) checkUi(ui as Ui, manifest as Manifest, add);
  }

  // A design kit is kit.css and the manifest's kit: true, both or neither.
  if (manifestOk && ((manifest as Manifest).kit !== undefined) !== (typeof files[KIT_FILE] === "string")) add("manifest.kit", "manifest.json", "/kit", `a design kit is kit in manifest.json and a ${KIT_FILE} file, both or neither`);
  if (files[KIT_PARTS_FILE] !== undefined && typeof files[KIT_FILE] !== "string") add("manifest.kit", KIT_PARTS_FILE, "", `${KIT_PARTS_FILE} belongs to a design kit, beside its ${KIT_FILE}`);
  checkMigrations(files, add);
  checkExperienceFiles(files, manifestOk ? (manifest as Manifest) : undefined, add);
  for (const p of iconProblems(files)) add(p.code, p.file, "", p.message);
  if (typeof files["worker.ts"] === "string") checkWorker(files["worker.ts"], add);

  return { ok: errors.length === 0, errors, warnings: bundleWarnings(files, ui, bytes > MAX_BUNDLE_BYTES), manifest: manifestOk ? (manifest as Manifest) : undefined };
}

// Issue #259: a View that sets its own colours and fonts may not follow the
// theme. Counted in worker.ts's text when ui.json has a View; a warning only.
// `tooLarge`: the bundle is already refused as bundle.too-large, so worker.ts
// is not read for the page warnings (issue #287 review).
export function bundleWarnings(files: Bundle, ui: unknown, tooLarge = false): BundleWarning[] {
  return [...fixedStyleWarnings(files, ui), ...(tooLarge ? [] : pageDataWarnings(files, ui)), ...sensitiveInputWarnings(files)];
}

// Issue #296: a frame may not ask for passwords, keys or payment details.
// The validator reads each experience's code as text and warns on the
// obvious signs: a password input, a card or password autocomplete token,
// and the words of a card form. A warning, shown on the install card; code
// that builds such a field some other way is not seen.
export const SENSITIVE_INPUT_MESSAGE = "A plugin may not ask for passwords, keys or payment details in its frames.";
const SENSITIVE_INPUT = [
  { re: /type\s*[=:]\s*["'`]?password\b/i, what: "a password field" },
  { re: /\b(?:cc-number|cc-csc|cc-exp(?:-month|-year)?|cc-name|current-password|new-password|one-time-code)\b/i, what: "a card or password autocomplete value" },
  { re: /\b(?:card\s*number|credit\s*card|cvv|cvc|card\s*security\s*code|iban|api[\s_-]*key|secret[\s_-]*key|your\s+password)\b/i, what: "words of a password, key or card form" },
];
export function sensitiveInputWarnings(files: Bundle): BundleWarning[] {
  const out: BundleWarning[] = [];
  for (const [file, text] of Object.entries(files)) {
    if (!EXPERIENCE_FILE.test(file) || typeof text !== "string") continue;
    // Comments say nothing about what the frame shows.
    const code = stripJsComments(text);
    const found = SENSITIVE_INPUT.filter((s) => s.re.test(code)).map((s) => s.what);
    if (found.length) out.push({ code: "experience.sensitive-input", file, message: `${file} seems to ask for something secret (${found.join("; ")}). ${SENSITIVE_INPUT_MESSAGE}` });
  }
  return out;
}

// Issue #296: one code file per declared experience, none without one, each
// at most MAX_EXPERIENCE_BYTES and never able to end the kernel's <script>.
function checkExperienceFiles(files: Bundle, m: Manifest | undefined, add: Add): void {
  const declared = new Set((m?.experiences ?? []).map((e) => e.id));
  for (const [file, text] of Object.entries(files)) {
    const id = EXPERIENCE_FILE.exec(file)?.[1];
    if (id === undefined) continue;
    if (m && !declared.has(id)) add("experience.file", file, "", `no experience in the manifest has the id "${id}"`);
    if (new TextEncoder().encode(text).length > MAX_EXPERIENCE_BYTES) add("experience.too-large", file, "", `an experience's code is at most ${MAX_EXPERIENCE_BYTES} bytes`);
    const brk = EXPERIENCE_SCRIPT_BREAK.exec(text);
    if (brk) add("experience.script-break", file, `line ${text.slice(0, brk.index).split("\n").length}`, brk[0] === "\u0000" ? "the code may not contain a NUL character" : `the code may not contain "${brk[0]}": the kernel runs it inside a <script> element (write "<\\/script" or "<\\!--" in a string)`);
  }
  (m?.experiences ?? []).forEach((e, i) => {
    if (typeof files[experienceFile(e.id)] !== "string") add("experience.file", "manifest.json", `/experiences/${i}/id`, `the bundle has no ${experienceFile(e.id)} for this experience`);
  });
}

function fixedStyleWarnings(files: Bundle, ui: unknown): BundleWarning[] {
  // A View inside a Section, or in the components list (issue #467), counts too (issue #260).
  const hasView = uiComponents(ui).some((c) => c.type === "View");
  if (!hasView || typeof files["worker.ts"] !== "string") return [];
  const { colors, fonts } = fixedStyles(files["worker.ts"]);
  if (colors + fonts === 0) return [];
  const parts = [colors ? `${colors} fixed colour${colors === 1 ? "" : "s"}` : "", fonts ? `${fonts} fixed font${fonts === 1 ? "" : "s"}` : ""].filter(Boolean).join(" and ");
  return [{ code: "view.fixed-styles", file: "worker.ts", message: `${parts}; this screen may not follow your theme. Use the --os-* variables (email HTML may need fixed values, and is counted too).` }];
}

// What a page is for: without a menu it manages the plugin itself, on the
// plugin's own screen; with one it is a whole page of the app's menu, for
// content that is not a stored list.

// How much reading the page check may do for one bundle, in characters
// scanned. Every pass over worker.ts is linear; this bounds what nesting
// could add. Past it the check stops and says so (ui.page-check-skipped).
export const PAGE_CHECK_BUDGET = 8_000_000;
export const PAGE_CHECK_SKIPPED = "The check for pages that edit or show this plugin's own kinds was skipped: worker.ts is too large or too intricate to read in time.";

// Two warnings (never errors) for a page that edits or shows the plugin's
// own kinds: a Form whose action saves or deletes one of them
// (ui.page-form-kind), and a component whose source reads one of them
// (ui.page-reads-kind). worker.ts is read as text, not run: the check sees
// STORE calls in the action's handler and in the functions it calls by
// name in the same file, with the kind written as a literal "<plugin>.<kind>"
// or held in a module-level constant of one (issue #455), for a read (a save
// or delete can only reach the plugin's own kinds, so any is counted). A
// kind held in any other variable, or a call through anything else, is not
// seen. A component that a kind or its approval names, whatever its type
// (its detail.view, list.empty or samples View, a StatCard in its stats;
// issue #455), and a Home StatCard, are the kind's own screens and are not
// counted.
function pageDataWarnings(files: Bundle, ui: unknown): BundleWarning[] {
  const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  let m: unknown;
  try {
    m = JSON.parse(files["manifest.json"] ?? "");
  } catch {
    return [];
  }
  const source = files["worker.ts"];
  // A page in the menu shows content; the rule is about the others.
  const pages = obj(ui) && Array.isArray(ui.pages) ? ui.pages.filter(obj).filter((p) => p.menu === undefined) : [];
  if (!obj(m) || typeof m.name !== "string" || typeof source !== "string" || !pages.length) return [];
  const kinds = obj(m.store) && Array.isArray(m.store.kinds) ? m.store.kinds.filter(obj) : [];
  if (!kinds.length) return [];
  // A component a kind or its approval names, whatever its type (issue #455).
  const named = namedComponents(kinds);
  const exempt = new Set<unknown>([...named.views, ...named.statCards]);
  const out: BundleWarning[] = [];
  try {
    const reader = new WorkerReader(source, m.name, PAGE_CHECK_BUDGET);
    for (const page of pages) {
      if (!Array.isArray(page.components)) continue;
      for (const c of pageComponents(page as { components: Record<string, unknown>[] })) {
        const where = `${String(c.type)} "${String(c.id)}" on the page "${String(page.id)}"`;
        if (c.type === "Form" && typeof c.action === "string") {
          const kind = reader.storeUse(c.action, "write");
          if (kind !== null) out.push({ code: "ui.page-form-kind", file: "ui.json", message: `The ${where} saves ${kind ? `the kind "${kind}"` : "one of this plugin's kinds"} through ${c.action}. Edit this in the kind's detail screen; use a detail action with input.` });
        } else if (typeof c.source === "string" && !exempt.has(c.id) && !(c.type === "StatCard" && c.home === true)) {
          const kind = reader.storeUse(c.source, "read");
          if (kind) out.push({ code: "ui.page-reads-kind", file: "ui.json", message: `The ${where} shows the kind "${kind}" through ${c.source}. What a plugin keeps for the user is shown on the kind's own screens (its list, board or cards, and its detail); a page manages the plugin itself.` });
        }
      }
    }
  } catch (err) {
    if (err !== OUT_OF_BUDGET) throw err;
    out.push({ code: "ui.page-check-skipped", file: "worker.ts", message: PAGE_CHECK_SKIPPED });
  }
  return out;
}

const OUT_OF_BUDGET = Symbol("out of budget");
const JS_KEYWORDS = new Set(["if", "for", "while", "switch", "catch", "return", "typeof", "await", "function", "new", "do", "with", "super", "void", "delete", "in", "of", "yield", "async"]);
const OPENERS: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
// The most characters a return type or an expression body may take.
const TYPE_MAX = 400;
const EXPR_MAX = 2000;
const LITERAL_MAX = 200;

type Summary = { writes: string[]; reads: string[]; calls: string[] };
type Hits = { store: { at: number; write: boolean; short: string }[]; calls: { at: number; name: string }[] };
// The first of `xs` (in order of `at`) at or after `from`.
function firstAtOrAfter(xs: readonly { at: number }[], from: number): number {
  let lo = 0;
  let hi = xs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (xs[mid].at < from) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// worker.ts indexed once, in linear passes: its text without comments, the
// same with string contents blanked, each bracket's partner, and where each
// named function, method or arrow's body is. Each body is then summarised
// at most once: its STORE calls and the names it calls.
class WorkerReader {
  readonly #code: string;
  readonly #plain: string;
  readonly #pair: Int32Array;
  readonly #defs = new Map<string, [number, number]>();
  readonly #summaries = new Map<string, Summary | null>();
  // Names that hold one of the plugin's kinds (issue #455): each
  // module-level `const NAME = "<plugin>.<kind>"`, to the kind's short
  // name, unless another const, let or var in the file has the name too
  // (a parameter of the same name is not told apart).
  readonly #kinds = new Map<string, string>();
  readonly #prefix: string;
  #left: number;

  constructor(source: string, plugin: string, budget: number) {
    this.#left = budget;
    this.#prefix = `${plugin}.`;
    this.#spend(source.length * 3);
    ({ code: this.#code, plain: this.#plain } = workerText(source));
    this.#pair = bracketPairs(this.#plain);
    this.#index();
    this.#indexKinds();
  }

  // The short name of the plugin's kind a string literal at `q` (just after
  // its opening quote) names, or "".
  #literalKind(q: number, quote: string): string {
    const literal = this.#code.slice(q, q + LITERAL_MAX);
    const text = literal.slice(0, Math.max(0, literal.indexOf(quote)));
    return text.startsWith(this.#prefix) ? /^[A-Za-z0-9]*/.exec(text.slice(this.#prefix.length))![0] : "";
  }

  // One pass: every declared name, and the module-level constants that hold
  // a kind. The depth of braces is counted as the matches go, in order.
  #indexKinds(): void {
    const plain = this.#plain;
    const twice = new Set<string>();
    const seen = new Set<string>();
    let depth = 0;
    let at = 0;
    for (const mt of plain.matchAll(/(?<![\w$.])(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]{0,200})?=\s*(["'`])?/g)) {
      this.#spend(mt[0].length + (mt.index! - at));
      for (; at < mt.index!; at++) {
        if (plain[at] === "{") depth++;
        else if (plain[at] === "}") depth = Math.max(0, depth - 1);
      }
      const name = mt[1];
      if (seen.has(name)) twice.add(name);
      seen.add(name);
      if (depth === 0 && mt[0].startsWith("const") && mt[2]) {
        const short = this.#literalKind(mt.index! + mt[0].length, mt[2]);
        if (short) this.#kinds.set(name, short);
      }
    }
    for (const name of twice) this.#kinds.delete(name);
  }

  #spend(n: number): void {
    this.#left -= n;
    if (this.#left < 0) throw OUT_OF_BUDGET;
  }

  // Only definitions: a name, then ( ... ), then a body. A call is found
  // and dropped in constant work, since its ( has a known partner.
  #index(): void {
    const plain = this.#plain;
    const head = /(?<![\w$.])(?:function\s*\*?\s*)?([A-Za-z_$][\w$]*)\s*(?:[:=]\s*(?:async\s*)?(?:function\s*\*?\s*[\w$]*\s*)?)?\(/g;
    for (const mt of plain.matchAll(head)) {
      this.#spend(mt[0].length);
      const name = mt[1];
      if (JS_KEYWORDS.has(name) || this.#defs.has(name)) continue;
      const close = this.#pair[mt.index! + mt[0].length - 1];
      if (close < 0) continue;
      const body = this.#bodyAfter(close + 1);
      if (body) this.#defs.set(name, body);
    }
  }

  // After a parameter list: an optional return type (which may hold braces,
  // as in Promise<{ rows: Row[] }>), then a { body }, or => and a body in
  // braces or one expression. null when what follows is not a body.
  #bodyAfter(from: number): [number, number] | null {
    const plain = this.#plain;
    let i = from;
    const limit = (n: number) => Math.min(plain.length, i + n);
    const space = (max: number) => {
      const stop = limit(max);
      while (i < stop && /\s/.test(plain[i])) i++;
      this.#spend(1 + (i - from));
    };
    space(TYPE_MAX);
    if (plain[i] === ":") {
      // A type: a { right after :, |, &, < or , opens a type literal; any
      // other { at the top level, or =>, ends the type.
      const stop = limit(TYPE_MAX);
      i++;
      let typeStart = true;
      let angle = 0;
      for (; ; ) {
        while (i < stop && /\s/.test(plain[i])) i++;
        if (i >= stop) return null;
        const ch = plain[i];
        if (ch === "=" && plain[i + 1] === ">" && angle === 0) break;
        if (ch === "{" && !typeStart && angle === 0) break;
        if (ch === ";" || ch === ")" || ch === "}" || ch === "]") return null;
        if (OPENERS[ch]) {
          const end = this.#pair[i];
          if (end < 0 || end >= stop) return null;
          i = end + 1;
          typeStart = false;
        } else {
          if (ch === "<") angle++;
          else if (ch === ">" && plain[i - 1] !== "=") angle = Math.max(0, angle - 1);
          typeStart = ch === "|" || ch === "&" || ch === "," || ch === "<";
          i++;
        }
      }
      this.#spend(i - from);
    }
    space(TYPE_MAX);
    let arrow = false;
    if (plain[i] === "=" && plain[i + 1] === ">") {
      arrow = true;
      i += 2;
      space(TYPE_MAX);
    }
    if (plain[i] === "{") {
      const end = this.#pair[i];
      return end > 0 ? [i + 1, end] : null;
    }
    if (!arrow) return null;
    // An expression body, up to a ; , or line end outside brackets.
    const start = i;
    const stop = limit(EXPR_MAX);
    while (i < stop) {
      const ch = plain[i];
      if (OPENERS[ch]) {
        const end = this.#pair[i];
        if (end < 0) break;
        i = end + 1;
      } else if (ch === ";" || ch === "\n" || ch === "," || ch === ")" || ch === "}" || ch === "]") break;
      else i++;
    }
    this.#spend(i - start);
    return i > start ? [start, i] : null;
  }

  // Every STORE call and every call of a defined name in the file, in
  // order, found in one pass each (bodies nest, so scanning each body on
  // its own would read the same text again and again). A body's summary
  // is then the hits inside it.
  #found: Hits | null = null;
  #hits(): Hits {
    if (this.#found) return this.#found;
    const found: Hits = { store: [], calls: [] };
    for (const mt of this.#plain.matchAll(/\bSTORE\s*\.\s*(save|delete|list|get)\s*\(\s*(?:(["'`])|([A-Za-z_$][\w$]*)\s*[,)])?/g)) {
      // A literal "<plugin>.<kind>", or a constant that holds one.
      const short = mt[2] ? this.#literalKind(mt.index! + mt[0].length, mt[2]) : mt[3] ? (this.#kinds.get(mt[3]) ?? "") : "";
      found.store.push({ at: mt.index!, write: mt[1] === "save" || mt[1] === "delete", short });
    }
    for (const mt of this.#plain.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*\(/g)) if (this.#defs.has(mt[1])) found.calls.push({ at: mt.index!, name: mt[1] });
    return (this.#found = found);
  }

  #summary(name: string): Summary | null {
    if (this.#summaries.has(name)) return this.#summaries.get(name)!;
    const at = this.#defs.get(name);
    let s: Summary | null = null;
    if (at) {
      const [start, end] = at;
      this.#spend(end - start);
      const hits = this.#hits();
      s = { writes: [], reads: [], calls: [] };
      for (let i = firstAtOrAfter(hits.store, start); i < hits.store.length && hits.store[i].at < end; i++) {
        const h = hits.store[i];
        if (h.write) s.writes.push(h.short);
        else if (h.short) s.reads.push(h.short);
      }
      const calls = new Set<string>();
      for (let i = firstAtOrAfter(hits.calls, start); i < hits.calls.length && hits.calls[i].at < end; i++) calls.add(hits.calls[i].name);
      s.calls = [...calls];
    }
    this.#summaries.set(name, s);
    return s;
  }

  // Whether the handler of `action` (and the same-file functions it calls
  // by name) uses the store: for "write", a save or delete (the kind's short
  // name, or "" when it is not a literal); for "read", a list or get of a
  // literal "<plugin>.<kind>" or a module-level constant holding one (the
  // short name). null when nothing is seen.
  storeUse(action: string, use: "read" | "write"): string | null {
    const seen = new Set<string>();
    const queue = [action];
    let found: string | null = null;
    while (queue.length) {
      const name = queue.shift()!;
      if (seen.has(name)) continue;
      seen.add(name);
      this.#spend(1);
      const s = this.#summary(name);
      if (!s) continue;
      const hits = use === "write" ? s.writes : s.reads;
      const named = hits.find((k) => k !== "");
      if (named) return named;
      if (hits.length) found ??= "";
      for (const c of s.calls) if (!seen.has(c)) queue.push(c);
    }
    return found;
  }
}

// `code` with the text inside each string blanked to spaces (newlines kept),
// the quotes left in place, so it keeps its length. One pass.
function blankStrings(code: string): string {
  let out = "";
  let i = 0;
  while (i < code.length) {
    const c = code[i];
    if (c !== '"' && c !== "'" && c !== "`") {
      let j = i;
      while (j < code.length && code[j] !== '"' && code[j] !== "'" && code[j] !== "`") j++;
      out += code.slice(i, j);
      i = j;
      continue;
    }
    let j = i + 1;
    while (j < code.length && code[j] !== c) {
      if (code[j] === "\\") j++;
      else if (c !== "`" && code[j] === "\n") break;
      j++;
    }
    j = Math.min(j, code.length);
    out += c + code.slice(i + 1, j).replace(/[^\n]/g, " ");
    if (j < code.length && code[j] === c) {
      out += c;
      j++;
    }
    i = j;
  }
  return out;
}

// For each opening bracket, the index of its partner, or -1. One pass with a
// stack; a closer that does not match the open bracket is skipped.
function bracketPairs(text: string): Int32Array {
  const pair = new Int32Array(text.length).fill(-1);
  const stack: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "(" || ch === "[" || ch === "{") stack.push(i);
    else if (ch === ")" || ch === "]" || ch === "}") {
      const top = stack[stack.length - 1];
      if (top !== undefined && OPENERS[text[top]] === ch) {
        pair[top] = i;
        stack.pop();
      }
    }
  }
  return pair;
}

function parseJson(text: string | undefined, file: string, errors: BundleError[]): unknown {
  if (typeof text !== "string") return undefined;
  try {
    return JSON.parse(text);
  } catch (err) {
    errors.push({ code: "json.parse", file, path: "", message: err instanceof Error ? err.message : String(err) });
    return undefined;
  }
}

type Add = (code: string, file: string, path: string, message: string) => void;

// ---------------------------------------------------------------------------
// manifest.json rules that span fields
// ---------------------------------------------------------------------------

function checkManifest(m: Manifest, add: Add): void {
  const F = "manifest.json";
  if (!versionSupported(m.contractVersion)) {
    add("manifest.contract-version", F, "/contractVersion", `contract ${m.contractVersion} is newer than this kernel supports (${CONTRACT_VERSION})`);
  }
  const scopes = new Set(effectiveScopes(m.scopes));
  const needScope = (scope: string, path: string, what: string) => {
    if (!scopes.has(scope)) add("manifest.scope-missing", F, path, `${what} requires the scope "${scope}"`);
  };

  // HTTP: the allowlist and the scope come together.
  // media.import (issue #262) copies files only from the same allowed hosts.
  // backup.destination (issue #351) uploads only to them too.
  const holdsHttp = scopes.has("http.read") || scopes.has("http.write") || scopes.has("media.import") || scopes.has("backup.destination");
  if (holdsHttp && !m.http) add("manifest.http-hosts-required", F, "/http", "http.read, http.write, media.import and backup.destination need http.allowedHosts");
  const own = m.http?.website;
  if (m.http && !own && !m.http.allowedHosts.length) add("manifest.http-hosts-required", F, "/http/allowedHosts", "http.allowedHosts names at least one website, unless http.website is declared");
  if (own) {
    needScope("http.read", "/http/website", "http.website");
    for (const k of ["label", "example"] as const) {
      const v = own[k];
      if (v !== undefined && (hasHidden(v) || /[\r\n<>]/.test(v) || v.trim() !== v)) add("manifest.http-website", F, `/http/website/${k}`, `http.website.${k} must be plain text on one line: no hidden characters, angle brackets or spaces at either end`);
    }
  }
  if (!holdsHttp && m.http) add("manifest.http-without-scope", F, "/http", "http is declared but the plugin holds none of http.read, http.write, media.import and backup.destination");
  for (const [i, cred] of (m.http?.credentials ?? []).entries()) {
    for (const [j, host] of cred.hosts.entries()) {
      if (!m.http!.allowedHosts.some((allowed) => hostCovers(allowed, host))) {
        add("manifest.credential-host", F, `/http/credentials/${i}/hosts/${j}`, `credential host ${host} is not in http.allowedHosts`);
      }
    }
    // The schema checks that `header` is an HTTP
    // token; headers that frame, route or log the request are refused here.
    if (cred.header !== undefined && credentialHeaderForbidden(cred.header)) {
      add("manifest.credential-header", F, `/http/credentials/${i}/header`, `a credential cannot be sent in the ${cred.header} header`);
    }
    // Issue #353: a signed credential goes in Authorization as the gateway
    // signs it; the manifest cannot name another header, scheme or oauth2
    // for it.
    if (cred.kind === "s3-sigv4" && (cred.header !== undefined || cred.scheme !== undefined || cred.oauth2 !== undefined)) {
      add("manifest.credential-kind", F, `/http/credentials/${i}`, "an s3-sigv4 credential is signed by the gateway in the Authorization header: leave out header, scheme and oauth2");
    }
    const tokenProblem = cred.oauth2 ? oauth2TokenUrlProblem(cred.oauth2.tokenUrl) : null;
    if (tokenProblem) add("manifest.credential-oauth2", F, `/http/credentials/${i}/oauth2/tokenUrl`, tokenProblem);
  }

  // Events.
  for (const [i, e] of (m.events?.emits ?? []).entries()) {
    if (!e.type.startsWith(`${m.name}.`)) add("manifest.event-prefix", F, `/events/emits/${i}/type`, `emitted event types start with "${m.name}."`);
    if (e.payloadSchema) checkPluginSchema(e.payloadSchema, `/events/emits/${i}/payloadSchema`, add);
    // Issue #308: an event about a contact names the payload property that
    // holds the contact's id, a required string, and needs
    // crm.contacts.read of its subscribers, as it tells them about a person.
    if (e.contact !== undefined) {
      const at = `/events/emits/${i}/contact`;
      const ps = e.payloadSchema as { properties?: Record<string, { type?: unknown }>; required?: unknown } | undefined;
      if (!ps || ps.properties?.[e.contact]?.type !== "string" || !Array.isArray(ps.required) || !ps.required.includes(e.contact)) {
        add("manifest.event-contact", F, at, `contact must name a required string property of the event's payloadSchema, holding the contact's id`);
      }
      if (!(e.readScopes ?? []).includes("crm.contacts.read")) add("manifest.event-contact", F, `/events/emits/${i}/readScopes`, `an event about a contact needs "crm.contacts.read" in readScopes`);
    }
    // Issue #344 (added since 0.7): `emailTyped` is the kernel's word: an
    // event whose payload has emailTyped false causes no email. Declared,
    // it must be a boolean.
    const typed = (e.payloadSchema as { properties?: Record<string, { type?: unknown }> } | undefined)?.properties?.emailTyped;
    if (typed !== undefined && typed?.type !== "boolean") add("manifest.event-email-typed", F, `/events/emits/${i}/payloadSchema/properties/emailTyped`, `emailTyped must be a boolean: false means the person gave no email address in this event, so nothing it causes is emailed`);
    // Issue #416 (added since 0.7): `data` in the payload is the kernel's
    // word too: the declared values, checked at every emit. The payload's
    // own schema may not declare it, and its names and types are checked.
    const dataProp = (e.payloadSchema as { properties?: Record<string, unknown> } | undefined)?.properties?.data;
    if (dataProp !== undefined) add("manifest.event-data", F, `/events/emits/${i}/payloadSchema/properties/data`, `data is where the event's declared values go: declare them in the event's data (name to text, url or number), not in payloadSchema`);
    if (e.data !== undefined) {
      const problem = eventDataDeclProblem(e.data);
      if (problem) add("manifest.event-data", F, `/events/emits/${i}/data`, problem);
    }
    if (e.ownValues !== undefined) {
      const problem = ownValuesProblem(e.data, e.ownValues);
      if (problem) add("manifest.event-data", F, `/events/emits/${i}/ownValues`, problem);
    }
  }
  if ((m.events?.emits ?? []).length > 0) needScope("events.emit", "/events/emits", "events.emits");
  if ((m.events?.subscribes ?? []).length > 0) needScope("events.subscribe", "/events/subscribes", "events.subscribes");
  (m.events?.subscribes ?? []).forEach((type, i) => {
    const area = type.split(".")[0];
    if (!RESERVED_NAMES.includes(area)) return; // another plugin's event
    const core = CORE_EVENTS.find((e) => e.type === type);
    if (!core) add("manifest.event-unknown", F, `/events/subscribes/${i}`, `"${type}" is not a core event; core events are ${CORE_EVENTS.map((e) => e.type).join(", ")}`);
    else if (!(core.own && scopes.has(core.own))) for (const r of core.requires) needScope(r, `/events/subscribes/${i}`, `subscribing to ${type}${core.own ? ` (or, for its own pages only, "${core.own}")` : ""}`);
  });
  if (RESERVED_NAMES.includes(m.name)) add("manifest.name-reserved", F, "/name", `"${m.name}" is reserved for the kernel`);
  if ((m.workflows ?? []).length > 0) needScope("workflows.run", "/workflows", "workflows");
  // Issue #366: a backup destination's place label and example are plain
  // text on one line, and only a plugin holding the scope declares them.
  if (m.backup) {
    needScope("backup.destination", "/backup", "backup");
    for (const k of ["placeLabel", "placeExample"] as const) {
      const v = m.backup[k];
      if (typeof v === "string" && (hasHidden(v) || /[\r\n<>]/.test(v) || v.trim() !== v)) add("manifest.backup", F, `/backup/${k}`, `${k} must be plain text on one line: no hidden characters, angle brackets or spaces at either end`);
    }
  }
  // Issue #341: the inbound action and its scope come together, and the
  // action is one of the plugin's own. It answers only calls from outside,
  // so nothing else in the manifest may run it.
  if (m.inbound) {
    needScope("inbound.receive", "/inbound", "inbound");
    const named = m.inbound.action;
    if (!m.actions.some((a) => a.name === named)) add("manifest.inbound", F, "/inbound/action", `"${named}" is not one of the plugin's actions`);
    (m.workflows ?? []).forEach((w, i) => w.steps.forEach((s, j) => "call" in s && s.call === named && add("manifest.inbound", F, `/workflows/${i}/steps/${j}/call`, `"${named}" answers only calls from outside (inbound.action), so a workflow cannot call it`)));
  } else if (scopes.has("inbound.receive")) add("manifest.inbound", F, "/scopes", `inbound.receive needs inbound: { action } naming the action that answers calls from outside`);

  // Issue #436: a list provider's action is one of its own queries, not
  // the inbound action; list names and each list's field names are unique.
  const listNames = new Set<string>();
  (m.lists ?? []).forEach((l, i) => {
    if (listNames.has(l.name)) add("manifest.list", F, `/lists/${i}/name`, `two lists are named ${l.name}`);
    listNames.add(l.name);
    const a = m.actions.find((x) => x.name === l.action);
    if (!a) add("manifest.list", F, `/lists/${i}/action`, `"${l.action}" is not one of the plugin's actions`);
    else if (a.kind !== "query") add("manifest.list", F, `/lists/${i}/action`, `"${l.action}" must be a query: the kernel calls it whenever a flow email with this list goes`);
    if (m.inbound?.action === l.action) add("manifest.list", F, `/lists/${i}/action`, `"${l.action}" answers only calls from outside (inbound.action)`);
    const fields = new Set<string>();
    l.fields.forEach((f, j) => {
      if (fields.has(f.name)) add("manifest.list", F, `/lists/${i}/fields/${j}/name`, `two fields of list ${l.name} are named ${f.name}`);
      fields.add(f.name);
    });
  });

  // Names are unique within their list.
  const unique = (list: { name?: string; type?: string }[] | undefined, path: string, key: "name" | "type") => {
    const seen = new Set<string>();
    (list ?? []).forEach((item, i) => {
      const v = item[key] as string;
      if (seen.has(v)) add("manifest.duplicate-name", F, `${path}/${i}/${key}`, `"${v}" is declared twice`);
      seen.add(v);
    });
  };
  unique(m.actions, "/actions", "name");
  unique(m.crons, "/crons", "name");
  unique(m.workflows, "/workflows", "name");
  unique(m.events?.emits, "/events/emits", "type");

  // Action input schemas are written by the plugin and validated by the
  // kernel with the same interpreter, and listed as MCP tool schemas.
  m.actions.forEach((a, i) => checkPluginSchema(a.inputSchema, `/actions/${i}/inputSchema`, add, true));

  // Crons.
  (m.crons ?? []).forEach((c, i) => {
    const problem = cronProblem(c.schedule);
    if (problem) add("manifest.cron-schedule", F, `/crons/${i}/schedule`, problem);
  });

  // Workflow steps call this plugin's own command actions.
  const actions = new Map(m.actions.map((a) => [a.name, a]));
  (m.workflows ?? []).forEach((w, i) =>
    w.steps.forEach((step, j) => {
      // A Workflow sleeps at most 365 days; the schema's pattern allows up
      // to 9999 weeks.
      if ("sleep" in step && sleepDays(step.sleep) > 365) add("manifest.workflow-sleep", F, `/workflows/${i}/steps/${j}/sleep`, `"${step.sleep}" is longer than 365 days, the longest a workflow waits`);
      if (!("call" in step)) return;
      const target = actions.get(step.call);
      if (!target) add("manifest.workflow-call", F, `/workflows/${i}/steps/${j}/call`, `no action named "${step.call}"`);
      else if (target.kind !== "command") add("manifest.workflow-call", F, `/workflows/${i}/steps/${j}/call`, `"${step.call}" is a query; workflow steps call command actions`);
    }),
  );


  // Contact fields and their scope come together.
  if (m.contactFields) {
    needScope("crm.fields.write", "/contactFields", "contactFields");
    unique(m.contactFields, "/contactFields", "name");
    m.contactFields.forEach((f, i) => {
      if (f.type === "choice" && !f.options) add("manifest.contact-field", F, `/contactFields/${i}`, `field ${f.name} is a choice field and needs options`);
      if (f.type !== "choice" && f.options) add("manifest.contact-field", F, `/contactFields/${i}/options`, "options are only for choice fields");
    });
  } else if (scopes.has("crm.fields.write")) {
    add("manifest.contact-field", F, "/scopes", "crm.fields.write is declared but the manifest lists no contactFields");
  }

  // Issue #295: file fields and their scope come together, as contact
  // fields do.
  if (m.media?.fields) {
    needScope("media.fields", "/media/fields", "media.fields");
    unique(m.media.fields, "/media/fields", "name");
    m.media.fields.forEach((f, i) => {
      const at = `/media/fields/${i}`;
      if ((f.type === "choice") !== (f.options !== undefined)) add("manifest.file-field", F, at, "options belong to a choice field, and a choice field needs them");
      if (f.min !== undefined && f.type !== "number") add("manifest.file-field", F, `${at}/min`, "min is only for number fields");
      if (f.max !== undefined && !["text", "longtext", "number"].includes(f.type)) add("manifest.file-field", F, `${at}/max`, "max is only for text, longtext and number fields");
      if (f.max !== undefined && (f.type === "text" || f.type === "longtext") && !(Number.isInteger(f.max) && f.max >= 1 && f.max <= FILE_FIELD_TEXT_CEILING)) add("manifest.file-field", F, `${at}/max`, `the most characters is a whole number from 1 to ${FILE_FIELD_TEXT_CEILING}`);
    });
  }
  // Issue #295: actions on a file or a contact are the plugin's own, take
  // the id under fileId or contactId (the app sends it), and ask for
  // nothing under that name.
  const mountActions = (names: string[] | undefined, path: string, key: "fileId" | "contactId", what: string) =>
    (names ?? []).forEach((n, i) => {
      const a = actions.get(n);
      if (!a) return add("manifest.mount-action", F, `${path}/${i}`, `no action named "${n}"`);
      const props = (a.inputSchema.properties ?? {}) as Record<string, unknown>;
      if (!Object.hasOwn(props, key)) add("manifest.mount-action", F, `${path}/${i}`, `"${n}" runs on a ${what}: its inputSchema needs a ${key} property (the app sends the ${what}'s id under it)`);
      const j = (a.input ?? []).findIndex((f) => f.name === key);
      if (j >= 0) add("manifest.action-input", F, `/actions/${m.actions.indexOf(a)}/input/${j}/name`, `an input may not be named "${key}": the app sends the ${what}'s id under it`);
    });
  mountActions(m.media?.actions, "/media/actions", "fileId", "file");
  mountActions(m.contacts?.actions, "/contacts/actions", "contactId", "contact");

  // Per-action roles. An Owner can always run every
  // action, so a list that leaves the Owner out is refused rather than
  // silently widened.
  m.actions.forEach((a, i) => {
    if (a.roles === undefined) return;
    if (!a.roles.includes("owner")) add("manifest.action-roles", F, `/actions/${i}/roles`, 'roles must include "owner": an Owner may run every action');
  });

  // Issue #289: an action's input fields, each a property of its
  // inputSchema and never "id" (the app sends the thing's id under it).
  m.actions.forEach((a, i) =>
    (a.input ?? []).forEach((f, j) => {
      const at = `/actions/${i}/input/${j}`;
      const props = (a.inputSchema.properties ?? {}) as Record<string, unknown>;
      const required = Array.isArray(a.inputSchema.required) ? (a.inputSchema.required as string[]) : [];
      if (f.name === "id") add("manifest.action-input", F, `${at}/name`, 'an input may not be named "id": the app sends the thing\'s id under it');
      else if (!Object.hasOwn(props, f.name)) add("manifest.action-input", F, `${at}/name`, `"${f.name}" is not a property of the action's inputSchema`);
      else if (required.includes(f.name) && f.required !== true) add("manifest.action-input", F, `${at}/required`, `the inputSchema requires "${f.name}": mark the input required: true`);
      if ((a.input ?? []).findIndex((x) => x.name === f.name) !== j) add("manifest.action-input", F, `${at}/name`, `input ${f.name} is declared twice`);
      if ((f.type === "choice") !== (f.options !== undefined)) add("manifest.action-input", F, at, "options belong to a choice input, and a choice input needs them");
      if ((f.type === "link") !== (f.to !== undefined)) add("manifest.action-input", F, at, "to belongs to a link input, and a link input needs it");
      // The rule of a kind's link field (checkStore).
      if (f.to !== undefined && !(m.store?.kinds ?? []).some((k) => k.name === f.to) && !/^[a-z][a-z0-9-]{1,39}\.[a-z][a-z0-9-]*$/.test(f.to)) add("manifest.action-input", F, `${at}/to`, `${f.to} is not one of this plugin's kinds or a full kind name "<plugin>.<name>"`);
    }),
  );

  if (m.store) {
    needScope("store.write", "/store", "store");
    checkStore(m, add);
  }

  // Issue #259: a theme's values by type and its contrast; a layout's
  // section labels as any menu label.
  if (m.theme) for (const p of themeProblems(m.theme)) add(p.code, F, p.path, p.message);
  m.layout?.sections?.forEach((s, i) => {
    const problem = menuLabelProblem(s.name);
    if (problem) add("manifest.layout", F, `/layout/sections/${i}/name`, problem);
    if (m.layout!.sections!.findIndex((o) => o.name.toLowerCase() === s.name.toLowerCase()) !== i) add("manifest.layout", F, `/layout/sections/${i}/name`, `section ${s.name} is listed twice`);
  });
  m.layout?.lists?.forEach((l, i) => {
    if (m.layout!.lists!.findIndex((o) => o.kind === l.kind) !== i) add("manifest.layout", F, `/layout/lists/${i}/kind`, `${l.kind} is listed twice`);
  });

  if (m.layout?.screens !== undefined) for (const p of screenProblems(m.layout.screens, (s) => (s.length > 40 ? "a heading has at most 40 characters" : menuLabelProblem(s)))) add("manifest.screens", F, `/layout/screens${p.path}`, p.message);

  // Issue #296: experience frames. Ids are unique, a kind is named exactly
  // where the mount is about a kind, and the mount's read scope is held.
  const ownKinds = new Set((m.store?.kinds ?? []).map((k) => k.name));
  (m.experiences ?? []).forEach((e, i) => {
    const at = `/experiences/${i}`;
    if ((m.experiences ?? []).findIndex((o) => o.id === e.id) !== i) add("manifest.duplicate-name", F, `${at}/id`, `"${e.id}" is declared twice`);
    const aboutKind = e.mount === "kind.view" || e.mount === "thing.panel";
    if (aboutKind && e.kind === undefined) add("manifest.experience", F, at, `a ${e.mount} names its kind`);
    if (!aboutKind && e.kind !== undefined) add("manifest.experience", F, `${at}/kind`, `kind belongs to kind.view and thing.panel only`);
    if (aboutKind && e.kind !== undefined && !ownKinds.has(e.kind) && !/^[a-z][a-z0-9-]{1,39}\.[a-z][a-zA-Z0-9]{0,47}$/.test(e.kind)) add("manifest.experience", F, `${at}/kind`, `${e.kind} is not one of this plugin's kinds or a full kind name "<plugin>.<name>"`);
    // Issue #324: the app's own tab and view mode are "Details" and
    // "Standard"; a plugin's tab or mode may not pass for either.
    if (typeof e.title === "string" && RESERVED_EXPERIENCE_TITLES.includes(reservedTitleKey(e.title))) add("manifest.experience", F, `${at}/title`, `"${reservedTitleKey(e.title)}" is the app's own tab or view mode; give the experience a title that says what it shows`);
    const scope = EXPERIENCE_MOUNT_SCOPE[e.mount];
    if (scope) needScope(scope, `${at}/mount`, `an experience on ${e.mount}`);
    // A page of its own says where it goes in the menu; the others sit on a screen that is there.
    if ((e.mount === "page") !== (e.menu !== undefined)) add("manifest.experience", F, at, "menu belongs to a page experience, and a page experience needs it");
    const label = e.menu ? menuLabelProblem(e.menu.section) : null;
    if (label) add("manifest.menu", F, `${at}/menu/section`, label);
    const entry = e.menu ? menuEntryProblem(e.menu.section, e.title) : null;
    if (entry) add("manifest.menu", F, `${at}/title`, entry);
    (e.actions ?? []).forEach((name, j) => {
      if (!actions.has(name)) add("manifest.experience", F, `${at}/actions/${j}`, `no action named "${name}"`);
    });
  });
}

// A plugin's kinds are "<plugin>.<name>" in the store. A link field points at
// one of the plugin's own kinds (by its short name) or at any kind by its full
// name "<plugin>.<name>".
function checkStore(m: Manifest, add: Add): void {
  const s = m.store!;
  const bad = (path: string, message: string) => add("manifest.store", "manifest.json", `/store${path}`, message);
  const own = new Set(s.kinds.map((k) => k.name));
  const actionNames = new Set(m.actions.map((a) => a.name));
  const kindNames = new Set<string>();
  s.kinds.forEach((k, i) => {
    if (kindNames.has(k.name)) bad(`/kinds/${i}/name`, `kind ${k.name} is declared twice`);
    kindNames.add(k.name);
    const names = new Set<string>();
    k.fields.forEach((f, j) => {
      const at = `/kinds/${i}/fields/${j}`;
      if (names.has(f.name)) bad(`${at}/name`, `field ${f.name} is declared twice`);
      names.add(f.name);
      if ((f.type === "choice") !== (f.options !== undefined)) bad(at, "options belong to a choice field, and a choice field needs them");
      if ((f.type === "link") !== (f.to !== undefined)) bad(at, "to belongs to a link field, and a link field needs it");
      if (f.to !== undefined && !own.has(f.to) && !/^[a-z][a-z0-9-]{1,39}\.[a-z][a-z0-9-]*$/.test(f.to)) bad(`${at}/to`, `${f.to} is not one of this plugin's kinds or a full kind name "<plugin>.<name>"`);
    });
    if (k.menu) {
      const problem = menuLabelProblem(k.menu.section);
      if (problem) add("manifest.menu", "manifest.json", `/store/kinds/${i}/menu/section`, problem);
      const entry = menuEntryProblem(k.menu.section, k.plural);
      if (entry) add("manifest.menu", "manifest.json", `/store/kinds/${i}/plural`, entry);
      if (k.menu.under !== undefined) {
        const top = s.kinds.find((x) => x.name === k.menu!.under);
        if (!top || top === k || !top.menu || top.menu.under !== undefined || top.menu.section !== k.menu.section) add("manifest.menu", "manifest.json", `/store/kinds/${i}/menu/under`, "under names another of this plugin's kinds, with an entry of its own in the same section");
      }
    }
    // A list names the kind's own fields and the plugin's own actions.
    const l = k.list;
    if (l) {
      (l.columns ?? []).forEach((col, j) => {
        if (!names.has(col)) bad(`/kinds/${i}/list/columns/${j}`, `${k.name} has no field "${col}"`);
      });
      if (l.status !== undefined && !names.has(l.status)) bad(`/kinds/${i}/list/status`, `${k.name} has no field "${l.status}"`);
      (l.actions ?? []).forEach((a, j) => {
        if (!actionNames.has(a)) bad(`/kinds/${i}/list/actions/${j}`, `no action named "${a}" in manifest.json`);
      });
      if (l.view === "board" && l.status === undefined) bad(`/kinds/${i}/list/view`, "a board groups the list by its status field: give list.status");
      // Issue #288: a cover is an image field; meta chips are short values;
      // people are contact ids (a json field) or a count (a number field).
      const typeOf = (n: string) => k.fields.find((f) => f.name === n)?.type;
      if (l.cover !== undefined && typeOf(l.cover) !== "image") bad(`/kinds/${i}/list/cover`, `cover must name one of ${k.name}'s image fields`);
      (l.meta ?? []).forEach((n, j) => {
        const t = typeOf(n);
        if (!t || !META_FIELD_TYPES.includes(t)) bad(`/kinds/${i}/list/meta/${j}`, `meta must name ${k.name}'s ${META_FIELD_TYPES.join(", ")} fields; "${n}" is not one`);
      });
      if (l.people !== undefined && typeOf(l.people) !== "json" && typeOf(l.people) !== "number") bad(`/kinds/${i}/list/people`, `people must name one of ${k.name}'s json fields (a list of contact ids) or number fields (a count)`);
      // Issue #301: cards come from one of the plugin's own query actions,
      // called with { ids }.
      if (l.card !== undefined) {
        const a = m.actions.find((x) => x.name === l.card);
        const at = `/kinds/${i}/list/card`;
        if (!a) bad(at, `no action named "${l.card}" in manifest.json`);
        else if (a.kind !== "query") bad(at, `"${l.card}" is a command; cards come from a query action`);
        else if (!Object.hasOwn((a.inputSchema.properties ?? {}) as Record<string, unknown>, "ids")) bad(at, `"${l.card}" is called with { ids }: give its inputSchema an ids property (an array of strings)`);
      }
    }
    // An approvable kind: its card lists its own fields, and it names either
    // its audience (a json field) or its trigger (each time it fires, the item
    // sends).
    const ap = k.approval;
    // Issue #350: a share kind hands out links to the files its share
    // fields name; it sends nothing, so it takes none of the email parts.
    if (ap && ap.share !== undefined) {
      const at = `/kinds/${i}/approval`;
      if (!effectiveScopes(m.scopes).includes("gate.share")) add("manifest.scope-missing", "manifest.json", `/store${at}`, `a kind with approval.share requires the scope "gate.share"`);
      ap.card.fields.forEach((f, j) => {
        if (!names.has(f)) bad(`${at}/card/fields/${j}`, `${k.name} has no field "${f}"`);
      });
      // Issue #461: a fixed lifetime in range, or one of the kind's number fields.
      if (typeof ap.shareMinutes === "number") {
        const problem = shareMinutesProblem(ap.shareMinutes);
        if (problem) bad(`${at}/shareMinutes`, problem);
      } else if (ap.shareMinutes !== undefined && k.fields.find((f) => f.name === ap.shareMinutes)?.type !== "number") bad(`${at}/shareMinutes`, `shareMinutes must be a number of minutes or name one of ${k.name}'s number fields`);
      for (const part of ["purpose", "audience", "on", "flow", "sender", "team"] as const) {
        if (ap[part] !== undefined) bad(`${at}/${part}`, `a kind with approval.share hands out links to files and sends nothing, so it takes no ${part}`);
      }
      if (ap.card.samples !== undefined) bad(`${at}/card/samples`, "a kind with approval.share takes no samples View: the card shows the files themselves");
      if (ap.share.length < 1 || ap.share.length > SHARE_FIELDS_MAX) bad(`${at}/share`, `share lists 1 to ${SHARE_FIELDS_MAX} of the kind's file or image fields`);
      const seen = new Set<string>();
      ap.share.forEach((f, j) => {
        const t = k.fields.find((x) => x.name === f)?.type;
        if (!t || !SHARE_FIELD_TYPES.includes(t)) bad(`${at}/share/${j}`, `share must name ${k.name}'s file or image fields; "${f}" is not one`);
        else if (seen.has(f)) bad(`${at}/share/${j}`, `field "${f}" is named twice in share`);
        seen.add(f);
      });
    } else if (ap) {
      const at = `/kinds/${i}/approval`;
      if (ap.shareMinutes !== undefined) bad(`${at}/shareMinutes`, "shareMinutes belongs to a kind with approval.share: how long its links work");
      if (!effectiveScopes(m.scopes).includes("gate.send")) add("manifest.scope-missing", "manifest.json", `/store${at}`, `a kind with approval requires the scope "gate.send"`);
      ap.card.fields.forEach((f, j) => {
        if (!names.has(f)) bad(`${at}/card/fields/${j}`, `${k.name} has no field "${f}"`);
      });
      // Issue #324: a flow's card shows its trigger in plain words and every
      // email, so it may list no fields; any other card lists at least one.
      if (ap.card.fields.length === 0 && ap.flow === undefined) bad(`${at}/card/fields`, "list at least one of the item's fields on the card (only a flow, whose card shows its trigger and every email, may list none)");
      if ((ap.audience === undefined) === (ap.on === undefined)) bad(at, "give exactly one of audience (who it goes to) or on (the trigger that makes it send each time it fires)");
      if (ap.audience !== undefined && k.fields.find((f) => f.name === ap.audience)?.type !== "json") bad(`${at}/audience`, `audience must name one of ${k.name}'s json fields`);
      // Issue #323: an audience reads who the contacts are (ids or a search).
      if (ap.audience !== undefined && !effectiveScopes(m.scopes).includes("crm.contacts.read")) add("manifest.scope-missing", "manifest.json", `/store${at}/audience`, `a kind with an audience requires the scope "crm.contacts.read"`);
      if (ap.sender !== undefined && k.fields.find((f) => f.name === ap.sender)?.type !== "text") bad(`${at}/sender`, `sender must name one of ${k.name}'s text fields`);
      // Issue #308: the event is one of the trigger catalogue: a core event
      // with a trigger row, or a plugin's event about a contact, its own
      // included (issue #322: cycle detection, not a ban on own events, keeps
      // an item from setting itself off; checked when the item is asked for,
      // against the emitter installed then). The plugin must subscribe to it,
      // which also checks the core event's read scopes here and a plugin
      // event's at install. The filter (issue #276) is a json field.
      if (ap.on !== undefined) {
        const held = effectiveScopes(m.scopes);
        const events = triggerEvents(ap.on);
        const list = "events" in ap.on;
        events.forEach((ev, j) => {
          const evPath = list ? `${at}/on/events/${j}` : `${at}/on/event`;
          const area = ev.split(".")[0];
          if (RESERVED_NAMES.includes(area)) {
            const core = CORE_EVENTS.find((e) => e.type === ev);
            if (!core?.trigger) bad(evPath, `${ev} is not a trigger event; the core's are ${CORE_EVENTS.filter((e) => e.trigger).map((e) => e.type).join(", ")}, and a plugin's are the events it declares with a contact`);
            // Issue #324: the read scope of every core event the kind lists,
            // as for a subscription (a flow kind subscribes to none), with
            // the same exemption for the event's own scope. A plugin event's
            // read scopes are its emitter's, checked at the ask. A subscribed
            // event's scopes are checked with the subscription.
            else if (!(core.own && held.includes(core.own)) && !(m.events?.subscribes ?? []).includes(ev)) {
              for (const r of core.requires) if (!held.includes(r)) add("manifest.scope-missing", "manifest.json", `/store${evPath}`, `triggering on ${ev}${core.own ? ` (or, for its own pages only, "${core.own}")` : ""} requires the scope "${r}"`);
            }
          } else if (area === m.name && !m.events?.emits?.find((e) => e.type === ev && e.contact !== undefined)) {
            bad(evPath, `${ev} is this plugin's own event, and it does not declare it with a contact in events.emits, so it cannot be a trigger`);
          }
          // A flow's runs are started by the kernel, not by the plugin's
          // handler, so a flow kind needs no subscription (issue #307); nor
          // does an internal kind, whose emails the kernel sends (issue #367).
          if (ap.flow === undefined && ap.purpose !== "internal" && !(m.events?.subscribes ?? []).includes(ev)) bad(evPath, `the plugin must subscribe to ${ev} (events.subscribes), or the trigger could never fire`);
        });
        const field = triggerField(ap.on);
        if (k.fields.find((f) => f.name === field)?.type !== "json") {
          bad(
            list ? `${at}/on/field` : `${at}/on/filter`,
            list
              ? `field must name one of ${k.name}'s json fields (the item's trigger: { "event": "<one of on.events>", "filter": ... })`
              : `filter must name one of ${k.name}'s json fields (the trigger's filter: "*", a value or list of values of the event's first filter field, or an object of filter fields)`,
          );
        }
      }
      // Issue #307: a flow runs for each person its trigger fires for, so it
      // needs a trigger; the flow itself is data in a json field, checked
      // when approval is asked for (contract/v0/flow.ts).
      if (ap.flow !== undefined && ap.on === undefined) bad(`${at}/flow`, "a flow runs for each person its trigger fires for: give on (the trigger) too, not audience");
      if (ap.flow !== undefined && k.fields.find((f) => f.name === ap.flow)?.type !== "json") bad(`${at}/flow`, `flow must name one of ${k.name}'s json fields (the flow: { steps, exits? })`);
      if (ap.flow !== undefined && ap.card.samples !== undefined) bad(`${at}/card/samples`, "a flow's card shows every email of the flow in full, so it takes no samples View");
      // Issue #367: an internal kind tells the team. The kernel sends it to
      // the addresses and roles of its team field, from its subject and
      // text fields, each time its trigger fires; the plugin sends nothing.
      if (ap.purpose === "internal") {
        if (ap.on === undefined) bad(`${at}/on`, "an internal kind tells your team each time something happens: give on (the trigger)");
        if (ap.audience !== undefined) bad(`${at}/audience`, "an internal kind goes only to the team its team field names, never to contacts: it takes no audience");
        if (ap.flow !== undefined) bad(`${at}/flow`, "an internal kind sends one email to the team each time its trigger fires: it takes no flow");
        if (ap.card.samples !== undefined) bad(`${at}/card/samples`, "an internal kind's card shows its subject and text as they will be filled in, so it takes no samples View");
        if (ap.team === undefined || k.fields.find((f) => f.name === ap.team)?.type !== "json") bad(`${at}/team`, `team must name one of ${k.name}'s json fields (who is told: { "addresses": [...], "roles": [...] })`);
        if (k.fields.find((f) => f.name === "subject")?.type !== "text" || k.fields.find((f) => f.name === "text")?.type !== "longtext") bad(`/kinds/${i}/fields`, "an internal kind keeps its email in a text field named subject and a longtext field named text");
      } else if (ap.team !== undefined) bad(`${at}/team`, "team is only for a kind with purpose internal");
    }
    // A detail layout names the kind's own fields, each at most once.
    const d = k.detail;
    if (d) {
      const named = new Set<string>();
      const name = (f: string, path: string) => {
        if (!names.has(f)) bad(path, `${k.name} has no field "${f}"`);
        else if (named.has(f)) bad(path, `field "${f}" is named twice in the detail layout`);
        named.add(f);
      };
      (d.summary ?? []).forEach((f, j) => name(f, `/kinds/${i}/detail/summary/${j}`));
      (d.groups ?? []).forEach((g, j) => g.fields.forEach((f, n) => name(f, `/kinds/${i}/detail/groups/${j}/fields/${n}`)));
      // Issue #289: related records come from the plugin's own query
      // actions, called with { id }; detail buttons are its own actions.
      (d.related ?? []).forEach((r, j) => {
        const a = m.actions.find((x) => x.name === r.source);
        const at = `/kinds/${i}/detail/related/${j}/source`;
        if (!a) bad(at, `no action named "${r.source}" in manifest.json`);
        else if (a.kind !== "query") bad(at, `"${r.source}" is a command; related records come from a query action`);
        else if (!Object.hasOwn((a.inputSchema.properties ?? {}) as Record<string, unknown>, "id")) bad(at, `"${r.source}" is called with { id }: give its inputSchema an id property`);
      });
      (d.actions ?? []).forEach((a, j) => {
        if (!actionNames.has(a)) bad(`/kinds/${i}/detail/actions/${j}`, `no action named "${a}" in manifest.json`);
      });
      // Issue #301: code fields are the kind's own, in no group and not in
      // the summary: they leave the form for the Code panel.
      (d.code ?? []).forEach((f, j) => {
        const at = `/kinds/${i}/detail/code/${j}`;
        if (!names.has(f)) bad(at, `${k.name} has no field "${f}"`);
        else if (named.has(f)) bad(at, `field "${f}" is in the detail summary or a group; a code field is in neither`);
      });
      if (d.panel !== undefined) {
        const exp = (m.experiences ?? []).find((e) => e.id === d.panel);
        const at = `/kinds/${i}/detail/panel`;
        if (!exp) bad(at, `no experience with id "${d.panel}" in manifest.json`);
        else if (exp.mount !== "thing.panel") bad(at, `experience "${d.panel}" has mount "${exp.mount}"; detail.panel must name a thing.panel experience`);
        else if (!exp.kind || experienceKind(m.name, exp.kind) !== `${m.name}.${k.name}`) bad(at, `experience "${d.panel}" is mounted on ${exp.kind ? experienceKind(m.name, exp.kind) : "nothing"}, not ${m.name}.${k.name}`);
      }
    }
  });
}

// ---------------------------------------------------------------------------
// Plugin dependencies (issue #349)
// ---------------------------------------------------------------------------
//
// A bundle that refers to another plugin's kind or event says so in `uses`.
// The references the validator sees, all in the bundle's own text:
// - manifest.json: events.subscribes, a kind's approval.on, a kind's link
//   field `to`, an action input's `to`, an experience's `kind`;
// - worker.ts: STORE.get and STORE.list with a literal "<plugin>.<kind>"
//   (a template read for a flow's send step, a campaign's segment). A kind
//   held in a variable is not seen.
// Core events (reserved areas) and the plugin's own names are not
// references. Checked only when a bundle is validated (an install, an
// upgrade, a preview): a plugin installed before `uses` keeps running, and
// nothing at run time looks at `uses`.
export type CrossRef = { plugin: string; kind?: string; event?: string; file: string; path: string };

const nameArea = (name: string): string => (name.includes(".") ? name.slice(0, name.indexOf(".")) : "");
const KIND_LITERAL = /^[a-z][a-z0-9-]{0,38}[a-z0-9]\.[a-z][a-zA-Z0-9]{0,47}$/;

// The literal kinds worker.ts reads with STORE.get or STORE.list, in order,
// each once. Read as text in one pass, comments out and strings blanked.
export function storeKindLiterals(source: string): string[] {
  const { code, plain } = workerText(source);
  const out = new Set<string>();
  for (const mt of plain.matchAll(/\bSTORE\s*\.\s*(?:list|get)\s*\(\s*(["'`])/g)) {
    const q = mt.index! + mt[0].length;
    const rest = code.slice(q, q + LITERAL_MAX);
    const end = rest.indexOf(mt[1]);
    if (end < 0) continue;
    const text = rest.slice(0, end);
    if (KIND_LITERAL.test(text)) out.add(text);
  }
  return [...out];
}

export function crossPluginRefs(m: Manifest, worker?: string): CrossRef[] {
  const out: CrossRef[] = [];
  const F = "manifest.json";
  const other = (area: string) => area !== "" && area !== m.name && !RESERVED_NAMES.includes(area);
  const event = (type: string, path: string) => {
    if (other(nameArea(type))) out.push({ plugin: nameArea(type), event: type, file: F, path });
  };
  const kind = (name: string, file: string, path: string) => {
    if (KIND_LITERAL.test(name) && other(nameArea(name))) out.push({ plugin: nameArea(name), kind: name, file, path });
  };
  (m.events?.subscribes ?? []).forEach((t, i) => event(t, `/events/subscribes/${i}`));
  (m.store?.kinds ?? []).forEach((k, i) => {
    k.fields.forEach((f, j) => f.to !== undefined && kind(f.to, F, `/store/kinds/${i}/fields/${j}/to`));
    // on.events "*" (issue #344) names no plugin, so it needs no uses entry.
    const on = k.approval?.on;
    if (on) triggerEvents(on).forEach((ev, j) => event(ev, "events" in on ? `/store/kinds/${i}/approval/on/events/${j}` : `/store/kinds/${i}/approval/on/event`));
  });
  m.actions.forEach((a, i) => (a.input ?? []).forEach((f, j) => f.to !== undefined && kind(f.to, F, `/actions/${i}/input/${j}/to`)));
  (m.experiences ?? []).forEach((e, i) => e.kind !== undefined && kind(e.kind, F, `/experiences/${i}/kind`));
  if (typeof worker === "string") for (const k of storeKindLiterals(worker)) kind(k, "worker.ts", "");
  return out;
}

// What `m` declares it uses of `plugin`, or null when it lists none of it.
export const usesOf = (m: Pick<Manifest, "uses">, plugin: string): UsesDecl | null => (m.uses ?? []).find((u) => u.plugin === plugin) ?? null;

function checkUses(m: Manifest, worker: string | undefined, add: Add): void {
  const F = "manifest.json";
  const seen = new Set<string>();
  (m.uses ?? []).forEach((u, i) => {
    const at = `/uses/${i}`;
    if (u.plugin === m.name) add("manifest.uses", F, `${at}/plugin`, "a plugin does not list itself in uses");
    else if (RESERVED_NAMES.includes(u.plugin)) add("manifest.uses", F, `${at}/plugin`, `"${u.plugin}" is the kernel's; core events need no uses entry`);
    if (seen.has(u.plugin)) add("manifest.uses", F, `${at}/plugin`, `${u.plugin} is listed twice`);
    seen.add(u.plugin);
    (u.kinds ?? []).forEach((k, j) => {
      if (!k.startsWith(`${u.plugin}.`)) add("manifest.uses", F, `${at}/kinds/${j}`, `${k} is not one of ${u.plugin}'s kinds: write it "${u.plugin}.<kind>"`);
    });
    (u.events ?? []).forEach((e, j) => {
      if (!e.startsWith(`${u.plugin}.`)) add("manifest.uses", F, `${at}/events/${j}`, `${e} is not one of ${u.plugin}'s events: its type starts with "${u.plugin}."`);
    });
  });
  for (const r of crossPluginRefs(m, worker)) {
    const u = usesOf(m, r.plugin);
    const listed = r.kind !== undefined ? (u?.kinds ?? []).includes(r.kind) : (u?.events ?? []).includes(r.event!);
    if (listed) continue;
    const what = r.kind !== undefined ? `the kind ${r.kind}` : `the event ${r.event}`;
    const key = r.kind !== undefined ? "kinds" : "events";
    const where = r.file === "worker.ts" ? ` (worker.ts reads it with STORE)` : "";
    add("manifest.uses", r.file, r.path, `${what}${where} belongs to plugin ${r.plugin}: list it in uses, as { "plugin": "${r.plugin}", "${key}": ["${r.kind ?? r.event}"] }, with "required": true if this plugin cannot do its job without ${r.plugin}`);
  }
}

// A uses list that covers every reference `m` and `worker` make to other
// plugins: the entries in `lists`, merged in order (the first says whether
// a plugin is required), plus what is still missing, optional. A rollback
// to a version from before uses restores with it (issue #349).
export function usesCovering(m: Manifest, worker: string | undefined, lists: readonly (readonly UsesDecl[] | undefined)[]): UsesDecl[] {
  const by = new Map<string, UsesDecl>();
  const entry = (plugin: string, required?: boolean): UsesDecl => {
    let u = by.get(plugin);
    if (!u) by.set(plugin, (u = { plugin, ...(required !== undefined ? { required } : {}) }));
    return u;
  };
  const addTo = (u: UsesDecl, key: "kinds" | "events", xs: readonly string[] | undefined) => {
    for (const x of xs ?? []) if (x.startsWith(`${u.plugin}.`) && !(u[key] ?? []).includes(x)) u[key] = [...(u[key] ?? []), x];
  };
  for (const list of lists) {
    for (const d of list ?? []) {
      if (d.plugin === m.name || RESERVED_NAMES.includes(d.plugin)) continue;
      const u = entry(d.plugin, d.required);
      addTo(u, "kinds", d.kinds);
      addTo(u, "events", d.events);
    }
  }
  for (const r of crossPluginRefs(m, worker)) {
    const u = entry(r.plugin, false);
    if (r.kind !== undefined) addTo(u, "kinds", [r.kind]);
    else addTo(u, "events", [r.event!]);
  }
  return [...by.values()];
}

// Issue #349: what an update takes away from the installed plugins that use
// this one: the kinds and events their `uses` lists that the new version no
// longer declares, and the fields of a listed kind it no longer has (a field
// renamed is one removed). `others` are the other installed manifests.
export type UsesLoss = { plugin: string; required: boolean; kinds: string[]; fields: { kind: string; field: string }[]; events: string[] };
export function usesLosses(before: Manifest | undefined, after: Manifest | undefined, others: readonly Manifest[]): UsesLoss[] {
  if (!before || !after) return [];
  const name = before.name;
  const kindsOf = (m: Manifest) => new Map((m.store?.kinds ?? []).map((k) => [`${name}.${k.name}`, new Set(k.fields.map((f) => f.name))]));
  const eventsOf = (m: Manifest) => new Set((m.events?.emits ?? []).map((e) => e.type));
  const [oldKinds, newKinds, oldEvents, newEvents] = [kindsOf(before), kindsOf(after), eventsOf(before), eventsOf(after)];
  const out: UsesLoss[] = [];
  for (const o of others) {
    const u = usesOf(o, name);
    if (!u || o.name === name) continue;
    const loss: UsesLoss = { plugin: o.name, required: u.required === true, kinds: [], fields: [], events: [] };
    for (const k of u.kinds ?? []) {
      const had = oldKinds.get(k);
      const has = newKinds.get(k);
      if (had && !has) loss.kinds.push(k);
      else if (had && has) for (const f of had) if (!has.has(f)) loss.fields.push({ kind: k, field: f });
    }
    for (const e of u.events ?? []) if (oldEvents.has(e) && !newEvents.has(e)) loss.events.push(e);
    if (loss.kinds.length + loss.fields.length + loss.events.length) out.push(loss);
  }
  return out;
}

// The read scopes a subscriber needs to receive `type` (issue #12): a core
// event's read scope, or what the emitting plugin declares in readScopes. An
// event whose emitter declares nothing needs none. `emitters` are the installed manifests, plus the one
// being installed when it subscribes to its own events.
export function eventReadScopes(type: string, emitters: readonly Manifest[]): string[] {
  const core = CORE_EVENTS.find((e) => e.type === type);
  if (core) return core.requires;
  const emitter = emitters.find((m) => type.startsWith(`${m.name}.`));
  if (!emitter) return [];
  return emitter.events?.emits?.find((e) => e.type === type)?.readScopes ?? [];
}

// ---------------------------------------------------------------------------
// The trigger catalogue (issue #308)
// ---------------------------------------------------------------------------
//
// The events that can fire an item's trigger (`approval.on`). One table: the
// core's rows are the `coreEvents` in scopes.json that have `trigger`; a
// plugin's rows are the events it declares in `events.emits` with `contact`.
// Each row says:
// - `requires`: the read scopes a plugin needs to receive it, so to use it
//   as a trigger (a core event's `requires`, a plugin event's `readScopes`,
//   which then include crm.contacts.read);
// - `fields`: what a filter may name. A core row lists them; a plugin row
//   has the top-level string, number, integer and boolean properties of its
//   payloadSchema, the contact property left out. A `list` field holds a
//   list in the payload and matches when any of its values does;
// - `contact`: the payload property holding the id of the contact the event
//   is about. Every trigger resolves to one person, the one the item may
//   then email;
// - `emitter`: "core", or the plugin that declares it.
// docs/store.md section 9 has the table in words.
export type TriggerField = { name: string; type: "string" | "number" | "boolean"; list?: boolean };
// A core row's words: `any` for the filter "*", `some` with {} standing for
// the filter's values ("the tag "vip" is added to a contact").
export type CoreTrigger = { contact: string; fields: TriggerField[]; any: string; some?: string; emittedBy: string; data?: EventDataDecl };
// - `data` (issue #416): the named values the event carries in its
//   payload's `data`, name to type; "*" stands for any name (form.sent).
// - `ownValues` (issue #460): the values of `data` the emitting plugin
//   makes itself (never on a core row).
export type TriggerEntry = { type: string; requires: string[]; own?: string; contact: string; fields: TriggerField[]; emitter: string; data?: EventDataDecl; ownValues?: string[] };

// The catalogue row of `type`, or null when it cannot fire a trigger.
// `emitters`: the installed manifests (a plugin row comes from its emitter).
export function triggerEntry(type: string, emitters: readonly Manifest[]): TriggerEntry | null {
  const core = CORE_EVENTS.find((e) => e.type === type);
  if (core) return core.trigger ? { type, requires: core.requires, ...(core.own ? { own: core.own } : {}), contact: core.trigger.contact, fields: core.trigger.fields, emitter: "core", ...(core.trigger.data ? { data: core.trigger.data } : {}) } : null;
  const emitter = emitters.find((m) => type.startsWith(`${m.name}.`));
  const decl = emitter?.events?.emits?.find((e) => e.type === type);
  if (!emitter || !decl || decl.contact === undefined) return null;
  const props = ((decl.payloadSchema as { properties?: Record<string, { type?: unknown }> } | undefined)?.properties ?? {}) as Record<string, { type?: unknown }>;
  const fields: TriggerField[] = [];
  for (const [name, p] of Object.entries(props)) {
    if (name === decl.contact) continue;
    const t = p?.type === "integer" ? "number" : p?.type;
    if (t === "string" || t === "number" || t === "boolean") fields.push({ name, type: t });
  }
  return { type, requires: decl.readScopes ?? [], contact: decl.contact, fields, emitter: emitter.name, ...(decl.data ? { data: decl.data } : {}), ...(decl.data && decl.ownValues ? { ownValues: decl.ownValues.filter((n) => Object.hasOwn(decl.data!, n) && n !== "*") } : {}) };
}

// Issue #309: what a send card says about link tracking, frozen at the
// ask: a marketing item asked while the Owner's setting was on has its
// links tracked.
//
// Issue #336: a transactional item is tracked only when the Owner's "track
// clicks and opens on transactional email" was on at the ask too
// (`trackTransactional`), and its card says so in its own words.
const TRANSACTIONAL_OFF = "tracking on transactional email was off in Settings when this was asked.";

// Issue #350: what approving a share item lets its plugin do, in the same
// words on the app's card and in the MCP approve summary.
// Issue #461: `minutes`, the lifetime the ask froze (15 without one).
export const SHARE_LINK_MINUTES = SHARE_MINUTES_MIN;
export function shareLifetimeText(minutes: number): string {
  const n = (v: number, unit: string) => `${v} ${unit}${v === 1 ? "" : "s"}`;
  if (minutes % 1440 === 0) return n(minutes / 1440, "day");
  if (minutes % 60 === 0) return n(minutes / 60, "hour");
  return n(minutes, "minute");
}
export function shareCardText(plugin: string, minutes: number = SHARE_LINK_MINUTES): string {
  return `If you approve, plugin ${plugin} may give anyone a download link to these files, for example in its answer to someone who sends a form on your website or in an email. Anyone with the link can download exactly the version shown here for ${shareLifetimeText(minutes)} after the link is made; the files do not become public. Changing the item or withdrawing this approval stops every link at once.`;
}
export function linkTrackingText(trackClicks: boolean, purpose: unknown, trackTransactional?: unknown): string {
  const tx = purpose === "transactional";
  if (trackClicks) {
    return `Links are tracked${tx ? " on this transactional email" : ""}: each link in the email goes through a short redirect on your site that records the click, then opens the link as sent. The unsubscribe link is never tracked. Turning link tracking${tx ? ", or tracking on transactional email," : ""} off in Settings stops it for this approval too.`;
  }
  if (tx) return `Links are not tracked on this transactional email: ${trackTransactional === true ? "link tracking was off in Settings when this was asked." : TRANSACTIONAL_OFF}`;
  return "Links are not tracked: link tracking was off in Settings when this was asked.";
}
// Issue #335: what a send card says about open tracking, frozen at the ask
// the same way.
export function openTrackingText(trackOpens: boolean, purpose: unknown, trackTransactional?: unknown): string {
  const tx = purpose === "transactional";
  if (trackOpens) {
    return `Opens are tracked${tx ? " on this transactional email" : ""}: the HTML email carries a tiny image from your site that records when it is loaded. It is a rough signal: some mail apps load images ahead of time, so everything looks opened, and others block them. The plain-text part has none. Turning open tracking${tx ? ", or tracking on transactional email," : ""} off in Settings stops it for this approval too.`;
  }
  if (tx) return `Opens are not tracked on this transactional email: ${trackTransactional === true ? "open tracking was off in Settings when this was asked." : TRANSACTIONAL_OFF}`;
  return "Opens are not tracked: open tracking was off in Settings when this was asked.";
}
// Issue #276: the most pages a form.sent trigger may name. Issue #308: the
// most values one filter field may list.
export const TRIGGER_PATHS_MAX = 20;
export const TRIGGER_VALUES_MAX = 20;
export type TriggerValue = string | number | boolean;

// What a frozen trigger says on its card, after "when": "someone sends the
// form on /spring-sale, published by plugin pages", "the tag "vip" is added
// to a contact". Paths are checked page paths and plugin names and event
// types identifiers; filter values are quoted, and one with a hidden
// character makes the whole trigger unknown. Total: anything else (a
// ticket of another shape) reads as unknown (knownTrigger false), and the
// shell refuses Approve on it.
export const UNKNOWN_TRIGGER = "something the approval does not name (an unknown trigger)";
const EVENT_TYPE = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9_]*)+$/;
const isScalar = (v: unknown): v is TriggerValue => typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v));
const words = (v: TriggerValue) => (typeof v === "string" ? JSON.stringify(v) : String(v));
export function triggerText(t: unknown): string {
  if (!t || typeof t !== "object" || Array.isArray(t)) return UNKNOWN_TRIGGER;
  const { event, filter: f, plugin: own } = t as { event?: unknown; filter?: unknown; plugin?: unknown };
  if (event === "form.sent") {
    if (own !== undefined && (typeof own !== "string" || !EVENT_TYPE.test(`${own}.x`))) return UNKNOWN_TRIGGER;
    if (f === "*") return typeof own === "string" ? `someone sends any form on a page plugin ${own} publishes` : "someone sends any form on your site";
    if (own !== undefined || !Array.isArray(f) || f.length === 0 || !f.every((p) => p && typeof p === "object" && typeof p.path === "string" && pagePathProblem(p.path) === null && typeof p.plugin === "string" && EVENT_TYPE.test(`${p.plugin}.x`))) return UNKNOWN_TRIGGER;
    return `someone sends the form ${(f as { path: string; plugin: string }[]).map((p) => `on ${p.path}, published by plugin ${p.plugin}`).join(", or ")}`;
  }
  if (typeof event !== "string" || !EVENT_TYPE.test(event) || own !== undefined) return UNKNOWN_TRIGGER;
  const core = CORE_EVENTS.find((e) => e.type === event);
  const area = event.split(".")[0];
  if (core ? !core.trigger : RESERVED_NAMES.includes(area)) return UNKNOWN_TRIGGER;
  if (f === "*") return core ? core.trigger!.any : `plugin ${area} reports ${event} about a contact`;
  if (!f || typeof f !== "object" || Array.isArray(f)) return UNKNOWN_TRIGGER;
  const entries = Object.entries(f as Record<string, unknown>);
  if (entries.length === 0) return UNKNOWN_TRIGGER;
  for (const [k, vs] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k) || !Array.isArray(vs) || vs.length === 0 || vs.length > TRIGGER_VALUES_MAX || !vs.every(isScalar) || vs.some((v) => typeof v === "string" && hasHidden(v))) return UNKNOWN_TRIGGER;
  }
  const listed = (vs: TriggerValue[]) => vs.map(words).join(" or ");
  if (core) {
    const field = core.trigger!.fields[0];
    if (!core.trigger!.some || !field || entries.length !== 1 || entries[0][0] !== field.name) return UNKNOWN_TRIGGER;
    return core.trigger!.some.replace("{}", listed(entries[0][1] as TriggerValue[]));
  }
  return `plugin ${area} reports ${event} about a contact, where ${entries.map(([k, vs]) => `${k} is ${listed(vs as TriggerValue[])}`).join(" and ")}`;
}
export const knownTrigger = (t: unknown): boolean => triggerText(t) !== UNKNOWN_TRIGGER;
// Issue #324: a trigger event a kind may use, as install and update cards
// list it: in plain words with its key after it ("a tag is added to a
// contact (crm.contact.tagged)"), or the key alone when it has no words.
// A kind's `on.events: "*"` in plain words (issue #344), where the install
// and update cards list its trigger events.
export const ANY_TRIGGER_TEXT = "any event of the trigger catalogue its permissions let it read, from the core or from any plugin, including plugins installed later; each item names its event, and its approval card shows it";
export const triggerEventText = (type: string): string => type === "*" ? ANY_TRIGGER_TEXT : (knownTrigger({ event: type, filter: "*" }) ? `${triggerText({ event: type, filter: "*" })} (${type})` : type);

// Whether `held` includes the core event's `own` scope (issue #276).
export function holdsOwnScope(held: readonly string[], type: string): boolean {
  const own = CORE_EVENTS.find((e) => e.type === type)?.own;
  return !!own && held.includes(own);
}

// The subscribed events whose read scopes `subscriber` does not hold, with
// the scopes it lacks.
// A core event's `own` scope is enough for the events the plugin itself
// causes (form.sent on its own pages), so a holder lacks nothing here.
export function missingEventScopes(subscriber: Manifest, emitters: readonly Manifest[]): { type: string; missing: string[] }[] {
  const held = effectiveScopes(subscriber.scopes);
  return (subscriber.events?.subscribes ?? [])
    .filter((type) => !holdsOwnScope(held, type))
    .map((type) => ({ type, missing: eventReadScopes(type, emitters).filter((s) => !held.includes(s)) }))
    .filter((x) => x.missing.length > 0);
}

// Whether a person with this role may run this action. Absent roles: everyone.
export const roleMayRun = (action: { roles?: readonly string[] }, role: string): boolean => action.roles === undefined || action.roles.includes(role);

// The rules for a public page path (docs/public.md section 6). Shared with the
// kernel's publish check.
export const MAX_PAGE_PATH = 100;
export function pagePathProblem(path: string): string | null {
  if (!path.startsWith("/")) return "a page path starts with /";
  if (path === "/") return "a page path cannot be / itself";
  if (path.length > MAX_PAGE_PATH) return `a page path is at most ${MAX_PAGE_PATH} characters`;
  // No "_", so nothing can be under the kernel's reserved /_os/ prefix.
  if (!/^[a-z0-9\/-]+$/.test(path)) return "a page path uses only lowercase letters, digits, - and /";
  if (path.includes("//")) return "a page path has no //";
  if (path.endsWith("/")) return "a page path does not end with /";
  return null;
}

function checkPluginSchema(schema: Record<string, unknown>, path: string, add: Add, isInput = false): void {
  const F = "manifest.json";
  for (const problem of unsupportedKeywords(schema, { pluginSchema: true })) add("manifest.plugin-schema", F, path, problem);
  if (isInput) {
    if (schema.type !== "object") add("manifest.plugin-schema", F, `${path}/type`, 'an action inputSchema has root "type": "object"');
    if (schema.additionalProperties !== false) add("manifest.plugin-schema", F, `${path}/additionalProperties`, 'an action inputSchema sets "additionalProperties": false');
  }
}

function versionSupported(v: string): boolean {
  return v === CONTRACT_VERSION;
}

function hostCovers(allowed: string, host: string): boolean {
  if (allowed === host) return true;
  if (!allowed.startsWith("*.")) return false;
  const base = allowed.slice(2);
  return host === base || host.endsWith(`.${base}`);
}

// Five numeric cron fields: minute, hour, day of month, month, day of week.
// A workflow `sleep` ("18 days") in days; 0 when it does not match (the
// schema reports that).
function sleepDays(text: string): number {
  const m = /^([1-9][0-9]{0,3}) (second|minute|hour|day|week)s?$/.exec(text);
  return m ? (Number(m[1]) * { second: 1, minute: 60, hour: 3600, day: 86_400, week: 604_800 }[m[2] as "day"]) / 86_400 : 0;
}

const CRON_FIELDS: [string, number, number][] = [
  ["minute", 0, 59],
  ["hour", 0, 23],
  ["day of month", 1, 31],
  ["month", 1, 12],
  ["day of week", 0, 6],
];

export function cronProblem(expr: string): string | null {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return `cron needs 5 fields (minute hour day-of-month month day-of-week), got ${parts.length}`;
  for (const [i, part] of parts.entries()) {
    const [field, lo, hi] = CRON_FIELDS[i];
    for (const item of part.split(",")) {
      const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(item);
      if (!m) return `${field}: "${item}" is not a number, range, list or step`;
      const nums = [m[2], m[3]].filter((x) => x !== undefined).map(Number);
      if (nums.some((n) => n < lo || n > hi)) return `${field}: values must be ${lo}-${hi}`;
      if (nums.length === 2 && nums[0] > nums[1]) return `${field}: range "${item}" is backwards`;
      if (m[4] !== undefined && Number(m[4]) === 0) return `${field}: step cannot be 0`;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// ui.json rules that need the manifest
// ---------------------------------------------------------------------------

function checkUi(ui: Ui, m: Manifest, add: Add): void {
  const F = "ui.json";
  if (ui.contractVersion !== m.contractVersion) add("ui.contract-version", F, "/contractVersion", `ui.json says ${ui.contractVersion}, manifest.json says ${m.contractVersion}`);
  const actions = new Map(m.actions.map((a) => [a.name, a]));
  const scopes = new Set(effectiveScopes(m.scopes));
  const ids = new Set<string>();
  const claim = (id: string, path: string) => {
    if (ids.has(id)) add("ui.duplicate-id", F, path, `id "${id}" is used twice`);
    ids.add(id);
  };
  const ref = (name: unknown, kind: "query" | "command", path: string) => {
    if (typeof name !== "string") return undefined;
    const a = actions.get(name);
    if (!a) add("ui.action-unknown", F, path, `no action named "${name}" in manifest.json`);
    else if (a.kind !== kind) add("ui.action-kind", F, path, `"${name}" is a ${a.kind}; this needs a ${kind} action`);
    return a;
  };

  // A page in the menu: a usable area, not also a settings page, and an id no
  // page experience of the plugin has, as both open at #/page/<plugin>/<id>.
  ui.pages.forEach((p, i) => {
    if (!p.menu) return;
    const problem = menuLabelProblem(p.menu.section);
    if (problem) add("ui.page-menu", F, `/pages/${i}/menu/section`, problem);
    const entry = menuEntryProblem(p.menu.section, p.title);
    if (entry) add("ui.page-menu", F, `/pages/${i}/title`, entry);
    if (p.settings) add("ui.page-menu", F, `/pages/${i}/settings`, "a page is in the menu or in Settings, not both");
    if (m.experiences?.some((e) => e.mount === "page" && e.id === p.id)) add("ui.duplicate-id", F, `/pages/${i}/id`, `id "${p.id}" is also a page experience of this plugin`);
  });

  // Home cards.
  let homeCards = 0;
  const check = ({ c, at }: { c: Record<string, unknown>; at: string }) => {
    claim(c.id as string, `${at}/id`);
    if (c.type === "StatCard" && c.home !== undefined) {
      if (c.home === true && ++homeCards > MAX_HOME_CARDS_PER_PLUGIN) add("ui.home-cards", F, `${at}/home`, `at most ${MAX_HOME_CARDS_PER_PLUGIN} cards may be shown on Home`);
    }
    switch (c.type) {
      case "Form": {
        const action = ref(c.action, "command", `${at}/action`);
        checkFormFields(c, action, at, add);
        break;
      }
      case "DataTable":
      case "StatCard":
      case "Summary":
        ref(c.source, "query", `${at}/source`);
        break;
      case "Kanban":
        ref(c.source, "query", `${at}/source`);
        if (c.move !== undefined) ref(c.move, "command", `${at}/move`);
        break;
      case "View":
        ref(c.source, "query", `${at}/source`);
        break;
      case "ApprovalCard":
        if (!APPROVAL_SOURCES().some((s) => scopes.has(s))) {
          add("ui.approval-scope", F, at, `ApprovalCard lists approvals this plugin creates; it needs one of ${APPROVAL_SOURCES().join(", ")}`);
        }
        break;
    }
  };
  ui.pages.forEach((page, p) => {
    claim(page.id, `/pages/${p}/id`);
    // A Section's components are checked as the page's own (issue #260).
    page.components
      .flatMap((c, i) => {
        const at = `/pages/${p}/components/${i}`;
        return [{ c, at }, ...(c.type === "Section" ? (c.components as Record<string, unknown>[]).map((x, j) => ({ c: x, at: `${at}/components/${j}` })) : [])];
      })
      .forEach(check);
  });
  // Issue #467: the components list is checked as a page's components are,
  // and each must be named where it is shown: by a kind or an approval.
  const named = namedComponents(m.store?.kinds);
  (ui.components ?? []).forEach((c, i) => {
    const at = `/components/${i}`;
    check({ c, at });
    const id = c.id as string;
    if (c.type === "View" ? !named.views.has(id) : !named.statCards.has(id)) {
      add("ui.component-unnamed", F, `${at}/id`, `the ${String(c.type)} "${id}" is in the components list, shown only where a kind or an approval names it, and nothing names it: name it in a kind's ${c.type === "View" ? "detail.view or list.empty, or an approval's card.samples" : "stats"}, or put it on a page`);
    }
  });
  // A kind's detail.view and list.empty name this plugin's Views (docs/store.md).
  const all = uiComponents(ui);
  const views = new Set(all.filter((c) => c.type === "View").map((c) => c.id as string));
  const statCards = new Set(all.filter((c) => c.type === "StatCard").map((c) => c.id as string));
  (m.store?.kinds ?? []).forEach((k, i) => {
    // Issue #301: a kind's main view and its list's empty state are Views
    // of this plugin's ui.json.
    if (k.detail?.view !== undefined && !views.has(k.detail.view)) add("manifest.store", "manifest.json", `/store/kinds/${i}/detail/view`, `no View with id "${k.detail.view}" in ui.json`);
    if (k.list?.empty !== undefined && !views.has(k.list.empty)) add("manifest.store", "manifest.json", `/store/kinds/${i}/list/empty`, `no View with id "${k.list.empty}" in ui.json`);
    // Issue #289: a kind's stats are StatCards of this plugin's ui.json.
    (k.stats ?? []).forEach((id, j) => {
      if (!statCards.has(id)) add("manifest.store", "manifest.json", `/store/kinds/${i}/stats/${j}`, `no StatCard with id "${id}" in ui.json`);
    });
    const samples = k.approval?.card.samples;
    if (samples !== undefined && !views.has(samples)) add("manifest.store", "manifest.json", `/store/kinds/${i}/approval/card/samples`, `no View with id "${samples}" in ui.json`);
  });
}

function checkFormFields(form: Record<string, unknown>, action: Action | undefined, at: string, add: Add): void {
  const F = "ui.json";
  const fields = form.fields as { name: string; input: string; options?: unknown[] }[];
  fields.forEach((f, i) => {
    if (f.input === "select" && !f.options) add("ui.form-options", F, `${at}/fields/${i}`, "a select field needs options");
    if (f.input !== "select" && f.options) add("ui.form-options", F, `${at}/fields/${i}/options`, "options are only for select fields");
  });
  // Groups (issue #260) name the form's own fields, each at most once.
  const fieldNames = new Set(fields.map((f) => f.name));
  const grouped = new Set<string>();
  ((form.groups ?? []) as { fields: string[] }[]).forEach((g, j) =>
    g.fields.forEach((name, n) => {
      const path = `${at}/groups/${j}/fields/${n}`;
      if (!fieldNames.has(name)) add("ui.form-group", F, path, `the form has no field "${name}"`);
      else if (grouped.has(name)) add("ui.form-group", F, path, `field "${name}" is in two groups`);
      grouped.add(name);
    }),
  );
  if (!action || action.kind !== "command") return;
  // A field the action requires is marked required, or a closed group could
  // hide it; the app shows a group holding a required field open.
  const needed = new Set((action.inputSchema.required ?? []) as string[]);
  ((form.groups ?? []) as { fields: string[] }[]).forEach((g, j) =>
    g.fields.forEach((name, n) => {
      const f = fields.find((x) => x.name === name) as { required?: boolean } | undefined;
      if (f && needed.has(name) && f.required !== true) add("ui.form-group", F, `${at}/groups/${j}/fields/${n}`, `${action.name} requires "${name}": mark the field required: true, so its group is shown open`);
    }),
  );
  const props = (action.inputSchema.properties ?? {}) as Record<string, unknown>;
  const required = (action.inputSchema.required ?? []) as string[];
  const names = new Set(fields.map((f) => f.name));
  fields.forEach((f, i) => {
    if (!Object.hasOwn(props, f.name)) add("ui.form-field-unknown", F, `${at}/fields/${i}/name`, `"${f.name}" is not a property of ${action.name}'s inputSchema`);
  });
  for (const r of required) {
    if (!names.has(r)) add("ui.form-field-missing", F, `${at}/fields`, `${action.name} requires "${r}" but the form has no field for it`);
  }
}

// ---------------------------------------------------------------------------
// Migrations
// ---------------------------------------------------------------------------

// Names the platform owns (_cf_, sqlite_) or keeps for the kernel (_os_).
const RESERVED_SQL_NAME = /\b(_os_[a-z0-9_]*|_cf_[a-z0-9_]*|sqlite_[a-z0-9_]*)\b/i;
// The loader runs each migration in its own transaction and records it in
// the supervisor's database (out of the plugin's reach); these statements
// would break that transaction or reach outside the facet's own database.
const FORBIDDEN_SQL = /^\s*(ATTACH|DETACH|PRAGMA|VACUUM|BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i;

export function migrationFiles(files: Bundle): string[] {
  return Object.keys(files)
    .filter((f) => MIGRATION_FILE.test(f))
    .sort();
}

function checkMigrations(files: Bundle, add: Add): void {
  const list = migrationFiles(files);
  list.forEach((file, i) => {
    const n = Number(MIGRATION_FILE.exec(file)![1]);
    if (n !== i + 1) add("migrations.sequence", file, "", `expected migration number ${String(i + 1).padStart(4, "0")}; numbers start at 0001 with no gaps or repeats`);
    const sql = stripSql(files[file]);
    const statements = sql.split(";").filter((s) => s.trim() !== "");
    if (statements.length === 0) add("migrations.empty", file, "", "migration has no SQL statements");
    const reserved = RESERVED_SQL_NAME.exec(sql);
    if (reserved) add("migrations.reserved", file, "", `"${reserved[1]}" uses a reserved prefix (_os_, _cf_, sqlite_)`);
    for (const s of statements) {
      const bad = FORBIDDEN_SQL.exec(s);
      if (bad) add("migrations.statement", file, "", `${bad[1].toUpperCase()} is not allowed in a migration`);
    }
  });
}

// Removes SQL comments, blanks string literals, and unquotes identifiers
// ("x", [x], `x`) so rules only see SQL. Quoted identifiers keep their
// letters (so "_os_x" is still caught) but lose quotes, semicolons and other
// punctuation (so "a'b" cannot shift where a string starts). One left-to-right
// pass, so whichever quote opens first wins, as in SQLite.
function stripSql(sql: string): string {
  return sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]/g, (m) => {
    if (m.startsWith("'")) return "''";
    if (m.startsWith("--") || m.startsWith("/*")) return " ";
    return ` ${m.slice(1, -1).replace(/[^A-Za-z0-9_]/g, "_")} `;
  });
}

// ---------------------------------------------------------------------------
// worker.ts import rules
//
// A lint on the source text, not a parser: it catches what a well-meaning
// author or AI writes. The enforcement is the loader (globalOutbound null,
// only granted stubs in env) and the build, which gets no package.json.
// ---------------------------------------------------------------------------

function checkWorker(source: string, add: Add): void {
  const F = "worker.ts";
  const { code } = workerText(source);
  const lineOf = (index: number) => `line ${code.slice(0, index).split("\n").length}`;

  // Whitespace after the keyword is optional: import{x}from"y" and
  // export*from"y" are valid JavaScript.
  const staticImport = /(?:^|[^\w$.])(import|export)\b\s*(type\b\s*)?([\w*{}\s,$]*?)\s*from\s*(["'])([^"'\n]*)\4/g;
  for (const m of code.matchAll(staticImport)) {
    const [, keyword, typeKeyword, clause, , specifier] = m;
    const at = lineOf(m.index! + m[0].indexOf(keyword));
    if (specifier !== CONTRACT_TYPES_MODULE) {
      add("worker.import", F, at, importMessage(specifier));
    } else if (!typeKeyword && !allInlineTypes(clause)) {
      add("worker.value-import", F, at, `${keyword} from "${CONTRACT_TYPES_MODULE}" must be type-only: write "${keyword} type { ... }"`);
    }
  }
  for (const m of code.matchAll(/(?:^|[^\w$.])import\s*(["'])([^"'\n]*)\1/g)) {
    add("worker.import", F, lineOf(m.index!), importMessage(m[2]));
  }
  // A bare import( only (issue #279): MEDIA.import( is a method call. A
  // spread (...import(x)) is still a dynamic import.
  for (const m of code.matchAll(/(?<![\w$])(?<!(?<!\.\.)\.)import\s*\(/g)) add("worker.dynamic-import", F, lineOf(m.index!), "dynamic import() is not allowed");
  for (const m of code.matchAll(/\brequire\s*\(/g)) add("worker.require", F, lineOf(m.index!), "require() is not allowed");
  if (!/(?:^|[\s;{}])export\s+default\b/.test(code)) add("worker.default-export", F, "", "worker.ts must `export default { actions: { ... } } satisfies Plugin<Scopes>`");
}

function allInlineTypes(clause: string): boolean {
  const inner = /^\{([\s\S]*)\}$/.exec(clause.trim());
  if (!inner) return false;
  const names = inner[1].split(",").map((s) => s.trim()).filter(Boolean);
  return names.length > 0 && names.every((n) => n.startsWith("type "));
}

function importMessage(specifier: string): string {
  const why = specifier.startsWith("node:")
    ? "Node built-ins do not exist in the sandbox"
    : specifier.startsWith("cloudflare:")
      ? "the kernel wraps the plugin in its own Worker classes, so plugins do not import Workers runtime modules"
      : /^(\.|\/)/.test(specifier)
        ? "a v0 bundle has a single worker.ts"
        : /^[a-z]+:/i.test(specifier)
          ? "URL imports are not allowed"
          : "npm packages are not allowed in contract v0 (the build would fetch them from the registry); use core stubs";
  return `import of "${specifier}" is not allowed: ${why}. The only allowed import is \`import type { ... } from "${CONTRACT_TYPES_MODULE}"\`.`;
}

// Replaces // and /* */ comments with spaces (newlines kept) while leaving
// strings, template literals and regex literals alone (issue #282). A "/"
// starts a regex when the last significant character is an operator or
// punctuator, a keyword like return, or nothing; after an identifier, number,
// ")", "]" or a string it is division. Linear: a regex scan that finds no end
// on its line is not retried before that line ends.
const REGEX_AFTER_WORD = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await"]);

// worker.ts without comments, and the same with string contents blanked,
// made once for the text the checks of one validation share (the worker
// lint, the uses check, the page check), not once per check.
let lastWorker: { source: string; code: string; plain: string | null } | null = null;
function workerText(source: string): { code: string; plain: string } {
  if (lastWorker?.source !== source) lastWorker = { source, code: stripJsComments(source), plain: null };
  lastWorker.plain ??= blankStrings(lastWorker.code);
  return { code: lastWorker.code, plain: lastWorker.plain };
}

export function stripJsComments(src: string): string {
  const parts: string[] = [];
  let i = 0;
  let last = ""; // last significant character emitted
  let lastWord = ""; // the identifier it ended, if any
  let noRegexBefore = 0;
  const parens: boolean[] = []; // for each open "(": did it follow if/while/for/with
  let afterControlParen = false; // the last significant character is the ")" of one
  const isWordChar = (ch: string) => /[\w$]/.test(ch);
  const regexAllowed = (): boolean => {
    if (last === "") return true;
    if (isWordChar(last)) return REGEX_AFTER_WORD.has(lastWord);
    if (last === ")") return afterControlParen;
    if (last === "]" || last === '"' || last === "'" || last === "`" || last === "/") return false;
    return true;
  };
  while (i < src.length) {
    const c = src[i];
    const next = src[i + 1];
    if (c === "/" && next === "/") {
      let j = i;
      while (j < src.length && src[j] !== "\n") j++;
      parts.push(" ".repeat(j - i));
      i = j;
    } else if (c === "/" && next === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end === -1 ? src.length : end + 2;
      parts.push(src.slice(i, stop).replace(/[^\n]/g, " "));
      i = stop;
    } else if (c === "/" && i >= noRegexBefore && !((last === "+" || last === "-") && src[i - 1] === last && src[i - 2] === last)) {
      // Possible regex literal: find its closing "/" on this line.
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < src.length && src[j] !== "\n") {
        const ch = src[j];
        if (ch === "\\") j++;
        else if (ch === "[") inClass = true;
        else if (ch === "]") inClass = false;
        else if (ch === "/" && !inClass) {
          closed = true;
          break;
        }
        j++;
      }
      // Where the reading is unclear (after ")" or "]" or a word), prefer the one
      // that does not hide code: a regex whose body holds a comment opener.
      const unclear = !regexAllowed();
      const hidesComment = closed && (last === ")" || last === "]") && /\/\*|\/\//.test(src.slice(i + 1, j));
      if (closed && (!unclear || hidesComment)) {
        parts.push(src.slice(i, j + 1));
        i = j + 1;
        last = "/";
        lastWord = "";
      } else {
        if (!closed) noRegexBefore = j;
        parts.push(c);
        last = c;
        lastWord = "";
        i++;
      }
    } else if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < src.length && src[j] !== c) {
        if (src[j] === "\\") j++;
        else if (c !== "`" && src[j] === "\n") break;
        j++;
      }
      parts.push(src.slice(i, j + 1));
      i = j + 1;
      last = c;
      lastWord = "";
    } else {
      parts.push(c);
      i++;
      if (!/\s/.test(c)) {
        if (c === "(") parens.push(isWordChar(last) && /^(if|while|for|with)$/.test(lastWord));
        afterControlParen = c === ")" ? (parens.pop() ?? false) : false;
        if (isWordChar(c)) lastWord = isWordChar(last) ? lastWord + c : c;
        else lastWord = "";
        if (lastWord.length > 16) lastWord = lastWord.slice(0, 16);
        last = c;
      }
    }
  }
  return parts.join("");
}

// ---------------------------------------------------------------------------
// Upgrades: what changed between the installed bundle and a new one
// ---------------------------------------------------------------------------

export type UpgradeReport = BundleReport & {
  // Shown on the update consent screen; empty lists mean no new consent.
  addedScopes: string[];
  removedScopes: string[];
  addedHosts: string[];
  // The update adds http.website: one website an Owner will name.
  addedWebsite: boolean;
  // Credential names the owner has not connected yet.
  addedCredentials: string[];
  // Existing credentials that will now be sent to a host they were not
  // sent to before, or in another header or with another scheme. The
  // owner's stored key goes somewhere new.
  changedCredentials: string[];
  // Event types the plugin newly receives.
  addedSubscriptions: string[];
  addedMigrations: string[];
  // Names of actions that more roles may run than before (a
  // role added, or the roles list removed). A new action is listed only when
  // the update removes an action that had roles and the new one is open to a
  // role the removed one left out (a rename must not drop a limit unseen).
  widenedRoles: string[];
  // Event types this plugin emits whose read
  // scopes the update drops or loosens, so subscribers without them receive
  // the event again. Shown on the update card; the sign-off is the usual one.
  loosenedEvents: string[];
  // Names of contact fields that are new or whose
  // declaration changed in any way (title, description, type, options). Each
  // needs consent again. Stored values that do not fit the new type or
  // options are kept but not read (a rollback brings them back).
  changedFields: string[];
  // Names of installed contact fields the new version no longer declares.
  // Their values are kept but not read; no consent is needed.
  removedFields: string[];
  // Issue #295: the same for file fields (manifest.media.fields).
  changedFileFields: string[];
  removedFileFields: string[];
  // The store declaration (its kinds) is new, changed or removed.
  changedStore: boolean;
  needsConsent: boolean;
};

export function validateUpgrade(installed: Bundle, next: Bundle): UpgradeReport {
  const report = validateBundle(next);
  const errors = [...report.errors];
  const add: Add = (code, file, path, message) => errors.push({ code, file, path, message });
  const before = safeManifest(installed);
  const after = report.manifest;

  const oldMigrations = migrationFiles(installed);
  const newMigrations = migrationFiles(next);
  for (const file of oldMigrations) {
    if (!Object.hasOwn(next, file)) add("upgrade.migration-removed", file, "", "applied migrations cannot be removed; add a new migration that undoes the change");
    else if (normalizeText(installed[file]) !== normalizeText(next[file])) add("upgrade.migration-changed", file, "", "applied migrations cannot be edited; add a new migration instead");
  }

  if (before && after) {
    if (before.name !== after.name) add("upgrade.name-changed", "manifest.json", "/name", `name changed from ${before.name} to ${after.name}`);
    if (compareSemver(after.version, before.version) <= 0) add("upgrade.version-not-greater", "manifest.json", "/version", `version ${after.version} must be greater than the installed ${before.version}`);
  }

  const oldScopes = new Set(effectiveScopes(before?.scopes ?? []));
  const newScopes = effectiveScopes(after?.scopes ?? []);
  const oldHosts = new Set(before?.http?.allowedHosts ?? []);
  // One website an Owner names is reach the update adds.
  const addedWebsite = !!before && !!after?.http?.website && !before.http?.website;
  const addedScopes = newScopes.filter((s) => !oldScopes.has(s));
  const addedHosts = (after?.http?.allowedHosts ?? []).filter((h) => !oldHosts.has(h));
  // Credentials are compared by name, host set and how they are sent: the
  // same name sent to a new host, in another header or with another scheme
  // is a change the owner must see. Writing out the defaults is no change.
  // So is an OAuth 2.0 credential's token URL or client authentication
  // (issue #352): the client secret and refresh token go there; and a
  // credential's kind (issue #353).
  const wire = (c: Credential) => JSON.stringify({ ...credentialWire(c), oauth2: c.oauth2 ? { tokenUrl: c.oauth2.tokenUrl, clientAuth: c.oauth2.clientAuth ?? "body" } : null, kind: c.kind ?? null });
  const oldCredentials = new Map((before?.http?.credentials ?? []).map((c) => [c.name, { hosts: new Set(c.hosts), wire: wire(c) }]));
  const newCredentials = after?.http?.credentials ?? [];
  const addedCredentials = newCredentials.map((c) => c.name).filter((n) => !oldCredentials.has(n));
  const changedCredentials = newCredentials
    .filter((c) => {
      const old = oldCredentials.get(c.name);
      return old !== undefined && (c.hosts.some((h) => !old.hosts.has(h)) || wire(c) !== old.wire);
    })
    .map((c) => c.name);
  const oldSubscriptions = new Set(before?.events?.subscribes ?? []);
  const addedSubscriptions = (after?.events?.subscribes ?? []).filter((t) => !oldSubscriptions.has(t));
  const ALL_ROLES: readonly ActionRole[] = ["owner", "marketer", "staff"];
  const oldRoles = new Map((before?.actions ?? []).map((a) => [a.name, new Set<string>(a.roles ?? ALL_ROLES)]));
  // An action the update removes that was limited to some roles: renaming it
  // must not drop the limit unseen, so every new action open to a role the
  // narrowest removed one left out counts as widened too.
  const newNames = new Set((after?.actions ?? []).map((a) => a.name));
  const removedLimits = (before?.actions ?? []).filter((a) => !newNames.has(a.name) && a.roles !== undefined).map((a) => new Set<string>(a.roles));
  const wider = (roles: readonly string[], than: Set<string>) => roles.some((r) => !than.has(r));
  const widenedRoles = (after?.actions ?? [])
    .filter((a) => {
      const roles = a.roles ?? ALL_ROLES;
      const old = oldRoles.get(a.name);
      return old ? wider(roles, old) : removedLimits.some((limit) => wider(roles, limit));
    })
    .map((a) => a.name);
  const oldFields = new Map((before?.contactFields ?? []).map((f) => [f.name, canonicalJson(f)]));
  const changedFields = (after?.contactFields ?? []).filter((f) => oldFields.get(f.name) !== canonicalJson(f)).map((f) => f.name);
  const removedFields = [...oldFields.keys()].filter((n) => !(after?.contactFields ?? []).some((f) => f.name === n));
  const oldFileFields = new Map((before?.media?.fields ?? []).map((f) => [f.name, canonicalJson(f)]));
  const changedFileFields = (after?.media?.fields ?? []).filter((f) => oldFileFields.get(f.name) !== canonicalJson(f)).map((f) => f.name);
  const removedFileFields = [...oldFileFields.keys()].filter((n) => !(after?.media?.fields ?? []).some((f) => f.name === n));
  // A first install (no `before`) is not an upgrade: the install card shows
  // the whole description.
  // A kind's detail is layout only (issue #260): a change to it alone needs
  // no consent.
  // Nor is a kind's stats (issue #289): cards from queries it already has.
  // Layout only: a kind's stats and detail, except detail.view, which shows
  // the plugin's own View as the thing's main screen (as the kind's preview
  // did) and needs consent again when it is added or changed (issue #301).
  const noLayout = (s: StoreDecl | undefined) => (s ? { ...s, kinds: s.kinds.map(({ detail, stats: _s, ...k }) => ({ ...k, ...(detail?.view !== undefined ? { detailView: detail.view } : {}), ...(detail?.panel !== undefined ? { detailPanel: detail.panel } : {}) })) } : null);
  const changedStore = !!before && canonicalJson(noLayout(before.store)) !== canonicalJson(noLayout(after?.store));
  const loosenedEvents = !before || !after ? [] : (before.events?.emits ?? []).map((e) => e.type).filter((type) => (after.events?.emits ?? []).some((e) => e.type === type) && eventReadScopes(type, [before]).some((sc) => !eventReadScopes(type, [after]).includes(sc)));
  return {
    ok: errors.length === 0,
    errors,
    warnings: report.warnings,
    manifest: after,
    addedScopes,
    removedScopes: [...oldScopes].filter((s) => !newScopes.includes(s)).sort(),
    addedHosts,
    addedWebsite,
    addedCredentials,
    changedCredentials,
    addedSubscriptions,
    addedMigrations: newMigrations.filter((f) => !oldMigrations.includes(f)),
    widenedRoles,
    loosenedEvents,
    changedFields,
    removedFields,
    changedFileFields,
    removedFileFields,
    changedStore,
    needsConsent: changedStore || addedWebsite || addedScopes.length + addedHosts.length + addedCredentials.length + changedCredentials.length + addedSubscriptions.length + widenedRoles.length + changedFields.length + changedFileFields.length > 0,
  };
}

function safeManifest(files: Bundle): Manifest | undefined {
  try {
    return JSON.parse(files["manifest.json"]) as Manifest;
  } catch {
    return undefined;
  }
}

// JSON with object keys sorted, so key order is not a change.
function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v !== null && typeof v === "object") {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

// Line endings differ between checkouts (CRLF on Windows); content does not.
const normalizeText = (s: string) => s.replace(/\r\n/g, "\n");

export function compareSemver(a: string, b: string): number {
  const parse = (v: string) => {
    const [core, pre] = v.split("-", 2);
    return { nums: core.split(".").map(Number), pre };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) if (x.nums[i] !== y.nums[i]) return x.nums[i] - y.nums[i];
  if (x.pre === y.pre) return 0;
  if (x.pre === undefined) return 1;
  if (y.pre === undefined) return -1;
  return x.pre < y.pre ? -1 : 1;
}
