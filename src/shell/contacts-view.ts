// The Contacts view (issues #163 and #218, docs/kernel.md section 20).
//
// Every role sees the contact list, can search it and can add a contact
// (name, email, phone); each name opens the contact's own page
// (contact-view.ts). An Owner can delete a contact on the person's request:
// final, so it asks for a confirm step first, like Unpublish and Disable.
// Below the list an Owner sees the past deletions, with no personal detail,
// and for each plugin that could hold the contact's data whether it
// confirmed. Names are plugin or visitor text: shown as text, hidden
// characters as markers.
import type { ContactDeletionInfo, ContactDeletionStatus, ContactFieldInfo, ContactSummary, DoNotContactEntry, DoNotContactRemoval, KernelClient, WorkspaceUser } from "./client.ts";
import { errorBox, errorMessages } from "./common.ts";
import { formatValue, type FormatOptions } from "./format.ts";
import { h, hOn, type FormValues, type VNode } from "./vdom.ts";
import { reveal } from "./visible.ts";

export type ContactsOptions = {
  client: KernelClient;
  onChange: () => void;
  format?: FormatOptions;
};

// `title`: what did not work. `open`: the contact a message is about, linked
// from the notice.
type Status = { kind: "ok" | "error"; messages: string[]; title?: string; open?: string };

// The three things a person types for a contact, as the forms name them. An
// empty box is left out: the kernel then keeps what is stored.
export const CONTACT_INPUTS = ["name", "email", "phone"] as const;
export function typedContact(values: FormValues): Partial<Record<(typeof CONTACT_INPUTS)[number], string>> {
  const out: Partial<Record<(typeof CONTACT_INPUTS)[number], string>> = {};
  for (const k of CONTACT_INPUTS) {
    const v = values[k];
    if (typeof v === "string" && v.trim() !== "") out[k] = v.trim();
  }
  return out;
}

// The name, email and phone boxes of the add and edit forms. `prefix` keeps
// the ids of two forms apart.
export function contactInputs(prefix: string, value: Partial<Record<(typeof CONTACT_INPUTS)[number], string>>): VNode[] {
  return [
    h("div", { class: "field" }, h("label", { for: `f-${prefix}-name` }, "Name"), h("input", { id: `f-${prefix}-name`, name: "name", value: value.name ?? "", autocomplete: "off" })),
    h("div", { class: "field" }, h("label", { for: `f-${prefix}-email` }, "Email"), h("input", { id: `f-${prefix}-email`, name: "email", type: "email", value: value.email ?? "", autocomplete: "off" })),
    h(
      "div",
      { class: "field" },
      h("label", { for: `f-${prefix}-phone` }, "Phone"),
      h("input", { id: `f-${prefix}-phone`, name: "phone", type: "tel", value: value.phone ?? "", autocomplete: "off" }),
      h("small", { class: "muted" }, "Start with + and the country code, for example +1 202 555 0143."),
    ),
  ];
}

// The hash of a contact's own page.
export const contactHref = (id: string) => `#/contacts/${encodeURIComponent(id)}`;

// The value of a detail a plugin keeps on a contact (issue #168), as text:
// it is the plugin's data, never markup.
export function fieldValue(f: ContactFieldInfo): string {
  return f.type === "boolean" ? (f.value.value ? "yes" : "no") : reveal(String(f.value.value ?? ""), { newlines: false });
}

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
  // Issue #218: the add form is open, and what was typed into it when the
  // kernel refused it.
  #adding = false;
  #addKeep: FormValues | null = null;
  // Issue #189: the address the Owner typed, what the kernel said about it,
  // and the status of the last removal. The address stays in this page only.
  #dncAddress = "";
  #dncResult: readonly DoNotContactEntry[] | null = null;
  #dncConfirm = false;
  #dncStatus: Status | undefined;

  constructor(o: ContactsOptions) {
    this.#o = o;
  }

  // Messages, the search, the add form and confirm steps do not survive
  // leaving the page.
  leave(route: string): void {
    if (route !== "contacts") {
      this.#confirm = null;
      this.#status = undefined;
      this.#text = "";
      this.#adding = false;
      this.#addKeep = null;
      this.#dncAddress = "";
      this.#dncResult = null;
      this.#dncConfirm = false;
      this.#dncStatus = undefined;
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
    const st = this.#status;
    return h(
      "section",
      { class: "contacts" },
      h("h1", {}, "Contacts"),
      h(
        "p",
        { class: "muted" },
        owner
          ? "Everyone you, your plugins and your forms have added. Open a contact to correct it or to record what the person said about marketing messages. When a person asks you to delete what you hold about them, use Delete on request."
          : "Everyone you, your plugins and your forms have added. Open a contact to correct it or to record what the person said about marketing messages.",
      ),
      st
        ? st.kind === "ok"
          ? h("div", { class: "notice ok", role: "status", id: "contacts-status" }, st.messages.join(" "), st.open ? [" ", h("a", { href: contactHref(st.open), id: "contact-added-open" }, "Open the contact")] : null)
          : errorBox(st.title ?? "Could not delete the contact.", st.messages)
        : null,
      this.#adding
        ? this.#addForm()
        : h(
            "p",
            { class: "buttons" },
            hOn("button", { type: "button", id: "contact-add" }, { click: () => ((this.#adding = true), (this.#status = undefined), this.#o.onChange()) }, "Add a contact"),
            // The suppression list holds addresses: an Owner's page.
            owner ? h("a", { class: "button", href: "#/contacts/suppressions", id: "suppressions-link" }, "Suppression list") : null,
          ),
      hOn(
        "form",
        { class: "form", id: "form-contact-search" },
        { submit: (v) => this.search(v) },
        h("div", { class: "field" }, h("label", { for: "f-contact-text" }, "Search by name or email"), h("input", { id: "f-contact-text", name: "text", value: this.#text })),
        h("button", { type: "submit" }, "Search"),
      ),
      contacts.length === 0
        ? h("p", { class: "card empty" }, this.#text ? "No contact matches." : "No contacts yet.")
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
                  // The way into the contact's page, in the first column so a
                  // phone shows it without scrolling the table sideways.
                  h("td", {}, h("a", { href: contactHref(c.id), id: `contact-open-${c.id}` }, c.name && c.name.text.trim() !== "" ? one(c.name.text) : "No name")),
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
      owner ? await this.#doNotContact(fmt) : null,
    );
  }

  // Issue #218: any role adds a contact. Like the MCP save_contact tool, the
  // kernel matches an existing contact by email, then by phone, so the answer
  // says whether the contact is new.
  #addForm(): VNode {
    return h(
      "div",
      { class: "card", id: "contact-add-card" },
      h("h2", {}, "Add a contact"),
      hOn(
        "form",
        { class: "form", id: "form-contact-add" },
        { submit: (v) => this.add(v) },
        contactInputs("contact-add", typedContact(this.#addKeep ?? {})),
        h("p", { class: "muted small" }, "A contact needs an email or a phone. Adding one sends nothing and records no consent: you record what the person said on the contact's page. If a contact with this email or phone is already here, it is changed, not added twice."),
        h("div", { class: "buttons" }, h("button", { type: "submit", class: "primary" }, "Add the contact"), hOn("button", { type: "button", id: "contact-add-cancel" }, { click: () => ((this.#adding = false), (this.#addKeep = null), (this.#status = undefined), this.#o.onChange()) }, "Cancel")),
      ),
    );
  }

  // Issue #189: an Owner checks an address against the do-not-contact list
  // and may remove it, after a confirm step. The list holds fingerprints, so
  // it is never shown; removals are listed below, with no address.
  async #doNotContact(fmt: (s: string) => string): Promise<VNode> {
    let removals: readonly DoNotContactRemoval[] | Error;
    try {
      removals = await this.#o.client.listDoNotContactRemovals();
    } catch (err) {
      removals = err instanceof Error ? err : new Error(String(err));
    }
    const listed = this.#dncResult?.filter((e) => e.listed) ?? [];
    const channelWord = (c: string) => (c === "sms" ? "phone number" : "email address");
    return h(
      "section",
      { class: "do-not-contact" },
      h("h2", {}, "Do-not-contact list"),
      h("p", { class: "muted" }, "An address goes on this list when its contact is deleted on request, and never gets marketing while it is listed. The list holds only fingerprints, so type the address to see whether it is on it. Removing it does not give consent: the person has to opt in again."),
      this.#dncStatus ? (this.#dncStatus.kind === "ok" ? h("div", { class: "notice ok", role: "status" }, this.#dncStatus.messages.join(" ")) : errorBox("Could not check the list.", this.#dncStatus.messages)) : null,
      hOn(
        "form",
        { class: "form", id: "form-dnc-check" },
        { submit: (v) => this.checkDoNotContact(v) },
        h("div", { class: "field" }, h("label", { for: "f-dnc-address" }, "Email address or phone number"), h("input", { id: "f-dnc-address", name: "address", value: this.#dncAddress, autocomplete: "off" })),
        h("button", { type: "submit" }, "Check"),
      ),
      this.#dncResult === null
        ? null
        : h(
            "div",
            { id: "dnc-result" },
            this.#dncResult.map((e) =>
              h("p", { class: e.listed ? "attention" : "muted" }, e.listed ? `This ${channelWord(e.channel)} is on the do-not-contact list (since ${fmt(e.addedAt ?? "")}).` : `This ${channelWord(e.channel)} is not on the list.`),
            ),
            listed.length === 0
              ? null
              : this.#dncConfirm
                ? h(
                    "div",
                    { class: "confirm" },
                    h("span", {}, "Remove this address from the do-not-contact list? It stays a record: who removed it and when, never the address. The person is not given consent; they have to opt in again."),
                    hOn("button", { type: "button", class: "danger", id: "dnc-remove-now" }, { click: () => this.removeDoNotContact() }, "Remove from the list"),
                    hOn("button", { type: "button", id: "dnc-remove-cancel" }, { click: () => ((this.#dncConfirm = false), this.#o.onChange()) }, "Cancel"),
                  )
                : hOn("button", { type: "button", class: "danger", id: "dnc-remove" }, { click: () => ((this.#dncConfirm = true), this.#o.onChange()) }, "Remove from the list"),
          ),
      h("h3", {}, "Removals"),
      removals instanceof Error
        ? errorBox("Could not load the removals.", errorMessages(removals))
        : removals.length === 0
          ? h("p", { class: "muted" }, "No address has been removed from the list.")
          : h(
              "table",
              { class: "table", id: "dnc-removals-table" },
              h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "Removed"), h("th", { scope: "col" }, "By"), h("th", { scope: "col" }, "Kind"), h("th", { scope: "col" }, "Listed since"))),
              h(
                "tbody",
                {},
                removals.map((r) =>
                  h(
                    "tr",
                    { id: `dnc-removal-${r.id}` },
                    h("td", {}, h("time", { datetime: r.removedAt }, fmt(r.removedAt))),
                    h("td", {}, reveal(r.removedByName ?? r.removedBy, { newlines: false })),
                    h("td", {}, channelWord(r.channel)),
                    h("td", {}, h("time", { datetime: r.listedAt }, fmt(r.listedAt))),
                  ),
                ),
              ),
            ),
    );
  }

  // Contract 0.4 (issue #168): what installed plugins keep on the contact,
  // read only. Each line names the plugin; everything but the type is the
  // plugin's text, shown as text.
  #fields(id: string, fields: readonly ContactFieldInfo[]): VNode {
    if (fields.length === 0) return h("span", { class: "muted" }, "None");
    const one = (v: unknown) => reveal(String(v ?? ""), { newlines: false });
    return h(
      "ul",
      { class: "contact-fields", id: `contact-fields-${id}` },
      fields.map((f) => h("li", {}, h("strong", {}, one(f.title.text)), ": ", fieldValue(f), " ", h("span", { class: "muted" }, "(from ", one(f.displayName.text), ")"))),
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

  async add(values: FormValues): Promise<void> {
    try {
      const r = await this.#o.client.saveContact(typedContact(values));
      this.#adding = false;
      this.#addKeep = null;
      const what = r.created ? "The contact was added." : r.changed ? "A contact with this email or phone was already here, so it was changed, not added." : "A contact with these details was already here. Nothing was changed.";
      this.#status = { kind: "ok", messages: [what, "Nothing was sent, and no consent was recorded."], open: r.contact.id };
    } catch (err) {
      // The form stays open with what was typed.
      this.#addKeep = values;
      this.#status = { kind: "error", title: "Could not add the contact.", messages: errorMessages(err) };
    }
    this.#o.onChange();
  }

  async checkDoNotContact(values: FormValues): Promise<void> {
    this.#dncAddress = typeof values.address === "string" ? values.address.trim() : "";
    this.#dncConfirm = false;
    this.#dncStatus = undefined;
    this.#dncResult = null;
    try {
      this.#dncResult = await this.#o.client.checkDoNotContact(this.#dncAddress);
    } catch (err) {
      this.#dncStatus = { kind: "error", messages: errorMessages(err) };
    }
    this.#o.onChange();
  }

  async removeDoNotContact(): Promise<void> {
    this.#dncConfirm = false;
    try {
      const removed = await this.#o.client.removeDoNotContact(this.#dncAddress);
      this.#dncStatus = { kind: "ok", messages: [`Removed from the do-not-contact list (${removed.length === 1 ? "1 entry" : `${removed.length} entries`}). This does not give consent: the person has to opt in again.`] };
      this.#dncAddress = "";
      this.#dncResult = null;
    } catch (err) {
      this.#dncStatus = { kind: "error", messages: errorMessages(err) };
    }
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
