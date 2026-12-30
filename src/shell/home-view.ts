// Home (#/): a page of cards (issue #154). Three come from the kernel and say
// so by their wording: approvals waiting, messages sent today against the
// daily limit, and approved sends that failed. Then the cards installed
// plugins declared (a StatCard with `home: true`, contract 0.4), each with
// the plugin's icon in its corner and its name in the icon's label and
// tooltip (issue #280), so a plugin's card does not pass as the kernel's.
//
// Each card loads on its own: one that fails shows its error and the others
// still show.
import { failureView } from "./approvals.ts";
import { pluginIcon } from "./icon.ts";
import type { KernelClient, ShellApprovalSummary, WorkspaceUser } from "./client.ts";
import { errorBox, errorMessage, noted, statNote } from "./common.ts";
import { formatValue, type FormatOptions } from "./format.ts";
import type { HomeCardDef } from "./nav.ts";
import { h, type VElement, type VNode } from "./vdom.ts";
import { lines, screen, type Line } from "./arrange.ts";
import { askTitle } from "./ask.ts";
import { reveal } from "./visible.ts";

// `cardTimeoutMs` is for tests.
export type HomeViewOptions = { client: KernelClient; format?: FormatOptions; cardTimeoutMs?: number };

const CARD_TIMEOUT_MS = 5000;

const FAILURES_SHOWN = 5;
const WAITING_SHOWN = 5;

// Home's two views: what needs you today, and the work that runs.
export const homeTabs = (on: "today" | "activity"): VNode =>
  h(
    "nav",
    { class: "tabs", id: "home-tabs", "aria-label": "Home" },
    ([["today", "Today", "#/"], ["activity", "Activity", "#/activity"]] as const).map(([id, label, href]) => h("a", { href, class: id === on ? "tab active" : "tab", "aria-current": id === on ? "page" : null }, label)),
  );

// A card, and the line a component of the design kit may draw of it.
type Drawn = { node: VElement; item?: Line };
// One that failed says so only in the app's own drawing.
const cards = (all: readonly Drawn[]): VNode => {
  const grid = h("div", { class: "card-grid" }, all.map((p) => p.node));
  return all.every((p) => p.item) ? lines("home", "plugins", all.map((p) => p.item!), grid) : grid;
};

export class HomeView {
  readonly #o: HomeViewOptions;

  constructor(o: HomeViewOptions) {
    this.#o = o;
  }

  async render(_me: WorkspaceUser, defs: readonly HomeCardDef[]): Promise<VNode> {
    const [waiting, sends, failures, plugin] = await Promise.all([this.#waiting(), this.#sends(), this.#failures(), Promise.all(defs.map((c) => this.#pluginCard(c)))]);
    return screen(
      "home",
      { class: "home" },
      { title: h("h1", {}, "Home"), tabs: homeTabs("today"), waiting, sends: sends.node, failures, plugins: plugin.length ? cards(plugin) : null },
      {
        build: (p) => [p.title, p.tabs, h("div", { class: "card-grid" }, p.waiting, p.sends, p.failures, plugin.map((x) => x.node))],
      },
    );
  }

  async #waiting(): Promise<VNode> {
    try {
      // Issue #331: the number from the counts, the first few from a short
      // list of summaries, side by side.
      const [counted, pending] = await Promise.all([this.#o.client.approvalCounts(), this.#o.client.listApprovals({ state: "pending", limit: WAITING_SHOWN })]);
      const waiting = counted.counts.pending;
      const fmt = (iso: string) => formatValue(iso, "datetime", this.#o.format);
      // What waits, as the kernel's own one-line description of each (the
      // same line that heads its card in the inbox). The inbox shows the
      // full card; nothing is decided from here.
      const rows = pending.slice(0, WAITING_SHOWN).flatMap((a) => {
        try {
          const href = typeof a.approvalId === "string" ? `#/approvals/t/${encodeURIComponent(a.approvalId)}` : "#/approvals";
          const asked = typeof a.createdAt === "string" ? h("time", { datetime: a.createdAt }, fmt(a.createdAt)) : null;
          return [{ line: { title: askTitle(a), when: asked, tone: "wait", href } as Line, node: h("li", {}, h("a", { class: "qrow", href }, h("strong", {}, askTitle(a)), asked ? h("small", { class: "muted" }, "Requested ", asked) : null)) }];
        } catch {
          return [];
        }
      });
      return h(
        "div",
        { class: "home-wait" },
        h(
          "div",
          { class: "card stat", id: "home-waiting" },
          h("small", { class: "muted" }, "Waiting for a decision"),
          h("p", { class: "stat-value" }, String(waiting)),
          h("a", { href: "#/approvals" }, waiting ? "Open the approval inbox" : "Nothing waits"),
        ),
        rows.length ? lines("home", "waiting", rows.map((r) => r.line), h("ul", { class: "queue", id: "home-waiting-list" }, rows.map((r) => r.node))) : null,
      );
    } catch (err) {
      return h("div", { class: "home-wait" }, h("div", { class: "card", id: "home-waiting" }, errorBox("Could not load the approvals.", [errorMessage(err)])));
    }
  }

  async #sends(): Promise<Drawn> {
    try {
      const limits = await this.#o.client.getSendingLimits();
      const daily = limits.settings.dailyMessages;
      const said = `${formatValue(limits.sentToday, "number", this.#o.format)} of ${formatValue(daily, "number", this.#o.format)}`;
      return { node: lines("home", "sends", [{ title: "Messages sent today", text: said, href: "#/settings/sending" }], h(
        "div",
        { class: "card stat", id: "home-sends" },
        h("small", { class: "muted" }, "Messages sent today"),
        h("p", { class: "stat-value" }, said),
        // The same two numbers as a bar, in twentieths (the stylesheet has no
        // inline styles to set a width with).
        h("span", { class: `meter m${daily > 0 ? Math.max(0, Math.min(20, Math.round((limits.sentToday / daily) * 20))) : 0}`, "aria-hidden": "true" }),
        h("a", { href: "#/settings/sending" }, "Sending limits"),
      )) };
    } catch (err) {
      return { node: h("div", { class: "card", id: "home-sends" }, errorBox("Could not load the sending limits.", [errorMessage(err)])) };
    }
  }

  async #failures(): Promise<VNode> {
    try {
      const approved = await this.#o.client.listApprovals({ state: "approved", limit: 200 });
      const failed = approved.filter((a: ShellApprovalSummary) => failureView(a) !== null);
      return h(
        "div",
        { class: "card", id: "home-failures" },
        h("small", { class: "muted" }, "Approved, but failed"),
        h("p", { class: "stat-value" }, String(failed.length)),
        failed.length
          ? lines("home", "failures", failed.slice(0, FAILURES_SHOWN).map((a) => ({ title: askTitle(a), text: reveal(failureView(a)!.reason, { newlines: false }), tone: "bad", href: typeof a.approvalId === "string" ? `#/approvals/t/${encodeURIComponent(a.approvalId)}` : null })), h(
              "ul",
              { class: "approval-list" },
              failed.slice(0, FAILURES_SHOWN).map((a) => h("li", {}, askTitle(a), " ", h("small", { class: "muted" }, reveal(failureView(a)!.reason, { newlines: false })))),
            ))
          : h("p", { class: "muted" }, "No approved send has failed."),
        h("a", { href: "#/approvals/all" }, "All approvals"),
      );
    } catch (err) {
      return h("div", { class: "card", id: "home-failures" }, errorBox("Could not load the failures.", [errorMessage(err)]));
    }
  }

  // A card's query through the read-only queries route (issue #331: a
  // read, so the client cache keeps what it holds), or as an action where
  // the client has no such route.
  async #query(plugin: string, source: string): Promise<unknown> {
    const { client } = this.#o;
    if (!client.runQueries) return client.runAction(plugin, source, {});
    const got = (await client.runQueries(plugin, [source]))[source];
    if (!got) throw new Error("The plugin did not answer this query.");
    if (!got.ok) throw got.error;
    return got.result;
  }

  async #pluginCard(c: HomeCardDef): Promise<Drawn> {
    const id = `home-card-${c.plugin}-${c.def.id}`;
    const name = reveal(c.pluginName, { newlines: false });
    // The plugin's mark: its icon, named for screen readers and in a tooltip.
    const mark = h("span", { class: "card-plugin", role: "img", "aria-label": `From ${name}`, title: `From ${name}` }, pluginIcon({ name: c.plugin, displayName: c.pluginName, icon: c.icon ?? null }, "mini"));
    const card = (...body: (VNode | null)[]) => h("div", { id, class: "card stat plugin-card" }, mark, body);
    try {
      // One slow plugin must not hold Home back: give up on its card after
      // the limit and show the same error box as any other failure.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const limit = this.#o.cardTimeoutMs ?? CARD_TIMEOUT_MS;
      const late = new Promise<never>((_, no) => {
        timer = setTimeout(() => no(new Error(`The plugin did not answer within ${limit / 1000} seconds.`)), limit);
      });
      const result = await Promise.race([this.#query(c.plugin, c.def.source), late]).finally(() => clearTimeout(timer));
      const obj = result && typeof result === "object" ? (result as Record<string, unknown>) : {};
      const label = reveal(c.def.label, { newlines: false });
      const value = reveal(formatValue(obj[c.def.field], c.def.format, this.#o.format), { newlines: false });
      return { item: { title: label, text: [value, noted(obj)], picture: mark }, node: card(h("small", { class: "muted" }, label), h("p", { class: "stat-value" }, value), statNote(obj)) };
    } catch (err) {
      return { node: card(h("small", { class: "muted" }, reveal(c.def.label, { newlines: false })), errorBox("Could not load this card.", [errorMessage(err)])) };
    }
  }
}
