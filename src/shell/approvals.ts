// The approval inbox. Each item shows what will actually happen if it is
// approved (CLAUDE.md risk 3, approval fatigue): the exact message and its
// recipient, the exact HTTP request, the plugin's own items, or for an
// install or update the full file diff and the permission changes. There is
// no AI-written summary anywhere in this view.
//
// Kernel text and plugin text are kept apart. The card heading and the
// metadata are written by the shell from facts the kernel holds (plugin id,
// scope, kind, the requester's email, a rollback label). Every string the
// plugin wrote (titles, labels, display name, message text, request, purpose)
// sits inside a region labelled "Written by the plugin", so it cannot pass as
// kernel text. A sign-off a workspace user asked for (issue #27) has no
// plugin: its contents are labelled "Written by the requester" instead.
//
// Hidden characters (lone CR, U+2028, bidi controls, zero-width and other
// control or format characters) are shown as <U+XXXX> markers everywhere.
//
// For installs and updates the shell computes the diff and the permission
// changes itself from the two bundles, with the contract's own validator, and
// takes every consent text from its own copy of contract/v0/scopes.json.
// Nothing about permissions is taken from the approval payload's wording.
//
// Approve is offered only when `approvalProblems` finds nothing: every part
// of the payload has a known shape and was shown in full.
//
// A page sign-off (issue #93) is listed as a summary: the list carries no
// page. Its card loads the full ticket (GET /api/approvals/:id) when the
// approver opens it and keeps it while the card stays open: it loads it
// again when the card is reopened, when the listed ticket changes (state or
// decision) and after a decision on it fails. The digest sent with the
// decision is the one of that full payload. The card itself is
// in page-signoff.ts.
//
// The "Requested by you" tab (issue #52) lists, read only, the sign-offs the
// signed-in user asked for and the sends their plugin actions queued, with
// their outcome. It never shows a decision form, even for a ticket the user
// could decide elsewhere; the kernel's decision route checks who may decide.
import { CORE_EVENTS, DEFAULT_CONFIRM_TEXT, SCOPES, credentialPlaceholder, credentialWire, effectiveScopes, validateBundle, validateUpgrade, type Manifest, type UpgradeReport } from "../../contract/v0/validate.ts";
import type { AffectedPage, ApprovalPayload, BundleFiles, Decision, KernelClient, MessageConsent, PagePublishPayload, Requester, RollbackLabel, ShellApproval, ShellApprovalItem } from "./client.ts";
import { ROLE_LABEL } from "./account.ts";
import { errorBox, errorMessage, stateLabel } from "./common.ts";
import { diffLines, hunks, splitLines } from "./diff.ts";
import { contractMismatch } from "./contract-check.ts";
import { payloadDigest } from "./digest.ts";
import { formatValue } from "./format.ts";
import type { FormatOptions } from "./format.ts";
import { h, hOn, type Child, type FormValues, type VNode, isPreviewPath, previewFrame } from "./vdom.ts";
import { hiddenChars, reveal } from "./visible.ts";
import { renderFromVars, type TemplateVar } from "./template.ts";
import { pageApproveProblems, pagePublishView, pageShapeProblems, previewPath } from "./page-signoff.ts";

// "pending" and "all" list what the user may decide; "requested" lists what
// they asked for, read only.
export type InboxFilter = "pending" | "all" | "requested";

export type InboxOptions = {
  client: KernelClient;
  onChange: () => void;
  format?: FormatOptions;
  // Owner ask a23 (page-signoff.ts): for tests of the other branch (false
  // withdraws Approve). The shell leaves it out and
  // APPROVE_PAGE_WITH_HIDDEN_CHARACTERS applies.
  approvePageWithHiddenCharacters?: boolean;
};

// Options of the Approve rule.
export type ProblemOptions = { approvePageWithHiddenCharacters?: boolean };

const SCOPE_BY_NAME = new Map(SCOPES.map((s) => [s.name, s]));
const DECISIONS = new Set<string>(["approve", "reject", "request_changes"]);
const PLUGIN_NAME = /^[a-z][a-z0-9-]{1,39}$/;
const METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const IMAGE = /^image\/(png|jpeg|gif|webp|avif|svg\+xml)$/;

export class ApprovalInbox {
  readonly #opts: InboxOptions;
  readonly #errors = new Map<string, { message: string; comment: string }>();
  // Items the shell could not show in full. They can be rejected, never
  // approved from here.
  readonly #noApprove = new Set<string>();
  // Digest of the payload as shown, sent with the decision.
  readonly #shown = new Map<string, string>();
  // Set when the kernel runs another contract than this page was built
  // from (contract-check.ts). Approve is then offered for nothing.
  #contract: string | null = null;
  // Approvals just decided whose action then failed. Kept until dismissed, so
  // a card that left the Waiting tab does not read as success.
  readonly #failed = new Map<string, { title: string; failure: FailureView }>();
  // Page sign-offs the approver opened (issue #93), and why loading one
  // failed on the last render.
  readonly #open = new Set<string>();
  // The full ticket of each open page card, as loaded.
  readonly #full = new Map<string, ShellApproval>();
  #loadFailed = new Map<string, string>();

  constructor(opts: InboxOptions) {
    this.#opts = opts;
  }

  async render(filter: InboxFilter = "pending"): Promise<VNode> {
    let approvals: ShellApproval[];
    try {
      approvals = await this.#opts.client.listApprovals(filter === "requested" ? { state: "all", view: "requested" } : { state: filter === "pending" ? "pending" : "all" });
    } catch (err) {
      return h("section", { class: "inbox" }, h("h1", {}, "Approvals"), errorBox("Could not load the approval queue.", [errorMessage(err)]));
    }
    // Opened page sign-offs, loaded in full; the others stay summaries.
    const listed = new Set(approvals.map((a) => a?.approvalId));
    for (const id of this.#open) if (!listed.has(id)) this.#open.delete(id);
    for (const id of this.#full.keys()) if (!this.#open.has(id)) this.#full.delete(id);
    const loadFailed = new Map<string, string>();
    approvals = await Promise.all(
      approvals.map(async (a) => {
        if (a?.payload?.kind !== "page_publish_summary" || !this.#open.has(a.approvalId)) return a;
        // Up to about 1.3 MB per page: loaded once while the card stays open,
        // again only when the listed ticket changed.
        const kept = this.#full.get(a.approvalId);
        if (kept && kept.state === a.state && kept.decidedAt === a.decidedAt) return kept;
        this.#full.delete(a.approvalId);
        try {
          const full = await this.#opts.client.getApproval(a.approvalId);
          if (full?.approvalId === a.approvalId) {
            this.#full.set(a.approvalId, full);
            return full;
          }
          loadFailed.set(a.approvalId, "The kernel answered with another approval.");
        } catch (err) {
          loadFailed.set(a.approvalId, errorMessage(err));
        }
        return a;
      }),
    );
    this.#loadFailed = loadFailed;
    this.#contract = contractMismatch(this.#opts.client.kernelContract());
    await Promise.all(
      approvals.map(async (a) => {
        if (typeof a?.approvalId !== "string") return;
        // A summary was not shown in full: nothing to approve against.
        if (a.payload?.kind === "page_publish_summary") return void this.#shown.delete(a.approvalId);
        try {
          this.#shown.set(a.approvalId, await payloadDigest(a.payload));
        } catch {
          this.#shown.delete(a.approvalId);
        }
      }),
    );
    const switcher = h(
      "nav",
      { class: "tabs", "aria-label": "Filter" },
      h("a", { href: "#/approvals", class: filter === "pending" ? "tab active" : "tab", "aria-current": filter === "pending" ? "page" : null }, "Waiting"),
      h("a", { href: "#/approvals/all", class: filter === "all" ? "tab active" : "tab", "aria-current": filter === "all" ? "page" : null }, "All"),
      h("a", { href: "#/approvals/requested", class: filter === "requested" ? "tab active" : "tab", "aria-current": filter === "requested" ? "page" : null }, "Requested by you"),
    );
    const readOnly = filter === "requested";
    const empty = filter === "pending" ? "Nothing is waiting for you." : filter === "requested" ? "You have not asked for any sign-offs, and no action you ran is waiting for one." : "No approvals yet.";
    return h(
      "section",
      { class: "inbox" },
      h("h1", {}, "Approvals"),
      this.#contract ? h("div", { class: "notice error", role: "alert" }, this.#contract) : null,
      h("p", { class: "muted" }, "Each item shows exactly what will happen if you approve it. Text in dashed boxes marked \"Written by the plugin\" comes from the plugin, not from opensignoff."),
      [...this.#failed].map(([id, f]) =>
        hOn(
          "form",
          { class: "failed-notice", id: `failed-${id}` },
          { submit: () => { this.#failed.delete(id); this.#opts.onChange(); } },
          h("p", {}, h("strong", {}, reveal(f.title)), " ", h("a", { href: "#/approvals/all" }, "Open it in All")),
          failureBox(f.failure),
          h("button", { type: "submit" }, "Dismiss"),
        ),
      ),
      switcher,
      readOnly ? h("p", { class: "muted" }, "What you asked for, and the sends your actions asked for, with how they ended. You cannot decide them here.") : null,
      approvals.length ? approvals.map((a) => this.#safeCard(a, readOnly)) : h("p", { class: "card empty" }, empty),
    );
  }

  // One malformed approval must not take down the inbox. It is shown as an
  // error with Reject only.
  #safeCard(a: ShellApproval, readOnly: boolean): VNode {
    try {
      return this.#card(a, readOnly);
    } catch (err) {
      const id = typeof a?.approvalId === "string" ? a.approvalId : null;
      if (id) this.#noApprove.add(id);
      return h(
        "article",
        { class: "card approval", id: id ? `approval-${id}` : null },
        errorBox("This approval cannot be shown, so it cannot be approved here.", [errorMessage(err)]),
        id && a.state === "pending" && !readOnly ? this.#decisionForm(a, false) : null,
      );
    }
  }

  #card(a: ShellApproval, readOnly: boolean): VNode {
    const fmt = (s: string) => formatValue(s, "datetime", this.#opts.format);
    const rule: ProblemOptions = { approvePageWithHiddenCharacters: this.#opts.approvePageWithHiddenCharacters };
    const problems = this.#contract ? [...approvalProblems(a, rule), this.#contract] : approvalProblems(a, rule);
    // Bundles and pages show their hidden characters in their own views.
    const hidden = ownHiddenRule(a.payload) ? [] : allStrings(a.payload).flatMap((s) => hiddenChars(s));
    const summary = a.payload?.kind === "page_publish_summary";
    const requester = isObj(a.requestedBy) ? a.requestedBy : null;
    // Who ran the plugin action that queued a gated send (issue #52).
    const runner = isObj(a.runBy) && isStr(a.runBy.userId) ? a.runBy : null;
    const failure = failureView(a);
    // Approved, but waiting for the daily sending limit (issue #164).
    const waiting = !failure && a.state === "approved" && isStr(a.deferredUntil) ? a.deferredUntil : null;
    // Asked for directly by a workspace user (plugin "core", a reserved name),
    // not by a plugin action that a person ran.
    const direct = requester !== null && isCore(a);
    const meta = h(
      "dl",
      { class: "meta" },
      direct
        ? [h("dt", {}, "Requested by"), h("dd", {}, requesterText(requester))]
        : [h("dt", {}, "Plugin"), h("dd", {}, h("code", {}, reveal(String(a.plugin.name))), ` version ${reveal(String(a.plugin.version))}`)],
      requester && !direct ? [h("dt", {}, "Action run by"), h("dd", {}, requesterText(requester))] : runner ? [h("dt", {}, "Action run by"), h("dd", {}, requesterText(runner))] : null,
      h("dt", {}, "Permission used"),
      h("dd", {}, a.scope ? `${a.scope}: ${SCOPE_BY_NAME.get(a.scope)?.title ?? "unknown scope"}` : "Kernel action (installing, updating or uninstalling a plugin)"),
      h("dt", {}, "Requested"),
      h("dd", {}, h("time", { datetime: a.createdAt }, fmt(a.createdAt))),
      a.decidedAt ? [h("dt", {}, "Decided"), h("dd", {}, h("time", { datetime: a.decidedAt }, fmt(a.decidedAt)), a.decidedBy ? ` by ${a.decidedBy.userId}` : "")] : null,
      a.comment ? [h("dt", {}, "Approver's comment"), h("dd", {}, h("pre", { class: "quote" }, reveal(a.comment)))] : null,
    );
    return h(
      "article",
      { class: "card approval", id: `approval-${a.approvalId}` },
      h("header", {}, h("span", { class: `badge state-${failure ? "rejected" : waiting ? "pending" : a.state}` }, failure ? "Approved, but it failed" : waiting ? "Approved, waiting to send" : stateLabel(a.state)), " ", h("h2", {}, headline(a))),
      failure ? failureBox(failure) : null,
      waiting
        ? h(
            "div",
            { class: "notice", role: "status", id: `waiting-${a.approvalId}` },
            h("strong", {}, "This was approved, but it has not been sent yet."),
            h("p", {}, "Today's sending limit was reached, so it waits and goes out after ", h("time", { datetime: waiting }, fmt(waiting)), ". Nothing is lost. An Owner can change the limit in ", h("a", { href: "#/settings/sending" }, "Sending limits"), "."),
          )
        : null,
      a.state === "withdrawn" ? h("p", { class: "notice" }, isStr(a.withdrawnReason) ? reveal(a.withdrawnReason) : "The kernel withdrew this request. Nothing was performed.") : null,
      meta,
      direct ? null : byPlugin("the name it shows for itself", h("p", {}, reveal(String(a.plugin.displayName)))),
      hidden.length ? h("div", { class: "notice error", role: "alert" }, `This item contains ${hidden.length} hidden character${hidden.length === 1 ? "" : "s"} (${[...new Set(hidden)].join(", ")}), shown where they occur as markers.`) : null,
      summary ? this.#pageSummary(a) : a.payload?.kind === "page_publish" ? this.#pageView(a) : payloadView(a.payload, direct ? "requester" : "plugin"),
      readOnly && a.state === "pending" ? h("p", { class: "notice" }, "Waiting for a decision. You can follow it here, but not decide it.") : null,
      a.state === "pending" && !readOnly && !summary && problems.length ? errorBox("Approve is not offered because:", problems) : null,
      a.state === "pending" && !readOnly && !summary ? this.#decisionForm(a, problems.length === 0) : null,
    );
  }

  // A page sign-off in the list: what the ticket says, and a button that
  // loads the page, its diff, links, forms and images (issue #93).
  #pageSummary(a: ShellApproval): VNode {
    const p = a.payload as Extract<ApprovalPayload, { kind: "page_publish_summary" }>;
    const failed = this.#loadFailed.get(a.approvalId);
    return h(
      "div",
      { class: "payload page-summary" },
      h("dl", { class: "meta" }, h("dt", {}, "Public address"), h("dd", {}, h("code", {}, reveal(String(p.url), { newlines: false })))),
      byPlugin("the page's title", h("p", {}, reveal(String(p.title)))),
      failed ? errorBox("The page could not be loaded.", [failed]) : null,
      hOn(
        "button",
        { type: "button", class: "primary", id: `open-${a.approvalId}` },
        { click: () => this.open(a.approvalId) },
        failed ? "Try again" : a.state === "pending" ? "Open the page to review it" : "Open the page",
      ),
      a.state === "pending" ? h("p", { class: "muted" }, "You decide after you have seen the page, its changes, links, forms and images.") : null,
    );
  }

  #pageView(a: ShellApproval): VNode {
    // A payload of the wrong shape is not drawn at all; its problems are.
    const shape = pageShapeProblems(a.payload as unknown as Record<string, unknown>);
    return h(
      "div",
      {},
      shape.length ? errorBox("This page sign-off cannot be shown in full.", shape) : pagePublishView(a.approvalId, a.payload as PagePublishPayload, this.#opts.format),
      hOn("button", { type: "button", id: `close-${a.approvalId}` }, { click: () => this.close(a.approvalId) }, "Close the page"),
    );
  }

  // Public so tests can drive them the same way the DOM applier does.
  open(approvalId: string): void {
    this.#full.delete(approvalId);
    this.#open.add(approvalId);
    this.#opts.onChange();
  }

  close(approvalId: string): void {
    this.#open.delete(approvalId);
    this.#full.delete(approvalId);
    this.#shown.delete(approvalId);
    this.#opts.onChange();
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
    const shown = this.#shown.get(approvalId);
    if (!DECISIONS.has(decision)) {
      this.#errors.set(approvalId, { message: "Choose Approve, Request changes or Reject.", comment });
    } else if (decision === "approve" && (this.#noApprove.has(approvalId) || !shown)) {
      this.#errors.set(approvalId, { message: this.#contract ?? "This item cannot be shown in full, so it cannot be approved here.", comment });
    } else if (decision === "request_changes" && comment.trim() === "") {
      this.#errors.set(approvalId, { message: "Say what should change before requesting changes.", comment });
    } else {
      try {
        const done = await this.#opts.client.decide(approvalId, decision as Decision, comment.trim() === "" ? undefined : comment, shown);
        this.#errors.delete(approvalId);
        const failure = isObj(done) ? failureView(done) : null;
        if (failure) this.#failed.set(approvalId, { title: safeHeadline(done), failure });
      } catch (err) {
        this.#errors.set(approvalId, { message: errorMessage(err), comment });
        // The ticket may have changed (409 approval.changed): load it again.
        this.#full.delete(approvalId);
      }
    }
    this.#opts.onChange();
  }
}

function safeHeadline(a: ShellApproval): string {
  try {
    return headline(a);
  } catch {
    return "An approval";
  }
}

// ------------------------------------------------------------------ failure (issue #50)

export type FailureView = { reason: string; detail: { text: string } | null };

// The failure of an approved action, read defensively from the kernel's JSON.
export function failureView(a: ShellApproval): FailureView | null {
  const f = (a as { failure?: unknown }).failure;
  if (!isObj(f) || typeof f.reason !== "string") return null;
  return { reason: f.reason, detail: isObj(f.detail) && typeof f.detail.text === "string" ? { text: f.detail.text } : null };
}

export function failureBox(failure: FailureView): VNode {
  return h(
    "div",
    { class: "notice error", role: "alert" },
    h("strong", {}, "This was approved, but it did not go through."),
    h("p", {}, reveal(failure.reason)),
    failure.detail ? [h("p", {}, "Technical detail, quoted as data:"), h("pre", { class: "quote" }, reveal(failure.detail.text))] : null,
    h("p", {}, "Nothing will retry it. To try again, the plugin or you must ask again, and that needs a new sign-off."),
  );
}

// ------------------------------------------------------------------ framing

// A region for text the plugin wrote. Styled apart (dashed border, tag) so
// it cannot pass as kernel text.
export function byPlugin(what: string, ...content: Child[]): VNode {
  return byAuthor("plugin", what, ...content);
}

// The same region for an ad-hoc sign-off: the requester (through their AI
// client) wrote the title and the items, not opensignoff.
export function byAuthor(author: "plugin" | "requester", what: string, ...content: Child[]): VNode {
  return h("div", { class: "plugin-text" }, h("small", { class: "plugin-tag" }, `Written by the ${author}: ${what}`), content);
}

// The requester, from kernel facts: name, email and role from the users
// table. The name is what a person typed, so hidden characters are shown.
export function requesterText(r: Requester): string {
  const one = (s: unknown) => reveal(String(s), { newlines: false });
  const who = r.email ? one(r.email) : `user ${one(r.userId)}`;
  return `${r.name ? `${one(r.name)}, ` : ""}${who}${r.role ? ` (${one(r.role)})` : ""}${r.you ? ", that is you" : ""}${r.disabled === true ? ", this user is now disabled" : ""}`;
}

// Plugin text in a <pre>, hidden characters shown as markers.
function pre(s: string, cls = "message"): VNode {
  return h("pre", { class: cls }, reveal(s));
}

// The card heading, written by the shell from kernel facts only: the kind of
// request, the plugin id and, for HTTP, the method and host it goes to.
export function headline(a: ShellApproval): string {
  const p = a.payload;
  const who = `plugin ${reveal(String(a.plugin?.name), { newlines: false })}`;
  switch (p?.kind) {
    case "contact_message":
      return `${p.message?.channel === "sms" ? "Text message" : "Email"} to a contact, requested by ${who}`;
    case "http_send":
      return `${METHODS.has(p.request?.method) ? p.request.method : "HTTP"} request to ${hostOf(String(p.request?.url))}, requested by ${who}`;
    case "request":
      if (isObj(a.requestedBy) && isCore(a)) {
        const r = a.requestedBy;
        return `Sign-off requested by workspace user ${r.email ? reveal(String(r.email), { newlines: false }) : reveal(String(r.userId), { newlines: false })}${r.you ? " (you)" : ""}`;
      }
      return `Sign-off requested by ${who}`;
    case "plugin_install":
      return `Install ${who} version ${reveal(String(manifestOf(p.next)?.version ?? "?"), { newlines: false })}${isObj(p.keptData) ? (p.keptData.choice === "restore" ? ", restoring its kept data" : p.keptData.choice === "clean" ? ", deleting its kept data" : "") : ""}`;
    case "plugin_uninstall":
      return `Uninstall ${who} version ${reveal(String(p.fromVersion), { newlines: false })}${p.deleteData === true ? " and delete its data" : ""}`;
    case "automation":
      return `Turn on automation ${reveal(String(p.automation), { newlines: false })} of ${who}`;
    case "campaign":
      return `${p.channel === "sms" ? "Text message" : "Email"} campaign to ${Number(p.audience?.recipients ?? 0).toLocaleString("en-US")} contacts`;
    case "plugin_upgrade":
      if (isObj(p.rollback)) {
        return `Roll back ${who}: restore the code of version ${reveal(String(p.rollback.restoredVersion), { newlines: false })} as version ${reveal(String(manifestOf(p.next)?.version ?? "?"), { newlines: false })} (installed now: ${reveal(String(manifestOf(p.installed)?.version ?? "?"), { newlines: false })})`;
      }
      return `Update ${who} from version ${reveal(String(manifestOf(p.installed)?.version ?? "?"), { newlines: false })} to ${reveal(String(manifestOf(p.next)?.version ?? "?"), { newlines: false })}`;
    case "page_publish":
    case "page_publish_summary":
      return `Publish the public page ${reveal(String(p.path), { newlines: false })}, requested by ${who}`;
    default:
      return `Unknown request from ${who}`;
  }
}

// ------------------------------------------------------------------ shape checks

const isCore = (a: ShellApproval) => a.plugin?.name === "core";

const isStr = (v: unknown): v is string => typeof v === "string";
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const optStr = (v: unknown) => v === undefined || isStr(v);
const strOrNull = (v: unknown) => v === null || isStr(v);

// Why Approve cannot be offered. Empty means every part of the approval has
// a known shape and is shown in full.
export function approvalProblems(a: ShellApproval, opts: ProblemOptions = {}): string[] {
  const out: string[] = [];
  if (!isObj(a.plugin) || !isStr(a.plugin.name) || !PLUGIN_NAME.test(a.plugin.name) || !isStr(a.plugin.version) || !isStr(a.plugin.displayName)) {
    out.push("The plugin's id, version or name is missing or not valid.");
  }
  if (a.requestedBy !== undefined) {
    const r = a.requestedBy as unknown;
    if (!isObj(r) || !isStr(r.userId) || typeof r.you !== "boolean") out.push("Who asked for this sign-off is not known.");
  }
  out.push(...payloadProblems(a.payload, opts));
  // The preview frame shows /api/pages/preview/<this ticket>, and only that.
  if (isObj(a.payload) && a.payload.kind === "page_publish" && a.payload.preview !== previewPath(String(a.approvalId))) out.push("The page preview address is not the one for this approval.");
  // Bundles report hidden characters per line in payloadProblems, pages
  // in theirs (page-signoff.ts, owner ask a23).
  if (isObj(a.payload) && !ownHiddenRule(a.payload)) {
    const hidden = allStrings(a.payload).flatMap((s) => hiddenChars(s));
    if (hidden.length) out.push(`The plugin's text contains ${hidden.length} hidden character${hidden.length === 1 ? "" : "s"} (${[...new Set(hidden)].join(", ")}). They can hide text or reorder what is displayed.`);
  }
  return out;
}

export function payloadProblems(p: ApprovalPayload, opts: ProblemOptions = {}): string[] {
  if (!isObj(p)) return ["The request is missing."];
  switch (p.kind) {
    case "contact_message": {
      const m = p.message as unknown;
      const r = p.recipient as unknown;
      const out: string[] = [];
      if (!isObj(m) || !isStr(m.body) || !isStr(m.contactId) || (m.channel !== "sms" && m.channel !== "email") || !optStr(m.subject)) out.push("The message is incomplete: it needs a contact, a channel and a body.");
      if (!isObj(r) || !isStr(r.contactId) || !strOrNull(r.name) || !strOrNull(r.email) || !strOrNull(r.phone)) out.push("The recipient is missing.");
      else if (isObj(m) && (m.channel === "sms" ? !r.phone : !r.email)) out.push(`The contact has no ${m.channel === "sms" ? "phone number" : "email address"} on file.`);
      out.push(...purposeProblems(p.purpose as unknown, p.consent as unknown, isObj(m) ? m.messageClass : undefined));
      if (p.template !== undefined) out.push(...templateProblems(p.template as unknown, m));
      return out;
    }
    case "http_send": {
      const q = p.request as unknown;
      if (!isObj(q)) return ["The HTTP request is missing."];
      const out: string[] = [];
      if (!isStr(q.url) || !isHttpUrl(q.url)) out.push("The request URL is missing or is not an http(s) URL.");
      if (!isStr(q.method) || !METHODS.has(q.method)) out.push("The request method is missing or not one of POST, PUT, PATCH, DELETE.");
      if (!isStr(q.purpose)) out.push("The plugin's stated reason is missing.");
      if (!optStr(q.body) || !optStr(q.credential)) out.push("The request body or key name is not text.");
      if (q.headers !== undefined) {
        if (!isObj(q.headers) || !Object.values(q.headers).every(isStr)) out.push("The request headers are not text.");
        else if (Object.entries(q.headers).some(([k, v]) => hiddenChars(k, { newlines: false }).length || hiddenChars(v as string, { newlines: false }).length)) out.push("A request header contains line breaks or hidden characters.");
      }
      return out;
    }
    case "request": {
      if (!isStr(p.title)) return ["The request has no title."];
      if (!Array.isArray(p.items)) return ["The request has no list of items."];
      return p.items.flatMap((item, i) => itemProblems(item).map((m) => `Item ${i + 1}: ${m}`));
    }
    case "plugin_install":
    case "plugin_upgrade": {
      if (!isBundle(p.next) || (p.kind === "plugin_upgrade" && !isBundle(p.installed))) return ["The plugin files are missing."];
      const c = bundleChanges(p.kind === "plugin_upgrade" ? p.installed : null, p.next);
      const out: string[] = [];
      if (p.kind === "plugin_upgrade" && p.rollback !== undefined && !isRollback(p.rollback)) out.push("The rollback details are incomplete.");
      if (!c.report.ok) out.push("The bundle does not pass the contract validator.");
      if (p.kind === "plugin_upgrade" && p.affectedPages !== undefined && !isAffectedPages(p.affectedPages)) out.push("The list of live pages this update affects is not in a known shape.");
      const hidden = hiddenLines(p.next);
      if (hidden.length) out.push(`${hidden.length} line${hidden.length === 1 ? "" : "s"} of the new files contain hidden characters (marked with ! in the diff).`);
      if (p.kind === "plugin_install" && p.keptData !== undefined) out.push(...keptDataProblems(p.keptData));
      return out;
    }
    case "plugin_uninstall": {
      if (!isStr(p.fromVersion) || typeof p.deleteData !== "boolean" || typeof p.keepDays !== "number") return ["The uninstall request is incomplete."];
      if (!Array.isArray(p.livePages) || !p.livePages.every(isStr) || typeof p.pendingTickets !== "number" || typeof p.runningWorkflows !== "number" || !Array.isArray(p.credentials) || !p.credentials.every(isStr)) {
        return ["What the uninstall would stop is not known."];
      }
      if (p.sameVersion !== true) return [`The installed version changed after this uninstall was asked for (installed now: ${reveal(String(p.installedVersion ?? "none"), { newlines: false })}). Reject it and ask again.`];
      return [];
    }
    case "automation":
      return automationProblems(p);
    case "campaign":
      return campaignProblems(p);
    case "page_publish": {
      const shape = pageShapeProblems(p as unknown as Record<string, unknown>);
      return shape.length ? shape : opts.approvePageWithHiddenCharacters === undefined ? pageApproveProblems(p) : pageApproveProblems(p, opts.approvePageWithHiddenCharacters);
    }
    case "page_publish_summary":
      return ["Open the page to review it before deciding."];
    default:
      return [`Unknown kind of request: ${reveal(String((p as { kind?: unknown }).kind), { newlines: false })}.`];
  }
}

// Issue #166: Approve only when the reinstall says what happens to the kept
// database and, for a restore, that database is still there.
function keptDataProblems(k: unknown): string[] {
  if (!isObj(k) || typeof k.exists !== "boolean" || !(k.choice === null || k.choice === "restore" || k.choice === "clean")) return ["What happens to the kept data of the earlier install is not known."];
  if (k.exists && (!isStr(k.version) || !isStr(k.deleteAfter))) return ["What happens to the kept data of the earlier install is not known."];
  if (k.choice === null) return ["The data of an earlier install of this plugin is kept, and this request does not say whether to restore it or delete it. Reject it and ask again with that choice."];
  if (k.choice === "restore" && !k.exists) return ["This install would restore kept data, but that data has been deleted. Reject it and ask again for a clean install."];
  return [];
}

function isAffectedPages(v: unknown): v is AffectedPage[] {
  return Array.isArray(v) && v.every((x) => isObj(x) && isStr(x.path) && Array.isArray(x.forms) && x.forms.every(isStr));
}

function itemProblems(item: unknown): string[] {
  if (!isObj(item)) return ["not an item."];
  if (!isStr(item.label)) return ["it has no label."];
  switch (item.kind) {
    case "text":
      return isStr(item.text) ? [] : ["the text is missing."];
    case "link":
      return isStr(item.url) ? [] : ["the link is missing."];
    case "diff":
      return isStr(item.before) && isStr(item.after) ? [] : ["the before or after text is missing."];
    case "asset":
      if (!isStr(item.assetId) || !isStr(item.url) || !isStr(item.contentType)) return ["the file's address or type is missing."];
      if (!/^\/(?![/\\])/.test(item.url)) return ["the file is not served by opensignoff, so it cannot be shown."];
      return [];
    default:
      return [`unknown kind of item: ${reveal(String(item.kind), { newlines: false })}.`];
  }
}

function isRollback(v: unknown): v is RollbackLabel {
  return isObj(v) && isStr(v.restoredVersion) && isStr(v.fromVersion) && Array.isArray(v.newerMigrations) && v.newerMigrations.every(isStr);
}

function isBundle(v: unknown): v is BundleFiles {
  return isObj(v) && Object.values(v).every(isStr);
}

function isHttpUrl(s: string): boolean {
  try {
    const u = new URL(s);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

// Lines of a bundle that contain hidden characters, as "path line N: <U+...>".
export function hiddenLines(files: BundleFiles): string[] {
  const out: string[] = [];
  for (const path of Object.keys(files).sort()) {
    splitLines(files[path]).forEach((line, i) => {
      const found = hiddenChars(line, { newlines: false });
      if (found.length) out.push(`${path} line ${i + 1}: ${[...new Set(found)].join(" ")}`);
    });
  }
  return out;
}

// Payloads whose views find and show hidden characters themselves.
function ownHiddenRule(p: unknown): boolean {
  const kind = isObj(p) ? p.kind : undefined;
  return kind === "plugin_install" || kind === "plugin_upgrade" || kind === "page_publish" || kind === "page_publish_summary";
}

// Every string inside a JSON value, keys included.
function allStrings(v: unknown): string[] {
  if (typeof v === "string") return [v];
  if (Array.isArray(v)) return v.flatMap(allStrings);
  if (isObj(v)) return Object.entries(v).flatMap(([k, x]) => [k, ...allStrings(x)]);
  return [];
}

// Kept for callers that only need yes or no.
export function canApprove(p: ApprovalPayload): boolean {
  return payloadProblems(p).length === 0;
}

// ------------------------------------------------------------------ payloads

export function payloadView(p: ApprovalPayload, author: "plugin" | "requester" = "plugin"): VNode {
  switch (p?.kind) {
    case "contact_message":
      return contactMessageView(p);
    case "http_send":
      return httpSendView(p.request);
    case "request":
      return h(
        "div",
        { class: "payload" },
        byAuthor(author, "the title, labels and contents below", h("h3", { class: "plugin-title" }, reveal(String(p.title))), (Array.isArray(p.items) ? p.items : []).map(itemView)),
      );
    case "plugin_install":
      return isObj(p.keptData) ? h("div", {}, keptDataView(p.keptData), bundleView(null, p.next)) : bundleView(null, p.next);
    case "plugin_uninstall":
      return uninstallView(p);
    case "automation":
      return automationView(p);
    case "campaign":
      return campaignView(p);
    case "plugin_upgrade":
      return bundleView(p.installed, p.next, isRollback(p.rollback) ? p.rollback : undefined, isAffectedPages(p.affectedPages) ? p.affectedPages : []);
    default:
      return errorBox("Unknown approval type. It cannot be shown.", [reveal(String((p as { kind?: unknown })?.kind))]);
  }
}

// Issue #160: a campaign, one message to a frozen list. Approve only when
// every part is there, the list is within the Owner's limit, and each sample
// is exactly the template rendered from its values.
function campaignProblems(p: Record<string, unknown>): string[] {
  const t = p.template;
  const a = p.audience;
  const l = p.limits;
  const seg = p.segment;
  if (!isStr(p.campaignId) || !isStr(p.name) || (p.channel !== "email" && p.channel !== "sms") || !isObj(t) || !isStr(t.body) || !optStr(t.subject) || !isObj(seg) || !Array.isArray(seg.description)) {
    return ["The campaign is incomplete: it needs its name, channel, message and segment."];
  }
  if (!isObj(a) || typeof a.recipients !== "number" || !isObj(a.excluded) || !isObj(l) || typeof l.days !== "number" || !isStr(p.recipientsDigest) || !Array.isArray(p.samples) || !isObj(p.openTracking)) {
    return ["The campaign's recipients or limits are missing."];
  }
  const out: string[] = [];
  if (a.recipients === 0) out.push("Nobody is left on this campaign's list.");
  if (isStr(l.refusal)) out.push(l.refusal);
  if (p.openTracking.on === true && p.channel !== "email") out.push("Open tracking is for email only.");
  if (p.channel === "email" && (!isObj(p.footer) || !isStr(p.footer.text) || p.footer.text === "")) out.push("The footer every email carries is missing.");
  if (p.channel === "sms" && (!isObj(p.footer) || !isStr(p.footer.text) || p.footer.text === "")) out.push("The opt-out line every marketing text message ends with is missing.");
  // Issue #214: optional, but when it is there it must be readable, or the
  // card would hide who recorded consent through an MCP client.
  const mcp = p.consentThroughMcp;
  if (mcp !== undefined && (!Array.isArray(mcp) || mcp.length === 0 || !mcp.every((r) => isObj(r) && isStr(r.userId) && strOrNull(r.name) && Number.isInteger(r.recipients) && (r.recipients as number) > 0))) {
    out.push("Who recorded consent through an MCP client could not be read, so this cannot be approved.");
  }
  for (const s of p.samples as unknown[]) {
    if (!isObj(s) || !isStr(s.address) || !strOrNull(s.name) || !isObj(s.message) || !Array.isArray(s.vars)) {
      out.push("A sample message could not be written.");
      break;
    }
    const again = renderFromVars({ body: t.body, ...(t.subject !== undefined ? { subject: t.subject } : {}) }, s.vars as TemplateVar[]);
    if (!again || again.body !== s.message.body || again.subject !== s.message.subject) {
      out.push("A sample message does not match the campaign's message and values, so it cannot be approved.");
      break;
    }
  }
  return out;
}

const EXCLUDED: [string, string][] = [
  ["noAddress", "no address for this channel"],
  ["suppressed", "on the suppression list (a bounce, a spam report or a STOP reply)"],
  ["doNotContact", "on the do-not-contact list"],
];
const NO_CONSENT: [string, string][] = [
  ["none", "no consent recorded"],
  ["withdrawn", "withdrew consent"],
  ["pending", "signed up but did not confirm yet"],
  ["expired", "implied consent expired"],
];

// The HTML version of a sample email, as sent with its footer, in a frame
// with no script and no network but its own images (docs/store.md section
// 6); the text version follows it on the card.
function emailFrame(p: unknown, message: unknown, i: number): (VNode | null)[] | null {
  const approvalId = (p as { approvalId?: unknown }).approvalId;
  if (typeof approvalId !== "string" || typeof (message as { html?: unknown } | null)?.html !== "string") return null;
  const src = `/api/approvals/${approvalId}/email/${i}`;
  if (!isPreviewPath(src)) return null;
  const by = (p as { textOnlyBy?: unknown }).textOnlyBy;
  const note = typeof by === "string" ? h("p", { class: "notice", id: `text-only-${i}` }, `Email goes out through the provider ${by}, which sends the text version only; the HTML version below is not sent.`) : null;
  // Text a style hides here still shows in a mail app that drops styles,
  // so the email is shown a second time with every style removed.
  const bare =
    typeof (message as { bareHtml?: unknown }).bareHtml === "string"
      ? [h("p", {}, h("strong", {}, "Without styles: how some mail apps show it:")), previewFrame(`${src}/bare`, `The HTML version of the email for recipient ${i + 1}, without styles`, "email-frame")]
      : [];
  return [note, h("p", {}, h("strong", {}, "HTML version:")), previewFrame(src, `The HTML version of the email for recipient ${i + 1}`, "email-frame"), ...bare, h("p", {}, h("strong", {}, "Text version:"))];
}

function campaignView(p: Extract<ApprovalPayload, { kind: "campaign" }>): VNode {
  const n = (x: unknown) => Number(x ?? 0).toLocaleString("en-US");
  const a = p.audience;
  const ex = a.excluded;
  const left = [
    ...EXCLUDED.map(([k, label]) => [label, Number((ex as unknown as Record<string, number>)[k] ?? 0)] as const),
    ...NO_CONSENT.map(([k, label]) => [label, Number((ex.noConsent as unknown as Record<string, number>)?.[k] ?? 0)] as const),
    ["the message could not be written for them (for example no name and no default)", Number(a.templateRefused ?? 0)] as const,
    ["deleted on request since the list was made", Number(a.removed ?? 0)] as const,
  ].filter(([, x]) => x > 0);
  const samples = Array.isArray(p.samples) ? p.samples : [];
  // Issue #214: consent a workspace user recorded through an MCP client.
  const mcp = Array.isArray(p.consentThroughMcp) ? p.consentThroughMcp.filter((r) => isObj(r)) : [];
  const mcpTotal = mcp.reduce((sum, r) => sum + Number(r.recipients ?? 0), 0);
  return h(
    "div",
    { class: "payload", id: "campaign-card" },
    h(
      "p",
      {},
      `If you approve, opensignoff sends the message below to each of the ${n(a.recipients)} contacts on this list, one at a time, and to nobody else. Just before each send it checks again that the contact still has the same address, still consents and is not on the suppression or do-not-contact list; anyone who no longer qualifies is skipped. Each contact gets it at most once.`,
    ),
    h(
      "dl",
      { class: "meta" },
      h("dt", {}, "Campaign"),
      h("dd", {}, byAuthor("requester", "the campaign's name", reveal(String(p.name), { newlines: false }))),
      h("dt", {}, "Channel"),
      h("dd", {}, p.channel === "sms" ? "Text message (SMS)" : "Email", p.channelConnected ? "" : h("span", { class: "notice error" }, ` No ${p.channel === "sms" ? "text message" : "email"} channel is connected, so nothing would be sent.`)),
      h("dt", {}, "Purpose"),
      h("dd", {}, "Marketing. Every recipient needs consent, checked again just before their message is sent."),
      mcp.length ? h("dt", {}, "Consent recorded through an MCP client") : null,
      mcp.length
        ? h(
            "dd",
            { id: "campaign-consent-mcp" },
            `When this list was frozen, the consent of ${n(mcpTotal)} of its contacts had been recorded through an MCP client, under the name of the workspace user it acted for. Nobody typed those records in the app, and opensignoff cannot check what the contacts said.`,
            // A user's name is that user's own text: shown revealed, as text.
            h("ul", {}, mcp.map((r) => h("li", {}, isStr(r.name) ? reveal(r.name, { newlines: false }) : "(a user who is no longer in the workspace)", `: ${n(r.recipients)} contact${Number(r.recipients) === 1 ? "" : "s"}`))),
          )
        : null,
      h("dt", {}, "Who"),
      h("dd", { id: "campaign-rule" }, "Segment ", reveal(String(p.segment.name), { newlines: false }), ": ", h("ul", {}, p.segment.description.map((d) => h("li", {}, reveal(String(d)))))),
      h("dt", {}, "Recipients"),
      h(
        "dd",
        { id: "campaign-count" },
        `${n(a.recipients)} contacts, frozen on ${String(a.evaluatedAt).slice(0, 16).replace("T", " ")} (UTC). ${n(a.matched)} matched the segment's rule; nobody is added later, even if they match it then.`,
        left.length ? h("ul", { id: "campaign-excluded" }, left.map(([label, x]) => h("li", {}, `${n(x)} left out: ${label}`))) : null,
      ),
      h("dt", {}, "Limits"),
      h(
        "dd",
        { id: "campaign-limits" },
        `At most ${n(p.limits.campaignRecipients)} recipients per campaign (Settings, Sending): ${p.limits.refusal ? "this campaign is over it." : "within it."} With at most ${n(p.limits.dailyMessages)} messages a day, it goes out over ${p.limits.days === 1 ? "one day" : `about ${n(p.limits.days)} days`} (UTC), less if other messages are sent the same days.`,
      ),
      h("dt", {}, "Open tracking"),
      h(
        "dd",
        { id: "campaign-tracking" },
        p.openTracking.on
          ? "On: asked for. opensignoff sends plain-text email, so no tracking pixel is added yet and opens are not counted. Links are never rewritten; put UTM tags in the message's own links."
          : "Off. Links are never rewritten; put UTM tags in the message's own links.",
      ),
    ),
    byAuthor(
      "requester",
      "the message as written",
      p.template.subject !== undefined ? h("p", {}, h("strong", {}, "Subject: "), reveal(String(p.template.subject))) : null,
      pre(String(p.template.body)),
    ),
    p.channel === "email" && isObj(p.footer)
      ? h(
          "div",
          { class: "footer-preview" },
          h("p", {}, "opensignoff adds this footer below every message, with a link made for each person:"),
          pre(String(p.footer.text)),
          isStr(p.footer.fallbackSubject) ? h("p", {}, h("strong", {}, "No subject was written, so the subject will be: "), reveal(String(p.footer.fallbackSubject))) : null,
          h("p", { class: "muted" }, "If your business name or address in Settings changes before the campaign finishes, the rest is not sent."),
        )
      : null,
    // Issue #199: the opt-out line every text message of the campaign ends with.
    p.channel === "sms" && isObj(p.footer) && isStr(p.footer.text)
      ? h(
          "div",
          { class: "footer-preview", id: "campaign-sms-opt-out" },
          h("p", {}, "opensignoff adds this line below every message, on a line of its own:"),
          pre(String(p.footer.text)),
          h("p", { class: "muted" }, "A STOP reply reaches opensignoff through your text message provider, and that number gets no more marketing text messages. If your business name in Settings changes before the campaign finishes, the rest is not sent."),
        )
      : null,
    h(
      "div",
      { id: "campaign-samples" },
      h("h4", {}, `The message as the first ${samples.length === 1 ? "recipient" : `${samples.length} recipients`} will get it`),
      samples.map((s, i) =>
        h(
          "article",
          { class: "card" },
          h("p", {}, h("strong", {}, "To: "), s.name === null ? "(no name)" : reveal(s.name, { newlines: false }), ", ", reveal(String(s.address), { newlines: false })),
          s.message?.subject !== undefined ? h("p", {}, h("strong", {}, "Subject: "), reveal(String(s.message.subject))) : null,
          emailFrame(p, s.message, i),
          s.message ? pre(String(s.message.body)) : h("p", { class: "notice error" }, "The message could not be written for this contact."),
        ),
      ),
    ),
    h("p", {}, h("a", { href: `#/campaigns/${encodeURIComponent(String(p.campaignId))}`, id: "campaign-recipients-link" }, `See all ${n(a.recipients)} recipients`), h("span", { class: "muted" }, ` (the list's fingerprint: ${String(p.recipientsDigest).slice(0, 12)})`)),
  );
}

// Issue #166: what approving an uninstall does, from kernel facts. The
// counts are read when the card is shown; once decided, only the request.
function uninstallView(p: Extract<ApprovalPayload, { kind: "plugin_uninstall" }>): VNode {
  const n = (count: unknown, one: string, many: string) => (typeof count === "number" ? `${count} ${count === 1 ? one : many}` : `the ${many}`);
  const pages = Array.isArray(p.livePages) ? p.livePages : [];
  const keys = Array.isArray(p.credentials) ? p.credentials : [];
  return h(
    "div",
    { class: "payload" },
    h("p", {}, "If you approve, opensignoff uninstalls this plugin:"),
    h(
      "ul",
      {},
      h("li", {}, "Its actions, event handlers, scheduled jobs and workflows stop, and it disappears from the plugin list."),
      h("li", {}, `Its waiting sign-offs are withdrawn: ${n(p.pendingTickets, "sign-off", "sign-offs")}. Nothing they ask for is performed.`),
      h("li", {}, `Its running workflows are stopped: ${n(p.runningWorkflows, "run", "runs")}.`),
      h("li", {}, pages.length ? ["Its public pages are taken down: ", pages.map((path, i) => [i ? ", " : "", h("code", {}, reveal(String(path), { newlines: false }))])] : "It has no public pages live."),
      h("li", {}, keys.length ? ["Its connected keys are removed: ", keys.map((k, i) => [i ? ", " : "", h("code", {}, reveal(String(k), { newlines: false }))]), ". A reinstall asks for them again."] : "It has no connected keys."),
      h("li", {}, "Its log stays."),
      h(
        "li",
        { class: p.deleteData === true ? "flag" : null },
        p.deleteData === true
          ? "Its database is deleted at once. This cannot be undone."
          : `Its database is kept for ${Number(p.keepDays)} days, then deleted. Until then an Owner can delete it sooner on the Plugins screen, and a reinstall of the same plugin can restore it.`,
      ),
    ),
  );
}

// Issue #167: turning on an automation. Approve only when every part is
// there in a known shape and the plugin installed now still declares exactly
// this automation.
function automationProblems(p: Record<string, unknown>): string[] {
  const t = p.trigger;
  const trigger = isObj(t) && Object.keys(t).length === 1 && (isStr(t.action) || isStr(t.event) || isStr(t.cron));
  const steps = Array.isArray(p.steps) && p.steps.every((s) => isObj(s) && (isStr(s.sleep) || isStr(s.call)));
  const messages =
    Array.isArray(p.messages) &&
    p.messages.length > 0 &&
    p.messages.every((m) => isObj(m) && isStr(m.action) && (m.channel === "sms" || m.channel === "email") &&
        // A body, or a template (issue #159), never both.
        (isStr(m.body) ? m.template === undefined : isObj(m.template) && isStr(m.template.body) && optStr(m.template.subject) && m.subject === undefined) &&
        optStr(m.subject) &&
        optStr(m.messageClass),
    );
  const classes = Array.isArray(p.messageClasses) && p.messageClasses.every((c) => isObj(c) && isStr(c.name) && isStr(c.title) && isStr(c.description));
  if (!isStr(p.automation) || !isStr(p.title) || !isStr(p.description) || !isStr(p.workflow) || !trigger || !steps || !messages || !classes) return ["The automation is incomplete: it needs its trigger, steps and every message."];
  if (typeof p.dailyCap !== "number" || !Number.isInteger(p.dailyCap) || p.dailyCap < 1 || !isStr(p.endsAt) || !Number.isFinite(Date.parse(p.endsAt))) return ["The daily cap or the end date is missing."];
  if (p.sameAsInstalled !== true) return ["The plugin was updated after this was asked for, and this automation is not the one installed now. Reject it and ask again."];
  return [];
}

const triggerText = (t: Record<string, unknown>): Child[] =>
  isStr(t.action)
    ? ["someone runs the plugin's action ", h("code", {}, reveal(t.action, { newlines: false }))]
    : isStr(t.event)
      ? ["the plugin's handler of the event ", h("code", {}, reveal(t.event, { newlines: false })), " runs"]
      : ["the plugin's scheduled job ", h("code", {}, reveal(String(t.cron), { newlines: false })), " runs"];

function automationView(p: Extract<ApprovalPayload, { kind: "automation" }>): VNode {
  const one = (s: unknown) => reveal(String(s), { newlines: false });
  const classes = new Map((Array.isArray(p.messageClasses) ? p.messageClasses : []).map((c) => [c.name, c]));
  const messages = Array.isArray(p.messages) ? p.messages : [];
  const messageView = (m: (typeof messages)[number]) => {
    const cls = m.messageClass !== undefined ? classes.get(m.messageClass) : undefined;
    return h(
      "li",
      { class: "automation-message" },
      h(
        "dl",
        { class: "meta" },
        h("dt", {}, "Channel"),
        h("dd", {}, m.channel === "sms" ? "Text message (SMS)" : "Email"),
        h("dt", {}, "Purpose"),
        h(
          "dd",
          {},
          cls
            ? ["Transactional, a message class you approved when you installed the plugin: ", byPlugin("the class title and description", h("strong", {}, one(cls.title)), " ", reveal(String(cls.description)))]
            : "Marketing. Sent only to contacts who consented to it on this channel; opensignoff checks that before every send.",
        ),
      ),
      isObj(m.template)
        ? [
            byPlugin(
              "the template",
              m.template.subject !== undefined ? h("p", {}, h("strong", {}, "Subject template: "), reveal(String(m.template.subject))) : null,
              pre(String(m.template.body)),
            ),
            h(
              "p",
              { class: "muted" },
              "Written from this template. opensignoff fills its blanks for each contact: the contact's name or first name from your contacts, and your business name and address from Settings. Each such value is one line, at most 500 characters, and never part of a link. The plugin fills nothing in it; a message where it does asks for its own sign-off.",
            ),
          ]
        : byPlugin("the message", m.subject !== undefined ? h("p", {}, h("strong", {}, "Subject: "), reveal(String(m.subject))) : null, pre(String(m.body))),
      // Issue #199: the line opensignoff adds to a marketing text message.
      m.channel === "sms" && !cls
        ? h("p", { class: "muted automation-sms-opt-out" }, "opensignoff adds a line of its own below this text message: your business name from Settings, then \"Reply STOP to opt out.\" It goes only through a text message provider that reports STOP replies.")
        : null,
    );
  };
  let step = 0;
  const steps = (Array.isArray(p.steps) ? p.steps : []).map((s) => {
    step++;
    if ("sleep" in s) return h("li", {}, `Step ${step}: wait ${one(s.sleep)}.`);
    const sent = messages.filter((m) => m.action === s.call);
    return h(
      "li",
      {},
      `Step ${step}: run the action `,
      h("code", {}, one(s.call)),
      sent.length ? [`, which sends ${sent.length === 1 ? "this message" : `one of these ${sent.length} messages`}:`, h("ul", {}, sent.map(messageView))] : ", which sends no message under this automation.",
    );
  });
  const r = isObj(p.replaces) ? p.replaces : null;
  return h(
    "div",
    { class: "payload" },
    h(
      "p",
      {},
      "If you approve, this automation is turned on. From then on each message below is sent to the contact the run is for without a sign-off of its own, exactly as written here. opensignoff still checks consent, the suppression list and your daily sending limit before every send. A message with any other text, or sent any other way, still asks for its own sign-off, and so does a marketing message to a contact whose consent counts only because it was recorded through an MCP client. Any change to the automation in a plugin update ends this approval.",
    ),
    byPlugin("the automation's title and description", h("h3", { class: "plugin-title" }, one(p.title)), h("p", {}, reveal(String(p.description)))),
    h(
      "dl",
      { class: "meta" },
      h("dt", {}, "Starts"),
      h("dd", {}, "When ", isObj(p.trigger) ? triggerText(p.trigger) : "(unknown)", " and it starts the workflow ", h("code", {}, one(p.workflow)), " for a contact."),
      h("dt", {}, "Who receives it"),
      h(
        "dd",
        { id: "automation-recipient" },
        isObj(p.trigger) && "event" in p.trigger
          ? "Only the contact who triggered it: the contact the event is about, when it names one. A message to anyone else asks for its own sign-off."
          : "Each message goes to one contact per run: the contact the run is for, the first one a step sends it to. A message to any other contact asks for its own sign-off.",
      ),
      h("dt", {}, "Daily cap"),
      h("dd", { id: "automation-cap" }, `At most ${Number(p.dailyCap).toLocaleString("en-US")} messages a day (UTC). Messages over it ask for their own sign-off.`),
      h("dt", {}, "Ends"),
      h("dd", { id: "automation-ends" }, `${one(p.endsAt)} (UTC). After that its messages ask for their own sign-off again.`),
      h("dt", {}, "Plugin version"),
      h("dd", {}, one(p.pluginVersion)),
    ),
    h("h4", {}, "Steps"),
    h("ol", { class: "automation-steps" }, steps),
    r ? h("p", { class: "notice" }, `It replaces the approval ${one(r.approvalId)} of this automation (now ${one(r.state)}: at most ${Number(r.dailyCap)} messages a day until ${one(r.endsAt)}), which stops.`) : null,
  );
}

// Issue #166: a reinstall over kept data says what happens to it.
function keptDataView(k: Record<string, unknown>): VNode {
  const when = isStr(k.deleteAfter) ? ` (kept until ${k.deleteAfter})` : "";
  const ver = isStr(k.version) ? ` version ${reveal(k.version, { newlines: false })}` : "";
  // A decided ticket carries only the choice it was made with.
  const text = k.exists === undefined
    ? k.choice === "restore"
      ? "This install was asked to restore the kept data of an earlier install."
      : "This install was asked to delete the kept data of an earlier install and start with an empty database."
    : !k.exists
    ? k.choice === "restore"
      ? "This install would restore the data of an earlier install, but that data has been deleted."
      : "This install starts with an empty database."
    : k.choice === "restore"
      ? `This plugin was uninstalled before. If you approve, it takes over the database of that install${ver}${when}, with every record in it.`
      : k.choice === "clean"
        ? `This plugin was uninstalled before. If you approve, the database of that install${ver}${when} is deleted and the plugin starts with an empty one. This cannot be undone.`
        : `This plugin was uninstalled before, and the database of that install${ver}${when} is kept. This request does not say whether to restore it or delete it.`;
  const main = h("p", { class: `notice${k.choice === "clean" && k.exists ? " error" : ""}` }, text);
  if (!k.exists || k.exists === undefined) return main;
  // The plugin that was uninstalled, in its own words (plugin text), and
  // whether this bundle runs the same code over that data.
  const who = isStr(k.displayName) ? reveal(k.displayName, { newlines: false }) : "";
  const by = isStr(k.author) ? ` by ${reveal(k.author, { newlines: false })}` : "";
  return h(
    "div",
    {},
    main,
    h("p", { class: "id" }, `The uninstalled plugin called itself "${who}"${by}.`),
    k.sameCode === true
      ? h("p", { class: "id" }, "This bundle has the same code (worker.ts) as the uninstalled plugin.")
      : h("p", { class: `notice${k.choice === "restore" ? " error" : ""}` }, "This bundle's code (worker.ts) is different from the uninstalled plugin's. Different code would read and change that data."),
    missedDeletionsView(k.missedDeletions, k.choice === "restore"),
  );
}

// Issue #163: contacts deleted on request while the plugin was uninstalled.
// It was never told, so the kept data may still hold them. Kernel text,
// dates only.
function missedDeletionsView(m: unknown, restoring: boolean): VNode | null {
  if (!isObj(m) || typeof m.count !== "number" || m.count < 1 || !Array.isArray(m.dates)) return null;
  const dates = m.dates.filter(isStr);
  const shown = dates.length < m.count ? `${dates.join(", ")} and ${m.count - dates.length} more` : dates.join(", ");
  return h(
    "div",
    { class: `notice${restoring ? " error" : ""}`, id: "missed-deletions" },
    h("p", {}, `While it was uninstalled, ${m.count === 1 ? "1 contact was" : `${m.count} contacts were`} deleted on request. The plugin was not told, so its kept data may still hold ${m.count === 1 ? "that contact" : "them"}${restoring ? "; restoring it brings that data back" : ""}.`),
    h("p", { class: "id" }, `Deleted on: ${shown}.`),
  );
}

// Contract 0.3 (issues #157, #161): a marketing message carries the consent
// it relies on; a transactional one names a class and carries none.
// Issue #159: the card renders the template again from the placeholder
// values the kernel stored, with the kernel's renderer, and offers Approve
// only when that gives exactly the message that will be sent.
const VAR_SOURCES = new Set(["contact", "business", "plugin", "default"]);
function templateProblems(t: unknown, m: unknown): string[] {
  if (!isObj(t) || !isStr(t.body) || !optStr(t.subject) || !Array.isArray(t.vars)) return ["The template this message was written from is incomplete."];
  const vars = t.vars as unknown[];
  if (!vars.every((v) => isObj(v) && isStr(v.tag) && isStr(v.name) && isStr(v.value) && VAR_SOURCES.has(v.source as string))) return ["The template's values are incomplete."];
  const again = renderFromVars({ body: t.body, ...(t.subject !== undefined ? { subject: t.subject } : {}) }, vars as TemplateVar[]);
  if (!again || !isObj(m) || again.body !== m.body || again.subject !== m.subject) return ["The message does not match its template and values, so it cannot be approved."];
  return [];
}

function purposeProblems(purpose: unknown, consent: unknown, messageClass: unknown): string[] {
  if (!isObj(purpose) || (purpose.kind !== "marketing" && purpose.kind !== "transactional")) return ["What the message is for (marketing or transactional) is not known."];
  if (purpose.kind === "transactional") {
    if (!isStr(purpose.class) || !isStr(purpose.title) || !isStr(purpose.description) || purpose.class !== messageClass) return ["The transactional message class is incomplete."];
    return consent === null ? [] : ["A transactional message should not carry a consent record."];
  }
  if (messageClass !== undefined) return ["A marketing message cannot name a message class."];
  if (!isObj(consent) || consent.valid !== true || (consent.basis !== "express" && consent.basis !== "implied") || !isStr(consent.givenAt) || !isStr(consent.source) || (consent.basis === "implied" && !isStr(consent.expiresAt))) {
    return ["The consent this marketing message relies on is missing."];
  }
  return [];
}

// Kernel words for the consent a marketing message relies on. Dates are the
// kernel's; `source` is a plugin name or "core".
export function consentText(c: MessageConsent): string {
  const day = (iso: string) => iso.slice(0, 10);
  // A user name is that user's own text: shown revealed, never as markup.
  const who = c.recordedBy ? (c.recordedBy.name ? reveal(c.recordedBy.name, { newlines: false }) : "a workspace user") : null;
  // Issue #214: the kernel's mark for a record a workspace user made through
  // an MCP client (worker/kernel/consent.ts BY_USER_MCP), said with the name.
  const throughMcp = c.how === "recorded by a workspace user through an MCP client";
  const src = who ? `recorded by ${who}${throughMcp ? " through an MCP client" : ""}` : c.source === "core" ? "recorded by opensignoff" : `recorded by plugin ${reveal(c.source, { newlines: false })}`;
  if (c.basis === "express") {
    const how = c.how === "public form" ? "ticked the consent box on a public form" : c.how === "recorded by a workspace user" || throughMcp ? "told your team they want these messages" : "gave consent";
    return `Express consent: the contact ${how} on ${day(c.givenAt)}${c.confirmedAt ? ` and confirmed it by email on ${day(c.confirmedAt)}` : ""} (${src}).`;
  }
  const why = c.how === "purchase" ? "bought from you" : c.how === "enquiry" ? "asked you something" : "did business with you";
  return `Implied consent: the contact ${why} on ${day(c.givenAt)} (${src}); it expires on ${day(c.expiresAt)}.`;
}

function contactMessageView(p: Extract<ApprovalPayload, { kind: "contact_message" }>): VNode {
  const r = p.recipient ?? { name: null, phone: null, email: null };
  const to = p.message.channel === "sms" ? r.phone : r.email;
  const purpose = p.purpose;
  const purposeRows =
    purpose?.kind === "transactional"
      ? [
          h("dt", {}, "Purpose"),
          h("dd", {}, "Transactional, a message class you approved when you installed the plugin: ", byPlugin("the class title and description", h("strong", {}, reveal(String(purpose.title), { newlines: false })), " ", reveal(String(purpose.description)))),
          h("dt", {}, "Consent"),
          h("dd", {}, "Not needed for a transactional message."),
        ]
      : [
          h("dt", {}, "Purpose"),
          h("dd", {}, "Marketing. It needs the contact's consent, and opensignoff checks it again just before sending."),
          h("dt", {}, "Consent"),
          h("dd", {}, p.consent && p.consent.valid ? consentText(p.consent) : "(missing)"),
        ];
  return h(
    "div",
    { class: "payload" },
    h("p", {}, "If you approve, opensignoff sends this exact message:"),
    h(
      "dl",
      { class: "meta" },
      h("dt", {}, "Channel"),
      h("dd", {}, p.message.channel === "sms" ? "Text message (SMS)" : "Email"),
      h("dt", {}, "To (from your contacts)"),
      h("dd", {}, `${r.name === null ? "(no name)" : reveal(r.name)}, ${to ? reveal(to) : "(no " + (p.message.channel === "sms" ? "phone number" : "email address") + " on file)"}`),
      purposeRows,
    ),
    byPlugin(
      "the message",
      p.message.subject !== undefined ? h("p", {}, h("strong", {}, "Subject: "), reveal(String(p.message.subject))) : null,
      isStr(p.message.body) ? pre(p.message.body) : h("p", { class: "notice error" }, "The message has no body."),
    ),
    // Issue #167: why the automation it named did not cover it (kernel text).
    isObj(p.automation)
      ? h("p", { class: "notice", id: "automation-not-covered" }, `The plugin sent this from its automation ${reveal(String(p.automation.name), { newlines: false })}, but that approval does not cover it, so it needs its own sign-off: ${reveal(String(p.automation.reason))}`)
      : null,
    p.message.channel === "email" ? footerView(p) : smsLineView(p),
    isObj(p.template) ? templateView(p.template) : null,
  );
}

// Issue #190: the exact footer the email will carry, from your business
// settings as they were when this was asked for. If they change before it is
// sent, it is not sent.
function footerView(p: Extract<ApprovalPayload, { kind: "contact_message" }>): VNode {
  const f = p.footer;
  const note = "The plugin cannot change or remove it. If your business name or address in Settings changes before this is sent, it is not sent.";
  if (!isObj(f) || !isStr(f.text) || f.text === "") {
    return h("p", { class: "muted" }, "opensignoff adds your business name and address at the bottom, and for a marketing email an unsubscribe link. The plugin cannot change or remove them.");
  }
  return h(
    "div",
    { class: "footer-preview" },
    h("p", {}, "opensignoff adds this footer below the message:"),
    pre(String(f.text)),
    isStr(f.fallbackSubject) ? h("p", {}, h("strong", {}, "No subject was written, so the subject will be: "), reveal(String(f.fallbackSubject))) : null,
    h("p", { class: "muted" }, note),
  );
}

// Issue #199: the opt-out line a marketing text message ends with, from your
// business name as it was when this was asked for. A transactional text
// message has none.
function smsLineView(p: Extract<ApprovalPayload, { kind: "contact_message" }>): VNode | null {
  const f = p.footer;
  if (isObj(f) && isStr(f.text) && f.text !== "") {
    return h(
      "div",
      { class: "footer-preview", id: "sms-opt-out" },
      h("p", {}, "opensignoff adds this line below the message, on a line of its own:"),
      pre(String(f.text)),
      h("p", { class: "muted" }, "The plugin cannot change or remove it. A STOP reply reaches opensignoff through your text message provider, and that number gets no more marketing text messages. If your business name in Settings changes before this is sent, it is not sent."),
    );
  }
  if (isObj(p.purpose) && p.purpose.kind === "transactional") return null;
  return h("p", { class: "notice error", id: "sms-opt-out" }, "This marketing text message has no opt-out line, so it will not be sent. Ask for it again.");
}

const VAR_FROM: Record<string, string> = {
  contact: "the contact, from your contacts",
  business: "Settings, Business",
  plugin: "the plugin",
  default: "the template's default (the value was missing or could not be used)",
};

// Issue #159: the template the message was written from and each value put
// into it. Every value is shown as text, never as markup or a link.
function templateView(t: NonNullable<Extract<ApprovalPayload, { kind: "contact_message" }>["template"]>): VNode {
  const vars = Array.isArray(t.vars) ? t.vars : [];
  return h(
    "details",
    // Open: the approver sees the template and its values without a click (risk 3).
    { class: "template", open: true },
    h("summary", {}, `Written from a template with ${vars.length} placeholder${vars.length === 1 ? "" : "s"}`),
    byPlugin(
      "the template",
      t.subject !== undefined ? h("p", {}, h("strong", {}, "Subject template: "), reveal(String(t.subject))) : null,
      pre(String(t.body)),
    ),
    vars.length
      ? h(
          "table",
          { class: "template-values" },
          h("thead", {}, h("tr", {}, h("th", {}, "Placeholder"), h("th", {}, "Value put in"), h("th", {}, "From"))),
          h(
            "tbody",
            {},
            vars.map((v) => h("tr", {}, h("td", {}, h("code", {}, `{{ ${reveal(String(v.tag), { newlines: false })} }}`)), h("td", {}, reveal(String(v.value), { newlines: false })), h("td", {}, VAR_FROM[v.source] ?? "(unknown)"))),
          ),
        )
      : null,
    h("p", { class: "muted" }, "The message above is this template with these values, rendered once when the plugin asked. That text is what is sent."),
  );
}

function httpSendView(req: Extract<ApprovalPayload, { kind: "http_send" }>["request"]): VNode {
  const headers = isObj(req.headers) ? Object.entries(req.headers) : [];
  // Header names and values are one line each: line breaks are shown as
  // markers so a value cannot draw a fake body.
  const one = (s: unknown) => reveal(String(s), { newlines: false });
  return h(
    "div",
    { class: "payload" },
    h("p", {}, "If you approve, the kernel sends this exact request:"),
    byPlugin(
      "the request",
      h(
        "dl",
        { class: "meta" },
        h("dt", {}, "Method"),
        h("dd", {}, h("code", {}, one(req.method))),
        h("dt", {}, "URL"),
        h("dd", {}, h("code", {}, one(req.url))),
        headers.length ? [h("dt", {}, "Headers"), h("dd", {}, h("dl", { class: "headers" }, headers.map(([k, v]) => [h("dt", {}, h("code", {}, one(k))), h("dd", {}, h("code", {}, one(v)))])))] : null,
      ),
      req.body !== undefined ? [h("p", {}, h("strong", {}, "Body")), pre(String(req.body))] : h("p", { class: "muted" }, "No body."),
      h("p", {}, h("strong", {}, "Stated reason: "), reveal(String(req.purpose))),
    ),
    req.credential ? h("p", {}, `The kernel adds your connected key "${one(req.credential)}" to this request. The plugin never sees it.`) : null,
    h("p", { class: "muted" }, "opensignoff does not check marketing consent for web requests; if this sends a message to a person, check their consent yourself."),
  );
}

function itemView(item: ShellApprovalItem): VNode {
  const label = h("figcaption", {}, reveal(String(item?.label)));
  switch (item?.kind) {
    case "text":
      return h("figure", { class: "item" }, label, pre(String(item.text ?? "")));
    case "link":
      return h("figure", { class: "item" }, label, linkOrText(String(item.url)));
    case "diff":
      return h("figure", { class: "item" }, label, diffView(String(item.before ?? ""), String(item.after ?? "")));
    case "asset": {
      const shown = isStr(item.url) && /^\/(?![/\\])/.test(item.url);
      const isImage = shown && isStr(item.contentType) && IMAGE.test(item.contentType);
      return h(
        "figure",
        { class: "item" },
        label,
        isImage ? h("img", { src: item.url, alt: reveal(String(item.label)), class: "asset", referrerpolicy: "no-referrer" }) : null,
        shown
          ? h("p", {}, h("a", { href: item.url, target: "_blank", rel: "noopener noreferrer" }, `Open the full file (${reveal(String(item.contentType))})`))
          : errorBox("This file is not served by opensignoff, so it is not shown.", [reveal(String(item.url))]),
      );
    }
    default:
      return errorBox("Unknown item type.", [reveal(String((item as { kind?: unknown })?.kind))]);
  }
}

// http(s) links are links; anything else is shown as text only.
function linkOrText(url: string): VNode {
  const shown = reveal(url, { newlines: false });
  return isHttpUrl(url) && shown === url ? h("a", { href: url, target: "_blank", rel: "noopener noreferrer" }, url) : h("code", {}, shown);
}

// Lines with hidden characters are marked "!" and their characters shown as
// <U+XXXX> markers. A lone CR or U+2028 ends a line here, as it does for the
// TypeScript compiler, and is shown as a marker at the end of that line.
export function diffView(before: string, after: string): VNode {
  const lines = diffLines(before, after);
  if (!lines.some((l) => l.op !== "same")) return h("p", { class: "muted" }, "No change.");
  const flagged = lines.some((l) => hiddenChars(l.text, { newlines: false }).length);
  const line = (l: { op: string; text: string }) => {
    const flag = hiddenChars(l.text, { newlines: false }).length > 0;
    const body = `${l.op === "add" ? "+" : l.op === "del" ? "-" : " "}${flag ? "!" : " "} ${reveal(l.text, { newlines: false })}\n`;
    const cls = flag ? "flag" : null;
    return l.op === "add" ? h("ins", { class: cls }, body) : l.op === "del" ? h("del", { class: cls }, body) : h("span", { class: cls }, body);
  };
  return h(
    "div",
    {},
    flagged ? h("div", { class: "notice error", role: "alert" }, "Lines marked ! contain hidden characters (shown as <U+XXXX>). They can hide code or change the order in which text is displayed.") : null,
    h(
      "pre",
      { class: "diff" },
      hunks(lines).map((hunk) => (hunk.kind === "skip" ? h("span", { class: "skip" }, `... ${hunk.count} unchanged line${hunk.count === 1 ? "" : "s"} ...\n`) : hunk.lines.map(line))),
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
  // Public forms (contract 0.2): on an install every declared form, on an
  // upgrade the ones that are new or changed. removedForms are ids only.
  changedForms: string[];
  removedForms: string[];
  // Contract 0.3: transactional message classes, on an install every one,
  // on an upgrade the new or changed ones.
  changedMessageClasses: string[];
  // Contract 0.3: actions more roles may run than before (upgrades only).
  widenedRoles: string[];
  // Contract 0.3 (issue #177): emitted events whose read scopes the update
  // drops or loosens (upgrades only).
  loosenedEvents: string[];
  // Contract 0.4 (issue #168): contact fields, on an install every one, on
  // an upgrade the new or changed ones; removedFields are names only.
  changedFields: string[];
  removedFields: string[];
  // Contract 0.4 (issue #155): the provider description is new (every
  // install that has one), changed or removed.
  changedProvider: boolean;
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
    changedForms: formsOf(manifest).map((f) => f.id),
    removedForms: [],
    changedMessageClasses: classesOf(manifest).map((c) => c.name),
    widenedRoles: [],
    loosenedEvents: [],
    changedFields: fieldsOf(manifest).map((f) => f.name),
    removedFields: [],
    changedProvider: !!(manifest as { provider?: unknown } | undefined)?.provider,
    needsConsent: true,
  };
}

function pick(r: UpgradeReport) {
  const { addedScopes, removedScopes, addedHosts, addedCredentials, changedCredentials, addedSubscriptions, needsConsent } = r;
  return { addedScopes, removedScopes, addedHosts, addedCredentials, changedCredentials, addedSubscriptions, changedForms: r.changedForms ?? [], removedForms: r.removedForms ?? [], changedMessageClasses: r.changedMessageClasses ?? [], widenedRoles: r.widenedRoles ?? [], loosenedEvents: r.loosenedEvents ?? [], changedFields: r.changedFields ?? [], removedFields: r.removedFields ?? [], changedProvider: r.changedProvider ?? false, needsConsent };
}

// New permissions, websites, keys (new or sent somewhere new) and event
// subscriptions: everything the owner consents to again.
function bundleConsentCount(p: Extract<ApprovalPayload, { kind: "plugin_install" | "plugin_upgrade" }>): number {
  const c = bundleChanges(p.kind === "plugin_upgrade" ? p.installed : null, p.next);
  return consentLines(c.addedScopes).length + c.addedHosts.length + c.addedCredentials.length + c.changedCredentials.length + c.addedSubscriptions.length + c.changedForms.length + c.changedMessageClasses.length + c.widenedRoles.length + c.changedFields.length;
}

// Write scopes imply their read scope; the consent screen shows one line
// for the pair (docs/contract.md section 4).
export function consentLines(scopes: readonly string[]): string[] {
  const implied = new Set(scopes.flatMap((s) => SCOPE_BY_NAME.get(s)?.implies ?? []));
  return scopes.filter((s) => !implied.has(s));
}

// `affectedPages`: the live pages that place a form this update removes
// (from the kernel, issue #76).
export function bundleView(installed: BundleFiles | null, next: BundleFiles, rollback?: RollbackLabel, affectedPages: readonly AffectedPage[] = []): VNode {
  const c = bundleChanges(installed, next);
  const m = c.manifest;
  const sections: VNode[] = [];
  if (rollback) sections.push(rollbackNotice(rollback));

  if (!c.report.ok) {
    sections.push(errorBox("This bundle does not pass the contract validator.", c.report.errors.map((e) => reveal(`${e.code} ${e.file}${e.path ? " " + e.path : ""}: ${e.message}`))));
  }
  const hidden = hiddenLines(next);
  if (hidden.length) {
    sections.push(errorBox(`${hidden.length} line${hidden.length === 1 ? "" : "s"} of the new files contain hidden characters. They can hide code or reorder what is displayed.`, hidden));
  }
  if (m) {
    sections.push(
      h(
        "dl",
        { class: "meta" },
        h("dt", {}, "Plugin id in the bundle"),
        h("dd", {}, h("code", {}, reveal(String(m.name))), ` ${reveal(c.before ? `${c.before.version} to ${m.version}` : String(m.version))}`),
      ),
      byPlugin(
        "name, description and author from manifest.json",
        h(
          "dl",
          { class: "meta" },
          h("dt", {}, "Name"),
          h("dd", {}, reveal(String((m as { displayName?: unknown }).displayName ?? ""))),
          h("dt", {}, "Description"),
          h("dd", {}, reveal(String((m as { description?: unknown }).description ?? ""))),
          h("dt", {}, "Author"),
          h("dd", {}, reveal(String((m as { author?: { name?: unknown } }).author?.name ?? ""))),
        ),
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
      newLines.length
        ? h("ul", { class: "scopes" }, newLines.map((s) => scopeItem(s, m)))
        : c.changedForms.length || c.changedMessageClasses.length || c.changedFields.length || c.changedProvider
          ? h("p", { class: "muted" }, `No new permission scopes, but ${changedKinds(c)} changed. They need your consent: see below.`)
          : c.widenedRoles.length
            ? h("p", { class: "muted" }, "No new permission scopes, but more roles may run some actions. They need your consent: see Who may run its actions below.")
            : c.addedHosts.length + c.addedCredentials.length + c.changedCredentials.length + c.addedSubscriptions.length
              ? h("p", { class: "muted" }, "No new permission scopes, but websites, keys or events changed. They need your consent: see below.")
              : h("p", { class: "muted" }, "No new permissions."),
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
    type Cred = { name: string; description?: string; hosts: string[]; header?: string; scheme?: string };
    const creds = (m?.http?.credentials ?? []) as Cred[];
    const oldCreds = (c.before?.http?.credentials ?? []) as Cred[];
    const wireOf = (cr: Cred) => JSON.stringify(credentialWire(cr));
    // How the key travels (issue #14): the header and a placeholder, never
    // the key itself.
    const sentAs = (cr: Cred) => `${credentialWire(cr).header}: ${credentialPlaceholder(cr)}`;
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
                    ` sent to ${cr.hosts.join(", ")} as `,
                    h("code", {}, reveal(sentAs(cr))),
                    ". ",
                    byPlugin("what this key is for", reveal(String(cr.description ?? ""))),
                    installed && c.addedCredentials.includes(cr.name) ? h("span", { class: "badge state-pending" }, " new") : null,
                    c.changedCredentials.includes(cr.name) && cr.hosts.some((host) => !oldCreds.find((o) => o.name === cr.name)?.hosts.includes(host))
                      ? h("span", { class: "badge state-rejected" }, " now sent to a new website")
                      : null,
                    c.changedCredentials.includes(cr.name) && oldCreds.some((o) => o.name === cr.name && wireOf(o) !== wireOf(cr))
                      ? h("span", { class: "badge state-rejected" }, " now sent in a new header or form (was ", h("code", {}, reveal(sentAs(oldCreds.find((o) => o.name === cr.name)!))), ")")
                      : null,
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

  sections.push(...formsSections(c, m, installed !== null, affectedPages));
  sections.push(...messageClassSections(c, m, installed !== null));
  sections.push(...contactFieldSections(c, m, installed !== null));
  sections.push(...storeSections(c, m, installed !== null));
  sections.push(...providerSections(c, m, installed !== null));

  // Contract 0.3 (issue #22): who may run each action that limits it. An
  // update that lets more roles run an action needs consent again.
  const limited = (m?.actions ?? []).filter((a) => Array.isArray(a.roles));
  if (limited.length || c.widenedRoles.length) {
    sections.push(
      h(
        "section",
        { class: "consent" },
        h("h3", {}, "Who may run its actions"),
        h("p", { class: "muted" }, "Every other action may be run by anyone in the workspace."),
        h(
          "ul",
          {},
          (m?.actions ?? [])
            .filter((a) => Array.isArray(a.roles) || c.widenedRoles.includes(a.name))
            .map((a) =>
              h(
                "li",
                {},
                h("code", {}, reveal(a.name, { newlines: false })),
                `: ${Array.isArray(a.roles) ? a.roles.map((r) => ROLE_LABEL[r] ?? r).join(", ") : "everyone"}`,
                c.widenedRoles.includes(a.name) ? h("span", { class: "badge state-rejected" }, " now open to more roles") : null,
              ),
            ),
        ),
      ),
    );
  }

  // Contract 0.3 (issue #177): an update that drops or loosens the read
  // scopes of an event it emits lets plugins without them receive it again.
  if (c.loosenedEvents.length) {
    sections.push(
      h(
        "section",
        { class: "consent" },
        h("h3", {}, "Events it now shares more widely"),
        h("p", { class: "muted" }, "These events used to go only to plugins holding certain permissions. After this update, plugins without them receive the events again."),
        h("ul", {}, c.loosenedEvents.map((t) => h("li", {}, h("code", {}, reveal(t, { newlines: false })), " ", h("span", { class: "badge state-rejected" }, "now open to more plugins")))),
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

// "forms", "forms and contact details", ...: what changed besides scopes.
function changedKinds(c: BundleChanges): string {
  const kinds = [c.changedForms.length ? "forms" : "", c.changedMessageClasses.length ? "transactional messages" : "", c.changedFields.length ? "contact details" : "", c.changedProvider ? "the provider description" : ""].filter(Boolean);
  return kinds.length < 2 ? kinds.join("") : `${kinds.slice(0, -1).join(", ")} and ${kinds[kinds.length - 1]}`;
}

// Contract 0.4 (issue #155): a provider plugin's description, which the
// kernel carries out once an Owner picks it for a channel. Everything here
// but the kernel's own words is plugin text, shown as text.
const PROVIDER_SOURCE_WORDS: Record<string, string> = {
  to: "the recipient's address or number",
  text: "the message text (for email, with opensignoff's footer)",
  subject: "the subject",
  from: "your sender (Settings)",
  fromName: "your sender name (Settings)",
  replyTo: "your reply-to address (Settings)",
  unsubscribeUrl: "the person's unsubscribe link",
};
const PROVIDER_REASON_WORDS: Record<string, string> = {
  invalid_recipient: "the address or number was refused",
  rejected: "the message was refused",
  auth: "the key was not accepted",
  rate_limited: "a sending limit was reached",
  account: "a problem with the account there",
  unavailable: "the provider was unavailable (it may have been sent)",
};
function providerSections(c: BundleChanges, m: Manifest | undefined, upgrade: boolean): VNode[] {
  if (!c.changedProvider) return [];
  const p = (m as { provider?: unknown } | undefined)?.provider;
  if (!isObj(p)) {
    return [
      h(
        "section",
        { class: "consent provider" },
        h("h3", {}, "This update removes its provider description"),
        h("p", { class: "muted" }, "If it was picked to carry email or text messages, nothing is sent on that channel until an Owner picks a provider again in Settings."),
      ),
    ];
  }
  const one = (v: unknown) => reveal(String(v ?? ""), { newlines: false });
  const req = isObj(p.request) ? p.request : {};
  const fields = Array.isArray(req.fields) ? req.fields.filter(isObj) : [];
  const unsub = isObj(req.unsubscribe) ? req.unsubscribe : null;
  const errors = Array.isArray(p.errors) ? p.errors.filter(isObj) : [];
  const ev =isObj(p.events) ? p.events : null;
  const types = ev && Array.isArray(ev.types) ? ev.types.filter(isObj) : [];
  const channel = p.channel === "sms" ? "text messages" : "email";
  return [
    h(
      "section",
      { class: "consent provider" },
      h("h3", {}, upgrade ? `Its provider description changes (you consent to it again): ${channel}` : `It can carry your ${channel}`),
      h("p", { class: "muted" }, `Nothing is sent through it until an Owner picks it for ${channel} in Settings. Then every approved message on that channel goes to the endpoint below, after opensignoff checks consent, the suppression and do-not-contact lists and the daily limits. The plugin runs no code to send: opensignoff builds each request from this description.`),
      h("p", {}, "Endpoint: ", h("code", {}, one(req.method), " ", one(req.url)), isStr(req.credential) ? [" with the key ", h("code", {}, one(req.credential))] : " with no key", "."),
      h("h4", {}, "What leaves for it, field by field"),
      h(
        "ul",
        {},
        fields.map((f) => h("li", {}, h("code", {}, one(f.name)), ": ", isStr(f.from) ? (PROVIDER_SOURCE_WORDS[f.from] ?? one(f.from)) : byPlugin("a fixed value", h("code", {}, one(f.value))))),
      ),
      unsub
        ? h(
            "p",
            {},
            "For marketing email it also sends the one-click unsubscribe pair, filled in by opensignoff (the person's own https unsubscribe link and the fixed one-click text), as ",
            unsub.in === "headers" ? "request headers " : "body fields ",
            byPlugin("named", h("code", {}, one(unsub.listUnsubscribe))),
            " and ",
            byPlugin("named", h("code", {}, one(unsub.listUnsubscribePost))),
            ".",
          )
        : null,
      typeof p.dailyLimit === "number" ? h("p", {}, `At most ${p.dailyLimit} messages a day (UTC) through it; more wait for the next day.`) : null,
      errors.length ? [h("h4", {}, "How its refusals are read"), h("ul", {}, errors.map((e) => h("li", {}, `${one(e.status)}: ${PROVIDER_REASON_WORDS[String(e.reason)] ?? one(e.reason)}`)))] : null,
      ev
        ? [
            h("h4", {}, "Reports it may send back"),
            h("p", { class: "muted" }, "Signed reports posted to opensignoff. Only the type and the address are read; these put the address on the suppression list:"),
            h("ul", {}, types.map((t) => h("li", {}, h("code", {}, one(t.value)), `: ${t.event === "hard_bounce" ? "a hard bounce (nothing more is sent to it)" : t.event === "complaint" ? "a spam complaint (no more marketing email)" : "a STOP reply (no more marketing text messages)"}`))),
          ]
        : null,
    ),
  ];
}

// Contract 0.5 (docs/store.md section 5): what the plugin keeps in the
// store, shown at install, and on an update that adds, changes or removes
// any of it (validateUpgrade changedStore). Titles are plugin text.
function storeSections(c: BundleChanges, m: Manifest | undefined, upgrade: boolean): VNode[] {
  const store = (m as { store?: { kinds?: unknown; fields?: unknown } } | undefined)?.store;
  const changed = upgrade ? (c.report as { changedStore?: unknown } | undefined)?.changedStore === true : store !== undefined;
  if (!changed) return [];
  const one = (v: unknown) => reveal(String(v ?? ""), { newlines: false });
  const kinds = Array.isArray(store?.kinds) ? store!.kinds.filter((x): x is Record<string, unknown> => isObj(x)) : [];
  const fields = Array.isArray(store?.fields) ? store!.fields.filter((x): x is Record<string, unknown> => isObj(x)) : [];
  return [
    h(
      "section",
      { class: "consent store-decl" },
      h("h3", {}, upgrade ? "What it keeps in your store after this update (you consent to this again)" : "What it keeps in your store"),
      kinds.length ? [h("h4", {}, "Its own kinds of thing"), h("ul", {}, kinds.map((k) => h("li", {}, one(k.plural), " (", h("code", {}, one(k.name)), ")")))] : null,
      fields.length ? [h("h4", {}, "Details it adds to your things"), h("ul", {}, fields.map((f) => h("li", {}, one(f.title), " on each ", one(f.kind), " (", h("code", {}, one(f.name)), ")")))] : null,
      !kinds.length && !fields.length ? h("p", {}, "Nothing: this update removes what it kept in your store. Its values are kept with its data.") : null,
    ),
  ];
}

type FieldDecl = { name: string; title?: unknown; description?: unknown; type?: unknown; options?: unknown };
function fieldsOf(m: Manifest | undefined): FieldDecl[] {
  const f = (m as { contactFields?: unknown } | undefined)?.contactFields;
  return Array.isArray(f) ? f.filter((x): x is FieldDecl => isObj(x) && isStr(x.name)) : [];
}

const FIELD_TYPE_WORDS: Record<string, string> = { text: "text", number: "a number", boolean: "yes or no", date: "a date", choice: "one of" };

// Contract 0.4 (issue #168): the details the plugin keeps on contacts. A new
// or changed one needs consent. Values that no longer fit a changed type or
// options, and a removed field's values, are kept but no longer used (a
// rollback brings them back); they go with the plugin's data.
// Titles, descriptions and options are plugin text.
function contactFieldSections(c: BundleChanges, m: Manifest | undefined, upgrade: boolean): VNode[] {
  const shown = fieldsOf(m).filter((x) => c.changedFields.includes(x.name));
  const before = fieldsOf(c.before);
  const one = (v: unknown) => reveal(String(v ?? ""), { newlines: false });
  const out: VNode[] = [];
  if (shown.length) {
    out.push(
      h(
        "section",
        { class: "consent contact-fields" },
        h("h3", {}, upgrade ? "Contact details this update adds or changes (you consent to these again)" : "Details it keeps on your contacts"),
        h("p", { class: "muted" }, "Shown on each contact under this plugin's name. You can use them to pick contacts and fill in messages. The plugin can read and change only these details."),
        h(
          "ul",
          {},
          shown.map((x) => {
            const old = before.find((b) => b.name === x.name);
            const retyped = old !== undefined && (old.type !== x.type || (Array.isArray(old.options) && old.options.some((o) => !(Array.isArray(x.options) && x.options.includes(o)))));
            return h(
              "li",
              {},
              h("code", {}, one(x.name)),
              " ",
              byPlugin(
                "the detail's title, description and options",
                h("strong", {}, one(x.title)),
                `: ${FIELD_TYPE_WORDS[String(x.type)] ?? String(x.type)}`,
                Array.isArray(x.options) ? [" ", x.options.map((o, i) => [i ? ", " : "", h("code", {}, one(o))])] : null,
                x.description !== undefined ? [". ", reveal(String(x.description))] : null,
              ),
              old === undefined && upgrade ? h("span", { class: "badge state-pending" }, " new") : null,
              retyped ? h("span", { class: "badge state-rejected" }, " values that no longer fit are kept but no longer used") : null,
            );
          }),
        ),
      ),
    );
  }
  if (c.removedFields.length) {
    out.push(
      h(
        "section",
        { class: "consent contact-fields" },
        h("h3", {}, "Contact details this update removes"),
        h("p", { class: "muted" }, "Their values are kept but no longer shown or used. They are deleted with the plugin's data, or come back if a later version declares the detail again."),
        h("ul", {}, c.removedFields.map((n) => h("li", {}, h("code", {}, one(n)), " ", byPlugin("the detail's title", one(before.find((b) => b.name === n)?.title))))),
      ),
    );
  }
  return out;
}

type ClassDecl = { name: string; title?: unknown; description?: unknown };
function classesOf(m: Manifest | undefined): ClassDecl[] {
  const c = (m as { transactionalMessages?: unknown } | undefined)?.transactionalMessages;
  return Array.isArray(c) ? c.filter((x): x is ClassDecl => isObj(x) && isStr(x.name)) : [];
}

// Contract 0.3 (issue #161): the message classes the plugin may send without
// marketing consent. Approving the install approves them; a new or changed
// one in an update needs consent again. Title and description are plugin text.
function messageClassSections(c: BundleChanges, m: Manifest | undefined, upgrade: boolean): VNode[] {
  const shown = classesOf(m).filter((x) => c.changedMessageClasses.includes(x.name));
  if (!shown.length) return [];
  const one = (v: unknown) => reveal(String(v ?? ""), { newlines: false });
  return [
    h(
      "section",
      { class: "consent message-classes" },
      h("h3", {}, upgrade ? "Transactional messages this update adds or changes (you consent to these again)" : "Messages it may send without marketing consent (transactional)"),
      h("p", { class: "muted" }, "A message the plugin labels with one of these classes is sent without checking the contact's marketing consent. Every message still waits for your approval, and its card shows the class. Any other message is marketing and needs the contact's consent."),
      h("ul", {}, shown.map((x) => h("li", {}, h("code", {}, one(x.name)), " ", byPlugin("the class title and description", h("strong", {}, one(x.title)), ": ", reveal(String(x.description ?? "")))))),
    ),
  ];
}

export type FormDecl = { id: string; title?: unknown; submitLabel?: unknown; fields?: unknown; tags?: unknown; consent?: unknown; event?: unknown; thanksPath?: unknown };

function formsOf(m: Manifest | undefined): FormDecl[] {
  const f = (m as { public?: { forms?: unknown } } | undefined)?.public?.forms;
  return Array.isArray(f) ? f.filter((x): x is FormDecl => isObj(x) && isStr(x.id)) : [];
}

// Public forms: what visitors are asked for, which contact fields it fills,
// the consent text and the event. Everything but the ids is plugin text,
// shown as text in the plugin region (never as HTML).
function formsSections(c: BundleChanges, m: Manifest | undefined, upgrade: boolean, affectedPages: readonly AffectedPage[]): VNode[] {
  const shown = formsOf(m).filter((f) => c.changedForms.includes(f.id));
  const out: VNode[] = [];
  if (shown.length) {
    out.push(
      h(
        "section",
        { class: "consent forms" },
        h("h3", {}, upgrade ? "Forms this update adds or changes (you consent to these again)" : "Forms visitors can fill in on your public pages"),
        h("p", { class: "muted" }, "Each submission adds a new contact or fills in missing details of an existing one, without asking you first. Messages to those people still wait for your approval."),
        shown.map(formView),
      ),
    );
  }
  if (c.removedForms.length) {
    // The live pages that place them come from the kernel (affectedPages,
    // docs/kernel.md section 14). Paths and form ids only, as text.
    const one = (v: unknown) => reveal(String(v), { newlines: false });
    out.push(
      h(
        "section",
        { class: "consent forms" },
        h("h3", {}, "Forms this update removes"),
        h("p", { class: "muted" }, "Pages that place these forms will show \"This form is no longer available.\" and visitors can no longer submit them."),
        h("ul", {}, c.removedForms.map((id) => h("li", {}, h("code", {}, one(id)), upgrade ? h("span", { class: "badge state-rejected" }, " removed") : null))),
        affectedPages.length
          ? h(
              "div",
              { class: "notice error", role: "alert", id: "affected-pages" },
              h("strong", {}, `${affectedPages.length} live page${affectedPages.length === 1 ? " places" : "s place"} a form this update removes:`),
              h("ul", {}, affectedPages.map((pg) => h("li", {}, h("code", {}, one(pg.path)), ` (form${pg.forms.length === 1 ? "" : "s"} ${pg.forms.map(one).join(", ")})`))),
            )
          : h("p", { class: "muted" }, "No live page places these forms."),
      ),
    );
  }
  return out;
}

export function formView(f: FormDecl): VNode {
  const one = (v: unknown) => reveal(String(v ?? ""), { newlines: false });
  const fields = Array.isArray(f.fields) ? f.fields.filter(isObj) : [];
  const consent = isObj(f.consent) ? f.consent : null;
  const maps = fields.filter((x) => isStr(x.contactField)).map((x) => `${one(x.label)} fills the contact's ${one(x.contactField)}`);
  return h(
    "article",
    { class: "form-decl" },
    h("h4", {}, h("code", {}, one(f.id))),
    byPlugin(
      "this form's title, labels, consent text and event",
      h(
        "dl",
        { class: "meta" },
        h("dt", {}, "Title"),
        h("dd", {}, one(f.title)),
        h("dt", {}, "Submit button"),
        h("dd", {}, one(f.submitLabel)),
        h("dt", {}, "Fields"),
        h(
          "dd",
          {},
          h(
            "ul",
            {},
            fields.map((x) =>
              h(
                "li",
                {},
                one(x.label),
                ` (${one(x.type)}${x.required === true ? ", required" : ""}${isStr(x.contactField) ? `, fills contact ${one(x.contactField)}` : ""}${Array.isArray(x.options) ? `, options: ${x.options.map(one).join(" / ")}` : ""})`,
              ),
            ),
          ),
        ),
        h("dt", {}, "Contact fields filled"),
        h("dd", {}, maps.length ? maps.join("; ") : "none"),
        h("dt", {}, "Consent text"),
        h("dd", {}, consent ? h("pre", { class: "message" }, reveal(String(consent.text ?? ""))) : "none (no consent checkbox)"),
        consent
          ? [
              h("dt", {}, "Email confirmation (double opt-in)"),
              h(
                "dd",
                {},
                consent.doubleOptIn === false
                  ? "Off: a ticked box counts as consent at once."
                  : ["On: consent counts only after the person confirms it from an email opensignoff sends, which begins: ", h("pre", { class: "message" }, reveal(isStr(consent.confirmText) ? consent.confirmText : DEFAULT_CONFIRM_TEXT))],
              ),
            ]
          : null,
        h("dt", {}, "Event emitted"),
        h("dd", {}, isStr(f.event) ? h("code", {}, one(f.event)) : "none"),
        Array.isArray(f.tags) && f.tags.length ? [h("dt", {}, "Tags added"), h("dd", {}, f.tags.map(one).join(", "))] : null,
      ),
    ),
  );
}

// A rollback, in kernel words (issue #27). Data is never rolled back, and
// migrations are not reversed: the warning lists the ones the restored code
// was not written for.
export function rollbackNotice(r: RollbackLabel): VNode {
  const v = reveal(r.restoredVersion, { newlines: false });
  return h(
    "section",
    { class: "rollback" },
    h("p", { class: "notice" }, `This update is a rollback: it restores the code and screens of version ${v}. The plugin's data is not rolled back.`),
    r.newerMigrations.length
      ? h(
          "div",
          { class: "notice error", role: "alert" },
          h("p", {}, `${r.newerMigrations.length === 1 ? "This migration was added after version " + v + " and stays applied." : "These migrations were added after version " + v + " and stay applied."} The restored code was not written for the tables they changed: for example, a column added as NOT NULL makes the old code's inserts fail. Check the plugin after approving.`),
          h("ul", {}, r.newerMigrations.map((f) => h("li", {}, h("code", {}, reveal(f, { newlines: false }))))),
        )
      : h("p", { class: "muted" }, `No migration was added after version ${v}, so the restored code runs against the tables it was written for.`),
  );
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
    return "an address that is not valid";
  }
}
