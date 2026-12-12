// The suppression list (issues #162 and #218, docs/kernel.md section 19).
//
// An Owner's page, because it holds addresses: the ones a provider reported
// (a permanent bounce, a spam complaint, a STOP reply). An unsubscribe by the
// link is not here, it is a stop on the contact, and the page says so. Each
// entry shows the address, the reason in the kernel's words, the date, and
// the contact that has the address when there is one. Remove asks for a
// confirm step first. Removing an entry gives no consent by itself, and the
// page says so. The entries are blocks, not a table: on a phone the address,
// the reason and Remove are all on the screen without scrolling sideways.
import type { KernelClient, SuppressionInfo, WorkspaceUser } from "./client.ts";
import { errorBox, errorMessages } from "./common.ts";
import { contactHref } from "./contacts-view.ts";
import { formatValue, type FormatOptions } from "./format.ts";
import { h, hOn, type VNode } from "./vdom.ts";
import { reveal } from "./visible.ts";

export type SuppressionsOptions = {
  client: KernelClient;
  onChange: () => void;
  format?: FormatOptions;
};

type Status = { kind: "ok" | "error"; messages: string[] };

// The kernel lists at most this many, the newest first.
const LIST_MAX = 500;
const CHANNEL: Record<string, string> = { email: "Email", sms: "Text messages" };
const REASON: Record<string, string> = { hard_bounce: "Bounced", complaint: "Marked as spam", stop: "Replied STOP" };
const one = (v: unknown) => reveal(String(v ?? ""), { newlines: false });

export class SuppressionsView {
  readonly #o: SuppressionsOptions;
  #confirm: string | null = null;
  #status: Status | undefined;

  constructor(o: SuppressionsOptions) {
    this.#o = o;
  }

  // Messages and confirm steps do not survive leaving the page.
  leave(route: string): void {
    if (route !== "suppressions") {
      this.#confirm = null;
      this.#status = undefined;
    }
  }

  async render(me: WorkspaceUser): Promise<VNode> {
    const title = h("h1", {}, "Suppression list");
    const back = h("p", {}, h("a", { href: "#/contacts" }, "All contacts"));
    if (me.role !== "owner") {
      return h("section", { class: "contacts", id: "suppressions" }, title, back, h("p", { class: "muted" }, "Only an Owner can see the suppression list, because it holds addresses. A contact's own page says whether its address is on the list."));
    }
    let list: readonly SuppressionInfo[];
    try {
      list = await this.#o.client.listSuppressions();
    } catch (err) {
      return h("section", { class: "contacts", id: "suppressions" }, title, back, errorBox("Could not load the suppression list.", errorMessages(err)));
    }
    const st = this.#status;
    return h(
      "section",
      { class: "contacts", id: "suppressions" },
      title,
      back,
      h("p", { id: "suppressions-holds" }, "The addresses a provider reported: a permanent bounce, a spam complaint or a STOP reply. An address on this list gets no marketing, whatever its contact agreed to; after a permanent bounce it gets nothing at all."),
      // The unsubscribe link writes a stop on the contact and nothing here
      // (worker/kernel/unsubscribe.ts), so this page says where to look.
      h("p", { id: "suppressions-not-unsubscribes" }, "An unsubscribe by the link in an email is not on this list. It is kept with the contact as a stop: open the contact to see it, or to record that they agreed again."),
      h("p", { class: "attention", id: "suppressions-no-consent" }, "Removing an entry gives no consent by itself: marketing goes to that person only if they agreed."),
      st ? (st.kind === "ok" ? h("div", { class: "notice ok", role: "status", id: "suppressions-status" }, st.messages.join(" ")) : errorBox("Could not remove the entry.", st.messages)) : null,
      list.length === 0 ? h("p", { class: "card empty", id: "suppressions-empty" }, "No address is on the suppression list.") : list.map((e) => this.#entry(e)),
      list.length >= LIST_MAX ? h("p", { class: "muted small" }, `Only the newest ${LIST_MAX} entries are shown.`) : null,
    );
  }

  #entry(e: SuppressionInfo): VNode {
    const fmt = (s: string) => formatValue(s, "datetime", this.#o.format);
    const none = (what: string) => h("span", { class: "muted" }, what);
    return h(
      "div",
      { class: "card", id: `suppression-${e.id}` },
      h("p", { class: "chips" }, h("span", { class: "badge" }, CHANNEL[e.channel] ?? one(e.channel)), h("span", { class: "badge" }, REASON[e.reason] ?? one(e.reason))),
      h(
        "dl",
        { class: "meta" },
        h("dt", {}, "Address"),
        h("dd", {}, e.address ? one(e.address) : none("Not kept: its contact was deleted on request")),
        h("dt", {}, "Why"),
        h("dd", {}, e.text),
        h("dt", {}, "Since"),
        h("dd", {}, h("time", { datetime: e.createdAt }, fmt(e.createdAt))),
        h("dt", {}, "Contact"),
        // The name is a person's or a plugin's text.
        h("dd", {}, e.contact ? h("a", { href: contactHref(e.contact.id) }, e.contact.name && e.contact.name.trim() !== "" ? one(e.contact.name) : "No name") : none("No contact has this address")),
        // "generic" is the kernel's own endpoint for a provider's signed
        // reports; any other source is the provider plugin that reported it.
        h("dt", {}, "Reported by"),
        h("dd", {}, e.source === "generic" ? "A provider's signed report" : `Plugin ${one(e.source)}`),
      ),
      this.#confirm === e.id
        ? h(
            "div",
            { class: "confirm" },
            h("span", {}, "Remove this address from the suppression list? Removing it gives no consent by itself: marketing goes to this person only if they agreed."),
            hOn("button", { type: "button", class: "danger", id: `suppression-remove-now-${e.id}` }, { click: () => this.remove(e.id) }, "Remove from the list"),
            hOn("button", { type: "button", id: `suppression-remove-cancel-${e.id}` }, { click: () => ((this.#confirm = null), this.#o.onChange()) }, "Cancel"),
          )
        : hOn("button", { type: "button", class: "danger", id: `suppression-remove-${e.id}` }, { click: () => ((this.#confirm = e.id), (this.#status = undefined), this.#o.onChange()) }, "Remove from the list"),
    );
  }

  // Public so tests can drive it the same way the DOM applier does.
  async remove(id: string): Promise<void> {
    this.#confirm = null;
    try {
      await this.#o.client.removeSuppression(id);
      this.#status = { kind: "ok", messages: ["Removed from the suppression list.", "That gives no consent by itself: marketing goes to that person only if they agreed."] };
    } catch (err) {
      this.#status = { kind: "error", messages: errorMessages(err) };
    }
    this.#o.onChange();
  }
}
