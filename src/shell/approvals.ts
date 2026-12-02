// The approval inbox. Each item shows what will actually happen if it is
// approved (CLAUDE.md risk 3, approval fatigue): the exact message and its
// recipient, the exact HTTP request, the plugin's own items, or for an
// install or update the full file diff and the permission changes. There is
// no AI-written summary anywhere in this view.
//
// For installs and updates the shell computes the diff and the permission
// changes itself from the two bundles, with the contract's own validator, and
// takes every consent text from its own copy of contract/v0/scopes.json.
// Nothing about permissions is taken from the approval payload's wording.
import { CORE_EVENTS, SCOPES, effectiveScopes, validateBundle, validateUpgrade, type Manifest, type UpgradeReport } from "../../contract/v0/validate.ts";
import type { ApprovalPayload, BundleFiles, Decision, KernelClient, ShellApproval, ShellApprovalItem } from "./client.ts";
import { diffLines, hunks } from "./diff.ts";
import { formatValue } from "./format.ts";
import { errorBox, errorMessage, stateLabel } from "./common.ts";
import { h, hOn, type FormValues, type VNode } from "./vdom.ts";
import type { FormatOptions } from "./format.ts";

export type InboxFilter = "pending" | "all";

export type InboxOptions = {
  client: KernelClient;
  onChange: () => void;
  format?: FormatOptions;
};

const SCOPE_BY_NAME = new Map(SCOPES.map((s) => [s.name, s]));
const DECISIONS = new Set<string>(["approve", "reject", "request_changes"]);

export class ApprovalInbox {
  readonly #opts: InboxOptions;
  readonly #errors = new Map<string, { message: string; comment: string }>();
  // Items the shell could not show in full. They can be rejected, never
  // approved from here.
  readonly #noApprove = new Set<string>();

  constructor(opts: InboxOptions) {
    this.#opts = opts;
  }

  async render(filter: InboxFilter = "pending"): Promise<VNode> {
    let approvals: ShellApproval[];
    try {
      approvals = await this.#opts.client.listApprovals({ state: filter === "pending" ? "pending" : "all" });
    } catch (err) {
      return h("section", { class: "inbox" }, h("h1", {}, "Approvals"), errorBox("Could not load the approval queue.", [errorMessage(err)]));
    }
    const switcher = h(
      "nav",
      { class: "tabs", "aria-label": "Filter" },
      h("a", { href: "#/approvals", class: filter === "pending" ? "tab active" : "tab", "aria-current": filter === "pending" ? "page" : null }, "Waiting"),
      h("a", { href: "#/approvals/all", class: filter === "all" ? "tab active" : "tab", "aria-current": filter === "all" ? "page" : null }, "All"),
    );
    return h(
      "section",
      { class: "inbox" },
      h("h1", {}, "Approvals"),
      h("p", { class: "muted" }, "Each item shows exactly what will happen if you approve it."),
      switcher,
      approvals.length ? approvals.map((a) => this.#safeCard(a)) : h("p", { class: "muted" }, filter === "pending" ? "Nothing is waiting for you." : "No approvals yet."),
    );
  }

  // One malformed approval must not take down the inbox. It is shown as an
  // error with Reject only.
  #safeCard(a: ShellApproval): VNode {
    try {
      return this.#card(a);
    } catch (err) {
      const id = typeof a?.approvalId === "string" ? a.approvalId : null;
      if (id) this.#noApprove.add(id);
      return h(
        "article",
        { class: "card approval", id: id ? `approval-${id}` : null },
        errorBox("This approval cannot be shown, so it cannot be approved here.", [errorMessage(err)]),
        id && a.state === "pending" ? this.#decisionForm(a, false) : null,
      );
    }
  }

  #card(a: ShellApproval): VNode {
    const fmt = (s: string) => formatValue(s, "datetime", this.#opts.format);
    const meta = h(
      "dl",
      { class: "meta" },
      h("dt", {}, "Requested by"),
      h("dd", {}, `${a.plugin.displayName} (${a.plugin.name} ${a.plugin.version})`),
      h("dt", {}, "Permission used"),
      h("dd", {}, a.scope ? `${a.scope}: ${SCOPE_BY_NAME.get(a.scope)?.title ?? "unknown scope"}` : "Kernel action (installing or updating a plugin)"),
      h("dt", {}, "Requested"),
      h("dd", {}, h("time", { datetime: a.createdAt }, fmt(a.createdAt))),
      a.decidedAt ? [h("dt", {}, "Decided"), h("dd", {}, h("time", { datetime: a.decidedAt }, fmt(a.decidedAt)), a.decidedBy ? ` by ${a.decidedBy.userId}` : "")] : null,
      a.comment ? [h("dt", {}, "Comment"), h("dd", {}, h("pre", { class: "quote" }, a.comment))] : null,
    );
    return h(
      "article",
      { class: "card approval", id: `approval-${a.approvalId}` },
      h("header", {}, h("span", { class: `badge state-${a.state}` }, stateLabel(a.state)), " ", h("h2", {}, headline(a))),
      meta,
      payloadView(a.payload),
      a.state === "pending" ? this.#decisionForm(a, canApprove(a.payload)) : null,
    );
  }

  #decisionForm(a: ShellApproval, approvable: boolean): VNode {
    if (approvable) this.#noApprove.delete(a.approvalId);
    else this.#noApprove.add(a.approvalId);
    const err = this.#errors.get(a.approvalId);
    const consent = approvable && (a.payload.kind === "plugin_install" || a.payload.kind === "plugin_upgrade") ? bundleConsentCount(a.payload) : 0;
    const approveLabel = consent > 0 ? `Approve and grant ${consent} new permission${consent === 1 ? "" : "s"}` : "Approve";
    return hOn(
      "form",
      { class: "decision", id: `decide-${a.approvalId}` },
      { submit: (v) => this.decide(a.approvalId, v) },
      h("label", { for: `comment-${a.approvalId}` }, "Comment (required for Request changes)"),
      h("textarea", { id: `comment-${a.approvalId}`, name: "comment", rows: 2 }, err?.comment ?? ""),
      err ? h("div", { class: "notice error", role: "alert" }, err.message) : null,
      h(
        "div",
        { class: "buttons" },
        approvable ? h("button", { type: "submit", name: "decision", value: "approve", class: "primary" }, approveLabel) : null,
        h("button", { type: "submit", name: "decision", value: "request_changes" }, "Request changes"),
        h("button", { type: "submit", name: "decision", value: "reject", class: "danger" }, "Reject"),
      ),
    );
  }

  // Public so tests can drive it the same way the DOM applier does.
  async decide(approvalId: string, values: FormValues): Promise<void> {
    const decision = String(values.decision ?? "");
    const comment = typeof values.comment === "string" ? values.comment : "";
    if (!DECISIONS.has(decision)) {
      this.#errors.set(approvalId, { message: "Choose Approve, Request changes or Reject.", comment });
    } else if (decision === "approve" && this.#noApprove.has(approvalId)) {
      this.#errors.set(approvalId, { message: "This item cannot be shown in full, so it cannot be approved here.", comment });
    } else if (decision === "request_changes" && comment.trim() === "") {
      this.#errors.set(approvalId, { message: "Say what should change before requesting changes.", comment });
    } else {
      try {
        await this.#opts.client.decide(approvalId, decision as Decision, comment.trim() === "" ? undefined : comment);
        this.#errors.delete(approvalId);
      } catch (err) {
        this.#errors.set(approvalId, { message: errorMessage(err), comment });
      }
    }
    this.#opts.onChange();
  }
}

// ------------------------------------------------------------------ payloads

export function headline(a: ShellApproval): string {
  const p = a.payload;
  switch (p.kind) {
    case "contact_message":
      return `${p.message.channel === "sms" ? "Text message" : "Email"} to ${p.recipient.name ?? p.recipient.phone ?? p.recipient.email ?? p.recipient.contactId}`;
    case "http_send":
      return `${p.request.method} request to ${hostOf(p.request.url)}`;
    case "request":
      return p.title;
    case "plugin_install":
      return `Install ${a.plugin.displayName} ${manifestOf(p.next)?.version ?? ""}`.trim();
    case "plugin_upgrade":
      return `Update ${a.plugin.displayName} from ${manifestOf(p.installed)?.version ?? "?"} to ${manifestOf(p.next)?.version ?? "?"}`;
  }
}

export function payloadView(p: ApprovalPayload): VNode {
  switch (p.kind) {
    case "contact_message":
      return contactMessageView(p);
    case "http_send":
      return httpSendView(p.request);
    case "request":
      return h("div", { class: "payload" }, p.items.map(itemView));
    case "plugin_install":
      return bundleView(null, p.next);
    case "plugin_upgrade":
      return bundleView(p.installed, p.next);
    default:
      return errorBox("Unknown approval type. It cannot be shown, so do not approve it here.", [String((p as { kind?: unknown }).kind)]);
  }
}

function contactMessageView(p: Extract<ApprovalPayload, { kind: "contact_message" }>): VNode {
  const r = p.recipient;
  const to = p.message.channel === "sms" ? r.phone : r.email;
  return h(
    "div",
    { class: "payload" },
    h("p", {}, "If you approve, this exact message is sent:"),
    h(
      "dl",
      { class: "meta" },
      h("dt", {}, "Channel"),
      h("dd", {}, p.message.channel === "sms" ? "Text message (SMS)" : "Email"),
      h("dt", {}, "To"),
      h("dd", {}, `${r.name ?? "(no name)"}, ${to ?? "(no " + (p.message.channel === "sms" ? "phone number" : "email address") + " on file)"}`),
      p.message.subject !== undefined ? [h("dt", {}, "Subject"), h("dd", {}, p.message.subject)] : null,
    ),
    h("pre", { class: "message" }, p.message.body),
  );
}

function httpSendView(req: Extract<ApprovalPayload, { kind: "http_send" }>["request"]): VNode {
  const headers = Object.entries(req.headers ?? {});
  return h(
    "div",
    { class: "payload" },
    h("p", {}, "If you approve, the kernel sends this exact request:"),
    h("pre", { class: "message" }, `${req.method} ${req.url}`, headers.map(([k, v]) => `\n${k}: ${v}`), req.body !== undefined ? `\n\n${req.body}` : ""),
    req.credential ? h("p", {}, `The kernel adds your connected key "${req.credential}" to this request. The plugin never sees it.`) : null,
    h("p", {}, h("strong", {}, "The plugin's stated reason (written by the plugin): "), req.purpose),
  );
}

function itemView(item: ShellApprovalItem): VNode {
  switch (item.kind) {
    case "text":
      return h("figure", { class: "item" }, h("figcaption", {}, item.label), h("pre", { class: "message" }, item.text));
    case "link":
      return h("figure", { class: "item" }, h("figcaption", {}, item.label), linkOrText(item.url));
    case "diff":
      return h("figure", { class: "item" }, h("figcaption", {}, item.label), diffView(item.before, item.after));
    case "asset": {
      const isImage = /^image\/(png|jpeg|gif|webp|avif|svg\+xml)$/.test(item.contentType);
      return h(
        "figure",
        { class: "item" },
        h("figcaption", {}, item.label),
        isImage ? h("img", { src: item.url, alt: item.label, class: "asset", referrerpolicy: "no-referrer" }) : null,
        h("p", {}, h("a", { href: item.url, target: "_blank", rel: "noopener noreferrer" }, `Open the full file (${item.contentType})`)),
      );
    }
    default:
      return errorBox("Unknown item type.", [String((item as { kind?: unknown }).kind)]);
  }
}

// http(s) links are links; anything else is shown as text only.
function linkOrText(url: string): VNode {
  let ok = false;
  try {
    const u = new URL(url);
    ok = u.protocol === "https:" || u.protocol === "http:";
  } catch {}
  return ok ? h("a", { href: url, target: "_blank", rel: "noopener noreferrer" }, url) : h("code", {}, url);
}

export function diffView(before: string, after: string): VNode {
  const lines = diffLines(before, after);
  if (!lines.some((l) => l.op !== "same")) return h("p", { class: "muted" }, "No change.");
  return h(
    "pre",
    { class: "diff" },
    hunks(lines).map((hunk) =>
      hunk.kind === "skip"
        ? h("span", { class: "skip" }, `... ${hunk.count} unchanged line${hunk.count === 1 ? "" : "s"} ...\n`)
        : hunk.lines.map((l) => (l.op === "add" ? h("ins", {}, `+ ${l.text}\n`) : l.op === "del" ? h("del", {}, `- ${l.text}\n`) : h("span", {}, `  ${l.text}\n`))),
    ),
  );
}

// ------------------------------------------------------------------ install and update

export type BundleChanges = {
  report: UpgradeReport | ReturnType<typeof validateBundle>;
  manifest: Manifest | undefined;
  before: Manifest | undefined;
  addedScopes: string[];
  removedScopes: string[];
  addedHosts: string[];
  addedCredentials: string[];
  changedCredentials: string[];
  addedSubscriptions: string[];
  needsConsent: boolean;
};

// Everything the consent part of the view shows, computed from the bundles.
export function bundleChanges(installed: BundleFiles | null, next: BundleFiles): BundleChanges {
  const manifest = manifestOf(next);
  const before = installed ? manifestOf(installed) : undefined;
  if (installed) {
    const report = validateUpgrade(installed, next);
    return { report, manifest, before, ...pick(report) };
  }
  const report = validateBundle(next);
  const addedScopes = effectiveScopes(manifest?.scopes ?? []);
  return {
    report,
    manifest,
    before,
    addedScopes,
    removedScopes: [],
    addedHosts: manifest?.http?.allowedHosts ?? [],
    addedCredentials: (manifest?.http?.credentials ?? []).map((c) => c.name),
    changedCredentials: [],
    addedSubscriptions: manifest?.events?.subscribes ?? [],
    needsConsent: true,
  };
}

function pick(r: UpgradeReport) {
  const { addedScopes, removedScopes, addedHosts, addedCredentials, changedCredentials, addedSubscriptions, needsConsent } = r;
  return { addedScopes, removedScopes, addedHosts, addedCredentials, changedCredentials, addedSubscriptions, needsConsent };
}

// New permissions, websites, keys (new or sent somewhere new) and event
// subscriptions: everything the owner consents to again.
function bundleConsentCount(p: Extract<ApprovalPayload, { kind: "plugin_install" | "plugin_upgrade" }>): number {
  const c = bundleChanges(p.kind === "plugin_upgrade" ? p.installed : null, p.next);
  return consentLines(c.addedScopes).length + c.addedHosts.length + c.addedCredentials.length + c.changedCredentials.length + c.addedSubscriptions.length;
}

// Approve is offered only when the shell showed the item in full: a known
// payload kind, and for installs and updates a bundle that passes the
// contract validator.
export function canApprove(p: ApprovalPayload): boolean {
  switch (p?.kind) {
    case "contact_message":
    case "http_send":
    case "request":
      return true;
    case "plugin_install":
      return bundleChanges(null, p.next).report.ok;
    case "plugin_upgrade":
      return bundleChanges(p.installed, p.next).report.ok;
    default:
      return false;
  }
}

// Write scopes imply their read scope; the consent screen shows one line
// for the pair (docs/contract.md section 4).
export function consentLines(scopes: readonly string[]): string[] {
  const implied = new Set(scopes.flatMap((s) => SCOPE_BY_NAME.get(s)?.implies ?? []));
  return scopes.filter((s) => !implied.has(s));
}

export function bundleView(installed: BundleFiles | null, next: BundleFiles): VNode {
  const c = bundleChanges(installed, next);
  const m = c.manifest;
  const sections: VNode[] = [];

  if (!c.report.ok) {
    sections.push(errorBox("This bundle does not pass the contract validator. Do not approve it.", c.report.errors.map((e) => `${e.code} ${e.file}${e.path ? " " + e.path : ""}: ${e.message}`)));
  }
  if (m) {
    sections.push(
      h(
        "dl",
        { class: "meta" },
        h("dt", {}, "Plugin"),
        h("dd", {}, `${m.name} ${c.before ? `${c.before.version} to ${m.version}` : m.version}`),
        h("dt", {}, "Description (written by the plugin)"),
        h("dd", {}, String((m as { description?: unknown }).description ?? "")),
        h("dt", {}, "Author (written by the plugin)"),
        h("dd", {}, String((m as { author?: { name?: unknown } }).author?.name ?? "")),
      ),
    );
  }

  // Permissions. Consent text comes from contract/v0/scopes.json.
  const newLines = consentLines(c.addedScopes);
  sections.push(
    h(
      "section",
      { class: "consent" },
      h("h3", {}, installed ? "New permissions this update asks for" : "Permissions this plugin asks for"),
      newLines.length ? h("ul", { class: "scopes" }, newLines.map((s) => scopeItem(s, m))) : h("p", { class: "muted" }, "No new permissions."),
      c.removedScopes.length ? [h("h4", {}, "Permissions it gives up"), h("ul", {}, c.removedScopes.map((s) => h("li", {}, h("code", {}, s), " ", SCOPE_BY_NAME.get(s)?.title ?? "")))] : null,
      installed && m
        ? h(
            "details",
            {},
            h("summary", {}, "All permissions after this update"),
            h("ul", { class: "scopes" }, consentLines(effectiveScopes(m.scopes)).map((s) => scopeItem(s, m))),
          )
        : null,
    ),
  );

  // Websites, keys and events.
  if (m?.http || c.addedSubscriptions.length || installed) {
    const hosts = m?.http?.allowedHosts ?? [];
    const creds = (m?.http?.credentials ?? []) as { name: string; description?: string; hosts: string[] }[];
    sections.push(
      h(
        "section",
        { class: "consent" },
        hosts.length ? [h("h3", {}, "Websites it can reach"), h("ul", {}, hosts.map((host) => h("li", {}, h("code", {}, host), c.addedHosts.includes(host) && installed ? h("span", { class: "badge state-pending" }, " new") : null)))] : null,
        creds.length
          ? [
              h("h3", {}, "Keys you connect"),
              h(
                "ul",
                {},
                creds.map((cr) =>
                  h(
                    "li",
                    {},
                    h("code", {}, cr.name),
                    `: ${cr.description ?? ""} Sent to: ${cr.hosts.join(", ")}.`,
                    installed && c.addedCredentials.includes(cr.name) ? h("span", { class: "badge state-pending" }, " new") : null,
                    c.changedCredentials.includes(cr.name) ? h("span", { class: "badge state-rejected" }, " now sent to a new website") : null,
                  ),
                ),
              ),
            ]
          : null,
        c.addedSubscriptions.length
          ? [h("h3", {}, "Events it will newly receive"), h("ul", {}, c.addedSubscriptions.map((t) => h("li", {}, h("code", {}, t), " ", CORE_EVENTS.find((e) => e.type === t)?.description ?? "Event from another plugin; it can carry anything that plugin holds.")))]
          : null,
      ),
    );
  }

  // Workflows: the real steps.
  if (m?.workflows?.length) {
    sections.push(
      h(
        "section",
        {},
        h("h3", {}, "Follow-up workflows"),
        h("ul", {}, m.workflows.map((w) => h("li", {}, h("code", {}, w.name), ": ", w.steps.map((s) => ("sleep" in s ? `wait ${s.sleep}` : `run ${s.call}`)).join(", then ")))),
      ),
    );
  }

  // Files: the full diff.
  const paths = [...new Set([...Object.keys(installed ?? {}), ...Object.keys(next)])].sort();
  sections.push(
    h(
      "section",
      { class: "files" },
      h("h3", {}, "Files"),
      paths.map((path) => {
        const a = installed?.[path];
        const b = next[path];
        const status = a === undefined ? "added" : b === undefined ? "removed" : a.replace(/\r\n/g, "\n") === b.replace(/\r\n/g, "\n") ? "unchanged" : "changed";
        return h("details", { open: status !== "unchanged" }, h("summary", {}, h("code", {}, path), ` (${status})`), status === "unchanged" ? h("p", { class: "muted" }, "No change.") : diffView(a ?? "", b ?? ""));
      }),
    ),
  );

  return h("div", { class: "payload bundle" }, sections);
}

function scopeItem(name: string, m: Manifest | undefined): VNode {
  const scope = SCOPE_BY_NAME.get(name);
  if (!scope) return h("li", {}, h("code", {}, name), " Unknown permission. The validator rejects this bundle.");
  const http = name.startsWith("http.") && m?.http ? ` Websites: ${m.http.allowedHosts.join(", ")}.` : "";
  return h(
    "li",
    { class: "scope" },
    h("strong", {}, scope.title),
    " ",
    h("code", {}, scope.name),
    scope.requiresApproval ? h("span", { class: "badge" }, " each use waits for your approval") : null,
    h("p", { class: "consent-text" }, scope.consent),
    http ? h("p", { class: "muted" }, http) : null,
  );
}

function manifestOf(files: BundleFiles): Manifest | undefined {
  try {
    const m = JSON.parse(files["manifest.json"] ?? "");
    return m && typeof m === "object" ? (m as Manifest) : undefined;
  } catch {
    return undefined;
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}
