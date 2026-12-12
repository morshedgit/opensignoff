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
//
// Every rule reports a stable `code`; tests assert on codes, and the builder
// can show `message` to the AI so it can fix the bundle.
import manifestSchema from "./manifest.schema.json" with { type: "json" };
import uiSchema from "./ui.schema.json" with { type: "json" };
import scopeList from "./scopes.json" with { type: "json" };
import { unsupportedKeywords, validateSchema, type JsonSchema } from "./jsonschema.ts";

// Contract versions this validator (and the kernel that embeds it) accepts.
// Minor versions within v0 only add things, so 0.N accepts every 0.M, M <= N.
export const CONTRACT_VERSION = "0.5";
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

// Events the kernel emits. Subscribing to one needs the read scope for the
// data it carries, so events are not a way around crm.*.read.
export const CORE_EVENTS: readonly { type: string; requires: string; description: string }[] = scopeList.coreEvents;
// Plugin names that would let a plugin's events look like the kernel's.
export const RESERVED_NAMES: readonly string[] = scopeList.reservedNames;

// Minimal manifest shape for the cross-field rules; the JSON Schema is the
// full definition.
// Contract 0.3: the roles whose people may run an action (issue #22).
export type ActionRole = "owner" | "marketer" | "staff";
type Action = { name: string; kind: "query" | "command"; inputSchema: Record<string, unknown>; roles?: ActionRole[] };
// Contract 0.3: `header` and `scheme` say how the gateway sends the secret
// (issue #14). Both omitted: `Authorization: Bearer <secret>`, as in 0.1 and 0.2.
type Credential = { name: string; description?: string; hosts: string[]; header?: string; scheme?: string };

// How the gateway sends a credential: the header (lower-cased) and the
// scheme before the secret ("" for none). With no `header`, it is
// Authorization; with no `scheme`, it is Bearer for Authorization and none
// for any other header. The validator, the gateway, the consent screens and
// the upgrade diff all use this, so the defaults live in one place.
export function credentialWire(cred: { header?: string; scheme?: string }): { header: string; scheme: string } {
  const header = (cred.header ?? "Authorization").toLowerCase();
  return { header, scheme: cred.scheme ?? (header === "authorization" ? "Bearer" : "") };
}

// How a credential looks wherever it is shown or stored before sending:
// `Bearer <credential NAME>`, or `<credential NAME>` with no scheme. The
// gateway puts the secret in its place only when sending.
export const credentialPlaceholder = (cred: { name: string; header?: string; scheme?: string }): string => {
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
export type Manifest = {
  contractVersion: string;
  name: string;
  version: string;
  scopes: string[];
  http?: { allowedHosts: string[]; credentials?: Credential[] };
  events?: { emits?: { type: string; payloadSchema?: Record<string, unknown>; readScopes?: string[] }[]; subscribes?: string[] };
  crons?: { name: string; schedule: string }[];
  actions: Action[];
  workflows?: { name: string; steps: ({ sleep: string } | { call: string })[] }[];
  public?: { forms: PublicForm[] };
  // Contract 0.3 (issue #161): message classes the Owner approves at install
  // as transactional; any other contact message is marketing.
  transactionalMessages?: MessageClass[];
  // Contract 0.4 (issue #167): automations an Owner or a Marketer approves
  // as a whole (trigger, workflow steps, exact texts).
  automations?: Automation[];
  // Contract 0.4 (issue #168): details the plugin keeps on contacts.
  contactFields?: ContactFieldDecl[];
  // Contract 0.4 (issue #155): a message provider the kernel carries out.
  provider?: ProviderDecl;
  // Contract 0.5: kinds the plugin adds to the store, and fields it adds to
  // built-in kinds (docs/store.md section 5).
  store?: StoreDecl;
};

// Contract 0.5 (docs/store.md section 5).
export type StoreFieldType = "text" | "longtext" | "number" | "boolean" | "choice" | "date" | "link";
export type StoreFieldDecl = { name: string; title: string; type: StoreFieldType; description?: string; required?: boolean; max?: number; min?: number; options?: string[]; to?: string };
export type StoreKindDecl = { name: string; title: string; plural: string; description?: string; fields: StoreFieldDecl[] };
export type StoreDecl = { kinds?: StoreKindDecl[]; fields?: (StoreFieldDecl & { kind: string })[] };
export const STORE_BUILT_IN_KINDS: readonly string[] = ["template", "segment", "campaign", "form", "page", "automation"];

// Contract 0.4 (issue #155): a provider plugin is a description, never code
// (owner 2026-12-11, design review Q2). The kernel builds one HTTPS request
// per message from it (worker/kernel/providers.ts), through the gateway.
export type ProviderSource = "to" | "text" | "subject" | "from" | "fromName" | "replyTo" | "unsubscribeUrl";
export type ProviderField = { name: string; from?: ProviderSource; value?: string };
export type ProviderReason = "invalid_recipient" | "rejected" | "auth" | "rate_limited" | "account" | "unavailable";
export type ProviderEventKind = "hard_bounce" | "complaint" | "stop";
// Contract 0.4 (issue #200): where an email provider takes the one-click
// unsubscribe pair. The plugin names the two targets (HTTP request headers or
// body fields, as the provider documents them); the kernel fills the values
// (List-Unsubscribe: <https link>, List-Unsubscribe-Post: List-Unsubscribe=One-Click),
// for marketing email with an https link only.
export type ProviderUnsubscribe = { in: "headers" | "fields"; listUnsubscribe: string; listUnsubscribePost: string };
export type ProviderDecl = {
  channel: "email" | "sms";
  request: { url: string; method: "POST" | "PUT"; credential?: string; format: "json" | "form"; fields: ProviderField[]; unsubscribe?: ProviderUnsubscribe };
  response: { messageId: string };
  errors?: { status: number; reason: ProviderReason }[];
  dailyLimit?: number;
  events?: {
    signature: { header: string; prefix?: string; encoding: "hex" | "base64"; timestampHeader?: string };
    list?: string;
    type: string;
    address: string;
    types: { value: string; event: ProviderEventKind }[];
  };
};
// The kernel's own provider events path (issue #162); no provider plugin may
// take it.
export const KERNEL_PROVIDER_NAMES: readonly string[] = ["generic"];
// Field name parts a body may not use: in a JSON object they would reach the
// object's prototype (PR #198 review).
export const PROVIDER_FORBIDDEN_SEGMENTS: readonly string[] = ["constructor", "prototype", "__proto__"];
// Which kernel fields a channel has: an SMS has no subject, sender name,
// reply-to or unsubscribe link field.
export const PROVIDER_SOURCES: Record<"email" | "sms", readonly ProviderSource[]> = {
  email: ["to", "text", "subject", "from", "fromName", "replyTo", "unsubscribeUrl"],
  sms: ["to", "text", "from"],
};
// complaint is an email spam report, stop an SMS STOP reply (issue #162).
export const PROVIDER_EVENT_CHANNELS: Record<ProviderEventKind, readonly ("email" | "sms")[]> = { hard_bounce: ["email", "sms"], complaint: ["email"], stop: ["sms"] };

// Request headers a provider description never names: the refused-header list
// of credentials (#14/#174) plus the ones the gateway drops from a plugin's
// request anyway.
const PROVIDER_HEADERS_DROPPED: readonly string[] = ["authorization", "proxy-authorization", "cookie", "host"];
export const providerHeaderRefused = (name: string): boolean => PROVIDER_HEADERS_DROPPED.includes(name.toLowerCase()) || credentialHeaderForbidden(name);

// The endpoint's problem, or null. The gateway checks it again when sending.
export function providerEndpointProblem(m: Pick<Manifest, "http" | "provider">): string | null {
  const p = m.provider;
  if (!p) return null;
  let url: URL;
  try {
    url = new URL(p.request.url);
  } catch {
    return "request.url is not a URL";
  }
  if (url.protocol !== "https:" || url.port !== "" || url.username !== "" || url.password !== "" || url.hash !== "") return "request.url must be https on the default port, with no user info and no #fragment";
  const host = url.hostname.toLowerCase();
  if (!m.http || !m.http.allowedHosts.some((a) => hostCovers(a, host))) return `the endpoint host ${host} is not in http.allowedHosts`;
  if (p.request.credential !== undefined) {
    const cred = (m.http.credentials ?? []).find((c) => c.name === p.request.credential);
    if (!cred) return `credential ${p.request.credential} is not declared in http.credentials`;
    if (!cred.hosts.some((a) => hostCovers(a, host))) return `credential ${p.request.credential} may not be sent to ${host}`;
  }
  return null;
}

// Contract 0.4 (issue #168): a contact field a plugin declares. The kernel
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

export type MessageClass = { name: string; title: string; description: string };

// Contract 0.4 (issue #167). `trigger` names what starts the workflow's run;
// `messages` are the exact texts its call steps send.
export type AutomationTrigger = { action: string } | { event: string } | { cron: string };
export type AutomationMessage = { action: string; channel: "email" | "sms"; subject?: string; body?: string; template?: { subject?: string; body: string }; messageClass?: string };
export type Automation = { name: string; title: string; description: string; workflow: string; trigger: AutomationTrigger; messages: AutomationMessage[] };

// What an approval of an automation covers, built from a manifest: the
// declaration itself, the steps of its workflow (with their timing) and the
// transactional classes its messages name (title and description as
// installed). Two manifests give the same definition exactly when an
// approval of one covers the other: the kernel compares the canonical JSON
// of this with the one stored at approval (worker/kernel/automations.ts), and
// validateUpgrade lists the automations whose definition changes. Null when
// the manifest does not declare it.
export type AutomationDefinition = {
  automation: Automation;
  steps: ({ sleep: string } | { call: string })[];
  messageClasses: MessageClass[];
};
export function automationDefinition(m: Pick<Manifest, "automations" | "workflows" | "transactionalMessages">, name: string): AutomationDefinition | null {
  const a = (m.automations ?? []).find((x) => x.name === name);
  if (!a) return null;
  const steps = (m.workflows ?? []).find((w) => w.name === a.workflow)?.steps ?? [];
  const classes = new Set(a.messages.map((x) => x.messageClass).filter((x): x is string => typeof x === "string"));
  return { automation: a, steps, messageClasses: (m.transactionalMessages ?? []).filter((c) => classes.has(c.name)) };
}
export const automationDefinitionJson = (d: AutomationDefinition): string => canonicalJson(d);

// Contract 0.2: a form the kernel renders on published pages (docs/public.md
// sections 7 and 9).
export type PublicFormField = {
  name: string;
  type: "text" | "email" | "tel" | "textarea" | "select" | "checkbox";
  label: string;
  required?: boolean;
  maxLength?: number;
  contactField?: "name" | "email" | "phone";
  options?: string[];
};
export type PublicForm = {
  id: string;
  title: string;
  submitLabel: string;
  fields: PublicFormField[];
  tags?: string[];
  // doubleOptIn and confirmText: contract 0.3 (issue #157).
  consent?: { purpose: "marketing"; text: string; doubleOptIn?: boolean; confirmText?: string };
  event?: string;
  thanksPath?: string;
};

// Contract 0.3: the opening line of the double opt-in confirmation email
// when a form declares no consent.confirmText (issue #157). Shown on the
// install consent screen with the form.
export const DEFAULT_CONFIRM_TEXT = "Please confirm that you want to get marketing email from us.";

// A field without maxLength accepts this many characters.
export const FORM_FIELD_DEFAULT_MAX_LENGTH = 200;
// The sum of a form's maxLength values, so the timeline entry of one
// submission fits in its 16 KiB data limit (docs/public.md section 7).
export const FORM_MAX_TOTAL_LENGTH = 6000;
// Field names the kernel uses in its own form markup.
const RESERVED_FIELD_PREFIXES = ["_os_", "utm_"];

type Ui = {
  contractVersion: string;
  pages: { id: string; group?: string; components: Record<string, unknown>[] }[];
};

// Contract 0.4 (issue #154): the most Home cards one plugin may declare.
export const MAX_HOME_CARDS_PER_PLUGIN = 4;

export type BundleReport = { ok: boolean; errors: BundleError[]; manifest?: Manifest };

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
    } else if (!["manifest.json", "ui.json", "worker.ts"].includes(file)) {
      add("bundle.unknown-file", file, "", "a v0 bundle holds only manifest.json, ui.json, worker.ts and migrations/NNNN_name.sql");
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
    if (manifestOk) checkManifest(manifest as Manifest, add);
  }

  // ui.json
  const ui = parseJson(files["ui.json"], "ui.json", errors);
  if (ui !== undefined) {
    const schemaErrors = validateSchema(uiSchema as JsonSchema, ui);
    for (const e of schemaErrors) add(`schema.${e.keyword}`, "ui.json", e.path, e.message);
    if (schemaErrors.length === 0 && manifestOk) checkUi(ui as Ui, manifest as Manifest, add);
  }

  checkMigrations(files, add);
  if (typeof files["worker.ts"] === "string") checkWorker(files["worker.ts"], add);

  return { ok: errors.length === 0, errors, manifest: manifestOk ? (manifest as Manifest) : undefined };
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
  const holdsHttp = scopes.has("http.read") || scopes.has("http.write");
  if (holdsHttp && !m.http) add("manifest.http-hosts-required", F, "/http", "http.read and http.write need http.allowedHosts");
  // Contract 0.4 (issue #155): a provider declares its endpoint's host
  // without an http scope; the kernel, not the plugin, sends to it.
  if (!holdsHttp && m.http && !m.provider) add("manifest.http-without-scope", F, "/http", "http is declared but the plugin holds neither http.read nor http.write");
  for (const [i, cred] of (m.http?.credentials ?? []).entries()) {
    for (const [j, host] of cred.hosts.entries()) {
      if (!m.http!.allowedHosts.some((allowed) => hostCovers(allowed, host))) {
        add("manifest.credential-host", F, `/http/credentials/${i}/hosts/${j}`, `credential host ${host} is not in http.allowedHosts`);
      }
    }
    // Contract 0.3 (issue #14): the schema checks that `header` is an HTTP
    // token; headers that frame, route or log the request are refused here.
    if (cred.header !== undefined && credentialHeaderForbidden(cred.header)) {
      add("manifest.credential-header", F, `/http/credentials/${i}/header`, `a credential cannot be sent in the ${cred.header} header`);
    }
  }

  // Events.
  for (const [i, e] of (m.events?.emits ?? []).entries()) {
    if (!e.type.startsWith(`${m.name}.`)) add("manifest.event-prefix", F, `/events/emits/${i}/type`, `emitted event types start with "${m.name}."`);
    if (e.payloadSchema) checkPluginSchema(e.payloadSchema, `/events/emits/${i}/payloadSchema`, add);
  }
  if ((m.events?.emits ?? []).length > 0) needScope("events.emit", "/events/emits", "events.emits");
  if ((m.events?.subscribes ?? []).length > 0) needScope("events.subscribe", "/events/subscribes", "events.subscribes");
  (m.events?.subscribes ?? []).forEach((type, i) => {
    const area = type.split(".")[0];
    if (!RESERVED_NAMES.includes(area)) return; // another plugin's event
    const core = CORE_EVENTS.find((e) => e.type === type);
    if (!core) add("manifest.event-unknown", F, `/events/subscribes/${i}`, `"${type}" is not a core event; core events are ${CORE_EVENTS.map((e) => e.type).join(", ")}`);
    else needScope(core.requires, `/events/subscribes/${i}`, `subscribing to ${type}`);
  });
  if (RESERVED_NAMES.includes(m.name)) add("manifest.name-reserved", F, "/name", `"${m.name}" is reserved for the kernel`);
  if ((m.workflows ?? []).length > 0) needScope("workflows.run", "/workflows", "workflows");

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
      if (!("call" in step)) return;
      const target = actions.get(step.call);
      if (!target) add("manifest.workflow-call", F, `/workflows/${i}/steps/${j}/call`, `no action named "${step.call}"`);
      else if (target.kind !== "command") add("manifest.workflow-call", F, `/workflows/${i}/steps/${j}/call`, `"${step.call}" is a query; workflow steps call command actions`);
    }),
  );

  if (m.public) checkForms(m, scopes, add);

  // Contract 0.3: transactional message classes go with notify.contact.
  if (m.transactionalMessages) {
    needScope("notify.contact", "/transactionalMessages", "transactionalMessages");
    unique(m.transactionalMessages, "/transactionalMessages", "name");
  }

  // Contract 0.4 (issue #168): contact fields and their scope come together.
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

  // A bundle that uses a 0.2 feature says 0.2, so a 0.1 kernel refuses it by
  // version rather than with a schema error.
  if (minorOf(m.contractVersion) < 2) {
    const why = (what: string) => `${what} is new in contract 0.2; set "contractVersion": "0.2" in manifest.json and ui.json`;
    if (m.public) add("manifest.contract-feature", F, "/public", why("public"));
    m.scopes.forEach((s, i) => {
      if (SCOPES_SINCE_0_2.includes(s)) add("manifest.contract-feature", F, `/scopes/${i}`, why(`the scope ${s}`));
    });
  }
  if (minorOf(m.contractVersion) < 3) {
    (m.http?.credentials ?? []).forEach((cred, i) => {
      for (const field of ["header", "scheme"] as const) {
        if (cred[field] !== undefined) add("manifest.contract-feature", F, `/http/credentials/${i}/${field}`, `${field} is new in contract 0.3; set "contractVersion": "0.3" in manifest.json and ui.json`);
      }
    });
  }

  // Contract 0.3: per-action roles (issue #22). An Owner can always run every
  // action, so a list that leaves the Owner out is refused rather than
  // silently widened.
  m.actions.forEach((a, i) => {
    if (a.roles === undefined) return;
    if (minorOf(m.contractVersion) < 3) add("manifest.contract-feature", F, `/actions/${i}/roles`, 'roles is new in contract 0.3; set "contractVersion": "0.3" in manifest.json and ui.json');
    if (!a.roles.includes("owner")) add("manifest.action-roles", F, `/actions/${i}/roles`, 'roles must include "owner": an Owner may run every action');
  });

  // The same for 0.3 (issues #157, #161).
  if (minorOf(m.contractVersion) < 3) {
    const why = (what: string) => `${what} is new in contract 0.3; set "contractVersion": "0.3" in manifest.json and ui.json`;
    if (m.transactionalMessages) add("manifest.contract-feature", F, "/transactionalMessages", why("transactionalMessages"));
    m.scopes.forEach((s, i) => {
      if (SCOPES_SINCE_0_3.includes(s)) add("manifest.contract-feature", F, `/scopes/${i}`, why(`the scope ${s}`));
    });
    (m.public?.forms ?? []).forEach((f, i) => {
      for (const k of ["doubleOptIn", "confirmText"] as const) {
        if (f.consent && f.consent[k] !== undefined) add("manifest.contract-feature", F, `/public/forms/${i}/consent/${k}`, why(`consent.${k}`));
      }
    });
    // Issue #163: the core event of a contact deleted on request.
    (m.events?.subscribes ?? []).forEach((t, i) => {
      if (EVENTS_SINCE_0_3.includes(t)) add("manifest.contract-feature", F, `/events/subscribes/${i}`, why(`the core event ${t}`));
    });
  }
  // Contract 0.3: the read scopes an emitted event's payload needs (issue #12).
  (m.events?.emits ?? []).forEach((e, i) => {
    if (e.readScopes !== undefined && minorOf(m.contractVersion) < 3)
      add("manifest.contract-feature", F, `/events/emits/${i}/readScopes`, 'readScopes is new in contract 0.3; set "contractVersion": "0.3" in manifest.json and ui.json');
  });

  // The same for 0.4 (the marketing suite).
  if (minorOf(m.contractVersion) < 4) {
    const why = (what: string) => `${what} is new in contract 0.4; set "contractVersion": "0.4" in manifest.json and ui.json`;
    if (m.contactFields) add("manifest.contract-feature", F, "/contactFields", why("contactFields"));
    m.scopes.forEach((s, i) => {
      if (SCOPES_SINCE_0_4.includes(s)) add("manifest.contract-feature", F, `/scopes/${i}`, why(`the scope ${s}`));
    });
  }
  // Contract 0.4: automations (issue #167).
  if (m.automations) {
    if (minorOf(m.contractVersion) < 4) add("manifest.contract-feature", F, "/automations", 'automations is new in contract 0.4; set "contractVersion": "0.4" in manifest.json and ui.json');
    needScope("notify.contact", "/automations", "automations");
    needScope("workflows.run", "/automations", "automations");
    unique(m.automations, "/automations", "name");
    checkAutomations(m, add);
  }
  // Contract 0.5: the store (docs/store.md section 5).
  if (minorOf(m.contractVersion) < 5) {
    const why = (what: string) => `${what} is new in contract 0.5; set "contractVersion": "0.5" in manifest.json and ui.json`;
    if (m.store) add("manifest.contract-feature", F, "/store", why("store"));
    m.scopes.forEach((s, i) => {
      if (SCOPES_SINCE_0_5.includes(s)) add("manifest.contract-feature", F, `/scopes/${i}`, why(`the scope ${s}`));
    });
  }
  if (m.store) {
    needScope("store.write", "/store", "store");
    checkStore(m, add);
  }
  // Contract 0.4: a provider description (issue #155).
  if (m.provider) {
    if (minorOf(m.contractVersion) < 4) add("manifest.contract-feature", F, "/provider", 'provider is new in contract 0.4; set "contractVersion": "0.4" in manifest.json and ui.json');
    checkProvider(m, add);
  }
}

// A plugin's kinds are "<plugin>.<name>" in the store; a field it adds to a
// built-in kind is "<plugin>.<name>" on that thing. A link field points at a
// built-in kind or one of the plugin's own.
function checkStore(m: Manifest, add: Add): void {
  const s = m.store!;
  const bad = (path: string, message: string) => add("manifest.store", "manifest.json", `/store${path}`, message);
  const own = new Set((s.kinds ?? []).map((k) => k.name));
  const fieldChecks = (fields: StoreFieldDecl[], at: string) => {
    const names = new Set<string>();
    fields.forEach((f, i) => {
      if (names.has(f.name)) bad(`${at}/${i}/name`, `field ${f.name} is declared twice`);
      names.add(f.name);
      if ((f.type === "choice") !== (f.options !== undefined)) bad(`${at}/${i}`, "options belong to a choice field, and a choice field needs them");
      if ((f.type === "link") !== (f.to !== undefined)) bad(`${at}/${i}`, "to belongs to a link field, and a link field needs it");
      if (f.to !== undefined && !STORE_BUILT_IN_KINDS.includes(f.to) && !own.has(f.to)) bad(`${at}/${i}/to`, `${f.to} is not a built-in kind or one of this plugin's kinds`);
    });
  };
  const kindNames = new Set<string>();
  (s.kinds ?? []).forEach((k, i) => {
    if (kindNames.has(k.name)) bad(`/kinds/${i}/name`, `kind ${k.name} is declared twice`);
    kindNames.add(k.name);
    fieldChecks(k.fields, `/kinds/${i}/fields`);
  });
  const added = new Set<string>();
  (s.fields ?? []).forEach((f, i) => {
    if (!STORE_BUILT_IN_KINDS.includes(f.kind)) bad(`/fields/${i}/kind`, `${f.kind} is not a built-in kind; a plugin adds fields to ${STORE_BUILT_IN_KINDS.join(", ")}`);
    if (f.required) bad(`/fields/${i}/required`, "a field a plugin adds to a built-in kind cannot be required");
    if (added.has(`${f.kind}.${f.name}`)) bad(`/fields/${i}/name`, `field ${f.name} is added to ${f.kind} twice`);
    added.add(`${f.kind}.${f.name}`);
  });
  fieldChecks(s.fields ?? [], "/fields");
}

function checkProvider(m: Manifest, add: Add): void {
  const p = m.provider!;
  const bad = (path: string, message: string) => add("manifest.provider", "manifest.json", `/provider${path}`, message);
  if (KERNEL_PROVIDER_NAMES.includes(m.name)) bad("", `"${m.name}" is the kernel's own provider events path; a provider plugin needs another name`);
  const problem = providerEndpointProblem(m);
  if (problem) bad(problem.startsWith("credential") ? "/request/credential" : "/request/url", problem);
  const allowed = PROVIDER_SOURCES[p.channel];
  const names = new Set<string>();
  const sources = new Set<string>();
  p.request.fields.forEach((f, i) => {
    if ((f.from === undefined) === (f.value === undefined)) bad(`/request/fields/${i}`, `field ${f.name} needs exactly one of from (a kernel field) or value (a fixed text)`);
    if (f.from !== undefined && !allowed.includes(f.from)) bad(`/request/fields/${i}/from`, `${f.from} is not a field of the ${p.channel} channel; it has ${allowed.join(", ")}`);
    if (f.value !== undefined && /[\u0000-\u001f\u007f]/.test(f.value)) bad(`/request/fields/${i}/value`, "a fixed value has no control characters");
    if (f.name.split(".").some((part) => PROVIDER_FORBIDDEN_SEGMENTS.includes(part))) bad(`/request/fields/${i}/name`, `field ${f.name} uses a name part (${PROVIDER_FORBIDDEN_SEGMENTS.join(", ")}) that a JSON body cannot hold safely`);
    if (names.has(f.name)) bad(`/request/fields/${i}/name`, `field ${f.name} is declared twice`);
    names.add(f.name);
    if (f.from !== undefined) {
      if (sources.has(f.from)) bad(`/request/fields/${i}/from`, `the kernel field ${f.from} is sent twice`);
      sources.add(f.from);
    }
  });
  // A JSON body nests on dots, so "a" and "a.b" cannot both be set.
  if (p.request.format === "json") {
    p.request.fields.forEach((f, i) => {
      for (const other of names) if (other.startsWith(`${f.name}.`)) bad(`/request/fields/${i}/name`, `field ${f.name} is also the parent of ${other}`);
    });
  }
  const u = p.request.unsubscribe;
  if (u) {
    const ub = (path: string, message: string) => bad(`/request/unsubscribe${path}`, message);
    if (p.channel !== "email") ub("", "the one-click unsubscribe pair is for email providers only");
    if (u.listUnsubscribe.toLowerCase() === u.listUnsubscribePost.toLowerCase()) ub("/listUnsubscribePost", "the two unsubscribe targets need different names");
    const cred = p.request.credential !== undefined ? (m.http?.credentials ?? []).find((c) => c.name === p.request.credential) : undefined;
    const credHeader = cred ? credentialWire(cred).header : null;
    const targets: [string, string][] = [["/listUnsubscribe", u.listUnsubscribe], ["/listUnsubscribePost", u.listUnsubscribePost]];
    for (const [at, name] of targets) {
      if (u.in === "headers") {
        if (providerHeaderRefused(name)) ub(at, `${name} is a header a provider description may not set (it could carry a key or change how the request is sent)`);
        else if (credHeader !== null && name.toLowerCase() === credHeader) ub(at, `${name} is the header that carries the key; the unsubscribe pair may not use it`);
      } else {
        if (name.split(".").some((part) => PROVIDER_FORBIDDEN_SEGMENTS.includes(part))) ub(at, `${name} uses a name part (${PROVIDER_FORBIDDEN_SEGMENTS.join(", ")}) that a JSON body cannot hold safely`);
        if (names.has(name)) ub(at, `${name} is already a body field`);
        else if (p.request.format === "json") {
          for (const other of names) if (other.startsWith(`${name}.`) || name.startsWith(`${other}.`)) ub(at, `${name} and the body field ${other} would nest in each other`);
        }
        names.add(name);
      }
    }
  }
  for (const need of p.channel === "email" ? ["to", "text", "subject", "from"] : ["to", "text"]) {
    if (!sources.has(need)) bad("/request/fields", `a ${p.channel} provider must send the kernel field ${need}`);
  }
  const statuses = new Set<number>();
  (p.errors ?? []).forEach((e, i) => {
    if (statuses.has(e.status)) bad(`/errors/${i}/status`, `status ${e.status} is listed twice`);
    statuses.add(e.status);
  });
  const values = new Set<string>();
  (p.events?.types ?? []).forEach((t, i) => {
    if (!PROVIDER_EVENT_CHANNELS[t.event].includes(p.channel)) bad(`/events/types/${i}/event`, `${t.event} is not an event of the ${p.channel} channel`);
    if (values.has(t.value)) bad(`/events/types/${i}/value`, `type ${t.value} is listed twice`);
    values.add(t.value);
  });
}

// Contract 0.4 (issue #167): the only template blanks an automation sends
// without a ticket each. The kernel fills them from its own records; the
// plugin writes none of them (values and contact.fields are the plugin's
// text per person, so they always get their own ticket).
export const AUTOMATION_BLANKS = ["contact.name", "contact.firstName", "business.name", "business.address"];

// The placeholder names in a template's text ("{{ name | default }}"), as
// written; anything that is not a plain name comes back as written, so it
// is refused too. The renderer (src/shell/template.ts) is the full check.
export function templatePlaceholders(text: string): string[] {
  const out: string[] = [];
  let i = 0;
  for (;;) {
    const open = text.indexOf("{{", i);
    if (open < 0) return out;
    const close = text.indexOf("}}", open + 2);
    if (close < 0) return [...out, text.slice(open, open + 60)];
    const inner = text.slice(open + 2, close);
    const bar = inner.indexOf("|");
    out.push((bar < 0 ? inner : inner.slice(0, bar)).trim());
    i = close + 2;
  }
}

// Contract 0.4 (issue #167): an automation names a declared workflow, a
// trigger that can start it, and texts its own call steps send.
function checkAutomations(m: Manifest, add: Add): void {
  const F = "manifest.json";
  const actions = new Map(m.actions.map((a) => [a.name, a]));
  const classes = new Set((m.transactionalMessages ?? []).map((c) => c.name));
  (m.automations ?? []).forEach((a, i) => {
    const at = `/automations/${i}`;
    const wf = (m.workflows ?? []).find((w) => w.name === a.workflow);
    if (!wf) add("manifest.automation-workflow", F, `${at}/workflow`, `no workflow named "${a.workflow}"`);
    const t = a.trigger as Record<string, string>;
    if (typeof t.action === "string") {
      const target = actions.get(t.action);
      if (!target || target.kind !== "command") add("manifest.automation-trigger", F, `${at}/trigger/action`, `"${t.action}" is not one of this plugin's command actions`);
    } else if (typeof t.event === "string") {
      if (!(m.events?.subscribes ?? []).includes(t.event)) add("manifest.automation-trigger", F, `${at}/trigger/event`, `"${t.event}" is not in events.subscribes`);
    } else if (typeof t.cron === "string") {
      if (!(m.crons ?? []).some((c) => c.name === t.cron)) add("manifest.automation-trigger", F, `${at}/trigger/cron`, `no cron named "${t.cron}"`);
    }
    const calls = new Set((wf?.steps ?? []).flatMap((s) => ("call" in s ? [s.call] : [])));
    const seen = new Set<string>();
    a.messages.forEach((msg, j) => {
      const mat = `${at}/messages/${j}`;
      if (wf && !calls.has(msg.action)) add("manifest.automation-message", F, `${mat}/action`, `"${msg.action}" is not a call step of workflow ${a.workflow}`);
      if (msg.channel === "sms" && msg.subject !== undefined) add("manifest.automation-message", F, `${mat}/subject`, "a text message (sms) has no subject");
      // A template (issue #159) carries its own subject, and may use only the
      // blanks the kernel fills: a value the plugin writes per person is not
      // a fixed text, so it always gets its own ticket.
      if (msg.template !== undefined) {
        if (msg.subject !== undefined) add("manifest.automation-message", F, `${mat}/subject`, "a message with a template puts its subject in template.subject");
        if (msg.channel === "sms" && msg.template.subject !== undefined) add("manifest.automation-message", F, `${mat}/template/subject`, "a text message (sms) has no subject");
        for (const k of ["subject", "body"] as const) {
          const bad = templatePlaceholders(msg.template[k] ?? "").find((n) => !AUTOMATION_BLANKS.includes(n));
          if (bad !== undefined)
            add("manifest.automation-message", F, `${mat}/template/${k}`, `"${bad.slice(0, 60)}": an automation's template may use only ${AUTOMATION_BLANKS.join(", ")}, never values or contact.fields: text the plugin writes per person needs its own sign-off`);
        }
      }
      if (msg.messageClass !== undefined && !classes.has(msg.messageClass)) add("manifest.automation-message", F, `${mat}/messageClass`, `"${msg.messageClass}" is not one of transactionalMessages`);
      const key = canonicalJson(msg);
      if (seen.has(key)) add("manifest.duplicate-name", F, mat, "this message is declared twice");
      seen.add(key);
    });
  });
}

// The read scopes a subscriber needs to receive `type` (issue #12): a core
// event's read scope, or what the emitting plugin declares in readScopes. An
// event whose emitter declares nothing needs none; that is every event of a
// 0.1 or 0.2 emitter. `emitters` are the installed manifests, plus the one
// being installed when it subscribes to its own events.
export function eventReadScopes(type: string, emitters: readonly Manifest[]): string[] {
  const core = CORE_EVENTS.find((e) => e.type === type);
  if (core) return [core.requires];
  const emitter = emitters.find((m) => type.startsWith(`${m.name}.`));
  if (!emitter) return [];
  const declared = emitter.events?.emits?.find((e) => e.type === type)?.readScopes ?? [];
  // The event of a public form (issue #177) carries what the visitor typed,
  // contact details included, whatever the emitter declares.
  const formEvent = (emitter.public?.forms ?? []).some((f) => f.event === type);
  return formEvent && !declared.includes(FORM_EVENT_SCOPE) ? [...declared, FORM_EVENT_SCOPE] : declared;
}
const FORM_EVENT_SCOPE = "crm.contacts.read";

// The subscribed events whose read scopes `subscriber` does not hold, with
// the scopes it lacks.
export function missingEventScopes(subscriber: Manifest, emitters: readonly Manifest[]): { type: string; missing: string[] }[] {
  const held = effectiveScopes(subscriber.scopes);
  return (subscriber.events?.subscribes ?? [])
    .map((type) => ({ type, missing: eventReadScopes(type, emitters).filter((s) => !held.includes(s)) }))
    .filter((x) => x.missing.length > 0);
}

// Whether a person with this role may run this action (issue #22). Absent
// roles: everyone, as in contract 0.1 and 0.2.
export const roleMayRun = (action: { roles?: readonly string[] }, role: string): boolean => action.roles === undefined || action.roles.includes(role);

const SCOPES_SINCE_0_2 = ["pages.manage", "pages.publish", "forms.collect"];
const SCOPES_SINCE_0_3 = ["crm.consent.write"];
const EVENTS_SINCE_0_3 = ["crm.contact.deleted"];
const SCOPES_SINCE_0_4: string[] = ["crm.fields.write", "crm.segments.read", "crm.segments.write"];
const SCOPES_SINCE_0_5: string[] = ["store.read", "store.write"];
const minorOf = (v: string) => Number(v.split(".")[1]);
// The field type each contact field must use (manager decision on PR #88).
const CONTACT_FIELD_TYPE: Record<string, string> = { name: "text", email: "email", phone: "tel" };
// The longest value a field that fills a contact field may accept, from the
// CRM's own limits (worker/kernel/crm.ts LIMITS.name, identity.ts
// normalizeEmail). A phone is stored as at most 15 digits; 40 leaves room for
// spaces, brackets and dashes as people type them. Such a field without
// maxLength gets the smaller of this and the general default.
export const CONTACT_FIELD_MAX_LENGTH: Record<string, number> = { name: 200, email: 254, phone: 40 };
export function formFieldMaxLength(field: { maxLength?: number; contactField?: string }): number {
  if (field.maxLength !== undefined) return field.maxLength;
  const cap = field.contactField ? CONTACT_FIELD_MAX_LENGTH[field.contactField] : undefined;
  return cap === undefined ? FORM_FIELD_DEFAULT_MAX_LENGTH : Math.min(cap, FORM_FIELD_DEFAULT_MAX_LENGTH);
}

// Contract 0.2: public.forms (docs/public.md section 9).
function checkForms(m: Manifest, scopes: Set<string>, add: Add): void {
  const F = "manifest.json";
  const forms = m.public?.forms ?? [];
  if (!scopes.has("forms.collect")) add("manifest.scope-missing", F, "/public/forms", 'public.forms requires the scope "forms.collect"');
  const emits = new Set((m.events?.emits ?? []).map((e) => e.type));
  const ids = new Set<string>();
  forms.forEach((form, i) => {
    const at = `/public/forms/${i}`;
    if (ids.has(form.id)) add("manifest.duplicate-name", F, `${at}/id`, `form "${form.id}" is declared twice`);
    ids.add(form.id);

    const names = new Set<string>();
    const mapped = new Set<string>();
    let total = 0;
    form.fields.forEach((field, j) => {
      const fat = `${at}/fields/${j}`;
      if (names.has(field.name)) add("manifest.duplicate-name", F, `${fat}/name`, `field "${field.name}" is declared twice in form ${form.id}`);
      names.add(field.name);
      const prefix = RESERVED_FIELD_PREFIXES.find((p) => field.name.startsWith(p));
      if (prefix) add("manifest.form-field-name", F, `${fat}/name`, `field names starting with ${prefix} are the kernel's own form fields`);
      if (field.type === "select" && !field.options) add("manifest.form-options", F, fat, "a select field needs options");
      if (field.type !== "select" && field.options) add("manifest.form-options", F, `${fat}/options`, "options are only for select fields");
      if (field.contactField) {
        if (field.type !== CONTACT_FIELD_TYPE[field.contactField]) {
          add("manifest.form-contact-field", F, `${fat}/contactField`, `contactField "${field.contactField}" goes on a field of type "${CONTACT_FIELD_TYPE[field.contactField]}", not "${field.type}"`);
        }
        const cap = CONTACT_FIELD_MAX_LENGTH[field.contactField];
        if (field.maxLength !== undefined && field.maxLength > cap) {
          add("manifest.form-length", F, `${fat}/maxLength`, `a field that fills the contact's ${field.contactField} accepts at most ${cap} characters, the contact list's own limit`);
        }
        if (mapped.has(field.contactField)) add("manifest.form-contact-field", F, `${fat}/contactField`, `contactField "${field.contactField}" is used twice in form ${form.id}`);
        mapped.add(field.contactField);
      }
      total += formFieldMaxLength(field);
    });
    if (!mapped.has("email") && !mapped.has("phone")) {
      add("manifest.form-contact-field", F, `${at}/fields`, `form ${form.id} needs a field with contactField "email" or "phone", so every submission reaches one contact`);
    }
    if (total > FORM_MAX_TOTAL_LENGTH) {
      add("manifest.form-length", F, `${at}/fields`, `the fields of form ${form.id} accept ${total} characters in all (maxLength, default ${FORM_FIELD_DEFAULT_MAX_LENGTH} each); the limit is ${FORM_MAX_TOTAL_LENGTH}`);
    }
    if (form.event !== undefined) {
      if (!form.event.startsWith(`${m.name}.`)) add("manifest.event-prefix", F, `${at}/event`, `a form's event starts with "${m.name}."`);
      else if (!emits.has(form.event)) add("manifest.form-event", F, `${at}/event`, `"${form.event}" is not listed in events.emits; list it there so subscribers see it at install`);
    }
    if (form.thanksPath !== undefined) {
      const problem = pagePathProblem(form.thanksPath);
      if (problem) add("manifest.form-path", F, `${at}/thanksPath`, problem);
    }
  });
}

// One form, checked as a public.forms entry is (the schema and checkForms),
// for a form kept in the store (docs/store.md section 1). The form has no
// event: a store form belongs to no plugin.
export function publicFormProblems(form: unknown): string[] {
  const schema = { ...(manifestSchema as Record<string, unknown>), ...((manifestSchema as { $defs: Record<string, object> }).$defs.publicForm as object) } as JsonSchema;
  const errors = validateSchema(schema, form).map((e) => `${e.path || "form"}: ${e.message}`);
  if (errors.length) return errors;
  if ((form as PublicForm).event !== undefined) return ["a form in the store has no event"];
  const out: string[] = [];
  checkForms({ name: "core", public: { forms: [form as PublicForm] } } as Manifest, new Set(["forms.collect"]), (_code, _file, _path, message) => out.push(message));
  return out;
}

// The rules for a public page path (docs/public.md section 6). Shared with the
// kernel's publish check, so a thanksPath is always a path a page can have.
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
  const [major, minor] = v.split(".").map(Number);
  const [kMajor, kMinor] = CONTRACT_VERSION.split(".").map(Number);
  return major === kMajor && minor <= kMinor;
}

function hostCovers(allowed: string, host: string): boolean {
  if (allowed === host) return true;
  if (!allowed.startsWith("*.")) return false;
  const base = allowed.slice(2);
  return host === base || host.endsWith(`.${base}`);
}

// Five numeric cron fields: minute, hour, day of month, month, day of week.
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

  // Contract 0.4 (issue #154): sidebar groups and Home cards.
  const since04 = minorOf(m.contractVersion) >= 4;
  const why04 = (what: string) => `${what} is new in contract 0.4; set "contractVersion": "0.4" in manifest.json and ui.json`;
  let homeCards = 0;
  ui.pages.forEach((page, p) => {
    claim(page.id, `/pages/${p}/id`);
    if (page.group !== undefined && !since04) add("manifest.contract-feature", F, `/pages/${p}/group`, why04("group"));
    page.components.forEach((c, i) => {
      const at = `/pages/${p}/components/${i}`;
      claim(c.id as string, `${at}/id`);
      if (c.type === "StatCard" && c.home !== undefined) {
        if (!since04) add("manifest.contract-feature", F, `${at}/home`, why04("home"));
        else if (c.home === true && ++homeCards > MAX_HOME_CARDS_PER_PLUGIN) add("ui.home-cards", F, `${at}/home`, `at most ${MAX_HOME_CARDS_PER_PLUGIN} cards may be shown on Home`);
      }
      switch (c.type) {
        case "Form": {
          const action = ref(c.action, "command", `${at}/action`);
          checkFormFields(c, action, at, add);
          break;
        }
        case "DataTable":
        case "StatCard":
          ref(c.source, "query", `${at}/source`);
          break;
        case "Kanban":
          ref(c.source, "query", `${at}/source`);
          if (c.move !== undefined) ref(c.move, "command", `${at}/move`);
          break;
        case "View":
          if (minorOf(m.contractVersion) < 5) add("manifest.contract-feature", F, at, 'View is new in contract 0.5; set "contractVersion": "0.5" in manifest.json and ui.json');
          ref(c.source, "query", `${at}/source`);
          if (c.save !== undefined) ref(c.save, "command", `${at}/save`);
          break;
        case "ApprovalCard":
          if (!APPROVAL_SOURCES().some((s) => scopes.has(s))) {
            add("ui.approval-scope", F, at, `ApprovalCard lists approvals this plugin creates; it needs one of ${APPROVAL_SOURCES().join(", ")}`);
          }
          break;
      }
    });
  });
}

function checkFormFields(form: Record<string, unknown>, action: Action | undefined, at: string, add: Add): void {
  const F = "ui.json";
  const fields = form.fields as { name: string; input: string; options?: unknown[] }[];
  fields.forEach((f, i) => {
    if (f.input === "select" && !f.options) add("ui.form-options", F, `${at}/fields/${i}`, "a select field needs options");
    if (f.input !== "select" && f.options) add("ui.form-options", F, `${at}/fields/${i}/options`, "options are only for select fields");
  });
  if (!action || action.kind !== "command") return;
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
  const code = stripJsComments(source);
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
  for (const m of code.matchAll(/\bimport\s*\(/g)) add("worker.dynamic-import", F, lineOf(m.index!), "dynamic import() is not allowed");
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
// strings and template literals alone.
export function stripJsComments(src: string): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const next = src[i + 1];
    if (c === "/" && next === "/") {
      while (i < src.length && src[i] !== "\n") (out += " "), i++;
    } else if (c === "/" && next === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end === -1 ? src.length : end + 2;
      out += src.slice(i, stop).replace(/[^\n]/g, " ");
      i = stop;
    } else if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < src.length && src[j] !== c) {
        if (src[j] === "\\") j++;
        else if (c !== "`" && src[j] === "\n") break;
        j++;
      }
      out += src.slice(i, j + 1);
      i = j + 1;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Upgrades: what changed between the installed bundle and a new one
// ---------------------------------------------------------------------------

export type UpgradeReport = BundleReport & {
  // Shown on the update consent screen; empty lists mean no new consent.
  addedScopes: string[];
  removedScopes: string[];
  addedHosts: string[];
  // Credential names the owner has not connected yet.
  addedCredentials: string[];
  // Existing credentials that will now be sent to a host they were not
  // sent to before, or in another header or with another scheme (0.3). The
  // owner's stored key goes somewhere new.
  changedCredentials: string[];
  // Event types the plugin newly receives.
  addedSubscriptions: string[];
  addedMigrations: string[];
  // Contract 0.2: ids of public forms that are new or whose declaration
  // changed in any way (fields, contact mapping, consent text, event, ...).
  changedForms: string[];
  // Ids of installed public forms the new version no longer declares. Pages
  // that place them stop showing a working form; no consent is needed.
  removedForms: string[];
  // Contract 0.3: names of transactional message classes that are new or
  // whose title or description changed. Each needs consent again.
  changedMessageClasses: string[];
  // Contract 0.3: names of actions that more roles may run than before (a
  // role added, or the roles list removed). A new action is listed only when
  // the update removes an action that had roles and the new one is open to a
  // role the removed one left out (a rename must not drop a limit unseen).
  widenedRoles: string[];
  // Contract 0.3 (issue #177): event types this plugin emits whose read
  // scopes the update drops or loosens, so subscribers without them receive
  // the event again. Shown on the update card; the sign-off is the usual one.
  loosenedEvents: string[];
  // Contract 0.4 (issue #167): automations of the installed version whose
  // definition (declaration, workflow steps, message classes) the update
  // changes or that it removes. An approval of any of them stops covering
  // its sends once the update is installed; it needs a new approval. Shown
  // on the update card; no consent of its own (an automation is approved
  // when it is turned on, not at install).
  changedAutomations: string[];
  // Contract 0.4 (issue #168): names of contact fields that are new or whose
  // declaration changed in any way (title, description, type, options). Each
  // needs consent again. Stored values that do not fit the new type or
  // options are kept but not read (a rollback brings them back).
  changedFields: string[];
  // Names of installed contact fields the new version no longer declares.
  // Their values are kept but not read; no consent is needed.
  removedFields: string[];
  // Contract 0.4 (issue #155): the provider description is new, changed in
  // any way (endpoint, fields, errors, limit, callbacks) or removed. What
  // leaves for the provider changes, so it needs consent again.
  changedProvider: boolean;
  // Contract 0.5: the store declaration (kinds, fields) is new, changed or
  // removed.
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
  const addedScopes = newScopes.filter((s) => !oldScopes.has(s));
  const addedHosts = (after?.http?.allowedHosts ?? []).filter((h) => !oldHosts.has(h));
  // Credentials are compared by name, host set and how they are sent: the
  // same name sent to a new host, in another header or with another scheme
  // is a change the owner must see. Writing out the defaults is no change.
  const wire = (c: Credential) => JSON.stringify(credentialWire(c));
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
  const oldForms = new Map((before?.public?.forms ?? []).map((f) => [f.id, canonicalJson(f)]));
  const changedForms = (after?.public?.forms ?? []).filter((f) => oldForms.get(f.id) !== canonicalJson(f)).map((f) => f.id);
  const oldClasses = new Map((before?.transactionalMessages ?? []).map((c) => [c.name, canonicalJson(c)]));
  const changedMessageClasses = (after?.transactionalMessages ?? []).filter((c) => oldClasses.get(c.name) !== canonicalJson(c)).map((c) => c.name);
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
  // A first install (no `before`) is not an upgrade: the install card shows
  // the whole description.
  const changedProvider = !!before && canonicalJson(before.provider ?? null) !== canonicalJson(after?.provider ?? null);
  const changedStore = !!before && canonicalJson(before.store ?? null) !== canonicalJson(after?.store ?? null);
  const loosenedEvents = !before || !after ? [] : (before.events?.emits ?? []).map((e) => e.type).filter((type) => (after.events?.emits ?? []).some((e) => e.type === type) && eventReadScopes(type, [before]).some((sc) => !eventReadScopes(type, [after]).includes(sc)));
  return {
    ok: errors.length === 0,
    errors,
    manifest: after,
    addedScopes,
    removedScopes: [...oldScopes].filter((s) => !newScopes.includes(s)).sort(),
    addedHosts,
    addedCredentials,
    changedCredentials,
    addedSubscriptions,
    addedMigrations: newMigrations.filter((f) => !oldMigrations.includes(f)),
    changedForms,
    removedForms: [...oldForms.keys()].filter((id) => !(after?.public?.forms ?? []).some((f) => f.id === id)),
    changedMessageClasses,
    widenedRoles,
    loosenedEvents,
    changedAutomations: !before
      ? []
      : (before.automations ?? []).map((a) => a.name).filter((n) => {
          const old = automationDefinition(before, n);
          const now = after ? automationDefinition(after, n) : null;
          return !now || canonicalJson(old) !== canonicalJson(now);
        }),
    changedFields,
    removedFields,
    changedProvider,
    changedStore,
    needsConsent: changedProvider || changedStore || addedScopes.length + addedHosts.length + addedCredentials.length + changedCredentials.length + addedSubscriptions.length + changedForms.length + changedMessageClasses.length + widenedRoles.length + changedFields.length > 0,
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
