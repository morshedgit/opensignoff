// The Contacts screen (issues #163, #189, #218 and #221; docs/shell.md
// section 3c, docs/kernel.md sections 19 and 20).
//
// Two screens, each with its own entry in the menu:
//
//   #/contacts              Everyone: the list, a search, Add a contact
//   #/contacts/suppressed   Who gets no marketing: check an address, the
//                           addresses that bounced or complained
//                           (suppressions-view.ts), and what was deleted on
//                           request
//
// Every role gets the first. Each name opens the contact's own page
// (contact-view.ts), where a contact is corrected, what the person said about
// marketing is recorded, and an Owner deletes the contact on request. The
// second is an Owner's, like the kernel routes behind it.
// Names are plugin or visitor text: shown as text, hidden characters as
// markers.
//
// Issue #295: People has a filter by tag and one for each plugin's choice
// contact field, and each row a "…" menu of the plugins' actions on a
// contact (mount-actions.ts), each marked as its plugin's.
import type { DialogHost } from "./dialog.ts";
import { MountActions, mayRun, pluginMark, type Target } from "./mount-actions.ts";
import { CONTACT_LIST_MAX, KernelApiError, type ContactMounts, type ContactDeletionInfo, type ContactDeletionStatus, type ContactFieldInfo, type ContactSummary, type DoNotContactRemoval, type DoNotContactEntry, type KernelClient, type WorkspaceUser } from "./client.ts";
import { errorBox, errorMessages, timeNode } from "./common.ts";
import type { FormatOptions } from "./format.ts";
import { h, hOn, type Child, type FormValues, type VNode } from "./vdom.ts";
import { lines, screen } from "./arrange.ts";
import { reveal } from "./visible.ts";

export type ContactsOptions = {
  client: KernelClient;
  onChange: () => void;
  format?: FormatOptions;
  // Puts a part of the page in the place of the one that is shown and
  // touches nothing else (routes.ts ShellOptions `replace`). Without it the
  // whole page is drawn again.
  replace?: (node: VNode) => void;
  // The wait before a search (routes.ts ShellOptions `after`).
  after?: After;
  // Issue #295: the dialog a plugin action with input opens, focus by id,
  // and a nudge to ask for activity after an action ran.
  dialog?: DialogHost;
  focus?: (id: string) => void;
  started?: () => void;
};

// A contact a plugin action runs on, from its row.
export const contactRowTarget = (id: string): Target => ({ key: `row:${id}`, base: { contactId: id }, ids: `contact-row-${id}` });

// Runs `run` once `ms` milliseconds have passed, unless the function it
// returns is called first.
export type After = (ms: number, run: () => void) => () => void;
const afterTimeout: After = (ms, run) => {
  const id = setTimeout(run, ms);
  return () => clearTimeout(id);
};

// How long the search waits after the last change in its box before it asks
// the kernel, so a word typed quickly is one request.
export const SEARCH_PAUSE_MS = 250;

// The Suppression list tab's content, drawn by suppressions-view.ts and
// handed in, so that file can keep using this one's helpers.
export type ContactsPart = { body(): Promise<Child>; reset(): void };

export type ContactsTab = "people" | "suppressed";

// The screen that the word after "#/contacts/" names, or null (routes.ts).
// The three it was made of keep their old addresses.
export function contactsTab(word: string): ContactsTab | null {
  return ["suppressed", "deletions", "do-not-contact", "suppressions"].includes(word) ? "suppressed" : null;
}

// The answer to the last add. "found": nothing was added, because a contact
// with that email or phone is already here. `title`: what did not work.
// `open`: the contact a message is about, linked from the notice.
type Status = { kind: "ok" | "found" | "error"; messages: string[]; title?: string; open?: string };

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

const one = (v: unknown) => reveal(String(v ?? ""), { newlines: false });

export class ContactsView {
  readonly #o: ContactsOptions;
  readonly #suppressions: ContactsPart;
  #tab: ContactsTab = "people";
  // People. The search (issue #221): what the box holds, as typed; what
  // stops the wait before the kernel is asked for it, while there is one;
  // and a count that moves on whenever the list on the screen is about to
  // be another one, so that an answer is shown only while it is the last
  // one asked for. Then the answer to the last add, the add form and what
  // was typed into it when the kernel refused it (issue #218).
  #text = "";
  #pause: (() => void) | null = null;
  #asked = 0;
  #status: Status | undefined;
  #adding = false;
  #addKeep: FormValues | null = null;
  // Do-not-contact (issue #189): the address the Owner typed, what the
  // kernel said about it, and the status of the last removal. The address
  // stays in this tab only.
  #dncAddress = "";
  #dncResult: readonly DoNotContactEntry[] | null = null;
  #dncConfirm = false;
  #dncStatus: Status | undefined;
  // Counts each time what the screen shows is dropped: another tab, another
  // screen, or a new address to check. An answer to a request made before
  // that is dropped too, so "is on the list" is never shown beside an
  // address it was not asked for.
  #epoch = 0;
  // Issue #295: what plugins add (read once per visit), the filters chosen
  // (a tag; "<plugin>.<field>" to a value), and who the list is drawn for.
  #mounts: ContactMounts | null = null;
  #tag = "";
  #fieldFilters: Record<string, string> = {};
  #me: WorkspaceUser | null = null;
  readonly #actions: MountActions;

  constructor(o: ContactsOptions, suppressions: ContactsPart) {
    this.#o = o;
    this.#suppressions = suppressions;
    this.#actions = new MountActions({ client: o.client, dialog: o.dialog, focus: o.focus, started: o.started, shown: () => void this.#list() });
  }

  // The plugin actions, for tests (they drive them as the DOM would).
  get actions(): MountActions {
    return this.#actions;
  }

  async #loadMounts(): Promise<ContactMounts> {
    if (!this.#mounts) {
      try {
        this.#mounts = await this.#o.client.contactMounts();
      } catch {
        return { filters: { tags: [], fields: [] }, actions: [] };
      }
    }
    return this.#mounts;
  }

  #filtersNow(): { tag?: string; fields?: Record<string, string> } {
    return { ...(this.#tag ? { tag: this.#tag } : {}), ...(Object.keys(this.#fieldFilters).length ? { fields: { ...this.#fieldFilters } } : {}) };
  }

  // Issue #295: a filter of the list ("" for any). `key` is "tag" or
  // "<plugin>.<field>". Public so tests can drive it as the DOM does.
  setFilter(key: string, value: string): Promise<void> {
    if (key === "tag") this.#tag = value;
    else if (value) this.#fieldFilters[key] = value;
    else delete this.#fieldFilters[key];
    return this.#list();
  }

  // Messages, the search, the add form, a typed address and confirm steps do
  // not survive leaving the screen, or opening another of its tabs.
  leave(route: string): void {
    if (route !== "contacts") this.#reset();
  }

  #reset(): void {
    this.#epoch++;
    // A search that waits, or whose answer is still out, is dropped too.
    this.#stopPause();
    this.#asked++;
    this.#text = "";
    this.#status = undefined;
    this.#adding = false;
    this.#addKeep = null;
    this.#dncAddress = "";
    this.#dncResult = null;
    this.#dncConfirm = false;
    this.#dncStatus = undefined;
    this.#suppressions.reset();
    this.#mounts = null;
    this.#tag = "";
    this.#fieldFilters = {};
    this.#actions.reset();
  }

  async render(me: WorkspaceUser, tab: ContactsTab = "people"): Promise<VNode> {
    if (tab !== this.#tab) {
      this.#reset();
      this.#tab = tab;
    }
    const owner = me.role === "owner";
    this.#me = me;
    if (tab === "suppressed") return this.#suppressed(owner);
    const body = await this.#people();
    const st = this.#status;
    return screen("contacts", { class: "contacts", id: "contacts" }, {
      title: h("h1", {}, "Contacts"),
      intro: h("p", { class: "muted" }, "Everyone you, your plugins and your forms have added. Every area of the app uses the same people."),
      _status: st
        ? st.kind === "error"
          ? errorBox(st.title ?? "That did not work.", st.messages)
          : // "found" is not a success: a plain notice, without the "ok" mark.
            h("div", { class: st.kind === "ok" ? "notice ok" : "notice", role: "status", id: "contacts-status" }, st.messages.join(" "), st.open ? [" ", h("a", { href: contactHref(st.open), id: st.kind === "ok" ? "contact-added-open" : "contact-found-open" }, "Open the contact")] : null)
        : null,
      ...body,
    }, { build: (p) => [p.title, p.intro, p._status, h("div", { id: "contacts-people" }, p.add, p.search, p.filters, p.list)] });
  }

  // Everyone the business must not email: addresses that bounced or complained,
  // and people deleted on request, with a box to check one address. An
  // Owner's, like the kernel routes behind it.
  async #suppressed(owner: boolean): Promise<VNode> {
    const head = [h("h1", {}, "Suppressed"), h("p", { class: "muted" }, "People who get no marketing from you, whatever a plugin tries to send.")];
    if (!owner) return h("section", { class: "contacts", id: "contacts" }, head, h("p", { class: "muted" }, "Only an Owner can see this list, because it holds addresses. A contact's own page says whether its address is on it."));
    const [check, bounced, deleted] = await Promise.all([this.#doNotContact(), this.#suppressions.body(), this.#deletions()]);
    return screen("suppressed", { class: "contacts", id: "contacts" }, {
      title: head[0],
      intro: head[1],
      check: h("div", { id: "contacts-do-not-contact" }, check),
      bounced: [h("h2", {}, "Bounced or marked as spam"), h("div", { id: "suppressions" }, bounced)],
      deleted: [h("h2", {}, "Deleted on request"), h("div", { id: "contacts-deletions" }, deleted)],
    });
  }

  // People: every role. The search asks the kernel, which looks through
  // every contact; the list itself holds the most recently changed ones.
  async #people(): Promise<{ add: Child; search: Child; filters: Child; list: Child }> {
    // This draws the list for the text in the box. A search that waits for
    // a pause, or whose answer is still out, has nothing left to show.
    this.#stopPause();
    this.#asked++;
    const text = this.#text.trim();
    const mounts = await this.#loadMounts();
    let results: VNode;
    try {
      results = this.#results(text, await this.#o.client.findContacts(text, this.#filtersNow()));
    } catch (err) {
      results = this.#noResults(err);
    }
    // The box is drawn after the answer, with what it holds by then.
    return { add: this.#adding ? this.#addForm() : null, search: this.#searchBar(), filters: this.#filterBar(mounts), list: results };
  }

  // The search box, with "Add a contact" beside it (under it on a phone).
  // The box has no button: the list changes as the person types (`typed`),
  // and Enter asks at once (`search`).
  #searchBar(): VNode {
    return h(
      "div",
      { class: "searchbar", id: "contacts-search" },
      hOn(
        "form",
        { class: "form", id: "form-contact-search" },
        { submit: (v) => this.search(v) },
        h("div", { class: "field" }, h("label", { for: "f-contact-text" }, "Search by name or email"), hOn("input", { id: "f-contact-text", name: "text", type: "search", value: this.#text, autocomplete: "off" }, { input: (value) => this.typed(value) })),
      ),
      this.#adding ? null : hOn("button", { type: "button", id: "contact-add" }, { click: () => ((this.#adding = true), (this.#status = undefined), this.#o.onChange()) }, "Add a contact"),
    );
  }

  // Issue #295: a filter by tag and one for each plugin's choice contact
  // field, each marked as its plugin's. None when there is nothing to
  // filter by.
  #filterBar(m: ContactMounts): VNode | null {
    if (!m.filters.tags.length && !m.filters.fields.length) return null;
    const select = (id: string, label: Child, key: string, values: readonly string[], chosen: string) =>
      h("div", { class: "field" }, h("label", { for: id }, label), hOn("select", { id }, { input: (v) => void this.setFilter(key, v) }, h("option", { value: "" }, "Any"), values.map((v) => h("option", { value: v, selected: chosen === v }, one(v)))));
    return h(
      "div",
      { class: "searchbar media-filters", id: "contacts-filters" },
      m.filters.tags.length ? select("contacts-filter-tag", "Tag", "tag", m.filters.tags, this.#tag) : null,
      m.filters.fields.map((f) => select(`contacts-filter-${f.plugin}-${f.field}`, [one(f.title), " ", h("small", { class: "muted" }, `(${pluginMark(f.plugin, f.displayName)})`)], `${f.plugin}.${f.field}`, f.values, this.#fieldFilters[`${f.plugin}.${f.field}`] ?? "")),
    );
  }

  // The kernel's list for a search text: the table and its count, or what
  // is said when there is none. It is one element, so that a search can put
  // a new one in its place and leave the box above it alone (`#list`).
  // `text` is the text the list was asked for, which the sentences repeat.
  #results(text: string, contacts: readonly ContactSummary[]): VNode {
    const n = contacts.length;
    const me = this.#me;
    const actions = me ? (this.#mounts?.actions ?? []).filter((a) => mayRun(a, me)) : [];
    const filtered = this.#tag !== "" || Object.keys(this.#fieldFilters).length > 0;
    return h(
      "div",
      { id: "contacts-results" },
      n === 0
        ? text
          ? h("div", { class: "card empty", id: "contacts-no-match" }, h("p", {}, `No contact matches "${one(text)}".`), hOn("button", { type: "button", id: "contact-search-clear" }, { click: () => this.clearSearch() }, "Clear the search"))
          : filtered
            ? h("p", { class: "card empty", id: "contacts-no-match" }, "No contact matches the filters.")
            : h("p", { class: "card empty", id: "contacts-empty" }, "No contacts yet.")
        : [
            lines("contacts", "list", contacts.map((c) => ({ title: c.name && c.name.text.trim() !== "" ? one(c.name.text) : "No name", text: [c.email, c.phone].filter((x) => x).map((x) => one(x!)).join(", "), when: timeNode(c.updatedAt, "date", this.#o.format), href: contactHref(c.id), id: `contact-${c.id}`, actions: actions.length && me ? this.#actions.menu(actions, me, contactRowTarget(c.id)) : null })), h(
              "table",
              { class: "table", id: "contacts-table" },
              h("thead", {}, h("tr", {}, [...["Name", "Email", "Phone", "Updated"], ...(actions.length ? ["Plugin actions"] : [])].map((c) => h("th", { scope: "col" }, c)))),
              h(
                "tbody",
                {},
                contacts.map((c) =>
                  h(
                    "tr",
                    { id: `contact-${c.id}` },
                    // The way into the contact's page, in the first column so
                    // a phone shows it without scrolling the table sideways.
                    h("th", { scope: "row" }, h("a", { href: contactHref(c.id), id: `contact-open-${c.id}` }, c.name && c.name.text.trim() !== "" ? one(c.name.text) : "No name")),
                    h("td", {}, one(c.email)),
                    h("td", {}, one(c.phone)),
                    h("td", { class: "muted" }, timeNode(c.updatedAt, "date", this.#o.format)),
                    actions.length && me ? h("td", {}, this.#actions.menu(actions, me, contactRowTarget(c.id))) : null,
                  ),
                ),
              ),
            )),
            h(
              "p",
              { class: "muted small", id: "contacts-count" },
              n >= CONTACT_LIST_MAX
                ? text
                  ? `The ${CONTACT_LIST_MAX} most recently changed contacts that match "${one(text)}" are shown. Type more of the name or the email to find another.`
                  : `The ${CONTACT_LIST_MAX} most recently changed contacts are shown. Search by name or email to find another.`
                : text
                  ? `${n} ${n === 1 ? "contact matches" : "contacts match"} "${one(text)}".`
                  : `${n} ${n === 1 ? "contact" : "contacts"}.`,
            ),
          ],
    );
  }

  // In the place of the list, when the kernel did not answer with one.
  #noResults(err: unknown): VNode {
    return h("div", { id: "contacts-results" }, errorBox("Could not load the contacts.", errorMessages(err)));
  }

  // Asks the kernel for the list of the text in the box and puts it in the
  // place of the list that is shown; the box is not touched. The last list
  // asked for wins: an answer that comes after a later one was asked for is
  // dropped, however late it comes. `#asked` moves on with every list asked
  // for, every whole page, and when the screen or the tab is left.
  async #list(): Promise<void> {
    const asked = ++this.#asked;
    const text = this.#text.trim();
    let results: VNode | null;
    try {
      results = this.#results(text, await this.#o.client.findContacts(text, this.#filtersNow()));
    } catch (err) {
      // Nobody is signed in any more: the whole page is drawn, which leads
      // to the sign-in page. Any other failure is said where the list was.
      results = err instanceof KernelApiError && err.status === 401 ? null : this.#noResults(err);
    }
    if (asked !== this.#asked) return;
    if (results && this.#o.replace) this.#o.replace(results);
    else this.#o.onChange();
  }

  #stopPause(): void {
    this.#pause?.();
    this.#pause = null;
  }

  // Issue #218: any role adds a contact. Adding never changes a contact that
  // is already there: the kernel looks for the email, then the phone, and
  // when it finds a contact it writes nothing and answers with that one.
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
        h("p", { class: "muted small" }, "A contact needs an email or a phone. Adding one sends nothing and records no consent: you record what the person said on the contact's page. If a contact with this email or phone is already here, nothing is added or changed, and you are shown that contact."),
        h("div", { class: "buttons" }, h("button", { type: "submit", class: "primary" }, "Add the contact"), hOn("button", { type: "button", id: "contact-add-cancel" }, { click: () => ((this.#adding = false), (this.#addKeep = null), (this.#status = undefined), this.#o.onChange()) }, "Cancel")),
      ),
    );
  }

  // Issue #163: the deletions an Owner made on a person's request, with no
  // personal detail, and for each plugin that could hold the contact's data
  // whether it confirmed. The deletion itself is on the contact's page.
  async #deletions(): Promise<Child> {
    let list: readonly ContactDeletionInfo[];
    try {
      list = await this.#o.client.listContactDeletions();
    } catch (err) {
      return errorBox("Could not load the deletions.", errorMessages(err));
    }
    const how = "When a person asks you to delete what you hold about them, open their contact and choose Delete on request.";
    if (list.length === 0) {
      return h("div", { class: "card empty", id: "contact-deletions-empty" }, h("h2", {}, "No contact has been deleted"), h("p", { class: "muted" }, `${how} Plugins are told and must confirm.`), h("a", { class: "button", href: "#/contacts" }, "Go to Contacts"));
    }
    return [
      h("p", { class: "muted" }, `${how} No personal detail is kept here. A plugin confirms by handling the deletion without an error; a plugin that did not confirm may still keep data about that person, so check it.`),
      lines("suppressed", "deleted", list.map((d) => ({ title: "A contact, on request", text: this.#removed(d), when: timeNode(d.deletedAt, "datetime", this.#o.format), tone: d.plugins.every((p) => p.status === "confirmed") ? "good" : "wait", id: `contact-deletion-${d.id}`, actions: this.#told(d) })), h(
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
              h("td", {}, timeNode(d.deletedAt, "datetime", this.#o.format)),
              h("td", {}, this.#removed(d)),
              h("td", {}, this.#told(d)),
            ),
          ),
        ),
      )),
    ];
  }

  #removed(d: ContactDeletionInfo): string {
    return `${d.counts.timelineEntries} history entries, ${d.counts.consentRecords} consent records, ${d.counts.approvalsWithdrawn} waiting sign-offs withdrawn${d.counts.sendsEnded ? `, ${d.counts.sendsEnded} approved messages stopped before sending` : ""}`;
  }

  // The plugins that were told, and whether each confirmed.
  #told(d: ContactDeletionInfo): VNode {
    if (d.plugins.length === 0) return h("span", { class: "muted" }, "No plugin could hold this contact's data.");
    return h("ul", {}, d.plugins.map((p) => h("li", { class: p.status === "confirmed" ? "ok" : "attention" }, h("code", {}, one(p.plugin)), ` ${STATUS_WORDS[p.status] ?? p.status}`)));
  }

  // Issue #189: an Owner checks an address against the do-not-contact list
  // and may remove it, after a confirm step. The list holds fingerprints, so
  // it is never shown; removals are listed below, with no address.
  async #doNotContact(): Promise<Child> {
    let removals: readonly DoNotContactRemoval[] | Error;
    try {
      removals = await this.#o.client.listDoNotContactRemovals();
    } catch (err) {
      removals = err instanceof Error ? err : new Error(String(err));
    }
    const when = (iso: string | null) => timeNode(iso ?? "", "datetime", this.#o.format);
    const listed = this.#dncResult?.filter((e) => e.listed) ?? [];
    return [
      h(
        "div",
        { class: "card", id: "do-not-contact" },
        h("h2", {}, "Check an address"),
        h("p", { class: "muted" }, "We keep only a fingerprint of people deleted on request, so type an address to see whether it is blocked."),
        this.#dncStatus ? (this.#dncStatus.kind === "ok" ? h("div", { class: "notice ok", role: "status" }, this.#dncStatus.messages.join(" ")) : errorBox("Could not check the list.", this.#dncStatus.messages)) : null,
        hOn(
          "form",
          { class: "form", id: "form-dnc-check" },
          { submit: (v) => this.checkDoNotContact(v) },
          h("div", { class: "field" }, h("label", { for: "f-dnc-address" }, "Email address"), h("input", { id: "f-dnc-address", name: "address", value: this.#dncAddress, placeholder: "name@example.com", autocomplete: "off" })),
          h("button", { type: "submit" }, "Check"),
        ),
        this.#dncResult === null
          ? null
          : h(
              "div",
              { id: "dnc-result" },
              this.#dncResult.map((e) => h("p", { class: e.listed ? "attention" : "muted" }, e.listed ? ["This email address is on the do-not-contact list (since ", when(e.addedAt), ")."] : "This email address is not on the list.")),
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
      ),
      h("p", { class: "muted small", id: "dnc-about" }, "An address goes on this list when its contact is deleted on request, and never gets marketing while it is listed. Removing it does not give consent: the person has to opt in again."),
      removals instanceof Error || removals.length ? h("h3", {}, "Taken off the list") : null,
      removals instanceof Error
        ? errorBox("Could not load the removals.", errorMessages(removals))
        : removals.length === 0
          ? null
          : h(
              "table",
              { class: "table", id: "dnc-removals-table" },
              h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "Removed"), h("th", { scope: "col" }, "By"), h("th", { scope: "col" }, "Listed since"))),
              h(
                "tbody",
                {},
                removals.map((r) => h("tr", { id: `dnc-removal-${r.id}` }, h("td", {}, when(r.removedAt)), h("td", {}, one(r.removedByName ?? r.removedBy)), h("td", {}, when(r.listedAt)))),
              ),
            ),
    ];
  }

  // Public so tests can drive them the same way the DOM applier does.
  //
  // The search box changed: a key, a paste, the box's own clear button. The
  // text is kept at once, so a page drawn again shows it. The kernel is
  // asked once a short pause has passed without another change.
  typed(value: string): void {
    this.#text = value;
    this.#stopPause();
    this.#pause = (this.#o.after ?? afterTimeout)(SEARCH_PAUSE_MS, () => {
      this.#pause = null;
      void this.#list();
    });
  }

  // Enter in the search box: the kernel is asked at once.
  async search(values: FormValues): Promise<void> {
    this.#text = typeof values.text === "string" ? values.text : "";
    this.#stopPause();
    await this.#list();
  }

  // "Clear the search" empties the box, so the whole page is drawn again.
  clearSearch(): void {
    this.#text = "";
    this.#o.onChange();
  }

  async add(values: FormValues): Promise<void> {
    try {
      const r = await this.#o.client.addContact(typedContact(values));
      if (r.created) {
        this.#adding = false;
        this.#addKeep = null;
        this.#status = { kind: "ok", messages: ["The contact was added.", "Nothing was sent, and no consent was recorded."], open: r.contact.id };
      } else {
        // A contact with that email or phone is already here, and adding
        // never changes one. The form stays open with what was typed; the
        // notice names the contact and leads to its page.
        this.#addKeep = values;
        const found = r.matched.map((m) => (m === "email" ? "email address" : "phone number")).join(" and ") || "email or phone";
        const name = r.contact.name && r.contact.name.text.trim() !== "" ? one(r.contact.name.text) : null;
        this.#status = {
          kind: "found",
          messages: [name ? `A contact with this ${found} is already here: ${name}.` : `A contact with this ${found} is already here, without a name.`, "Nothing was added, and that contact was not changed.", "A contact is changed on its own page."],
          open: r.contact.id,
        };
      }
    } catch (err) {
      // The form stays open with what was typed.
      this.#addKeep = values;
      this.#status = { kind: "error", title: "Could not add the contact.", messages: errorMessages(err) };
    }
    this.#o.onChange();
  }

  async checkDoNotContact(values: FormValues): Promise<void> {
    const address = typeof values.address === "string" ? values.address.trim() : "";
    // A new check takes the place of the one before it: only the answer for
    // the address shown is kept.
    const epoch = ++this.#epoch;
    this.#dncAddress = address;
    this.#dncConfirm = false;
    this.#dncStatus = undefined;
    this.#dncResult = null;
    try {
      const result = await this.#o.client.checkDoNotContact(address);
      if (epoch !== this.#epoch) return;
      this.#dncResult = result;
    } catch (err) {
      if (epoch !== this.#epoch) return;
      this.#dncStatus = { kind: "error", messages: errorMessages(err) };
    }
    this.#o.onChange();
  }

  async removeDoNotContact(): Promise<void> {
    const address = this.#dncAddress;
    const epoch = this.#epoch;
    this.#dncConfirm = false;
    try {
      const removed = await this.#o.client.removeDoNotContact(address);
      if (epoch !== this.#epoch) return;
      this.#dncStatus = { kind: "ok", messages: [`Removed from the do-not-contact list (${removed.length === 1 ? "1 entry" : `${removed.length} entries`}). This does not give consent: the person has to opt in again.`] };
      this.#dncAddress = "";
      this.#dncResult = null;
    } catch (err) {
      if (epoch !== this.#epoch) return;
      this.#dncStatus = { kind: "error", messages: errorMessages(err) };
    }
    this.#o.onChange();
  }
}
