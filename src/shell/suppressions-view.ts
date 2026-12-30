// The suppression list (issues #162, #218 and #221, docs/kernel.md section
// 19): a part of the Suppressed screen (contacts-view.ts).
//
// An Owner's, because it holds addresses: the ones a provider reported
// (a permanent bounce or a spam complaint). An unsubscribe by the
// link is not here, it is a stop on the contact, and the tab says so. Each
// entry shows the address, the reason in the kernel's words, the date, and
// the contact that has the address when there is one. Remove asks for a
// confirm step first. Removing an entry gives no consent by itself, and the
// tab says so. The entries are blocks, not a table: on a phone the address,
// the reason and Remove are all on the screen without scrolling sideways.
// Issue #224: a search by address reaches entries past the newest 500, and
// the removals (who, when, never the address) are listed below the entries.
import { KernelApiError, type KernelClient, type SuppressionInfo, type SuppressionRemoval } from "./client.ts";
import { errorBox, errorMessages, Folds } from "./common.ts";
import { contactHref } from "./contacts-view.ts";
import { formatValue, type FormatOptions } from "./format.ts";
import { lines } from "./arrange.ts";
import { h, hOn, type Child, type FormValues, type VNode } from "./vdom.ts";
import { reveal } from "./visible.ts";

export type SuppressionsOptions = {
  client: KernelClient;
  onChange: () => void;
  format?: FormatOptions;
};

type Status = { kind: "ok" | "error"; messages: string[] };

// The kernel lists at most this many, the newest first; a search by address
// reaches the rest (issue #224).
const LIST_MAX = 500;
const REASON: Record<string, string> = { hard_bounce: "Bounced", complaint: "Marked as spam" };
const one = (v: unknown) => reveal(String(v ?? ""), { newlines: false });

const who = (e: SuppressionInfo): string => (!e.contact ? "none has this address" : e.contact.name && e.contact.name.trim() !== "" ? one(e.contact.name) : "No name");
const reporter = (e: SuppressionInfo): string => (e.source === "generic" ? "A provider's signed report" : `Plugin ${one(e.source)}`);

export class SuppressionsView {
  readonly #o: SuppressionsOptions;
  #confirm: string | null = null;
  // The address searched for ("" for the whole list).
  #search = "";
  #status: Status | undefined;
  readonly #folds = new Folds();

  constructor(o: SuppressionsOptions) {
    this.#o = o;
  }

  // Messages and confirm steps do not survive leaving the tab
  // (contacts-view.ts).
  reset(): void {
    this.#folds.clear();
    this.#confirm = null;
    this.#search = "";
    this.#status = undefined;
  }

  // The search by address (Enter or Search). An empty box shows the list.
  async find(values: FormValues): Promise<void> {
    this.#search = typeof values.address === "string" ? values.address.trim() : "";
    this.#confirm = null;
    this.#status = undefined;
    this.#o.onChange();
  }

  // What the tab holds, for an Owner: the Contacts screen draws the heading
  // and the tabs, and asks for this only when an Owner opens the tab.
  async body(): Promise<Child> {
    let list: readonly SuppressionInfo[];
    try {
      list = await this.#o.client.listSuppressions(this.#search === "" ? undefined : this.#search);
    } catch (err) {
      // A search the kernel refuses (not an email address) says so, and the
      // box stays to try again.
      if (this.#search !== "" && err instanceof KernelApiError && err.status === 400) return [this.#searchForm(), errorBox("That is not a valid email address.", errorMessages(err))];
      return [errorBox("Could not load the suppression list.", errorMessages(err))];
    }
    let removals: readonly SuppressionRemoval[] | Error;
    try {
      removals = await this.#o.client.listSuppressionRemovals();
    } catch (err) {
      removals = err instanceof Error ? err : new Error(String(err));
    }
    const st = this.#status;
    const fmt = (iso: string) => formatValue(iso, "datetime", this.#o.format);
    return [
      // The unsubscribe link writes a stop on the contact and nothing here
      // (worker/kernel/unsubscribe.ts), so this says where to look.
      h("p", { class: "muted", id: "suppressions-holds" }, "After a permanent bounce an address gets nothing at all. Someone who unsubscribed is not listed here: their contact shows it."),
      st ? (st.kind === "ok" ? h("div", { class: "notice ok", role: "status", id: "suppressions-status" }, st.messages.join(" ")) : errorBox("Could not remove the entry.", st.messages)) : null,
      this.#searchForm(),
      ...(list.length === 0
        ? [h("p", { class: "card empty", id: "suppressions-empty" }, this.#search === "" ? "No address has bounced or complained." : "That address is not on the suppression list.")]
        : [lines("suppressed", "bounced", list.map((e) => ({ title: e.address ? one(e.address) : "Address not kept: its contact was deleted on request", text: [REASON[e.reason] ?? one(e.reason), ". ", e.text, " Contact: ", who(e), ". Reported by: ", reporter(e), "."], when: h("time", { datetime: e.createdAt }, fmt(e.createdAt)), tone: "bad", href: e.contact ? contactHref(e.contact.id) : null, id: `suppression-${e.id}`, actions: this.#removal(e) })), h("div", { class: "lines-own" }, list.map((e) => this.#entry(e))))]),
      ...(this.#search === "" && list.length >= LIST_MAX ? [h("p", { class: "muted small", id: "suppressions-capped" }, `Only the newest ${LIST_MAX} entries are shown. Search for an address to find any other.`)] : []),
      this.#folds.node("suppression-removals-fold", "Removed from this list", removals instanceof Error
        ? errorBox("Could not load the removals.", errorMessages(removals))
        : removals.length === 0
          ? h("p", { class: "muted", id: "suppression-removals-empty" }, "No entry has been removed from the list.")
          : h(
              "ul",
              { class: "list", id: "suppression-removals" },
              removals.map((r) =>
                h(
                  "li",
                  { id: `suppression-removal-${r.id}` },
                  `Removed ${fmt(r.removedAt)} by ${one(r.removedByName ?? r.removedBy)}. It was listed as ${(REASON[r.reason] ?? one(r.reason)).toLowerCase()} since ${fmt(r.listedAt)}.`,
                ),
              ),
            )),
    ];
  }

  #searchForm(): VNode {
    return hOn(
      "form",
      { class: "form", id: "form-suppression-search" },
      { submit: (v) => this.find(v) },
      h("div", { class: "field" }, h("label", { for: "f-suppression-address" }, "Find an address"), h("input", { id: "f-suppression-address", name: "address", value: this.#search, placeholder: "name@example.com", autocomplete: "off" })),
      h("button", { type: "submit" }, "Search"),
      this.#search === "" ? null : hOn("button", { type: "button", id: "suppression-search-clear" }, { click: () => this.find({ address: "" }) }, "Show the whole list"),
    );
  }

  #entry(e: SuppressionInfo): VNode {
    const fmt = (s: string) => formatValue(s, "datetime", this.#o.format);
    const none = (what: string) => h("span", { class: "muted" }, what);
    return h(
      "div",
      { class: "card", id: `suppression-${e.id}` },
      h("p", { class: "chips" }, h("span", { class: "badge" }, REASON[e.reason] ?? one(e.reason))),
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
        h("dd", {}, reporter(e)),
      ),
      this.#removal(e),
    );
  }

  #removal(e: SuppressionInfo): VNode {
    return this.#confirm === e.id
      ? h(
          "div",
          { class: "confirm" },
          h("span", {}, "Remove this address from the suppression list? Removing it gives no consent by itself: marketing goes to this person only if they agreed."),
          hOn("button", { type: "button", class: "danger", id: `suppression-remove-now-${e.id}` }, { click: () => this.remove(e.id) }, "Remove from the list"),
          hOn("button", { type: "button", id: `suppression-remove-cancel-${e.id}` }, { click: () => ((this.#confirm = null), this.#o.onChange()) }, "Cancel"),
        )
      : hOn("button", { type: "button", class: "danger", id: `suppression-remove-${e.id}` }, { click: () => ((this.#confirm = e.id), (this.#status = undefined), this.#o.onChange()) }, "Remove from the list");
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
