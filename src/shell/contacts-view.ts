// The Contacts view (issue #163, docs/kernel.md section 20).
//
// Every role sees the contact list and can search it. An Owner can delete a
// contact on the person's request: final, so it asks for a confirm step
// first, like Unpublish and Disable. Below the list an Owner sees the past
// deletions, with no personal detail, and for each plugin that could hold the
// contact's data whether it confirmed. Names are plugin or visitor text:
// shown as text, hidden characters as markers.
import type { ContactDeletionInfo, ContactDeletionStatus, ContactFieldInfo, ContactSummary, KernelClient, WorkspaceUser } from "./client.ts";
import { errorBox, errorMessages } from "./common.ts";
import { formatValue, type FormatOptions } from "./format.ts";
import { h, hOn, type FormValues, type VNode } from "./vdom.ts";
import { reveal } from "./visible.ts";

export type ContactsOptions = {
  client: KernelClient;
  onChange: () => void;
  format?: FormatOptions;
};

type Status = { kind: "ok" | "error"; messages: string[] };

const STATUS_WORDS: Record<ContactDeletionStatus, string> = {
  confirmed: "confirmed",
  waiting: "not confirmed yet",
  failed: "did not confirm: its handler failed",
  not_subscribed: "did not confirm: it was not told (it does not handle contact deletions)",
  kept_data: "not told: it is uninstalled and its data is kept",
};

export class ContactsView {
  readonly #o: ContactsOptions;
  #text = "";
  #confirm: string | null = null;
  #status: Status | undefined;

  constructor(o: ContactsOptions) {
    this.#o = o;
  }

  // Messages, the search and confirm steps do not survive leaving the page.
  leave(route: string): void {
    if (route !== "contacts") {
      this.#confirm = null;
      this.#status = undefined;
      this.#text = "";
    }
  }

  async render(me: WorkspaceUser): Promise<VNode> {
    let contacts: readonly ContactSummary[];
    try {
      contacts = await this.#o.client.findContacts(this.#text);
    } catch (err) {
      return h("section", { class: "contacts" }, h("h1", {}, "Contacts"), errorBox("Could not load the contacts.", errorMessages(err)));
    }
    const owner = me.role === "owner";
    const one = (v: unknown) => reveal(String(v ?? ""), { newlines: false });
    const fmt = (s: string) => formatValue(s, "datetime", this.#o.format);
    let deletions: readonly ContactDeletionInfo[] | Error | null = null;
    if (owner) {
      try {
        deletions = await this.#o.client.listContactDeletions();
      } catch (err) {
        deletions = err instanceof Error ? err : new Error(String(err));
      }
    }
    return h(
      "section",
      { class: "contacts" },
      h("h1", {}, "Contacts"),
      h("p", { class: "muted" }, owner ? "Everyone your plugins and forms have added. When a person asks you to delete what you hold about them, use Delete on request." : "Everyone your plugins and forms have added."),
      this.#status ? (this.#status.kind === "ok" ? h("div", { class: "notice ok", role: "status" }, this.#status.messages.join(" ")) : errorBox("Could not delete the contact.", this.#status.messages)) : null,
      hOn(
        "form",
        { class: "form", id: "form-contact-search" },
        { submit: (v) => this.search(v) },
        h("div", { class: "field" }, h("label", { for: "f-contact-text" }, "Search by name or email"), h("input", { id: "f-contact-text", name: "text", value: this.#text })),
        h("button", { type: "submit" }, "Search"),
      ),
      contacts.length === 0
        ? h("p", { class: "muted" }, this.#text ? "No contact matches." : "No contacts yet.")
        : h(
            "table",
            { class: "table", id: "contacts-table" },
            h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "Name"), h("th", { scope: "col" }, "Email"), h("th", { scope: "col" }, "Phone"), h("th", { scope: "col" }, "Details from plugins"), h("th", { scope: "col" }, "Updated"), owner ? h("th", { scope: "col" }, "") : null)),
            h(
              "tbody",
              {},
              contacts.map((c) =>
                h(
                  "tr",
                  { id: `contact-${c.id}` },
                  h("td", {}, c.name ? one(c.name.text) : h("span", { class: "muted" }, "No name")),
                  h("td", {}, one(c.email)),
                  h("td", {}, one(c.phone)),
                  h("td", {}, this.#fields(c.id, c.fields ?? [])),
                  h("td", {}, h("time", { datetime: c.updatedAt }, fmt(c.updatedAt))),
                  owner ? h("td", {}, this.#deleteControl(c.id)) : null,
                ),
              ),
            ),
          ),
      deletions === null ? null : this.#deletions(deletions, fmt),
    );
  }

  // Contract 0.4 (issue #168): what installed plugins keep on the contact,
  // read only. Each line names the plugin; everything but the type is the
  // plugin's text, shown as text.
  #fields(id: string, fields: readonly ContactFieldInfo[]): VNode {
    if (fields.length === 0) return h("span", { class: "muted" }, "None");
    const one = (v: unknown) => reveal(String(v ?? ""), { newlines: false });
    const value = (f: ContactFieldInfo) => (f.type === "boolean" ? (f.value.value ? "yes" : "no") : one(f.value.value));
    return h(
      "ul",
      { class: "contact-fields", id: `contact-fields-${id}` },
      fields.map((f) => h("li", {}, h("strong", {}, one(f.title.text)), ": ", value(f), " ", h("span", { class: "muted" }, "(from ", one(f.displayName.text), ")"))),
    );
  }

  #deleteControl(id: string): VNode {
    if (this.#confirm !== id) {
      return hOn("button", { type: "button", class: "danger", id: `delete-contact-${id}` }, { click: () => ((this.#confirm = id), this.#o.onChange()) }, "Delete on request");
    }
    return h(
      "div",
      { class: "confirm" },
      h(
        "span",
        {},
        "Delete this contact for good? Their history, deals and consent records are removed, waiting messages to them are withdrawn, and every plugin is told to delete what it keeps. Their email and phone go on the do-not-contact list, so they never get marketing again, even if they are added back. This cannot be undone.",
      ),
      hOn("button", { type: "button", class: "danger", id: `delete-contact-now-${id}` }, { click: () => this.deleteContact(id) }, "Delete for good"),
      hOn("button", { type: "button", id: `delete-contact-cancel-${id}` }, { click: () => ((this.#confirm = null), this.#o.onChange()) }, "Cancel"),
    );
  }

  #deletions(list: readonly ContactDeletionInfo[] | Error, fmt: (s: string) => string): VNode {
    const body =
      list instanceof Error
        ? errorBox("Could not load the deletions.", errorMessages(list))
        : list.length === 0
          ? h("p", { class: "muted" }, "No contact has been deleted.")
          : h(
              "table",
              { class: "table", id: "contact-deletions-table" },
              h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "Deleted"), h("th", { scope: "col" }, "Removed"), h("th", { scope: "col" }, "Plugins"))),
              h(
                "tbody",
                {},
                list.map((d) =>
                  h(
                    "tr",
                    { id: `contact-deletion-${d.id}` },
                    h("td", {}, h("time", { datetime: d.deletedAt }, fmt(d.deletedAt))),
                    h("td", {}, `${d.counts.timelineEntries} history entries, ${d.counts.deals} deals, ${d.counts.consentRecords} consent records, ${d.counts.approvalsWithdrawn} waiting sign-offs withdrawn${d.counts.sendsEnded ? `, ${d.counts.sendsEnded} approved messages stopped before sending` : ""}`),
                    h(
                      "td",
                      {},
                      d.plugins.length === 0
                        ? h("span", { class: "muted" }, "No plugin could hold this contact's data.")
                        : h(
                            "ul",
                            {},
                            d.plugins.map((p) => h("li", { class: p.status === "confirmed" ? "ok" : "attention" }, h("code", {}, reveal(p.plugin, { newlines: false })), ` ${STATUS_WORDS[p.status] ?? p.status}`)),
                          ),
                    ),
                  ),
                ),
              ),
            );
    return h(
      "section",
      { class: "contact-deletions" },
      h("h2", {}, "Deletions on request"),
      h("p", { class: "muted" }, "No personal detail is kept here. A plugin confirms by handling the deletion without an error; a plugin that did not confirm may still keep data about that person, so check it."),
      body,
    );
  }

  // Public so tests can drive them the same way the DOM applier does.
  async search(values: FormValues): Promise<void> {
    this.#text = typeof values.text === "string" ? values.text.trim() : "";
    this.#confirm = null;
    this.#o.onChange();
  }

  async deleteContact(id: string): Promise<void> {
    this.#confirm = null;
    try {
      const d = await this.#o.client.deleteContact(id);
      const told = d.plugins.length;
      this.#status = {
        kind: "ok",
        messages: [
          "The contact was deleted.",
          told === 0 ? "No plugin could hold their data." : `${told} plugin${told === 1 ? " was" : "s were"} asked to delete what ${told === 1 ? "it keeps" : "they keep"}; the list below shows who confirmed.`,
          ...(d.warning ? [d.warning] : []),
        ],
      };
    } catch (err) {
      this.#status = { kind: "error", messages: errorMessages(err) };
    }
    this.#o.onChange();
  }
}
