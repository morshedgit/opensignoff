// A plugin's automations (issue #167, docs/kernel.md section 23), for an
// Owner or a Marketer: what each one does (trigger, steps, every exact
// text), whether an approval turned it on (its daily cap, end date and
// messages sent today), and the buttons to ask for it to be turned on, or to
// pause, resume or stop it. Turning one on only makes a ticket; an Owner, or
// a Marketer other than the one who asked, approves it in the inbox.
import type { AutomationInfo, KernelClient, PluginSummary, WorkspaceUser } from "./client.ts";
import { errorBox, errorMessages } from "./common.ts";
import { formatValue, type FormatOptions } from "./format.ts";
import { h, hOn, type FormValues, type VNode } from "./vdom.ts";
import { reveal } from "./visible.ts";

export type AutomationsOptions = {
  client: KernelClient;
  onChange: () => void;
  format?: FormatOptions;
};

type Status = { kind: "ok" | "error"; messages: string[] };

const STATE: Record<string, string> = { active: "On", paused: "Paused", stopped: "Stopped", ended: "Ended" };

export class AutomationsView {
  readonly #o: AutomationsOptions;
  #status: { plugin: string; name: string; status: Status } | undefined;

  constructor(o: AutomationsOptions) {
    this.#o = o;
  }

  leave(route: string): void {
    if (route !== "automations") this.#status = undefined;
  }

  // #/automations: the way in from the sidebar. Every installed plugin links
  // to its own automations page, which says when it declares none.
  index(me: WorkspaceUser, plugins: readonly PluginSummary[] | null): VNode {
    const title = h("h1", {}, "Automations");
    if (me.role === "staff") return h("section", { class: "account" }, title, h("p", { class: "muted" }, "Only an Owner or a Marketer can see and turn on automations."));
    if (!plugins) return h("section", { class: "account" }, title, errorBox("Could not load the plugins.", []));
    return h(
      "section",
      { class: "account", id: "automations-index" },
      title,
      h("p", { class: "muted" }, "An automation sends a plugin's follow-up messages without a sign-off each, once one approval turned it on. Pick a plugin to see its automations."),
      plugins.length
        ? h("ul", { class: "plugin-list" }, plugins.map((p) => h("li", { class: "card" }, h("a", { href: `#/automations/${encodeURIComponent(p.name)}` }, reveal(p.displayName, { newlines: false })), " ", h("small", { class: "muted" }, p.name))))
        : h("p", { class: "muted" }, "No plugins are installed."),
    );
  }

  async render(me: WorkspaceUser, plugin: string): Promise<VNode> {
    const title = h("h1", {}, `Automations of plugin ${plugin}`);
    if (me.role === "staff") return h("section", { class: "account" }, title, h("p", { class: "muted" }, "Only an Owner or a Marketer can see and turn on automations."));
    let list: readonly AutomationInfo[];
    try {
      list = await this.#o.client.listAutomations(plugin);
    } catch (err) {
      return h("section", { class: "account" }, title, errorBox("Could not load the automations.", errorMessages(err)));
    }
    return h(
      "section",
      { class: "account", id: "automations" },
      title,
      h("p", { class: "muted" }, "An automation sends the plugin's follow-up messages without a sign-off each, once one approval turned it on. Every message is still checked for consent and the sending limits."),
      list.length ? list.map((a) => this.#one(plugin, a)) : h("p", { class: "muted" }, "This plugin declares no automations."),
    );
  }

  #one(plugin: string, a: AutomationInfo): VNode {
    const one = (s: unknown) => reveal(String(s), { newlines: false });
    const status = this.#status?.plugin === plugin && this.#status.name === a.name ? this.#status.status : undefined;
    const c = a.current;
    const fmt = (iso: string) => formatValue(iso, "datetime", this.#o.format);
    const state = c
      ? h(
          "p",
          { id: `automation-state-${a.name}` },
          `${STATE[c.state] ?? one(c.state)}: at most ${c.dailyCap.toLocaleString("en-US")} messages a day until ${fmt(c.endsAt)}; ${c.sentToday.toLocaleString("en-US")} sent today (UTC). Approved in ${one(c.approvalId)}.`,
          c.covers ? null : c.sameAsInstalled ? null : " The plugin was updated and this automation changed since, so it needs a new approval.",
        )
      : h("p", { id: `automation-state-${a.name}` }, "Off.");
    const buttons = c
      ? (["pause", "resume", "stop"] as const)
          .filter((x) => (x === "pause" ? c.state === "active" : x === "resume" ? c.state === "paused" : true))
          .map((x) => hOn("form", { class: "inline", id: `automation-${x}-${a.name}` }, { submit: () => this.change(plugin, a.name, c.approvalId, x) }, h("button", { type: "submit" }, x === "pause" ? "Pause" : x === "resume" ? "Resume" : "Stop")))
      : [];
    const ask = a.pendingApprovalId
      ? h("p", { class: "notice" }, `Turning it on waits for sign-off: ${one(a.pendingApprovalId)}.`)
      : hOn(
          "form",
          { class: "form card", id: `automation-request-${a.name}` },
          { submit: (v) => this.request(plugin, a.name, v) },
          h("div", { class: "field" }, h("label", { for: `cap-${a.name}` }, "Daily cap"), h("input", { id: `cap-${a.name}`, name: "dailyCap", type: "number", min: "1", step: "1", required: true }), h("small", { class: "muted" }, "The most messages it may send in one day (UTC). Over it, each message asks for its own sign-off.")),
          h("div", { class: "field" }, h("label", { for: `ends-${a.name}` }, "End date"), h("input", { id: `ends-${a.name}`, name: "endsAt", type: "date", required: true }), h("small", { class: "muted" }, "At most a year ahead. After it, its messages ask for their own sign-off again.")),
          h("button", { type: "submit", class: "primary" }, c ? "Ask for a new approval" : "Ask to turn it on"),
        );
    return h(
      "article",
      { class: "card", id: `automation-${a.name}` },
      h("h2", {}, one(a.title), " ", h("small", { class: "muted" }, h("code", {}, one(a.name)))),
      h("p", { class: "plugin-text" }, reveal(a.description)),
      state,
      status ? (status.kind === "ok" ? h("div", { class: "notice ok", role: "status" }, status.messages.join(" ")) : errorBox("That did not work.", status.messages)) : null,
      buttons,
      h("p", { class: "muted" }, `Workflow ${one(a.workflow)}, ${a.steps.length} steps, ${a.messages.length} message${a.messages.length === 1 ? "" : "s"}. The approval card shows every text.`),
      ask,
    );
  }

  // Public so tests can drive them the way the DOM applier does.
  async request(plugin: string, name: string, v: FormValues): Promise<void> {
    const cap = Number(typeof v.dailyCap === "string" ? v.dailyCap.trim() : "");
    const endsAt = typeof v.endsAt === "string" ? v.endsAt.trim() : "";
    if (!Number.isInteger(cap) || cap < 1 || endsAt === "") {
      this.#status = { plugin, name, status: { kind: "error", messages: ["Give a daily cap of at least 1 and an end date."] } };
      return this.#o.onChange();
    }
    try {
      const t = await this.#o.client.requestAutomation(plugin, name, { dailyCap: cap, endsAt });
      this.#status = { plugin, name, status: { kind: "ok", messages: [`Asked. It waits for sign-off in the inbox (${t.approvalId}); someone else must approve it, unless you are an Owner.`] } };
    } catch (err) {
      this.#status = { plugin, name, status: { kind: "error", messages: errorMessages(err) } };
    }
    this.#o.onChange();
  }

  async change(plugin: string, name: string, approvalId: string, change: "pause" | "resume" | "stop"): Promise<void> {
    try {
      const r = await this.#o.client.changeAutomation(approvalId, change);
      this.#status = { plugin, name, status: { kind: "ok", messages: [`Now ${STATE[r.state] ?? r.state}.`] } };
    } catch (err) {
      this.#status = { plugin, name, status: { kind: "error", messages: errorMessages(err) } };
    }
    this.#o.onChange();
  }
}
