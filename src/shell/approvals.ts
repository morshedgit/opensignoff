// The approval inbox. Each item shows what will actually happen if it is
// approved (CLAUDE.md risk 3, approval fatigue): the exact email and who gets
// it, the exact page, the exact HTTP request, the plugin's own items, or for
// an install or update the full file diff and the permission changes. There
// is no AI-written summary anywhere in this view.
//
// Kernel text and plugin text are kept apart. The card heading and the
// metadata are written by the shell from facts the kernel holds (plugin id,
// scope, kind, the requester's email, a rollback label). Every string the
// plugin wrote (titles, labels, display name, subject, text, request,
// purpose) sits inside a region labelled "Written by the plugin", so it
// cannot pass as kernel text. A sign-off a workspace user asked for (issue
// #27) has no plugin: its contents are labelled "Written by the requester".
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
// Issue #331: the list is summaries (GET /api/approvals): each ticket's
// line, who asked and when, never its payload. A card is built only when it
// is opened: its full ticket (GET /api/approvals/:id) is loaded then and kept
// while the card stays open; it is loaded again when the card is reopened,
// when the listed ticket changes (state or decision) and after a decision on
// it fails. Approve and the digest sent with the decision come only from
// that full ticket, never from a summary. A page's card shows the ticket
// without its document until the approver opens the page (Open the page),
// which loads it again with the document. The document itself is shown in
// frames the kernel serves (GET /api/approvals/:id/content, styled and
// without styles), with an empty `sandbox`: no script, no same origin.
//
// The "Requested by you" tab (issue #52) lists, read only, the sign-offs the
// signed-in user asked for and the sends their plugin actions queued, with
// their outcome. It never shows a decision form, even for a ticket the user
// could decide elsewhere; the kernel's decision route checks who may decide.
import { bundleAppearance } from "./appearance-view.ts";
import { ANY_TRIGGER_TEXT, CORE_EVENTS, SCOPES, knownTrigger, linkTrackingText, shareCardText, shareMinutesProblem, openTrackingText, triggerText, credentialPlaceholder, credentialWire, effectiveScopes, layoutWarnings, validateBundle, validateUpgrade, type Manifest, type UpgradeReport } from "../../contract/v0/validate.ts";
import { internalCardText, teamOf, templateProblem } from "../../contract/v0/internal.ts";
import type { ApprovalPayload, BundleFiles, CatalogLabel, Decision, EmailItemPayload, InternalItemPayload, KernelClient, PagePublishPayload, PluginReviewLabel, Requester, RollbackLabel, ShareItemPayload, ShellApproval, ShellApprovalItem, ShellApprovalSummary, UsedByEntry, UsesLossEntry, WorksWithEntry } from "./client.ts";
import { ROLE_LABEL } from "./account.ts";
import { errorBox, errorMessage, hostList, stateLabel } from "./common.ts";
import { diffLines, hunks, splitLines } from "./diff.ts";
import { filesProblem, filesView } from "./files-view.ts";
import { contractMismatch } from "./contract-check.ts";
import { payloadDigest } from "./digest.ts";
import { formatValue } from "./format.ts";
import type { FormatOptions } from "./format.ts";
import { h, hOn, type Child, type FormValues, type VNode, previewFrame } from "./vdom.ts";
import { hiddenChars, reveal } from "./visible.ts";
import { usedByChanges } from "./uses-words.ts";
import { bundleIcon } from "../../contract/v0/icon.ts";
import { footerText, type FooterOptions } from "../../contract/v0/footer.ts";
import { eventUses, eventValuesCardText, eventValueWords, exitWords, flowLimits, flowProblems, listSections, OWN_VALUES_TRUST, stepWords, type FrozenFlowSteps } from "../../contract/v0/flow.ts";
import { pluginIcon } from "./icon.ts";
import { askOf, askTitle } from "./ask.ts";
import { lines, screen, type Line } from "./arrange.ts";

// How many tickets the list shows at first, and at most (Show more).
const LIST_PAGE = 50;

// "pending" and "all" list what the user may decide; "requested" lists what
// they asked for, read only.
export type InboxFilter = "pending" | "all" | "requested";

export type InboxOptions = {
  client: KernelClient;
  onChange: () => void;
  format?: FormatOptions;
};

const SCOPE_BY_NAME = new Map(SCOPES.map((s) => [s.name, s]));
const DECISIONS = new Set<string>(["approve", "reject", "request_changes"]);
const PLUGIN_NAME = /^[a-z][a-z0-9-]{1,39}$/;
const METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const IMAGE = /^image\/(png|jpeg|gif|webp|avif|svg\+xml)$/;
// The gate tickets whose document the list leaves out: a page.
const GATE_KINDS = new Set(["page_publish"]);

// A page's card before the page is opened: the ticket without its document.
function isGateSummary(p: unknown): boolean {
  return isObj(p) && GATE_KINDS.has(p.kind as string) && !isStr(p.document);
}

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
  // Failed tickets whose notice was dismissed, so the single-card view does not
  // show it again (issue #447).
  readonly #dismissed = new Set<string>();
  // Pages the approver opened, and why loading a card failed on the last
  // render.
  readonly #open = new Set<string>();
  // How many pages the list shows (issue #331); Show more adds the next,
  // read from where the last ended, so every ticket can be reached.
  #pages = 1;
  #filter: InboxFilter | null = null;
  #loadFailed = new Map<string, string>();
  // Issue #260: the list shows each card as one line until it is opened;
  // the cards and the panels in them the person opened or closed, so a
  // render after a decision or an error leaves them as they were.
  readonly #lines = new Set<string>();
  readonly #panels = new Map<string, boolean>();
  // Issue #349: the outcome of a catalog request made from a card, by
  // "<approval id>:<plugin>".
  readonly #offerNotes = new Map<string, { text: string; error: boolean }>();

  constructor(opts: InboxOptions) {
    this.#opts = opts;
  }

  async render(filter: InboxFilter = "pending"): Promise<VNode> {
    if (filter !== this.#filter) {
      this.#filter = filter;
      this.#pages = 1;
    }
    const listed: ShellApprovalSummary[] = [];
    let more: string | null = null;
    try {
      const asked = filter === "requested" ? { state: "all" as const, view: "requested" as const, limit: LIST_PAGE } : { state: filter === "pending" ? ("pending" as const) : ("all" as const), limit: LIST_PAGE };
      let cursor: string | undefined;
      for (let n = 0; n < this.#pages; n++) {
        const page = await this.#opts.client.listApprovalPage({ ...asked, ...(cursor ? { cursor } : {}) });
        listed.push(...page.approvals);
        more = page.next;
        if (!more) break;
        cursor = more;
      }
    } catch (err) {
      return h("section", { class: "inbox" }, h("h1", {}, "Approvals"), errorBox("Could not load the approval queue.", [errorMessage(err)]));
    }
    const ids = new Set(listed.map((a) => a?.approvalId));
    for (const id of this.#open) if (!ids.has(id)) this.#open.delete(id);
    // Issue #331: only the open cards are loaded in full, side by side, on
    // every render, so an open card is never older than its line.
    const loadFailed = new Map<string, string>();
    const cards = await Promise.all(
      listed.map(async (s): Promise<{ s: ShellApprovalSummary; full: ShellApproval | null }> => {
        const id = s?.approvalId;
        if (typeof id !== "string" || !this.#isOpen(id)) return { s, full: null };
        try {
          const full = await this.#opts.client.getApproval(id);
          if (full?.approvalId === id) return { s, full };
          loadFailed.set(id, "The kernel answered with another approval.");
        } catch (err) {
          loadFailed.set(id, errorMessage(err));
        }
        return { s, full: null };
      }),
    );
    this.#loadFailed = loadFailed;
    this.#contract = contractMismatch(this.#opts.client.kernelContract());
    const shown = cards.map(({ s, full }) => ({ s, card: full ? this.#asShown(full) : null }));
    await this.#digests(shown.map((x) => x.card));
    const switcher = h(
      "nav",
      { class: "tabs", "aria-label": "Filter" },
      h("a", { href: "#/approvals", class: filter === "pending" ? "tab active" : "tab", "aria-current": filter === "pending" ? "page" : null }, "Waiting"),
      h("a", { href: "#/approvals/all", class: filter === "all" ? "tab active" : "tab", "aria-current": filter === "all" ? "page" : null }, "All"),
      h("a", { href: "#/approvals/requested", class: filter === "requested" ? "tab active" : "tab", "aria-current": filter === "requested" ? "page" : null }, "Requested by you"),
    );
    const readOnly = filter === "requested";
    const empty = filter === "pending" ? "Nothing is waiting for you." : filter === "requested" ? "You have not asked for any sign-offs, and no action you ran is waiting for one." : "No approvals yet.";
    return screen("approvals", { class: "inbox" }, {
      title: h("h1", {}, "Approvals"),
      _contract: this.#contract ? h("div", { class: "notice error", role: "alert" }, this.#contract) : null,
      _failed: [...this.#failed].map(([id, f]) => this.#failedNotice(id, f.title, f.failure, true)),
      tabs: switcher,
      list: [readOnly ? h("p", { class: "muted" }, "What you asked for, and the sends your actions asked for, with how they ended. You cannot decide them here.") : null,
      listed.length ? this.#list(shown, readOnly) : h("p", { class: "card empty" }, empty)],
      more: more
        ? hOn("button", { type: "button", id: "approvals-more" }, { click: () => this.more() }, "Show more")
        : null,
    });
  }

  // The open ones as cards; each run of closed ones is a list.
  #list(shown: readonly { s: ShellApprovalSummary; card: ShellApproval | null }[], readOnly: boolean): VNode[] {
    const out: VNode[] = [];
    let run: ShellApprovalSummary[] = [];
    const end = () => {
      if (run.length) out.push(lines("approvals", "list", run.map((a) => this.#line(a)), h("div", { class: "lines-own" }, run.map((a) => this.#lineCard(a)))));
      run = [];
    };
    for (const { s, card } of shown) {
      if (!card) run.push(s);
      else {
        end();
        out.push(this.#safeCard(card, readOnly));
      }
    }
    end();
    return out;
  }

  #line(a: ShellApprovalSummary): Line {
    const failure = failureView(a);
    let title: Child = "An approval";
    try {
      title = askTitle(a);
    } catch {
      // The kernel's own words, when its summary cannot be read.
    }
    const id = typeof a?.approvalId === "string" ? a.approvalId : null;
    return { title, text: failure ? "Approved, but it failed" : stateLabel(a.state), when: typeof a?.createdAt === "string" ? formatValue(a.createdAt, "datetime", this.#opts.format) : null, tone: failure || a.state === "rejected" || a.state === "expired" ? "bad" : a.state === "approved" ? "good" : a.state === "pending" ? "wait" : undefined, href: id ? `#/approvals/t/${encodeURIComponent(id)}` : null };
  }

  // The digest of each card's payload as shown, sent with a decision.
  async #digests(cards: readonly (ShellApproval | null)[]): Promise<void> {
    for (const id of this.#shown.keys()) if (!cards.some((c) => c?.approvalId === id)) this.#shown.delete(id);
    await Promise.all(
      cards.map(async (a) => {
        if (!a || typeof a.approvalId !== "string") return;
        // A page not opened yet: not shown in full, nothing to approve against.
        if (isGateSummary(a.payload)) return void this.#shown.delete(a.approvalId);
        try {
          this.#shown.set(a.approvalId, await payloadDigest(a.payload));
        } catch {
          this.#shown.delete(a.approvalId);
        }
      }),
    );
  }

  // The notice for an approved send that failed, with Dismiss. The list and the
  // single-card view both build it here (issue #447).
  #failedNotice(id: string, title: string, failure: FailureView, link: boolean): VNode {
    return hOn(
      "form",
      { class: "failed-notice", id: `failed-${id}` },
      { submit: () => { this.#failed.delete(id); this.#dismissed.add(id); this.#opts.onChange(); } },
      h("p", {}, h("strong", {}, reveal(title)), link ? [" ", h("a", { href: `#/approvals/t/${encodeURIComponent(id)}` }, "Open it")] : null),
      failureBox(failure),
      h("button", { type: "submit" }, "Dismiss"),
    );
  }

  // Issue #444: one ticket, opened by a link that names it (#/approvals/t/<id>).
  // The same card as in the list. One the kernel refuses or does not know shows
  // that answer, never another ticket.
  async renderOne(id: string): Promise<VNode> {
    const back = h("p", {}, h("a", { href: "#/approvals" }, "Back to the approval inbox"));
    let full: ShellApproval;
    try {
      full = await this.#opts.client.getApproval(id);
      if (full?.approvalId !== id) throw new Error("The kernel answered with another approval.");
    } catch (err) {
      return h("section", { class: "inbox", id: "approval-one" }, h("h1", {}, "Approval"), errorBox("Could not open this approval.", [errorMessage(err)]), back);
    }
    this.#contract = contractMismatch(this.#opts.client.kernelContract());
    const card = this.#asShown(full);
    await this.#digests([card]);
    const failure = failureView(full);
    const notice = failure && !this.#dismissed.has(id) ? this.#failedNotice(id, safeHeadline(full), failure, false) : null;
    return h("section", { class: "inbox", id: "approval-one" }, h("h1", {}, "Approval"), this.#contract ? h("div", { class: "notice error", role: "alert" }, this.#contract) : null, notice, this.#safeCard(card, false), back);
  }

  // Public so tests can drive it the same way the DOM applier does.
  more(): void {
    this.#pages++;
    this.#opts.onChange();
  }

  #isOpen(id: string): boolean {
    return this.#lines.has(id) || this.#errors.has(id) || this.#open.has(id);
  }

  // A page's card shows the ticket without its document until the page is
  // opened.
  #asShown(full: ShellApproval): ShellApproval {
    if (!isObj(full.payload) || !GATE_KINDS.has(full.payload.kind) || this.#open.has(full.approvalId)) return full;
    const { document: _d, ...rest } = full.payload as PagePublishPayload;
    return { ...full, payload: rest as ApprovalPayload };
  }

  // A ticket not opened (issue #331): its state and heading from the
  // summary. Opening it loads the full ticket and builds the card. One whose
  // full ticket could not be loaded stays open with the error.
  #lineCard(a: ShellApprovalSummary): VNode {
    const id = typeof a?.approvalId === "string" ? a.approvalId : null;
    if (!id) return h("article", { class: "card approval" }, errorBox("This approval cannot be shown.", ["It has no id."]));
    const failure = failureView(a);
    const failed = this.#loadFailed.get(id);
    let heading: Child[];
    try {
      heading = askTitle(a);
    } catch {
      heading = ["An approval"];
    }
    return h(
      "article",
      { class: "card approval", id: `approval-${id}` },
      hOn(
        "details",
        { class: "approval-line", id: `line-${id}`, open: this.#isOpen(id) },
        {
          toggle: (o) => {
            if (o && !this.#isOpen(id)) {
              this.#lines.add(id);
              this.#opts.onChange();
            } else if (!o) this.#lines.delete(id);
          },
        },
        h("summary", {}, h("span", { class: `badge state-${failure ? "rejected" : a.state}` }, failure ? "Approved, but it failed" : stateLabel(a.state)), " ", h("h2", {}, heading)),
        h(
          "div",
          { class: "approval-body" },
          failed
            ? [errorBox("The full request could not be loaded.", [failed]), hOn("button", { type: "button", class: "primary", id: `retry-${id}` }, { click: () => this.#opts.onChange() }, "Try again")]
            : this.#isOpen(id)
              ? h("p", { class: "muted" }, "Loading…")
              : null,
        ),
      ),
    );
  }

  // Opens a card as a click on its line does. For tests.
  openLine(approvalId: string): void {
    this.#lines.add(approvalId);
    this.#opts.onChange();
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
    const problems = this.#contract ? [...approvalProblems(a), this.#contract] : approvalProblems(a);
    // Bundles show their hidden characters in their own view.
    const hidden = ownHiddenRule(a.payload) ? [] : plainStrings(a.payload).flatMap((s) => hiddenChars(s));
    const summary = isGateSummary(a.payload);
    const gate = isObj(a.payload) && GATE_KINDS.has(a.payload.kind);
    const requester = isObj(a.requestedBy) ? a.requestedBy : null;
    // Who ran the plugin action that queued a gated send (issue #52).
    const runner = isObj(a.runBy) && isStr(a.runBy.userId) ? a.runBy : null;
    const failure = failureView(a);
    // Asked for directly by a workspace user (plugin "core", a reserved name),
    // not by a plugin action that a person ran.
    const direct = requester !== null && isCore(a);
    const id = a.approvalId;
    const fold: Fold = (key, line, ...content) => this.#panel(`${key}-${id}`, line, ...content);
    // Issue #260: the lead (what, to whom, from whom, the samples or the
    // document, every warning, the buttons) is always shown; the rest is in
    // panels that start closed. Approving never needs a panel opened.
    // Issue #350: an item that hands out links to files has the same parts.
    const email =
      a.payload?.kind === "email_item"
        ? itemSendParts(id, a.payload, fold)
        : a.payload?.kind === "share_item"
          ? shareItemParts(id, a.payload, String(a.plugin?.name ?? ""), fold)
          : a.payload?.kind === "internal_item"
            ? internalItemParts(id, a.payload, fold)
            : null;
    const runBy = requester && !direct ? requester : runner;
    const scopeText = a.scope ? `${a.scope}: ${SCOPE_BY_NAME.get(a.scope)?.title ?? "unknown scope"}` : "Kernel action (installing, updating or uninstalling a plugin, or adding a sender)";
    const pluginPanel = direct
      ? null
      : fold(
          "plugin",
          ["Plugin and permissions: ", h("code", {}, reveal(String(a.plugin.name))), a.scope ? ` (${a.scope})` : ""],
          h(
            "dl",
            { class: "meta" },
            h("dt", {}, "Plugin"),
            h("dd", {}, h("code", {}, reveal(String(a.plugin.name))), ` version ${reveal(String(a.plugin.version))}`),
            runBy ? [h("dt", {}, "Action run by"), h("dd", {}, requesterText(runBy))] : null,
            h("dt", {}, "Permission used"),
            h("dd", {}, scopeText),
          ),
          byPlugin("the name it shows for itself", h("p", {}, reveal(String(a.plugin.displayName)))),
        );
    const technical = fold(
      "technical",
      ["Technical details: requested ", h("time", { datetime: a.createdAt }, fmt(a.createdAt))],
      h(
        "dl",
        { class: "meta" },
        direct ? [h("dt", {}, "Permission used"), h("dd", {}, scopeText)] : null,
        h("dt", {}, "Approval"),
        h("dd", {}, h("code", {}, one(id))),
        h("dt", {}, "Requested"),
        h("dd", {}, h("time", { datetime: a.createdAt }, fmt(a.createdAt))),
        a.decidedAt ? [h("dt", {}, "Decided"), h("dd", {}, h("time", { datetime: a.decidedAt }, fmt(a.decidedAt)), a.decidedBy ? ` by ${a.decidedBy.userId}` : "")] : null,
        email?.technical,
      ),
    );
    const open = this.#lines.has(id) || this.#errors.has(id) || this.#open.has(id);
    const ask = askOf(a);
    // A plugin's files, permissions and what it takes with it are long: what
    // is new or risky in them is said above, and all of it is under Details.
    const folded = a.payload?.kind === "plugin_install" || a.payload?.kind === "plugin_upgrade" || a.payload?.kind === "plugin_uninstall";
    return h(
      "article",
      { class: "card approval", id: `approval-${id}` },
      hOn(
        "details",
        { class: "approval-line", id: `line-${id}`, open },
        { toggle: (o) => void (o ? this.#lines.add(id) : this.#lines.delete(id)) },
        h("summary", {}, h("span", { class: `badge state-${failure ? "rejected" : a.state}` }, failure ? "Approved, but it failed" : stateLabel(a.state)), " ", h("h2", {}, askTitle(a))),
        screen("approval", { class: "approval-body" }, {
          _failure: failure ? failureBox(failure) : null,
          _withdrawn: a.state === "withdrawn" ? h("p", { class: "notice" }, isStr(a.withdrawnReason) ? reveal(a.withdrawnReason) : "The kernel withdrew this request. Nothing was performed.") : null,
          _comment: a.comment ? h("dl", { class: "meta" }, h("dt", {}, "Approver's comment"), h("dd", {}, h("pre", { class: "quote" }, reveal(a.comment)))) : null,
          _hidden: hidden.length ? h("div", { class: "notice error", role: "alert" }, `This item contains ${hidden.length} hidden character${hidden.length === 1 ? "" : "s"} (${[...new Set(hidden)].join(", ")}), shown where they occur as markers.`) : null,
          // A person who asked for it, or ran the action, and is now disabled
          // bears on the decision: said in the open, not only under Details.
          _disabled:
            runBy?.disabled === true || (direct && requester.disabled === true)
              ? h("p", { class: "notice error", id: `disabled-${id}` }, direct ? "Requested by " : "Action run by ", requesterText(direct ? requester : runBy!), ".")
              : null,
          _readonly: readOnly && a.state === "pending" ? h("p", { class: "notice" }, "Waiting for a decision. You can follow it here, but not decide it.") : null,
          // Who asked bears on the answer: a person, or the plugin.
          ask: h("p", { class: "ask-line", id: `ask-${id}` }, ask.line, direct ? [" Asked by ", requesterText(requester), "."] : folded || isCore(a) ? null : ` Asked by the plugin ${one(a.plugin.name)}.`),
          risks: [
            ask.risks.length || ask.concerns?.length
              ? h("div", { class: "ask-risks", id: `risks-${id}` }, ask.heading ? h("h3", {}, ask.heading) : null, ask.risks.length ? h("ul", {}, ask.risks.map((r) => h("li", { class: r.bad ? "risk bad" : "risk" }, r.text))) : null, ask.concerns?.length ? [h("h3", {}, "Left open by the AI's review"), h("ul", {}, ask.concerns.map((c) => h("li", { class: "risk" }, c)))] : null)
              : null,
            a.state === "pending" && !readOnly ? this.#catalogOffers(a) : null,
          ],
          content: gate ? this.#gateView(a, summary) : email ? email.content : folded ? null : payloadView(a.payload, direct ? "requester" : "plugin", id),
          decision: [
            email && isObj(a.standing) && a.state !== "pending" ? this.#standingView(a, readOnly) : null,
            a.state === "pending" && !readOnly && !summary && problems.length ? errorBox("Approve is not offered because:", problems) : null,
            a.state === "pending" && !readOnly && !summary ? this.#decisionForm(a, problems.length === 0) : null,
          ],
          details: fold(
            "details",
            "Details",
            h("p", { class: "muted", id: `full-${id}` }, "In full: ", headlineNode(a), "."),
            direct ? h("dl", { class: "meta", id: `requested-by-${id}` }, h("dt", {}, "Requested by"), h("dd", {}, requesterText(requester))) : null,
            gate ? pageFacts(id, a.payload as PagePublishPayload) : email ? email.facts : folded ? payloadView(a.payload, "plugin", id) : null,
            email?.warnings,
            h("div", { class: "panels" }, email?.panels, pluginPanel, technical),
          ),
        }, { tag: "div" }),
      ),
    );
  }

  // A panel that folds (issue #260), closed until the person opens it, with
  // a closed line written from kernel facts. Its state lasts while the page
  // is open.
  #panel(id: string, line: Child, ...content: Child[]): VNode {
    return hOn("details", { class: "panel", id, open: this.#panels.get(id) === true }, { toggle: (o) => void this.#panels.set(id, o) }, h("summary", {}, line), h("div", { class: "panel-body" }, content));
  }

  // A page: what the ticket says, the document in frames, and a button that
  // loads the full ticket (or closes it again).
  #gateView(a: ShellApproval, summary: boolean): VNode {
    const failed = this.#loadFailed.get(a.approvalId);
    const p = a.payload as PagePublishPayload;
    return h(
      "div",
      {},
      pageView(a.approvalId, p, !summary),
      failed ? errorBox("The full request could not be loaded.", [failed]) : null,
      summary
        ? [
            hOn("button", { type: "button", class: "primary", id: `open-${a.approvalId}` }, { click: () => this.open(a.approvalId) }, failed ? "Try again" : a.state === "pending" ? "Open the page to review it" : "Open the page"),
            a.state === "pending" ? h("p", { class: "muted" }, "You decide after you have seen the page.") : null,
          ]
        : hOn("button", { type: "button", id: `close-${a.approvalId}` }, { click: () => this.close(a.approvalId) }, "Close it"),
    );
  }

  // A send approval after the decision: whether it still holds, how many
  // emails went out under it, and (for an Owner or a Marketer) Withdraw.
  #standingView(a: ShellApproval, readOnly: boolean): VNode {
    const s = a.standing!;
    const err = this.#errors.get(a.approvalId);
    const active = s.state === "active";
    // Issue #350: a share item gives out links; it sends no email.
    const share = a.payload?.kind === "share_item";
    const internal = a.payload?.kind === "internal_item";
    const label: Record<string, string> = { pending: "Waiting for a decision", active: share ? "Active: the plugin may give out links under it" : internal ? "Active: opensignoff tells your team each time the trigger fires" : "Active: the plugin may send under it", rejected: "Not approved", expired: "Expired", withdrawn: "Withdrawn", changed: "Ended: the item was changed", replaced: "Replaced by a newer approval" };
    const tally = share ? `. ${count(isCount(s.links) ? s.links : 0, "download link")} given out under it.` : internal ? `. ${count(s.sent, "email")} sent to your team under it.` : `. ${count(s.sent, "email")} sent under it.`;
    return h(
      "div",
      { class: "standing", id: `standing-${a.approvalId}` },
      h("dl", { class: "meta" }, h("dt", {}, "Now"), h("dd", {}, label[s.state] ?? one(s.state), tally), s.reason && !active ? [h("dt", {}, "Why"), h("dd", {}, reveal(String(s.reason)))] : null),
      active && !readOnly
        ? hOn(
            "form",
            { class: "decision", id: `withdraw-${a.approvalId}` },
            { submit: () => this.withdraw(a.approvalId), busy: "Withdrawing…" },
            err ? h("div", { class: "notice error", role: "alert" }, err.message) : null,
            h("button", { type: "submit", class: "danger" }, "Withdraw approval"),
            h("p", { class: "muted" }, share ? "Every link given out under it stops working at once, and no new one is given. Sharing again needs a new approval." : "Nothing more is sent under it, queued emails included. Sending again needs a new approval."),
          )
        : null,
    );
  }

  // Issue #349: on an install or update card, a button for each plugin it
  // works with that is not installed, the catalog has, and no install of it
  // waits for: it asks for that plugin's own install, a ticket of its own.
  #catalogOffers(a: ShellApproval): VNode | null {
    const p = a.payload;
    if ((p?.kind !== "plugin_install" && p?.kind !== "plugin_upgrade") || !isWorksWith(p.worksWith)) return null;
    const offers = p.worksWith.filter((u) => u.catalog && !u.installed && !u.waiting);
    const notes = p.worksWith.map((u) => [u.plugin, this.#offerNotes.get(`${a.approvalId}:${u.plugin}`)] as const).filter(([, n]) => n !== undefined);
    if (!offers.length && !notes.length) return null;
    return h(
      "div",
      { class: "catalog-offers", id: `catalog-offers-${a.approvalId}` },
      notes.map(([plugin, n]) => h("p", { class: n!.error ? "notice error" : "notice", role: n!.error ? "alert" : null, id: `catalog-offer-note-${plugin}` }, n!.text)),
      offers.length ? h("p", { class: "muted" }, "Each plugin is its own install, with its own sign-off in Approvals.") : null,
      offers.map((u) =>
        hOn("button", { type: "button", id: `catalog-offer-${u.plugin}` }, { click: () => this.requestFromCatalog(a.approvalId, u.plugin) }, `Request ${u.plugin} from the catalog too`),
      ),
    );
  }

  // Public so tests can drive it the same way the DOM applier does.
  async requestFromCatalog(approvalId: string, plugin: string): Promise<void> {
    const key = `${approvalId}:${plugin}`;
    try {
      await this.#opts.client.requestFromCatalog(plugin);
      this.#offerNotes.set(key, { text: `Requested ${plugin} from the catalog. Its install waits for its own sign-off in Approvals.`, error: false });
    } catch (err) {
      this.#offerNotes.set(key, { text: `Could not request ${plugin}: ${errorMessage(err)}`, error: true });
    }
    this.#opts.onChange();
  }

  // Public so tests can drive it the same way the DOM applier does.
  async withdraw(approvalId: string): Promise<void> {
    try {
      await this.#opts.client.withdraw(approvalId);
      this.#errors.delete(approvalId);
    } catch (err) {
      this.#errors.set(approvalId, { message: errorMessage(err), comment: "" });
    }
    this.#opts.onChange();
  }

  // Public so tests can drive them the same way the DOM applier does.
  open(approvalId: string): void {
    this.#open.add(approvalId);
    this.#opts.onChange();
  }

  close(approvalId: string): void {
    this.#open.delete(approvalId);
    this.#shown.delete(approvalId);
    this.#opts.onChange();
  }

  #decisionForm(a: ShellApproval, approvable: boolean): VNode {
    if (approvable) this.#noApprove.delete(a.approvalId);
    else this.#noApprove.add(a.approvalId);
    const err = this.#errors.get(a.approvalId);
    return hOn(
      "form",
      { class: "decision", id: `decide-${a.approvalId}` },
      { submit: (v) => this.decide(a.approvalId, v), busy: "Saving…" },
      err ? h("div", { class: "notice error", role: "alert" }, err.message) : null,
      h(
        "div",
        { class: "buttons" },
        approvable ? h("button", { type: "submit", name: "decision", value: "approve", class: "primary" }, "Approve") : null,
        h("button", { type: "submit", name: "decision", value: "request_changes" }, "Ask for changes"),
        h("button", { type: "submit", name: "decision", value: "reject", class: "danger" }, "Reject"),
      ),
      h(
        "details",
        { class: "fold", id: `say-${a.approvalId}`, open: err !== undefined },
        h("summary", {}, "Add a comment"),
        h("label", { for: `comment-${a.approvalId}`, class: "small muted" }, "To ask for changes, say what should change."),
        h("textarea", { id: `comment-${a.approvalId}`, name: "comment", rows: 2 }, err?.comment ?? ""),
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
        if (failure) {
          this.#dismissed.delete(approvalId);
          this.#failed.set(approvalId, { title: safeHeadline(done), failure });
        }
      } catch (err) {
        this.#errors.set(approvalId, { message: errorMessage(err), comment });
        // The ticket may have changed (409 approval.changed): the next
        // render loads it again.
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
export function failureView(a: Pick<ShellApprovalSummary, "failure">): FailureView | null {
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

// A region for text the plugin wrote. Styled apart (a border, a hatch and a label) so
// it cannot pass as kernel text.
export function byPlugin(what: string, ...content: Child[]): VNode {
  return byAuthor("plugin", what, ...content);
}

// The same region for an ad-hoc sign-off: the requester (through their AI
// client) wrote the title and the items, not opensignoff.
export function byAuthor(author: "plugin" | "requester" | "AI that asked", what: string, ...content: Child[]): VNode {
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

const one = (v: unknown) => reveal(String(v ?? ""), { newlines: false });
const count = (n: unknown, word: string) => `${Number(n).toLocaleString("en-US")} ${word}${Number(n) === 1 ? "" : "s"}`;

// The card heading, written by the shell from kernel facts (the kind of
// request, the plugin id, for HTTP the method and host, for a send the
// counts, purpose and sender), with the plugin's own words in it marked: a
// send's kind title and item name are { plugin } parts (issue #260), shown
// in a region labelled as the plugin's by headlineNode.
type HeadPart = string | { plugin: string };
// What a heading is written from: the ticket's line (a summary's or a full
// ticket's), its plugin and who asked.
type Headed = Pick<ShellApprovalSummary, "summary" | "plugin" | "requestedBy">;
export function headline(a: Headed): string {
  return headlineParts(a).map((x) => (typeof x === "string" ? x : x.plugin)).join("");
}

// The heading as nodes: plugin text inside a plugin-text region.
export function headlineNode(a: Headed): Child[] {
  return headlineParts(a).map((x) => (typeof x === "string" ? x : h("span", { class: "plugin-text inline", title: "Written by the plugin" }, x.plugin)));
}

function headlineParts(a: Headed): HeadPart[] {
  const out = headlineOf(a);
  return typeof out === "string" ? [out] : out;
}

function headlineOf(a: Headed): HeadPart[] | string {
  const p = a.summary;
  const who = `plugin ${one(a.plugin?.name)}`;
  switch (p?.kind) {
    case "email_item": {
      // Issue #260: what, to whom, how many, from whom, the purpose and when,
      // in one line.
      const what: HeadPart[] = [{ plugin: one(p.item?.kindTitle) }, ' "', { plugin: one(p.item?.name) }, '"'];
      const email = p.purpose === "marketing" || p.purpose === "transactional" ? `${p.purpose} email` : "email";
      const from = isObj(p.sender) ? `, from ${senderLine(p.sender)}` : "";
      if (p.on && isObj(p.flow)) return [...what, `: a flow of at most ${count(p.flow.maxEmails, email)} to each person per run (each time the trigger fires), started each time ${one(triggerText(p.on))}${from}, which opensignoff sends exactly as shown, requested by ${who}`];
      return [...what, p.on
        ? `: a ${email} to the person each time ${one(triggerText(p.on))}${from}, which the plugin may send each time it happens, requested by ${who}`
        : `: ${email} to ${count(p.recipients, "contact")}${from}, which the plugin may send once approved, requested by ${who}`];
    }
    // Issue #350: what, and that anyone given a link can download the files.
    case "share_item":
      return [{ plugin: one(p.item?.kindTitle) }, ' "', { plugin: one(p.item?.name) }, `": download links to ${count(p.files, "file")} for anyone the plugin gives one, requested by ${who}`];
    // Issue #367: what, who on the team, and when.
    case "internal_item": {
      const who2 = [p.addresses ? `${Number(p.addresses).toLocaleString("en-US")} address${Number(p.addresses) === 1 ? "" : "es"}` : "", ...(Array.isArray(p.roles) ? p.roles.map((r) => `every ${one(r)}`) : [])].filter(Boolean).join(", ");
      return [{ plugin: one(p.item?.kindTitle) }, ' "', { plugin: one(p.item?.name) }, `": an email to your team (${who2 || "no one"}) each time ${p.on ? one(triggerText(p.on)) : "its trigger fires"}, which opensignoff sends, requested by ${who}`];
    }
    case "page_publish":
      return `Publish the public page ${one(p.path)}, requested by ${who}`;
    case "http_send":
      return `${METHODS.has(p.method) ? p.method : "HTTP"} request to ${hostOf(String(p.url))}, requested by ${who}`;
    case "request":
      if (isObj(a.requestedBy) && a.plugin?.name === "core") {
        const r = a.requestedBy;
        return `Sign-off requested by workspace user ${r.email ? one(r.email) : one(r.userId)}${r.you ? " (you)" : ""}`;
      }
      return `Sign-off requested by ${who}`;
    case "plugin_install":
      return `Install ${who} version ${one(p.version ?? "?")}${p.keptData === "restore" ? ", restoring its kept data" : p.keptData === "clean" ? ", deleting its kept data" : ""}`;
    case "plugin_uninstall":
      return `Uninstall ${who} version ${one(p.fromVersion)}${p.deleteData === true ? " and delete its data" : ""}`;
    case "backup_destination":
      return p.destination === "plugin" ? `Keep encrypted backups with plugin ${one(p.plugin ?? "?")}, at ${one(p.target)}` : `Keep encrypted backups in this deploy's R2 bucket, under ${one(p.target)}`;
    case "sender_add":
      return [`Add the ${one(p.channel)} sender ${one(p.address)}${p.everyone ? ", for everyone" : ", for named users only"}${isObj(a.requestedBy) ? `, requested by ${a.requestedBy.email ? one(a.requestedBy.email) : one(a.requestedBy.userId)}${a.requestedBy.you ? " (you)" : ""}` : ""}`];
    case "plugin_upgrade":
      if (isObj(p.rollback)) {
        return `Roll back ${who}: restore the code of version ${one(p.rollback.restoredVersion)} as version ${one(p.version ?? "?")} (installed now: ${one(p.installedVersion ?? "?")})`;
      }
      return `Update ${who} from version ${one(p.installedVersion ?? "?")} to ${one(p.version ?? "?")}`;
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
const isCount = (v: unknown) => Number.isInteger(v) && (v as number) >= 0;

// Why Approve cannot be offered. Empty means every part of the approval has
// a known shape and is shown in full.
export function approvalProblems(a: ShellApproval): string[] {
  const out: string[] = [];
  if (!isObj(a.plugin) || !isStr(a.plugin.name) || !PLUGIN_NAME.test(a.plugin.name) || !isStr(a.plugin.version) || !isStr(a.plugin.displayName)) {
    out.push("The plugin's id, version or name is missing or not valid.");
  }
  if (a.requestedBy !== undefined) {
    const r = a.requestedBy as unknown;
    if (!isObj(r) || !isStr(r.userId) || typeof r.you !== "boolean") out.push("Who asked for this sign-off is not known.");
  }
  out.push(...payloadProblems(a.payload));
  // Bundles report hidden characters per line in payloadProblems.
  if (isObj(a.payload) && !ownHiddenRule(a.payload)) {
    const hidden = plainStrings(a.payload).flatMap((s) => hiddenChars(s));
    if (hidden.length) out.push(`The plugin's text contains ${hidden.length} hidden character${hidden.length === 1 ? "" : "s"} (${[...new Set(hidden)].join(", ")}). They can hide text or reorder what is displayed.`);
  }
  return out;
}

// Issues #276 and #308: a frozen trigger as the kernel makes it, one that
// reads in plain words.
const isTrigger = knownTrigger;

export function payloadProblems(p: ApprovalPayload): string[] {
  if (!isObj(p)) return ["The request is missing."];
  switch (p.kind) {
    case "email_item": {
      const b = p.business as unknown;
      const i = p.item as unknown;
      const out: string[] = [];
      if (!isObj(i) || !isStr(i.id) || !isStr(i.kind) || !isStr(i.kindTitle) || !isStr(i.name)) out.push("Which item this approves is not known.");
      if (p.purpose !== "marketing" && p.purpose !== "transactional") out.push("The purpose of the email is missing.");
      if (!Array.isArray(p.fields) || !p.fields.every((f) => isObj(f) && isStr(f.name) && isStr(f.title) && isStr(f.type))) out.push("The item's fields are not in a known shape.");
      if (!isObj(b) || !isStr(b.name) || !isStr(b.address)) out.push("The business name and address the footer carries are missing.");
      if (p.on !== null && !isTrigger(p.on)) out.push("The trigger it sends on is not known.");
      if (typeof p.trackClicks !== "boolean") out.push("Whether its links are tracked is not known.");
      if (typeof p.trackOpens !== "boolean") out.push("Whether its opens are tracked is not known.");
      if (typeof p.trackTransactional !== "boolean") out.push("Whether tracking on transactional email was on is not known.");
      const sn = p.sender as unknown;
      if (sn !== undefined && sn !== null && (!isObj(sn) || !isStr(sn.address) || !strOrNull(sn.name) || !strOrNull(sn.replyTo))) out.push("Who the email is sent from is not known.");
      if (p.senderChanged !== undefined) out.push("The sender this was asked with no longer holds. Ask again.");
      if (p.on === null && !isCount(p.missing)) out.push("How many in the audience were skipped is not known.");
      if (p.on === null && (!isCount(p.recipients) || (p.recipients as number) < 1 || !isCount(p.leftOut) || !Array.isArray(p.sample) || !p.sample.every((s) => isObj(s) && isStr(s.contactId) && strOrNull(s.name) && isStr(s.email)))) {
        out.push("Who gets the email is not known.");
      }
      const fp = filesProblem(p.files);
      if (fp) out.push(fp);
      // Issue #307: a flow is shown only when the app itself finds it well
      // formed and counts the same most emails per person as the kernel.
      if (p.flow !== undefined && p.flow !== null) {
        const f = p.flow as unknown;
        if (!isObj(f) || flowProblems(f.flow, { frozen: true }).length > 0) out.push("The flow it runs is not in a known shape.");
        else if (p.on === null) out.push("A flow without a trigger is not known.");
        else if (flowLimits(f.flow as FrozenFlowSteps)?.maxEmails !== f.maxEmails) out.push("The most emails one person can get does not match the flow.");
        // Issue #436: a flow with lists shows each provider and its preview.
        else {
          const lp = listsProblem(f, p.listsPreview) ?? eventsProblem(f);
          if (lp) out.push(lp);
        }
      }
      return out;
    }
    // Issue #350: every file is shown, at a known version.
    case "share_item": {
      const i = p.item as unknown;
      const out: string[] = [];
      if (!isObj(i) || !isStr(i.id) || !isStr(i.kind) || !isStr(i.kindTitle) || !isStr(i.name)) out.push("Which item this approves is not known.");
      if (!Array.isArray(p.fields) || !p.fields.every((f) => isObj(f) && isStr(f.name) && isStr(f.title) && isStr(f.type))) out.push("The item's fields are not in a known shape.");
      const share = p.share as unknown;
      if (!Array.isArray(share) || share.length === 0 || filesProblem(share) || !share.every((f) => isObj(f) && Number.isInteger(f.version) && (f.version as number) > 0 && isStr(f.field) && isStr(f.fieldTitle))) out.push("The files it would share are not in a known shape.");
      if (shareMinutesProblem(p.minutes)) out.push("How long each link works is not known.");
      return out;
    }
    // Issue #367: who is told, the email and the trigger, each in a shape
    // the app checks itself with the kernel's own rules.
    case "internal_item": {
      const i = p.item as unknown;
      const out: string[] = [];
      if (!isObj(i) || !isStr(i.id) || !isStr(i.kind) || !isStr(i.kindTitle) || !isStr(i.name)) out.push("Which item this approves is not known.");
      if (!Array.isArray(p.fields) || !p.fields.every((f) => isObj(f) && isStr(f.name) && isStr(f.title) && isStr(f.type))) out.push("The item's fields are not in a known shape.");
      if (p.purpose !== "internal") out.push("The purpose is not internal.");
      if (!isTrigger(p.on)) out.push("Its trigger is not one the app can put in plain words.");
      const team = teamOf(p.team);
      // The kernel froze it as teamOf gives it: the same list, nothing more.
      const t0 = p.team as unknown;
      if (typeof team === "string" || !isObj(t0) || JSON.stringify(team) !== JSON.stringify({ addresses: t0.addresses, roles: t0.roles })) out.push("Who is told is not in a known shape.");
      if (!Array.isArray(p.members) || !p.members.every((m) => isObj(m) && isStr(m.role) && isStr(m.name) && isStr(m.email))) out.push("Who holds each role is not in a known shape.");
      const t = p.template as unknown;
      if (!isObj(t) || templateProblem(t.subject, t.text)) out.push("The email is not in a known shape.");
      if (!isCount(p.perDay)) out.push("The daily limit is not known.");
      if (p.senderChanged !== undefined) out.push("The sender this was asked with no longer holds. Ask again.");
      const b = p.business as unknown;
      if (!isObj(b) || !isStr(b.name) || !isStr(b.address)) out.push("The business name and address in the footer are not known.");
      return out;
    }
    case "page_publish": {
      if (!isStr(p.document)) return ["Open it to review it before deciding."];
      const f = p.form as unknown;
      const r = p.replaces as unknown;
      const out: string[] = [];
      if (!isStr(p.path) || !isStr(p.title)) out.push("The page's address or title is missing.");
      if (!isObj(f) || !strOrNull(f.consentText) || !Array.isArray(f.tags) || !f.tags.every(isStr) || !strOrNull(f.thanksPath) || (f.keep !== undefined && (!Array.isArray(f.keep) || !f.keep.every((k) => isObj(k) && isStr(k.field) && (isStr(k.input) || isStr(k.param)))))) out.push("The page's form settings are not in a known shape.");
      if (r !== null && (!isObj(r) || !isStr(r.approvalId) || !isStr(r.plugin))) out.push("Whether this replaces a live page is not known.");
      const fp = filesProblem(p.files);
      if (fp) out.push(fp);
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
      const hidden = hiddenLines(p.next);
      // The review stands above the files, so its words are held to the same.
      if (p.review !== undefined) {
        if (!isReview(p.review)) out.push("The review that came with it is not in a known shape.");
        else if ([p.review.reviewer, p.review.summary, ...p.review.concerns.flatMap((c) => [c.concern, c.reason])].some((s) => hiddenChars(s).length)) out.push("The AI's review contains hidden characters. They can hide text or reorder what is displayed.");
      }
      if (hidden.length) out.push(`${hidden.length} line${hidden.length === 1 ? "" : "s"} of the new files contain hidden characters (marked with ! in the diff).`);
      if (p.kind === "plugin_install" && p.keptData !== undefined) out.push(...keptDataProblems(p.keptData));
      // Issue #349: read while the ticket waits.
      if (p.worksWith !== undefined && !isWorksWith(p.worksWith)) out.push("Which plugins it works with is not known.");
      if (p.kind === "plugin_upgrade" && p.usesLosses !== undefined && !isLosses(p.usesLosses)) out.push("What the update takes from the plugins that use it is not known.");
      // Issue #436.
      if (p.providedLists !== undefined && !isProvidedLists(p.providedLists)) out.push("The lists it provides are not in a known shape.");
      if (p.kind === "plugin_upgrade" && p.listEnds !== undefined && !isListEnds(p.listEnds)) out.push("Which automations the update ends is not known.");
      return out;
    }
    case "plugin_uninstall": {
      if (!isStr(p.fromVersion) || typeof p.deleteData !== "boolean" || typeof p.keepDays !== "number") return ["The uninstall request is incomplete."];
      if (!Array.isArray(p.livePages) || !p.livePages.every(isStr) || typeof p.pendingTickets !== "number" || typeof p.runningWorkflows !== "number" || !Array.isArray(p.credentials) || !p.credentials.every(isStr)) {
        return ["What the uninstall would stop is not known."];
      }
      if ((p as { listEnds?: unknown }).listEnds !== undefined && !isListEnds((p as { listEnds?: unknown }).listEnds)) return ["Which automations the uninstall ends is not known."];
      if (p.usedBy !== undefined && !isUsedBy(p.usedBy)) return ["Which installed plugins use it is not known."];
      if (p.sameVersion !== true) return [`The installed version changed after this uninstall was asked for (installed now: ${one(p.installedVersion ?? "none")}). Reject it and ask again.`];
      return [];
    }
    case "sender_add": {
      const out: string[] = [];
      if (!isStr(p.channel) || !isStr(p.address) || !isStr(p.domain) || !strOrNull(p.name) || !strOrNull(p.replyTo)) out.push("The sender to add is not known.");
      if (p.users !== null && (!Array.isArray(p.users) || !p.users.every((u) => isObj(u) && isStr(u.id) && strOrNull(u.email)))) out.push("Whom the sender is limited to is not known.");
      if (!isStr(p.checkedText)) out.push("How the sender's domain was checked is not known.");
      return out;
    }
    case "backup_destination": {
      if ((p.destination !== "r2" && p.destination !== "plugin") || !isStr(p.target) || !Array.isArray(p.hosts) || !p.hosts.every(isStr)) return ["Where the backups would be kept is not known."];
      if (p.destination === "plugin" && (!isStr(p.plugin) || !isStr(p.version))) return ["Which plugin would keep the backups is not known."];
      if (p.sameAsInstalled === false) return ["The plugin changed after this was asked for (its version or its web addresses). Reject it and ask again."];
      return [];
    }
    default:
      return [`Unknown kind of request: ${one((p as { kind?: unknown }).kind)}.`];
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
      return [`unknown kind of item: ${one(item.kind)}.`];
  }
}

function isCatalog(v: unknown): v is CatalogLabel {
  return isObj(v) && isStr(v.version) && typeof v.replacesOwn === "boolean" && (v.basedOn === null || isStr(v.basedOn));
}

function isReview(v: unknown): v is PluginReviewLabel {
  return isObj(v) && isStr(v.reviewer) && isStr(v.summary) && typeof v.sawPictures === "boolean" && Array.isArray(v.concerns) && v.concerns.every((c) => isObj(c) && isStr(c.concern) && isStr(c.reason) && typeof c.principle === "number");
}

// The review that came with a plugin (docs/playbooks/review-a-plugin.md):
// who did it, whether they saw the screens, and what is still open. The words
// are the AI's, so they stand in the region that marks text opensignoff did not
// write, under a heading that says whose they are. A plugin asked for
// without one (from the terminal, or by an older release) says nothing.
function reviewNotice(r: PluginReviewLabel): VNode {
  const t = (s: string) => reveal(s, { newlines: false });
  const n = r.concerns.length;
  return h(
    "section",
    { class: "plugin-review", id: "plugin-review" },
    h("h3", {}, `The AI's review: ${n === 0 ? "no concerns left" : n === 1 ? "one concern left" : `${n} concerns left`}`),
    r.sawPictures ? null : h("p", { class: "notice" }, "The reviewer did not see the screens, only the files."),
    byAuthor(
      "AI that asked",
      "what its review says. opensignoff has not checked it",
      h("p", {}, t(r.summary)),
      n ? h("ul", {}, r.concerns.map((c) => h("li", {}, h("strong", {}, t(c.concern)), h("p", { class: "muted" }, "Why it stays: ", t(c.reason))))) : null,
      h("p", { class: "small" }, "Reviewed by: ", t(r.reviewer)),
    ),
  );
}

// Issue #343: an install or upgrade from the plugin catalog, in the kernel's
// words. When it replaces the workspace's own version it says plainly that
// the workspace's changes are lost; the files below show each difference.
function catalogNotice(c: CatalogLabel): VNode {
  const v = reveal(c.version, { newlines: false });
  return h(
    "section",
    { class: "catalog-notice", id: "catalog-notice" },
    h("p", { class: "notice" }, `From the opensignoff catalog: version ${v}, as shipped with this release of opensignoff.`),
    c.replacesOwn
      ? h(
          "p",
          { class: "notice error", role: "alert" },
          `This replaces the workspace's own version of the plugin${c.basedOn ? `, based on catalog version ${reveal(c.basedOn, { newlines: false })}` : ""}. Approving replaces its code, pages and settings with the catalog's, so any change made in this workspace is lost: the files below show every difference. Its data is kept, and Rollback can restore the earlier code.`,
        )
      : null,
  );
}

// Issue #349: plugin dependencies, as the kernel reads them.
const isStrList = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);
function isWorksWith(v: unknown): v is WorksWithEntry[] {
  return Array.isArray(v) && v.every((u) => isObj(u) && isStr(u.plugin) && PLUGIN_NAME.test(u.plugin) && strOrNull(u.displayName) && typeof u.installed === "boolean" && strOrNull(u.version) && typeof u.required === "boolean" && isStrList(u.kinds) && isStrList(u.events) && typeof u.catalog === "boolean" && typeof u.waiting === "boolean");
}
const isUsedByEntry = (u: unknown): u is UsedByEntry => isObj(u) && isStr(u.plugin) && PLUGIN_NAME.test(u.plugin) && isStr(u.displayName) && typeof u.required === "boolean" && isStrList(u.kinds) && isStrList(u.events);
const isUsedBy = (v: unknown): v is UsedByEntry[] => Array.isArray(v) && v.every(isUsedByEntry);
const isLosses = (v: unknown): v is UsesLossEntry[] => Array.isArray(v) && v.every((u) => isUsedByEntry(u) && Array.isArray((u as Record<string, unknown>).fields) && ((u as Record<string, unknown>).fields as unknown[]).every((f) => isObj(f) && isStr(f.kind) && isStr(f.field)));
const nameList = (xs: readonly string[]) => xs.map((x, i) => [i ? ", " : "", h("code", {}, one(x))]);

// What a plugin uses of another, in a line: its kinds and events.
function usesWhat(kinds: readonly string[], events: readonly string[]): Child[] {
  const parts: Child[] = [];
  if (kinds.length) parts.push(kinds.length === 1 ? "the kind " : "the kinds ", nameList(kinds));
  if (events.length) parts.push(kinds.length ? "; " : "", events.length === 1 ? "the event " : "the events ", nameList(events));
  return parts;
}

// A plugin by its id, with the name it shows for itself (plugin text).
const pluginNamed = (plugin: string, displayName: string | null): Child[] => (displayName && displayName !== plugin ? [one(displayName), " (", h("code", {}, one(plugin)), ")"] : [h("code", {}, one(plugin))]);

// The install and update cards' "Works with": each plugin it uses, whether
// it is installed and whether it is required. A required one that is not
// installed is said plainly; the install is still allowed.
// Issue #436: the lists a plugin provides other plugins' emails, and on an
// update the automations whose approval it ends because a list they show
// changes or goes.
type ProvidedList = { list: string; title: string; fields: { name: string; type: string }[] };
const isProvidedLists = (v: unknown): v is ProvidedList[] => Array.isArray(v) && v.every((l) => isObj(l) && isStr(l.list) && isStr(l.title) && Array.isArray(l.fields) && l.fields.every((f) => isObj(f) && isStr(f.name) && isStr(f.type)));
type ListEnd = { approvalId: string; plugin: string; list: string };
const isListEnds = (v: unknown): v is ListEnd[] => Array.isArray(v) && v.every((x) => isObj(x) && isStr(x.approvalId) && isStr(x.plugin) && isStr(x.list));
export function providedListsView(lists: unknown, ends: unknown, what: "update" | "uninstall" = "update"): VNode | null {
  const ls = isProvidedLists(lists) ? lists : [];
  const es = isListEnds(ends) ? ends : [];
  if (!ls.length && !es.length) return null;
  return h(
    "div",
    { class: "provided-lists", id: "provided-lists" },
    ls.map((l) =>
      h("p", { class: "notice" }, "Its list ", h("strong", {}, one(l.title)), " (", h("code", {}, one(l.list)), `; ${l.fields.map((f) => `${f.name} (${f.type})`).join(", ")}) can appear in other plugins' automation emails, each approved on its own.`),
    ),
    es.length
      ? h(
          "div",
          { class: "notice", id: "list-ends" },
          h("p", {}, `This ${what} ends ${count(es.length, "automation approval")}, because a list ${es.length === 1 ? "it shows" : "they show"} changes or goes; each needs a new sign-off:`),
          h("ul", {}, es.map((e) => h("li", {}, "plugin ", one(e.plugin), ", list ", h("code", {}, one(e.list)), " (approval ", h("code", {}, e.approvalId), ")"))),
        )
      : null,
  );
}

export function worksWithView(list: readonly WorksWithEntry[]): VNode | null {
  if (!list.length) return null;
  const missing = list.filter((u) => u.required && !u.installed);
  return h(
    "section",
    { class: "works-with", id: "works-with" },
    h("h3", {}, "Works with"),
    missing.length
      ? h(
          "p",
          { class: "notice error", role: "alert", id: "works-with-missing" },
          `Required and not installed: ${missing.map((u) => u.plugin).join(", ")}. This plugin cannot do its job until ${missing.length === 1 ? "that plugin is" : "those plugins are"} installed too. You can still approve this first: the order does not matter.`,
        )
      : null,
    h(
      "ul",
      {},
      list.map((u) =>
        h(
          "li",
          { id: `works-with-${u.plugin}`, class: u.required && !u.installed ? "flag" : null },
          pluginNamed(u.plugin, u.displayName),
          ": ",
          u.installed ? `installed${u.version ? ` (version ${one(u.version)})` : ""}` : u.waiting ? "not installed; its install waits for sign-off" : "not installed",
          u.required ? ", required" : ", optional",
          u.kinds.length || u.events.length ? [". It uses ", usesWhat(u.kinds, u.events)] : "",
          ".",
        ),
      ),
    ),
  );
}

// Issue #349: a plugin's "Works with" and "Used by" line, on its own page and
// on the Catalog. Entries that are not in a known shape are left out.
type RelationEntry = { plugin: string; displayName: string | null; required: boolean; installed?: boolean };
const isRelation = (u: unknown): u is RelationEntry => isObj(u) && isStr(u.plugin) && PLUGIN_NAME.test(u.plugin) && strOrNull(u.displayName) && typeof u.required === "boolean" && (u.installed === undefined || typeof u.installed === "boolean");
export function relationsLine(id: string, worksWith: unknown, usedBy: unknown): VNode | null {
  const works = Array.isArray(worksWith) ? worksWith.filter(isRelation) : [];
  const users = Array.isArray(usedBy) ? usedBy.filter(isRelation) : [];
  if (!works.length && !users.length) return null;
  const item = (u: RelationEntry, notes: string[]) => [pluginNamed(u.plugin, u.displayName), notes.length ? ` (${notes.join(", ")})` : ""];
  return h(
    "p",
    { class: "muted relations", id },
    works.length ? ["Works with: ", works.map((u, i) => [i ? ", " : "", item(u, [u.installed ? "installed" : "not installed", ...(u.required ? ["required"] : [])])]), "."] : null,
    users.length ? [works.length ? " " : "", "Used by: ", users.map((u, i) => [i ? ", " : "", item(u, [...(u.required ? ["requires it"] : []), ...(u.installed === false ? ["not installed"] : [])])]), "."] : null,
  );
}

// The update card: what the installed plugins that use this one lose.
function usesLossesView(list: readonly UsesLossEntry[]): VNode | null {
  if (!list.length) return null;
  return h(
    "section",
    { class: "uses-losses", id: "uses-losses" },
    h("p", { class: "notice error", role: "alert" }, "This update removes what other installed plugins use. What they already had approved keeps its frozen copies; from now on they cannot find what is removed."),
    h(
      "ul",
      {},
      list.map((u) =>
        h(
          "li",
          { id: `uses-loss-${u.plugin}` },
          pluginNamed(u.plugin, u.displayName),
          u.required ? " (requires this plugin)" : "",
          " loses ",
          [
            ...u.kinds.map((k) => ["the kind ", h("code", {}, one(k))]),
            ...u.fields.map((f) => ["the field ", h("code", {}, one(f.field)), " of ", h("code", {}, one(f.kind)), " (removed or renamed)"]),
            ...u.events.map((e) => ["the event ", h("code", {}, one(e))]),
          ].map((part, i) => [i ? "; " : "", part]),
          ".",
        ),
      ),
    ),
  );
}

// The uninstall card: the installed plugins that use this one. A plugin that
// requires it is said first, before the Owner confirms.
function usedByView(list: readonly UsedByEntry[]): VNode | null {
  if (!list.length) return null;
  const required = list.filter((u) => u.required);
  return h(
    "section",
    { class: "used-by", id: "used-by" },
    required.length
      ? h("p", { class: "notice error", role: "alert", id: "used-by-required" }, `Required by ${required.map((u) => u.plugin).join(", ")}: ${required.length === 1 ? "that plugin cannot do its" : "those plugins cannot do their"} job without this one.`)
      : null,
    h("p", {}, "Installed plugins that use it:"),
    h(
      "ul",
      {},
      list.map((u) => h("li", { id: `used-by-${u.plugin}` }, pluginNamed(u.plugin, u.displayName), u.required ? " (requires it)" : "", u.kinds.length || u.events.length ? [": ", usesWhat(u.kinds, u.events)] : "")),
    ),
    h("p", {}, usedByChanges(list)),
  );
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
  return kind === "plugin_install" || kind === "plugin_upgrade";
}

// Every string inside a JSON value, keys included, except an email's or a
// page's `document`: that is HTML shown as it renders, in a frame, and a
// hidden character in it does not withhold Approve. Every other string (the
// subject, the text version, the title, the path) is checked.
function plainStrings(v: unknown): string[] {
  if (typeof v === "string") return [v];
  if (Array.isArray(v)) return v.flatMap(plainStrings);
  if (isObj(v)) return Object.entries(v).flatMap(([k, x]) => (k === "document" && GATE_KINDS.has(v.kind as string) ? [] : [k, ...plainStrings(x)]));
  return [];
}

// ------------------------------------------------------------------ payloads

// `approvalId`: the ticket, so an install or upgrade card can show the
// bundle's icon from the kernel (issue #270).
export function payloadView(p: ApprovalPayload, author: "plugin" | "requester" = "plugin", approvalId?: string): VNode {
  switch (p?.kind) {
    case "http_send":
      return httpSendView(p.request);
    case "request":
      return h(
        "div",
        { class: "payload" },
        byAuthor(author, "the title, labels and contents below", h("h3", { class: "plugin-title" }, reveal(String(p.title))), (Array.isArray(p.items) ? p.items : []).map(itemView)),
      );
    case "plugin_install": {
      const works = isWorksWith(p.worksWith) ? worksWithView(p.worksWith) : null;
      const lists = providedListsView(p.providedLists, undefined);
      const view = isObj(p.keptData) || works || lists ? h("div", {}, isObj(p.keptData) ? keptDataView(p.keptData) : null, works, lists, bundleView(null, p.next, undefined, approvalId)) : bundleView(null, p.next, undefined, approvalId);
      return isCatalog(p.catalog) || isReview(p.review) ? h("div", {}, isCatalog(p.catalog) ? catalogNotice(p.catalog) : null, isReview(p.review) ? reviewNotice(p.review) : null, view) : view;
    }
    case "plugin_uninstall":
      return uninstallView(p);
    case "sender_add":
      return senderAddView(p);
    case "backup_destination":
      return backupDestinationView(p);
    case "plugin_upgrade": {
      const s = isObj(p.sendApprovals) && isCount(p.sendApprovals.stay) && isCount(p.sendApprovals.end) ? p.sendApprovals : null;
      const bundle = bundleView(p.installed, p.next, isRollback(p.rollback) ? p.rollback : undefined, approvalId);
      // Issue #349: what the plugins that use it lose, then what it uses.
      const losses = isLosses(p.usesLosses) ? usesLossesView(p.usesLosses) : null;
      const works = isWorksWith(p.worksWith) ? worksWithView(p.worksWith) : null;
      const lists = providedListsView(p.providedLists, p.listEnds);
      const files = losses || works || lists ? h("div", {}, losses, works, lists, bundle) : bundle;
      const view = isCatalog(p.catalog) || isReview(p.review) ? h("div", {}, isCatalog(p.catalog) ? catalogNotice(p.catalog) : null, isReview(p.review) ? reviewNotice(p.review) : null, files) : files;
      if (!s || s.stay + s.end === 0) return view;
      return h(
        "div",
        {},
        h(
          "p",
          { class: "notice", id: "send-approvals" },
          `${count(s.stay, "send approval")} of this plugin ${s.stay === 1 ? "stays" : "stay"} active under the new code: it may go on emailing the people approved for them, with no new sign-off.`,
          s.end ? ` ${count(s.end, "send approval")} ${s.end === 1 ? "ends" : "end"}, with any emails still waiting, because the new code no longer declares that kind with approval or no longer holds gate.send.` : "",
        ),
        view,
      );
    }
    default:
      return errorBox("Unknown approval type. It cannot be shown.", [reveal(String((p as { kind?: unknown })?.kind))]);
  }
}

// The document a gate ticket asks to send or publish, in a frame the kernel
// serves under a CSP with `sandbox`; previewFrame sets an empty `sandbox` on
// the frame too (no script, no same origin).
function contentFrame(approvalId: string, bare: boolean, title: string, cls: string): VNode {
  return previewFrame(`/api/approvals/${encodeURIComponent(approvalId)}/content${bare ? "/bare" : ""}`, title, cls);
}

// A panel maker: an id, the closed line, the contents (issue #260). The
// inbox keeps each panel's state; payloadView, shown on its own, folds
// without keeping any.
// A send's card in parts: `content` is what goes out, in the open; `facts` and
// the rest go under Details. `lead` is both.
export type SendParts = { lead: VNode; facts: Child; content: Child; warnings: VNode; panels: VNode[]; technical: Child };
export type Fold = (id: string, line: Child, ...content: Child[]) => VNode;
const statelessFold: Fold = (id, line, ...content) => h("details", { class: "panel", id }, h("summary", {}, line), h("div", { class: "panel-body" }, content));

// Who an email goes from, as one line: "Name <address>" or the address.
// Issue #219: the kernel's words when the sender this ticket froze no longer
// holds. It is part of the card, so approving the old view is refused.
const senderChangedNote = (approvalId: string, p: Record<string, unknown>): VNode | null =>
  typeof p.senderChanged === "string" ? h("div", { class: "notice", id: `sender-changed-${approvalId}` }, h("p", {}, h("strong", {}, "The sender changed since this was asked: "), reveal(p.senderChanged), " Approving this does not send under it.")) : null;

function senderLine(s: Record<string, unknown>): string {
  return s.name === null || s.name === undefined ? one(s.address) : `${one(s.name)} <${one(s.address)}>`;
}

// gate.send: one item of a plugin's approvable kind (issue #260, summary
// first). The lead, always shown: what approving lets the plugin do, the
// purpose and the sender, and the plugin's samples in a sealed frame, large.
// The warnings, always shown: the trust sentence, who is left out or
// skipped, that a change ends it. The panels, closed: Recipients (the first
// few and the audience search), Content (the fields the kind lists and the
// footer), and the item's ids for Technical details. The plugin renders each
// person's email; the kernel adds the footer and checks each person when it
// goes.
// Issue #307: a flow, whole: each step in the kernel's plain words (the step
// ids, subjects, tags and values are the plugin's), every email in full (the
// subject, the text, and the HTML in a sealed frame), and when a person's run
// stops. payloadProblems has checked its shape.
type FrozenListView = { plugin: string; name: string; title: string; fields: { name: string; type: string }[]; max: number; action: string; count: number };
const frozenListsShape = (v: unknown): v is FrozenListView[] =>
  Array.isArray(v) &&
  v.every((l) => isObj(l) && isStr(l.plugin) && isStr(l.name) && isStr(l.title) && isStr(l.action) && typeof l.max === "number" && typeof l.count === "number" && Array.isArray(l.fields) && l.fields.every((f) => isObj(f) && isStr(f.name) && isStr(f.type)));
const listsPreviewShape = (v: unknown, refs: readonly string[]): v is Record<string, { items: Record<string, string>[]; readAt: string; scopes: string[] }> =>
  isObj(v) &&
  refs.every((r) => isObj(v[r]) && isStr(v[r].readAt) && Array.isArray(v[r].scopes) && (v[r].scopes as unknown[]).every(isStr) && Array.isArray(v[r].items) && (v[r].items as unknown[]).every((x) => isObj(x) && Object.values(x).every(isStr)));
// Whether a flow card's lists are as the app can show them: each list the
// flow names frozen with its provider, and a preview of each.
function listsProblem(f: Record<string, unknown>, preview: unknown): string | null {
  const flow = f.flow as FrozenFlowSteps;
  const named = Object.keys(flow.lists ?? {});
  if (!named.length && f.lists === undefined) return null;
  if (!frozenListsShape(f.lists) || f.lists.map((l) => `${l.plugin}.${l.name}`).sort().join() !== [...named].sort().join()) return "The lists its emails show are not in a known shape.";
  if (!listsPreviewShape(preview, named)) return "The preview of the lists its emails show is not in a known shape.";
  return null;
}

// Issue #460: whether a flow card's event values are as the app can show
// them: the type of each value its emails use, and nothing else.
const EVENT_TYPES = new Set(["text", "url", "number"]);
function eventsProblem(f: Record<string, unknown>): string | null {
  const used = [...eventUses(f.flow as FrozenFlowSteps).keys()].sort();
  if (!used.length && f.events === undefined) return null;
  const ev = f.events;
  if (!isObj(ev) || Object.keys(ev).sort().join() !== used.join() || !Object.values(ev).every((t) => isStr(t) && EVENT_TYPES.has(t))) return "The event values its emails use are not in a known shape.";
  if (f.ownValues !== undefined && !(Array.isArray(f.ownValues) && f.ownValues.every((n) => isStr(n) && Object.hasOwn(ev, n)))) return "The event values a subject may show are not in a known shape.";
  return null;
}

// Issue #460: the values of the trigger's event the emails fill in, each in
// plain words, and what the approval covers (eventValuesCardText).
function eventsView(approvalId: string, events: unknown, event: string, ownValues?: unknown): VNode | null {
  if (!isObj(events) || !Object.keys(events).length) return null;
  const own = Array.isArray(ownValues) ? ownValues.filter(isStr) : [];
  return h(
    "div",
    { class: "flow-events", id: `flow-events-${approvalId}` },
    h("h4", {}, "Values from the event that started the run"),
    h("p", { class: "notice" }, eventValuesCardText(event)),
    h("ul", {}, Object.entries(events).map(([name, type]) => h("li", {}, one(eventValueWords(name, type as "text" | "url" | "number", own.includes(name)))))),
  );
}

// Issue #436: the lists the flow's emails show: for each, the plugin that
// provides it, its fields, how many items, the markup of one item in each
// email that shows it (the layout), and the items it gave at the ask, which
// the previews below are filled with. The rule is what is approved; the
// items are read when each email goes.
function listsView(approvalId: string, flow: FrozenFlowSteps, lists: unknown, preview: unknown): VNode | null {
  if (!frozenListsShape(lists) || !lists.length) return null;
  const shown = isObj(preview) ? preview : {};
  return h(
    "div",
    { class: "flow-lists", id: `flow-lists-${approvalId}` },
    h("h4", {}, "Lists filled in when each email goes"),
    h(
      "p",
      { class: "notice" },
      "Some emails below show a list another part of opensignoff fills in when each email goes. You approve the rule: which plugin provides it, how many items and the layout. New items go out without a new sign-off. This approval holds across updates of the providing plugin that keep the list as declared here; changing the provider, the count or the layout, or an update that changes the list, needs a new approval. Text is shown as plain text, with any web address in it removed, and links and images are only https addresses.",
    ),
    lists.map((l) => {
      const ref = `${l.plugin}.${l.name}`;
      const p = isObj(shown[ref]) ? (shown[ref] as { items?: unknown; readAt?: unknown }) : {};
      const items = Array.isArray(p.items) ? (p.items as Record<string, string>[]) : [];
      const scopes = Array.isArray((p as { scopes?: unknown }).scopes) ? ((p as { scopes: unknown[] }).scopes.filter(isStr) as string[]) : [];
      const layouts = flow.steps.flatMap((s) =>
        "send" in s
          ? (["html", "text"] as const).flatMap((part) => {
              const parts = listSections(s.send[part]);
              return typeof parts === "string" ? [] : parts.flatMap((x) => (typeof x !== "string" && x.list === ref ? [{ step: s.id, part, markup: x.inner }] : []));
            })
          : [],
      );
      return h(
        "div",
        { class: "flow-list", id: `flow-list-${approvalId}-${ref}` },
        h(
          "dl",
          { class: "meta" },
          h("dt", {}, "List"),
          h("dd", {}, one(l.title), " (", h("code", {}, one(ref)), ")"),
          h("dt", {}, "Provided by"),
          h("dd", {}, "plugin ", one(l.plugin)),
          h("dt", {}, "What that plugin may do"),
          h("dd", {}, scopes.length ? scopes.map((x, i) => [i ? ", " : "", h("code", {}, x)]) : "nothing beyond its own data (no scopes)"),
          h("dt", {}, "Fields"),
          h("dd", {}, l.fields.map((f) => `${f.name} (${f.type === "text" ? "text" : f.type === "url" ? "an https link" : "an https image"})`).join(", ")),
          h("dt", {}, "How many"),
          h("dd", {}, `at most ${count(l.count, "item")}`),
        ),
        byPlugin(
          "the layout",
          h("div", {}, layouts.map((x) => h("div", {}, h("p", {}, `Each item at step ${one(x.step)} (${x.part === "html" ? "HTML" : "plain text"}):`), pre(x.markup)))),
        ),
        h(
          "div",
          {},
          h("p", {}, items.length ? `Today's items, as plugin ${one(l.plugin)} gave them when this was asked for${isStr(p.readAt) ? ` (${p.readAt})` : ""}:` : "The list gave no items when this was asked for, so its section is empty for now."),
          items.length ? h("ol", {}, items.map((x) => h("li", {}, l.fields.map((f) => [h("strong", {}, `${f.name}: `), f.type === "text" ? one(x[f.name] ?? "") : h("code", {}, one(x[f.name] ?? "")), " "])))) : null,
        ),
      );
    }),
  );
}

function flowView(approvalId: string, flow: FrozenFlowSteps, lists?: unknown, listsPreview?: unknown, events?: unknown, event?: string, ownValues?: unknown, footer?: FooterOptions): VNode {
  return h(
    "div",
    { class: "flow", id: `flow-${approvalId}` },
    h("h4", {}, `The flow, step by step (${count(flow.steps.length, "step")})`),
    listsView(approvalId, flow, lists, listsPreview),
    event ? eventsView(approvalId, events, event, ownValues) : null,
    byPlugin(
      "the step names and every email",
      h(
        "ol",
        { class: "flow-steps" },
        flow.steps.map((s) =>
          h(
            "li",
            { id: `flow-step-${approvalId}-${s.id}` },
            h("strong", {}, one(s.id)),
            ": ",
            one(stepWords(s)),
            "send" in s
              ? h(
                  "div",
                  { class: "flow-email" },
                  h("p", { class: "flow-subject" }, h("strong", {}, "Subject: "), one(s.send.subject)),
                  h("figure", { class: "frame-box" }, h("figcaption", {}, "Email preview"), previewFrame(`/api/approvals/${encodeURIComponent(approvalId)}/flow/${encodeURIComponent(s.id)}`, `The email at step ${one(s.id)}`, "email-frame")),
                  plainTextFold(approvalId, s.id, s.send.text, s.send.html, footer),
                )
              : null,
          ),
        ),
      ),
    ),
    h(
      "p",
      { id: `flow-exits-${approvalId}` },
      "A person's run stops for good, before its next step, when they unsubscribe or withdraw consent, their address bounces or complains, the contact is deleted, or this approval is withdrawn or ends",
      (flow.exits ?? []).length ? [", or when ", (flow.exits ?? []).map((x) => one(exitWords(x))).join(", or when ")] : "",
      ".",
    ),
  );
}

// Issue #324: a flow email's plain-text version folds under its preview,
// and opens by itself when a person should read it: it holds hidden
// characters, or it says something the HTML does not. It fails open: an
// email whose HTML is not text opens too.
// Issue #477: shown with the footer as it goes out (`footer`: the business
// the ticket froze, the personal link as its stand-in); compared as written.
function plainTextFold(approvalId: string, step: string, text: string, html: unknown, footer?: FooterOptions): VNode {
  const hidden = hiddenChars(text).length > 0;
  const differs = typeof html !== "string" || textDiffersFromHtml(text, html);
  return h(
    "details",
    { class: "fold", id: `flow-text-${approvalId}-${step}`, open: hidden || differs },
    h("summary", {}, "Plain-text version", hidden ? " (it has hidden characters)" : differs ? " (it differs from the email above)" : ""),
    pre(footer ? footerText(text, footer) : text),
  );
}

// Above this size the app does not compare the two versions; it opens the
// fold instead.
export const TEXT_COMPARE_MAX = 64 * 1024;
const HIDDEN_ELEMENTS = new Set(["style", "script", "head", "title", "template", "noscript"]);

const decodeEntities = (s: string): string =>
  s
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d{1,7});/g, (_m, n: string) => String.fromCodePoint(Math.min(Number(n), 0x10ffff)))
    .replace(/&#x([0-9a-f]{1,6});/gi, (_m, n: string) => String.fromCodePoint(Math.min(parseInt(n, 16), 0x10ffff)))
    .replace(/&amp;/gi, "&");

// The text of an email's HTML as a person reads it, and its links' hrefs,
// in one pass that only moves forward: a comment is skipped to its "-->"
// (an unclosed one to the end), a tag to its ">" (a "<" with no ">" after
// it is text), and style, script, head, title, template and noscript to
// their closing tag. Text only: nothing is parsed into a document.
function htmlText(html: string): { shown: string; hrefs: string[] } {
  const lower = html.toLowerCase();
  const parts: string[] = [];
  const hrefs: string[] = [];
  let noClose = false;
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0 || noClose) {
      parts.push(html.slice(i));
      break;
    }
    parts.push(html.slice(i, lt));
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      if (end < 0) break;
      i = end + 3;
      continue;
    }
    const gt = html.indexOf(">", lt + 1);
    if (gt < 0) {
      // No ">" anywhere after: every "<" from here on is text.
      noClose = true;
      i = lt;
      continue;
    }
    const tag = html.slice(lt + 1, gt);
    const name = /^\/?\s*([a-zA-Z][a-zA-Z0-9-]*)/.exec(tag);
    const tagName = name ? name[1].toLowerCase() : "";
    const closing = tag.startsWith("/");
    parts.push(" ");
    i = gt + 1;
    if (!closing && tagName === "a") {
      const m = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(tag);
      if (m) hrefs.push(decodeEntities(m[1] ?? m[2] ?? m[3] ?? ""));
    }
    if (!closing && HIDDEN_ELEMENTS.has(tagName) && !tag.endsWith("/")) {
      const close = lower.indexOf(`</${tagName}`, i);
      if (close < 0) break;
      i = close;
    }
  }
  return { shown: decodeEntities(parts.join("")), hrefs };
}
const words = (s: string): string[] => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

// A web address as the comparison reads it: lower-case scheme and host, no
// trailing slash; null when it is not one.
function addressOf(s: string): { host: string; full: string } | null {
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(s) ? s : `https://${s}`);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    const host = u.hostname.toLowerCase();
    if (!host.includes(".")) return null;
    return { host, full: `${host}${u.pathname.replace(/\/+$/, "")}${u.search}${u.hash}` };
  } catch {
    return null;
  }
}
// A token of the plain text that names a web address: a scheme, "www.", or
// a dotted host ending in letters.
const looksLikeAddress = (t: string): boolean => /^https?:\/\//i.test(t) || /^www\./i.test(t) || (!t.includes("@") && /^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}(?:[/?#:]|$)/i.test(t));

// Whether an email's plain text says something its HTML does not. The text
// may not name a web address that is not one of the HTML's links (by its
// full address, or by its host when the text gives a host alone), and may
// hold no word missing from what the HTML shows. The HTML may say a little
// more than the text (at most 2 words, or a twentieth of them): a "view in
// your browser" line, say. Either over TEXT_COMPARE_MAX: they differ.
export function textDiffersFromHtml(text: string, html: string): boolean {
  if (text.length > TEXT_COMPARE_MAX || html.length > TEXT_COMPARE_MAX) return true;
  const { shown, hrefs } = htmlText(html);
  const links = hrefs.map(addressOf).filter((x): x is { host: string; full: string } => x !== null);
  const visible = new Set(words(shown));
  const said: string[] = [];
  for (const raw of text.split(/\s+/)) {
    const t = raw.replace(/^[(<\["']+/, "").replace(/[)>\]"'.,;:!?]+$/, "");
    if (t && looksLikeAddress(t)) {
      const a = addressOf(t);
      if (!a) return true;
      const bare = !/^[a-z][a-z0-9+.-]*:/i.test(t);
      const named = links.some((l) => l.full === a.full || (bare && a.full === a.host && l.host === a.host));
      if (!named) return true;
      continue;
    }
    said.push(raw);
  }
  const textWords = words(said.join(" "));
  if (textWords.some((w) => !visible.has(w))) return true;
  const inText = new Set(textWords);
  const shownWords = words(shown);
  const extra = shownWords.filter((w) => !inText.has(w)).length;
  return extra >= 3 && extra / Math.max(shownWords.length, 1) > 0.05;
}

export function itemSendParts(approvalId: string, p: EmailItemPayload, fold: Fold = statelessFold): SendParts {
  const sample = Array.isArray(p.sample) ? p.sample.filter(isObj) : [];
  const leftOut = isCount(p.leftOut) ? p.leftOut : 0;
  const missing = isCount(p.missing) ? p.missing : 0;
  const fields = Array.isArray(p.fields) ? p.fields.filter(isObj) : [];
  const flow = isObj(p.flow) ? p.flow : null;
  const facts: Child = [
    p.on && flow
      ? h(
          "p",
          { class: "notice", id: `on-trigger-${approvalId}` },
          "If you approve, opensignoff runs the flow below for the person each time ",
          h("strong", { id: `trigger-${approvalId}` }, one(triggerText(p.on))),
          ": ",
          h("strong", { id: `max-emails-${approvalId}` }, `at most ${count(flow.maxEmails, "email")} to each person per run (each time the trigger fires)`),
          `, over at most ${count(flow.maxDays, "day")}. A person already in the flow is not started again until their run ends. It sends exactly the emails shown below, with no further sign-off; the plugin sends nothing else under it. Changing the flow needs a new approval.`,
        )
      : p.on
      ? h(
          "p",
          { class: "notice", id: `on-trigger-${approvalId}` },
          "If you approve, this item sends each time its trigger fires: ",
          h("strong", { id: `trigger-${approvalId}` }, "when ", one(triggerText(p.on))),
          isObj(p.on) && p.on.event === "form.sent"
            ? `, the plugin may email that person, once per post, with no further sign-off. A page taken down stops it; changing the trigger needs a new approval.`
            : `, the plugin may email that person, once each time, with no further sign-off; never again for an event this item's own email set off for them. Changing the trigger needs a new approval.`,
        )
      : h("p", {}, `If you approve, the plugin may email each of the ${count(p.recipients, "contact")} in Recipients below once, each email made for that person, and nobody else, with no further sign-off.`),
    // Issue #324: what kind of email it is, who it comes from and whether
    // its links are tracked come first, before the previews.
    h(
      "dl",
      { class: "meta", id: `send-facts-${approvalId}` },
      h("dt", {}, "Purpose"),
      h(
        "dd",
        { id: `purpose-${approvalId}` },
        p.purpose === "marketing"
          ? "Marketing. It goes only to contacts who agreed to marketing email; opensignoff checks that and the suppression list just before each send."
          : p.purpose === "transactional"
            ? "Transactional, as the plugin labels it: sent without checking marketing consent."
            : "(unknown)",
      ),
      h("dt", {}, "From"),
      h(
        "dd",
        { id: `sender-${approvalId}` },
        isObj(p.sender)
          ? [
              senderLine(p.sender),
              p.sender.default ? " (the default sender in Settings)" : "",
              ". Every email under this approval goes from this address. Its domain is declared by the Owner; opensignoff cannot check it with the email channel.",
            ]
          : "No sender address is set; the channel in use sends without one.",
        senderChangedNote(approvalId, p),
      ),
      isObj(p.sender) && p.sender.replyTo !== null && p.sender.replyTo !== undefined ? [h("dt", {}, "Reply-To"), h("dd", { id: `reply-to-${approvalId}` }, one(p.sender.replyTo))] : null,
      h("dt", {}, "Links"),
      h("dd", { id: `links-${approvalId}` }, linkTrackingText(p.trackClicks === true, p.purpose, p.trackTransactional)),
      h("dt", {}, "Opens"),
      h("dd", { id: `opens-${approvalId}` }, openTrackingText(p.trackOpens === true, p.purpose, p.trackTransactional)),
    ),
    p.samples
      ? h(
            "p",
            { class: "muted", id: `samples-footer-${approvalId}` },
            `When each email is sent, opensignoff fills in your business name and address${p.purpose === "marketing" ? " and the person's own unsubscribe link" : ""} where the email places them ({{business.name}}, {{business.address}}${p.purpose === "marketing" ? ", {{unsubscribe_url}}" : ""}), and adds at the end any of them the email does not place itself.`,
          )
      : null,
  ];
  const content: Child = [
    p.samples
      ? h(
          "figure",
          { class: "frame-box lead" },
          h("figcaption", {}, "Email preview (samples made by the plugin)"),
          previewFrame(`/api/approvals/${encodeURIComponent(approvalId)}/samples`, `Samples by the plugin ${one(p.item?.kind)}`, "email-frame large"),
        )
      : null,
    flow ? flowView(approvalId, flow.flow as FrozenFlowSteps, flow.lists, p.listsPreview, flow.events, isObj(p.on) && isStr(p.on.event) ? p.on.event : undefined, flow.ownValues, isObj(p.business) && isStr(p.business.name) && isStr(p.business.address) ? { business: { name: p.business.name, address: p.business.address }, marketing: p.purpose === "marketing", link: "standin" } : undefined) : null,
    filesView(approvalId, p.files),
  ];
  const warnings = h(
    "div",
    { class: "warnings" },
    flow
      ? h("p", { class: "notice", id: `trust-${approvalId}` }, "The plugin wrote these emails; opensignoff sends each exactly as shown, with {{name}} and {{first_name}} filled from the contact, and checks each person's consent and the suppression list before each one.")
      : h("p", { class: "notice", id: `trust-${approvalId}` }, "The plugin writes each email; opensignoff checks who it goes to and each person's consent, not the wording."),
    !p.on && (leftOut || missing)
      ? h(
          "p",
          { class: "notice", id: `left-out-${approvalId}` },
          [leftOut ? `${count(leftOut, "contact")} in the audience have no email address and are left out.` : "", missing ? `${leftOut ? " " : ""}${count(missing, "contact")} named in the audience no longer exist and are skipped.` : ""].join(""),
        )
      : null,
    h("p", { class: "muted" }, "Any change to the item ends this approval. It stays active until you withdraw it; it does not expire."),
  );
  const panels: VNode[] = [];
  if (!p.on) {
    panels.push(
      fold(
        "recipients",
        `Recipients (${Number(p.recipients).toLocaleString("en-US")})`,
        h(
          "div",
          { id: `recipients-${approvalId}` },
          h("p", {}, count(p.recipients, "contact"), sample.length && sample.length < Number(p.recipients) ? `, the first ${sample.length} shown.` : "."),
          sample.length ? h("ul", {}, sample.map((s) => h("li", {}, s.name === null ? "(no name)" : one(s.name), ", ", one(s.email)))) : null,
          p.search !== null && p.search !== undefined ? h("div", { id: `audience-search-${approvalId}` }, "Chosen now by this contact search, and fixed: ", byPlugin("the search", pre(JSON.stringify(p.search, null, 2)))) : null,
        ),
      ),
    );
  }
  panels.push(
    fold(
      "content",
      fields.length ? `Content (${count(fields.length, "field")})` : "Content",
      isObj(p.business) ? h("p", {}, `Footer: your business name and address (${one(p.business.name)}, ${one(p.business.address)})${p.purpose === "marketing" ? " and an unsubscribe link made for each person" : ""}, placed by the email where it uses {{business.name}}, {{business.address}}${p.purpose === "marketing" ? " and {{unsubscribe_url}}" : ""}, and added at the end by opensignoff where it does not. If they change, nothing more is sent.`) : null,
      fields.length ? byPlugin("the item's name and the fields below", h("dl", { class: "meta" }, h("dt", {}, isObj(p.item) ? one(p.item.kindTitle) : "Item"), h("dd", {}, isObj(p.item) ? one(p.item.name) : ""), fields.map((f) => [h("dt", {}, one(f.title)), h("dd", {}, pre(typeof f.value === "string" ? f.value : JSON.stringify(f.value ?? null, null, 2)))]))) : null,
    ),
  );
  const technical = isObj(p.item) ? [h("dt", {}, "Item"), h("dd", {}, h("code", {}, one(p.item.kind)), " ", h("code", {}, one(p.item.id)))] : null;
  return { lead: h("div", { class: "payload" }, facts, content), facts, content, warnings, panels, technical };
}

// Issue #350, gate.share: an item that hands out links to files. The lead,
// always shown: what approving lets the plugin do, in plain words, and every
// file with a preview at the version the ask froze. The warnings: that the
// plugin decides who gets a link, and that a change ends it. The panel,
// closed: the fields the kind lists.
export function shareItemParts(approvalId: string, p: ShareItemPayload, plugin: string, fold: Fold = statelessFold): SendParts {
  const fields = Array.isArray(p.fields) ? p.fields.filter(isObj) : [];
  const share = Array.isArray(p.share) ? p.share.filter(isObj) : [];
  const facts: Child = [
    h("p", { class: "notice", id: `share-text-${approvalId}` }, shareCardText(one(plugin), p.minutes)),
  ];
  const content: Child = [
    filesView(approvalId, share, p.minutes),
    share.length
      ? h(
          "dl",
          { class: "meta", id: `share-fields-${approvalId}` },
          share.map((f) => [h("dt", {}, byPlugin("the field's name", one(f.fieldTitle))), h("dd", {}, one(f.name), ` (version ${Number(f.version)})`)]),
        )
      : null,
  ];
  const warnings = h(
    "div",
    { class: "warnings" },
    h("p", { class: "notice", id: `trust-${approvalId}` }, "The plugin decides whom it gives a link to; opensignoff checks that the item is still approved and unchanged, and gives exactly these versions, nothing else."),
    h("p", { class: "muted" }, "Any change to the item ends this approval. It stays active until you withdraw it; it does not expire."),
  );
  const panels = [
    fold(
      "content",
      fields.length ? `Content (${count(fields.length, "field")})` : "Content",
      fields.length
        ? byPlugin("the item's name and the fields below", h("dl", { class: "meta" }, h("dt", {}, isObj(p.item) ? one(p.item.kindTitle) : "Item"), h("dd", {}, isObj(p.item) ? one(p.item.name) : ""), fields.map((f) => [h("dt", {}, one(f.title)), h("dd", {}, pre(typeof f.value === "string" ? f.value : JSON.stringify(f.value ?? null, null, 2)))])))
        : h("p", { class: "muted" }, "The kind lists no other fields on the card."),
    ),
  ];
  const technical = isObj(p.item) ? [h("dt", {}, "Item"), h("dd", {}, h("code", {}, one(p.item.kind)), " ", h("code", {}, one(p.item.id)))] : null;
  return { lead: h("div", { class: "payload" }, facts, content), facts, content, warnings, panels, technical };
}

// Issue #367, gate.internal: an item that tells the team. The lead, always
// shown: what approving does and when, in plain words, every address and
// role (and who holds each role now), the sender, and the email exactly as
// written, with its placeholders. The panel, closed: the fields the kind
// lists.
export function internalItemParts(approvalId: string, p: InternalItemPayload, fold: Fold = statelessFold): SendParts {
  const fields = Array.isArray(p.fields) ? p.fields.filter(isObj) : [];
  const team = isObj(p.team) ? p.team : { addresses: [], roles: [] };
  const members = Array.isArray(p.members) ? p.members.filter(isObj) : [];
  const t = isObj(p.template) ? p.template : { subject: "", text: "" };
  const facts: Child = [
    h(
      "p",
      { class: "notice", id: `on-trigger-${approvalId}` },
      "If you approve, opensignoff emails your team each time ",
      h("strong", { id: `trigger-${approvalId}` }, isTrigger(p.on) ? one(triggerText(p.on)) : "its trigger fires"),
      ".",
    ),
    h("p", { class: "notice", id: `internal-text-${approvalId}` }, internalCardText(isCount(p.perDay) ? p.perDay : undefined)),
  ];
  const content: Child = [
    h(
      "dl",
      { class: "meta", id: `team-${approvalId}` },
      h("dt", {}, "Who is told"),
      h(
        "dd",
        {},
        h(
          "ul",
          {},
          (Array.isArray(team.addresses) ? team.addresses : []).map((a) => h("li", {}, one(a))),
          (Array.isArray(team.roles) ? team.roles : []).map((r) => {
            const now = members.filter((m) => m.role === r);
            return h("li", {}, `Every active ${one(r)}`, now.length ? `, now ${now.map((m) => `${one(m.name)} (${one(m.email)})`).join(", ")}` : ", no one now");
          }),
        ),
      ),
      h("dt", {}, "From"),
      h("dd", { id: `sender-${approvalId}` }, [isObj(p.sender) ? [senderLine(p.sender), p.sender.default ? " (the default sender in Settings)" : ""] : "No sender address is set; the channel in use sends without one.", senderChangedNote(approvalId, p)]),
      isObj(p.sender) && p.sender.replyTo !== null && p.sender.replyTo !== undefined ? [h("dt", {}, "Reply-To"), h("dd", { id: `reply-to-${approvalId}` }, one(p.sender.replyTo))] : null,
      h("dt", {}, "At most"),
      h("dd", { id: `per-day-${approvalId}` }, `${count(p.perDay, "notice")} a day (UTC) for this item; what is over it is not sent.`),
    ),
    byPlugin(
      "the email",
      h(
        "dl",
        { class: "meta", id: `internal-email-${approvalId}` },
        h("dt", {}, "Subject"),
        h("dd", {}, pre(String(t.subject))),
        h("dt", {}, "Text"),
        h("dd", {}, pre(String(t.text))),
      ),
    ),
    h("p", { class: "muted" }, "Plain text only. {{event.…}} is filled in from the event and {{contact.name}}, {{contact.email}} and {{contact.phone}} from its contact, as text; line breaks in the subject become spaces."),
  ];
  const warnings = h(
    "div",
    { class: "warnings" },
    h("p", { class: "muted" }, "Any change to the item ends this approval. It stays active until you withdraw it; it does not expire."),
  );
  const panels = [
    fold(
      "content",
      fields.length ? `Content (${count(fields.length, "field")})` : "Content",
      isObj(p.business) ? h("p", {}, `Footer: your business name and address (${one(p.business.name)}, ${one(p.business.address)}), placed by the text where it uses {{business.name}} and {{business.address}}, and added at the end by opensignoff where it does not. If they change, nothing more is sent.`) : null,
      fields.length ? byPlugin("the item's name and the fields below", h("dl", { class: "meta" }, h("dt", {}, isObj(p.item) ? one(p.item.kindTitle) : "Item"), h("dd", {}, isObj(p.item) ? one(p.item.name) : ""), fields.map((f) => [h("dt", {}, one(f.title)), h("dd", {}, pre(typeof f.value === "string" ? f.value : JSON.stringify(f.value ?? null, null, 2)))]))) : null,
    ),
  ];
  const technical = isObj(p.item) ? [h("dt", {}, "Item"), h("dd", {}, h("code", {}, one(p.item.kind)), " ", h("code", {}, one(p.item.id)))] : null;
  return { lead: h("div", { class: "payload" }, facts, content), facts, content, warnings, panels, technical };
}

// gate.publish: the page exactly as it will be served, and what a form on it
// records.
// The page's address, what it replaces and what a form on it records, for
// Details.
function pageFacts(approvalId: string, p: PagePublishPayload): VNode {
  const f = isObj(p.form) ? p.form : null;
  const keep = f && Array.isArray(f.keep) ? f.keep.filter(isObj) : [];
  const r = isObj(p.replaces) ? p.replaces : null;
  return h(
    "div",
    { class: "payload page" },
    h("p", {}, "If you approve, opensignoff publishes this exact page at the address below."),
    h(
      "dl",
      { class: "meta" },
      h("dt", {}, "Address"),
      h("dd", {}, h("code", {}, one(p.path))),
      h("dt", {}, "Replaces"),
      h("dd", { id: `replaces-${approvalId}` }, r ? ["The page live at this address now (from the plugin ", h("code", {}, one(r.plugin)), "). This page takes its place."] : "Nothing: no page is live at this address now."),
      h("dt", {}, "Title"),
      h("dd", {}, byPlugin("the page's title", one(p.title))),
      h("dt", {}, "If it has a form"),
      h(
        "dd",
        { id: `form-${approvalId}` },
        "A visitor who sends it is added to your contacts, or a matching contact is found.",
        f
          ? h(
              "dl",
              { class: "meta" },
              h("dt", {}, "Consent text"),
              h("dd", {}, isStr(f.consentText) ? byPlugin("the consent statement next to the box", pre(f.consentText)) : "None: a post records no consent."),
              h("dt", {}, "Tags added"),
              h("dd", {}, Array.isArray(f.tags) && f.tags.length ? f.tags.map((t) => one(t)).join(", ") : "none"),
              h("dt", {}, "After sending"),
              h("dd", {}, isStr(f.thanksPath) ? ["The visitor goes to ", h("code", {}, one(f.thanksPath))] : "A short thank-you page."),
              keep.length
                ? [
                    h("dt", {}, "Kept on the contact"),
                    h("dd", {}, h("ul", {}, keep.map((k) => h("li", {}, isStr(k.input) ? ["the form input ", h("code", {}, one(k.input))] : ["the address's parameter ", h("code", {}, one(k.param))], " into ", h("code", {}, one(k.field)), k.keep === "first" ? ", keeping the first value" : ", keeping the latest value")))),
                  ]
                : null,
            )
          : null,
      ),
    ),
  );
}

function pageView(approvalId: string, p: PagePublishPayload, open: boolean): VNode {
  return h(
    "div",
    { class: "payload page" },
    filesView(approvalId, p.files),
    open ? h("figure", { class: "frame-box" }, h("figcaption", {}, "The page as it will be served. Scripts do not run here; a page with scripts can load other content when it runs on your site."), contentFrame(approvalId, false, "The page as it will be served", "page-frame")) : null,
  );
}

// Issue #166: what approving an uninstall does, from kernel facts. The
// counts are read when the card is shown; once decided, only the request.
// Issue #258: a sender identity to add. Who the business appears to be, so
// an Owner decides; the card says plainly how the domain was checked.
function senderAddView(p: Extract<ApprovalPayload, { kind: "sender_add" }>): VNode {
  const users = Array.isArray(p.users) ? p.users.filter(isObj) : null;
  return h(
    "div",
    { class: "payload" },
    h("p", {}, "If you approve, emails can be sent from this address: a plugin's send approval may name it, and the card of each send shows it."),
    h(
      "dl",
      { class: "meta", id: "sender-add" },
      h("dt", {}, "Channel"),
      h("dd", {}, one(p.channel)),
      h("dt", {}, "From address"),
      h("dd", {}, one(p.address)),
      h("dt", {}, "From name"),
      h("dd", {}, p.name === null ? "(none)" : one(p.name)),
      h("dt", {}, "Replies go to"),
      h("dd", {}, p.replyTo === null ? "(the from address)" : one(p.replyTo)),
      h("dt", {}, "Who may use it"),
      h("dd", {}, users ? ["Only items these people create: ", users.map((u, i) => [i ? ", " : "", u.email === null ? one(u.id) : one(u.email)])] : "Everyone in the workspace"),
      h("dt", {}, "Domain"),
      h("dd", { id: "sender-domain" }, one(p.domain), ". ", one(p.checkedText)),
    ),
  );
}

// Issue #351: where the workspace's backups are kept. Approved once: after
// it, scheduled backups go there without asking, until the place or the
// plugin's web addresses change.
function backupDestinationView(p: Extract<ApprovalPayload, { kind: "backup_destination" }>): VNode {
  const hosts = Array.isArray(p.hosts) ? p.hosts.filter(isStr) : [];
  return h(
    "div",
    { class: "payload" },
    h("p", {}, "If you approve, every backup of this workspace is uploaded here, on its schedule and when an Owner backs up now, without asking again. Backups are encrypted with your backup key before they leave: whoever keeps them cannot read them. Old backups are deleted here by your retention rules."),
    h(
      "dl",
      { class: "meta", id: "backup-destination" },
      h("dt", {}, "Kept by"),
      h("dd", {}, p.destination === "plugin" ? `Plugin ${one(p.plugin ?? "?")}, version ${one(p.version ?? "?")}` : "This deploy's own backup storage (on Cloudflare, in the same account)"),
      h("dt", {}, "Where"),
      h("dd", {}, one(p.target)),
      p.destination === "plugin" ? [h("dt", {}, "Web addresses it uploads to"), h("dd", { id: "backup-hosts" }, hosts.length ? hosts.map((x, i) => [i ? ", " : "", one(x)]) : "(none)")] : null,
    ),
    p.destination === "plugin" ? h("p", { class: "muted" }, "A change of where, of the plugin, or of its web addresses needs your approval again.") : null,
  );
}

function uninstallView(p: Extract<ApprovalPayload, { kind: "plugin_uninstall" }>): VNode {
  const n = (c: unknown, word: string, many: string) => (typeof c === "number" ? `${c} ${c === 1 ? word : many}` : `the ${many}`);
  const pages = Array.isArray(p.livePages) ? p.livePages : [];
  const keys = Array.isArray(p.credentials) ? p.credentials : [];
  return h(
    "div",
    { class: "payload" },
    // Issue #349: the plugins that use it, first, so a required one is read
    // before the decision.
    isUsedBy(p.usedBy) ? usedByView(p.usedBy) : null,
    // Issue #436: the automations whose emails show a list it provides.
    providedListsView(undefined, (p as { listEnds?: unknown }).listEnds, "uninstall"),
    h("p", {}, "If you approve, opensignoff uninstalls this plugin:"),
    h(
      "ul",
      {},
      h("li", {}, "Its actions, event handlers, scheduled jobs and workflows stop, and it disappears from the plugin list."),
      h("li", {}, `Its waiting sign-offs are withdrawn: ${n(p.pendingTickets, "sign-off", "sign-offs")}. Nothing they ask for is performed.`),
      h("li", {}, `Its running workflows are stopped: ${n(p.runningWorkflows, "run", "runs")}.`),
      typeof p.activeSendApprovals === "number" ? h("li", {}, `Its approved sends end: ${n(p.activeSendApprovals, "approval", "approvals")}. Nothing more is sent under them.`) : null,
      h("li", {}, pages.length ? ["Its public pages are taken down: ", pages.map((path, i) => [i ? ", " : "", h("code", {}, one(path))])] : "It has no public pages live."),
      h("li", {}, keys.length ? ["Its connected keys are removed: ", keys.map((k, i) => [i ? ", " : "", h("code", {}, one(k))]), ". A reinstall asks for them again."] : "It has no connected keys."),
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

// Issue #166: a reinstall over kept data says what happens to it.
function keptDataView(k: Record<string, unknown>): VNode {
  const when = isStr(k.deleteAfter) ? ` (kept until ${k.deleteAfter})` : "";
  const ver = isStr(k.version) ? ` version ${one(k.version)}` : "";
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
  const who = isStr(k.displayName) ? one(k.displayName) : "";
  const by = isStr(k.author) ? ` by ${one(k.author)}` : "";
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
  addedWebsite: boolean;
  addedCredentials: string[];
  changedCredentials: string[];
  addedSubscriptions: string[];
  // Contract 0.3: actions more roles may run than before (upgrades only).
  widenedRoles: string[];
  // Contract 0.3 (issue #177): emitted events whose read scopes the update
  // drops or loosens (upgrades only).
  loosenedEvents: string[];
  // Contract 0.4 (issue #168): contact fields, on an install every one, on
  // an upgrade the new or changed ones; removedFields are names only.
  changedFields: string[];
  removedFields: string[];
  // Issue #295: the same for file fields (manifest media.fields).
  changedFileFields: string[];
  removedFileFields: string[];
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
    addedWebsite: manifest?.http?.website !== undefined,
    addedCredentials: (manifest?.http?.credentials ?? []).map((c) => c.name),
    changedCredentials: [],
    addedSubscriptions: manifest?.events?.subscribes ?? [],
    widenedRoles: [],
    loosenedEvents: [],
    changedFields: fieldsOf(manifest).map((f) => f.name),
    removedFields: [],
    changedFileFields: fileFieldsOf(manifest).map((f) => f.name),
    removedFileFields: [],
    needsConsent: true,
  };
}

function pick(r: UpgradeReport) {
  const { addedScopes, removedScopes, addedHosts, addedWebsite, addedCredentials, changedCredentials, addedSubscriptions, needsConsent } = r;
  return { addedScopes, removedScopes, addedHosts, addedWebsite, addedCredentials, changedCredentials, addedSubscriptions, widenedRoles: r.widenedRoles ?? [], loosenedEvents: r.loosenedEvents ?? [], changedFields: r.changedFields ?? [], removedFields: r.removedFields ?? [], changedFileFields: r.changedFileFields ?? [], removedFileFields: r.removedFileFields ?? [], needsConsent };
}

// Write scopes imply their read scope; the consent screen shows one line
// for the pair (docs/contract.md section 4).
export function consentLines(scopes: readonly string[]): string[] {
  const implied = new Set(scopes.flatMap((s) => SCOPE_BY_NAME.get(s)?.implies ?? []));
  return scopes.filter((s) => !implied.has(s));
}

// The bundle's icon with the plugin's name always under it (issue #270): the
// icon from the kernel (/api/approvals/<id>/icon, the ticket's own bundle),
// or the tile of initials the app draws for a plugin without one. Says
// whether this update adds, changes or removes the icon.
function bundleIconFigure(installed: BundleFiles | null, next: BundleFiles, m: Manifest, approvalId?: string): VNode {
  const icon = bundleIcon(next);
  const before = installed ? bundleIcon(installed) : null;
  const name = String((m as { displayName?: unknown }).displayName ?? m.name);
  const change = !installed ? null : !before && icon ? "A new icon" : before && !icon ? "The icon is removed; the app shows its initials" : before && icon && (before.file !== icon.file || before.text !== icon.text) ? "A changed icon" : null;
  return h(
    "figure",
    { class: "icon-figure", id: "bundle-icon" },
    pluginIcon({ name: m.name, displayName: name, icon: icon && approvalId ? `/api/approvals/${encodeURIComponent(approvalId)}/icon` : null }, "card"),
    h("figcaption", {}, reveal(name, { newlines: false })),
    icon ? null : h("small", { class: "muted" }, "No icon: the app shows its initials."),
    change ? h("small", { class: "badge", id: "bundle-icon-change" }, change) : null,
  );
}

export function bundleView(installed: BundleFiles | null, next: BundleFiles, rollback?: RollbackLabel, approvalId?: string): VNode {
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
  // Issue #259: the bundle's theme and layout, and the validator's warnings.
  sections.push(...bundleAppearance(m, c.report.warnings ?? [], installed === null));
  // Issue #260: a warning, never a reason to withhold Approve.
  const layout = layoutWarnings(next);
  if (layout.length) {
    sections.push(
      h(
        "div",
        { class: "notice", id: "layout-warnings" },
        h("p", {}, "A warning, not a problem with permissions: some of this plugin's screens show long lists of fields with no grouping, so what matters may be hard to find. You can still approve it, or request changes to have them grouped."),
        h("ul", {}, layout.map((w) => h("li", {}, reveal(w, { newlines: false })))),
      ),
    );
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
        "icon, name, description and author from the bundle",
        bundleIconFigure(installed, next, m, approvalId),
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
        : c.changedFields.length + c.changedFileFields.length
          ? h("p", { class: "muted" }, "No new permission scopes, but contact or file details changed. They need your consent: see below.")
          : c.widenedRoles.length
            ? h("p", { class: "muted" }, "No new permission scopes, but more roles may run some actions. They need your consent: see Who may run its actions below.")
            : c.addedWebsite || c.addedHosts.length + c.addedCredentials.length + c.changedCredentials.length + c.addedSubscriptions.length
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
    type Cred = { name: string; description?: string; hosts: string[]; header?: string; scheme?: string; oauth2?: { tokenUrl: string; clientAuth?: string }; kind?: "s3-sigv4" };
    const creds = (m?.http?.credentials ?? []) as Cred[];
    const oldCreds = (c.before?.http?.credentials ?? []) as Cred[];
    const wireOf = (cr: Cred) => JSON.stringify({ ...credentialWire(cr), kind: cr.kind ?? null });
    const tokenOf = (cr: Cred) => (cr.oauth2 ? `${cr.oauth2.tokenUrl} ${cr.oauth2.clientAuth ?? "body"}` : "");
    const oldTokenUrl = (cr: Cred) => oldCreds.find((o) => o.name === cr.name)?.oauth2?.tokenUrl;
    // How the key travels (issue #14): the header and a placeholder, never
    // the key itself.
    const sentAs = (cr: Cred) => `${credentialWire(cr).header}: ${credentialPlaceholder(cr)}`;
    sections.push(
      h(
        "section",
        { class: "consent" },
        hosts.length ? [h("h3", {}, "Websites it can reach"), hostList(hosts, (host) => c.addedHosts.includes(host) && installed !== null)] : null,
        m?.http?.website
          ? [
              h("h3", {}, "One website of your own"),
              h("p", {}, "After you approve, an Owner types its address on the plugin's page. It can then read that website, and its requests can include details, so name only one you trust. ", byPlugin("which website", reveal(String(m.http.website.label), { newlines: false })), installed && c.addedWebsite ? h("span", { class: "badge state-pending" }, " new") : null),
            ]
          : null,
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
                    // Issue #352: an OAuth 2.0 client. Where its client secret
                    // and refresh token go to get access tokens.
                    cr.oauth2 ? [" You connect a client id, client secret and refresh token; opensignoff gets short-lived access tokens with them from ", h("code", {}, reveal(cr.oauth2.tokenUrl)), ". The plugin sees none of them."] : null,
                    installed && c.addedCredentials.includes(cr.name) ? h("span", { class: "badge state-pending" }, " new") : null,
                    c.changedCredentials.includes(cr.name) && cr.hosts.some((host) => !oldCreds.find((o) => o.name === cr.name)?.hosts.includes(host))
                      ? h("span", { class: "badge state-rejected" }, " now sent to a new website")
                      : null,
                    c.changedCredentials.includes(cr.name) && oldCreds.some((o) => o.name === cr.name && wireOf(o) !== wireOf(cr))
                      ? h("span", { class: "badge state-rejected" }, " now sent in a new header or form (was ", h("code", {}, reveal(sentAs(oldCreds.find((o) => o.name === cr.name)!))), ")")
                      : null,
                    c.changedCredentials.includes(cr.name) && oldCreds.some((o) => o.name === cr.name && tokenOf(o) !== tokenOf(cr))
                      ? cr.oauth2
                        ? h("span", { class: "badge state-rejected" }, oldTokenUrl(cr) ? [" its client secret and refresh token now go to a new token address (was ", h("code", {}, reveal(oldTokenUrl(cr)!)), ")"] : " now an OAuth 2.0 client: connect it again")
                        : h("span", { class: "badge state-rejected" }, " no longer an OAuth 2.0 client: connect it again as a key")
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

  sections.push(...contactFieldSections(c, m, installed !== null));
  sections.push(...fileFieldSections(c, m, installed !== null));
  sections.push(...storeSections(c, m, installed !== null));
  sections.push(...pagePlacements(next));
  sections.push(...experienceMounts(next));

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

  // Issue #460: the values of its events it says it makes itself, which
  // other plugins' flow emails may then show in a subject.
  const ownOf = (b: BundleFiles | null) => {
    try {
      return ((JSON.parse(b?.["manifest.json"] ?? "{}") as { events?: { emits?: { type?: unknown; ownValues?: unknown }[] } }).events?.emits ?? []).flatMap((e) => (isStr(e.type) && Array.isArray(e.ownValues) && e.ownValues.length ? [{ type: e.type, own: e.ownValues.filter(isStr) }] : []));
    } catch {
      return [];
    }
  };
  const ownNow = ownOf(next);
  // Issue #472: on an update, the values an event no longer marks as its
  // own; from then on they stay out of subjects, also of emails approved
  // before.
  const ownBefore = installed ? ownOf(installed) : [];
  const dropped = ownBefore.flatMap((b) => {
    const gone = b.own.filter((n) => !ownNow.find((e) => e.type === b.type)?.own.includes(n));
    return gone.length ? [{ type: b.type, gone }] : [];
  });
  if (ownNow.length || dropped.length) {
    sections.push(
      h(
        "section",
        { class: "consent", id: "own-values" },
        h("h3", {}, "Event values it makes itself"),
        h("p", { class: "muted" }, "The plugin says it makes these values itself, so no visitor typed them. Other plugins' automation emails may show them in a subject line; every other value its events carry is treated as typed by whoever caused the event."),
        ownNow.length ? h("p", { class: "muted", id: "own-values-trust" }, OWN_VALUES_TRUST) : null,
        h(
          "ul",
          {},
          ownNow.map((e) =>
            h(
              "li",
              {},
              h("code", {}, reveal(e.type, { newlines: false })),
              `: values this plugin makes itself: ${e.own.join(", ")}`,
              installed && e.own.some((n) => !ownBefore.find((b) => b.type === e.type)?.own.includes(n)) ? h("span", { class: "badge state-rejected" }, " newly marked as its own") : null,
            ),
          ),
          dropped.map((e) =>
            h(
              "li",
              { class: "own-dropped" },
              h("code", {}, reveal(e.type, { newlines: false })),
              `: ${e.gone.join(", ")}`,
              h("span", { class: "badge" }, " no longer marked as its own"),
              ": treated as typed by whoever caused the event, so automation emails already approved stop showing it in a subject.",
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
        h("ul", {}, m.workflows.map((w) => h("li", {}, h("code", {}, w.name), ": ", w.steps.map((s) => ("sleep" in s ? `wait ${s.sleep}` : "sleepFrom" in s ? `wait from ${s.sleepFrom}` : `run ${s.call}`)).join(", then ")))),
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
        // A PNG icon is base64 text: the card shows it as the image above.
        const body = status === "unchanged" ? h("p", { class: "muted" }, "No change.") : path === "icon.png" ? h("p", { class: "muted" }, b === undefined ? "The PNG icon is removed." : "A PNG image, base64 encoded; it is shown above with the plugin's name.") : diffView(a ?? "", b ?? "");
        return h("details", { open: status !== "unchanged" }, h("summary", {}, h("code", {}, path), ` (${status})`), body);
      }),
    ),
  );

  return h("div", { class: "payload bundle" }, sections);
}

// Contract 0.5 (docs/store.md section 5): what the plugin keeps in the
// store, shown at install, and on an update that adds, changes or removes
// any of it (validateUpgrade changedStore). Titles are plugin text.
function storeSections(c: BundleChanges, m: Manifest | undefined, upgrade: boolean): VNode[] {
  const before = upgrade ? (c.before ?? null) : null;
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
      kinds.length ? [h("h4", {}, "Its own kinds of thing"), h("ul", {}, kinds.map((k) => h("li", {}, one(k.plural), " (", h("code", {}, one(k.name)), ")", typeof slot(k.detail, "view") === "string" ? [", shown on its screen by the View ", h("code", {}, one(slot(k.detail, "view")))] : null, typeof slot(k.detail, "panel") === "string" ? [", opening on panel ", h("code", {}, one(slot(k.detail, "panel")))] : null, typeof slot(k.list, "card") === "string" ? [", its cards drawn by the action ", h("code", {}, one(slot(k.list, "card")))] : null, kindPlacement(k, one, upgrade ? oldTriggers(before, k.name) : null))))] : null,
      fields.length ? [h("h4", {}, "Details it adds to your things"), h("ul", {}, fields.map((f) => h("li", {}, one(f.title), " on each ", one(f.kind), " (", h("code", {}, one(f.name)), ")")))] : null,
      !kinds.length && !fields.length ? h("p", {}, "Nothing: this update removes what it kept in your store. Its values are kept with its data.") : null,
    ),
  ];
}

// A kind's menu section and list (docs/store.md section 1), as the card
// lists them: the label, the list's columns and status, and the actions its
// rows offer.
// Issue #301: a display slot a kind declares (detail.view, list.card).
const slot = (part: unknown, name: string): unknown => (isObj(part) ? part[name] : undefined);

// The trigger events a kind declares (approval.on: one event, or a list).
function kindTriggers(k: unknown): string[] {
  const ap = isObj(k) && isObj(k.approval) ? k.approval : null;
  const on = ap && isObj(ap.on) ? ap.on : null;
  if (!on) return [];
  if (on.events === "*") return ["*"];
  return Array.isArray(on.events) ? on.events.filter(isStr) : isStr(on.event) ? [on.event] : [];
}
// The trigger events the installed version's kind of that name declared.
function oldTriggers(before: Manifest | null, kind: unknown): string[] {
  const kinds = (before as { store?: { kinds?: unknown } } | null)?.store?.kinds;
  return Array.isArray(kinds) ? kindTriggers(kinds.find((x) => isObj(x) && x.name === kind)) : [];
}
// Issue #324: a trigger event in the app's words ("a tag is added to a
// contact"), with its key after it; an event the app cannot put in words
// shows its key alone.
function triggerEventNode(e: string, one: (v: unknown) => string): Child {
  if (e === "*") return ANY_TRIGGER_TEXT;
  const words = triggerText({ event: e, filter: "*" });
  return knownTrigger({ event: e, filter: "*" }) ? [one(words), " (", h("code", {}, one(e)), ")"] : h("code", {}, one(e));
}

// `before` (issue #324): on an update, the trigger events the installed
// version of this kind declared, so the ones it adds are marked new.
function kindPlacement(k: Record<string, unknown>, one: (v: unknown) => string, before: readonly string[] | null = null): VNode | null {
  const menu = isObj(k.menu) && isStr(k.menu.section) ? k.menu : null;
  const list = isObj(k.list) ? k.list : null;
  const names = (v: unknown) => (Array.isArray(v) ? v.filter(isStr) : []);
  const parts: (VNode | string)[] = [];
  const events = kindTriggers(k);
  if (events.length) {
    parts.push(
      h(
        "li",
        { class: "kind-triggers" },
        // Issue #367: an internal kind emails only your team, sent by opensignoff.
        isObj(k.approval) && k.approval.purpose === "internal" ? "Emails your own team (only people an Owner approves), sent by opensignoff, each time one of these happens:" : "Sends each time one of these happens:",
        h("ul", {}, events.map((e) => h("li", {}, triggerEventNode(e, one), before && !before.includes(e) ? [" ", h("span", { class: "badge state-pending" }, "new in this update")] : null))),
      ),
    );
  }
  if (menu) parts.push(h("li", {}, "In the menu under ", h("strong", {}, one(menu.section)), isStr(menu.under) ? [", as a tab of ", h("code", {}, one(menu.under))] : typeof menu.order === "number" ? ` (order ${menu.order})` : ""));
  if (list) {
    const cols = names(list.columns);
    if (cols.length) parts.push(h("li", {}, "Its list shows the fields ", cols.map((c, i) => [i ? ", " : "", h("code", {}, one(c))])));
    if (isStr(list.status)) parts.push(h("li", {}, "Its list has a tab for each value of ", h("code", {}, one(list.status))));
    const acts = names(list.actions);
    if (acts.length) parts.push(h("li", {}, "Each row has a button that runs its action ", acts.map((a, i) => [i ? ", " : "", h("code", {}, one(a))]), " with the row's id, as the person who presses it"));
  }
  return parts.length ? h("ul", {}, parts) : null;
}

// The plugin's ui.json pages that are also entries of the menu, in one of its
// areas or under Settings (issue #287), at install and on any update (the ui.json diff shows a change).
export function pagePlacements(next: BundleFiles): VNode[] {
  let pages: unknown;
  try {
    pages = (JSON.parse(next["ui.json"] ?? "") as { pages?: unknown }).pages;
  } catch {
    return [];
  }
  const all = Array.isArray(pages) ? pages.filter((p): p is Record<string, unknown> => isObj(p)) : [];
  const placed = all.filter((p) => p.settings === true);
  const inMenu = all.filter((p) => isObj(p.menu));
  const one = (v: unknown) => reveal(String(v ?? ""), { newlines: false });
  const out: VNode[] = [];
  if (inMenu.length)
    out.push(
      h(
        "section",
        { class: "consent menu-decl", id: "menu-pages" },
        h("h3", {}, "Its pages in the menu"),
        h("p", {}, "Everyone who signs in sees them. Each says which plugin it is from."),
        h("ul", {}, inMenu.map((p) => h("li", {}, h("strong", {}, one(p.title)), ", under ", h("strong", {}, one((p.menu as Record<string, unknown>).section))))),
      ),
    );
  if (!placed.length) return out;
  return [
    ...out,
    h(
      "section",
      { class: "consent menu-decl", id: "settings-pages" },
      h("h3", {}, "Its pages under Settings"),
      h("p", {}, "Each is an entry of the menu's Settings area, under Plugin settings and named for this plugin. Only Owners and Marketers see Settings."),
      h("ul", {}, placed.map((p) => h("li", {}, one(p.title), " (", h("code", {}, one(p.id)), ")"))),
    ),
  ];
}

// Issue #296: each experience frame and where it mounts, in plain words,
// and the tier: the plugin's own code runs in the person's browser.
const MOUNT_PLACES: Record<string, string> = {
  page: "a page of its own to the menu",
  "media.view": "a view of Media",
  "contacts.view": "a view of Contacts",
  "kind.view": "a view of the list of",
  "file.panel": "a panel on each file in Media",
  "contact.panel": "a panel on each contact",
  "thing.panel": "a panel on each item of",
  "file.editor": "an editor for files, \"Open with\" on each file in Media",
  "contact.editor": "an editor for contacts, \"Open with\" on each contact",
};
// Issue #297: what an editor may change, in plain words, on the card.
const EDITOR_WRITES: Record<string, string> = {
  "file.editor":
    " It may save new versions of the file it is opened on, when an Owner or a Marketer saves (media.write). A file nothing uses changes in place; a file a page or an email uses keeps the approved version until you sign off the new one. It never publishes or sends.",
  "contact.editor":
    " It may change the name, email and phone of the contact it is opened on, noted on the contact's history with this plugin's name (crm.contacts.write), and ask to merge another contact into it, which happens only if the person confirms in the app's own dialog.",
};
export function experienceMounts(next: BundleFiles): VNode[] {
  let list: unknown;
  try {
    list = (JSON.parse(next["manifest.json"] ?? "") as { experiences?: unknown }).experiences;
  } catch {
    return [];
  }
  const items = Array.isArray(list) ? list.filter((e): e is Record<string, unknown> => isObj(e) && isStr(e.mount)) : [];
  if (!items.length) return [];
  const one = (v: unknown) => reveal(String(v ?? ""), { newlines: false });
  return [
    h(
      "section",
      { class: "consent experience-decl", id: "experience-mounts" },
      h("h3", {}, "Its own screens inside the app's screens"),
      h(
        "p",
        {},
        `Each runs the plugin's own code in your browser, in a sealed frame marked as the plugin's. It reads only what this plugin may read and the person using it may see, each read checked by the server and written to the plugin's log. It can't fetch or send data, but the browser may still look up web addresses its code names, which can leak small amounts of what it reads.${items.some((e) => e.mount !== "page") ? " Where it sits on one of the app's own screens, that screen is always one press away, and comes back if the frame fails." : ""}`,
      ),
      h(
        "ul",
        {},
        items.map((e) =>
          h(
            "li",
            {},
            `Adds ${MOUNT_PLACES[String(e.mount)] ?? one(e.mount)}`,
            isStr(e.kind) ? [" ", h("code", {}, one(e.kind))] : null,
            e.mount === "page" && isObj(e.menu) ? [", under ", h("strong", {}, one(e.menu.section))] : null,
            ": ",
            byPlugin("the title and description", h("strong", {}, one(e.title)), isStr(e.description) ? [". ", one(e.description)] : null),
            Array.isArray(e.actions) && e.actions.length ? [" It may run the actions ", e.actions.map((a, i) => [i ? ", " : "", h("code", {}, one(a))]), " as the person using it."] : null,
            EDITOR_WRITES[String(e.mount)] ? h("span", { class: "experience-writes" }, EDITOR_WRITES[String(e.mount)]) : null,
          ),
        ),
      ),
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

function fileFieldsOf(m: Manifest | undefined): FieldDecl[] {
  const f = (m as { media?: { fields?: unknown } } | undefined)?.media?.fields;
  return Array.isArray(f) ? f.filter((x): x is FieldDecl => isObj(x) && isStr(x.name)) : [];
}
const FILE_FIELD_TYPE_WORDS: Record<string, string> = { ...FIELD_TYPE_WORDS, longtext: "longer text", tags: "a list of tags" };

// Issue #295: the details the plugin keeps on files, as for contacts: a new
// or changed one needs consent; removed ones are names only. And where its
// actions appear on the app's own screens. Plugin text, shown as text.
function fileFieldSections(c: BundleChanges, m: Manifest | undefined, upgrade: boolean): VNode[] {
  const shown = fileFieldsOf(m).filter((x) => c.changedFileFields.includes(x.name));
  const before = fileFieldsOf(c.before);
  const one = (v: unknown) => reveal(String(v ?? ""), { newlines: false });
  const out: VNode[] = [];
  if (shown.length) {
    out.push(
      h(
        "section",
        { class: "consent file-fields", id: "consent-file-fields" },
        h("h3", {}, upgrade ? "File details this update adds or changes (you consent to these again)" : "Details it keeps on your files"),
        h("p", { class: "muted" }, "Shown on each file in Media under this plugin's name; your team can edit them there, and search and filter files by them. The plugin can read and change only these details."),
        h(
          "ul",
          {},
          shown.map((x) =>
            h(
              "li",
              {},
              h("code", {}, one(x.name)),
              " ",
              byPlugin("the detail's title, description and options", h("strong", {}, one(x.title)), `: ${FILE_FIELD_TYPE_WORDS[String(x.type)] ?? String(x.type)}`, Array.isArray(x.options) ? [" ", x.options.map((o, i) => [i ? ", " : "", h("code", {}, one(o))])] : null, x.description !== undefined ? [". ", reveal(String(x.description))] : null),
              upgrade && !before.some((b) => b.name === x.name) ? h("span", { class: "badge state-pending" }, " new") : null,
            ),
          ),
        ),
      ),
    );
  }
  if (c.removedFileFields.length) {
    out.push(
      h(
        "section",
        { class: "consent file-fields" },
        h("h3", {}, "File details this update removes"),
        h("p", { class: "muted" }, "Their values are kept but no longer shown or used. They are deleted with the plugin's data, or come back if a later version declares the detail again."),
        h("ul", {}, c.removedFileFields.map((n) => h("li", {}, h("code", {}, one(n)), " ", byPlugin("the detail's title", one(before.find((b) => b.name === n)?.title))))),
      ),
    );
  }
  const media = (m as { media?: { actions?: unknown } } | undefined)?.media?.actions;
  const contacts = (m as { contacts?: { actions?: unknown } } | undefined)?.contacts?.actions;
  const names = (v: unknown) => (Array.isArray(v) ? v.filter(isStr) : []);
  if (names(media).length + names(contacts).length) {
    out.push(
      h(
        "section",
        { class: "consent mounts", id: "consent-mounts" },
        h("h3", {}, "Where it adds actions to your screens"),
        h(
          "ul",
          {},
          names(media).length ? h("li", {}, "On each file in Media: ", names(media).map((n, i) => [i ? ", " : "", h("code", {}, one(n))])) : null,
          names(contacts).length ? h("li", {}, "On each contact: ", names(contacts).map((n, i) => [i ? ", " : "", h("code", {}, one(n))])) : null,
        ),
        h("p", { class: "muted" }, "Each is marked as this plugin's, and runs only for the roles the action allows."),
      ),
    );
  }
  return out;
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

export function scopeItem(name: string, m: Manifest | undefined): VNode {
  const scope = SCOPE_BY_NAME.get(name);
  if (!scope) return h("li", {}, h("code", {}, name), " Unknown permission. The validator rejects this bundle.");
  const http = name.startsWith("http.") && m?.http ? ` Websites: ${[...m.http.allowedHosts, ...(m.http.website && name === "http.read" ? ["one of your own, which an Owner names"] : [])].join(", ")}.` : "";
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
