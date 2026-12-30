// One contact's page (issue #218, docs/kernel.md sections 17 and 19).
//
// Every role sees the contact's details and what a marketing email to this
// person would rely on: the state, who recorded it, how and when, and
// whether the address is on the suppression list and why. Any role corrects
// the name, email or phone and records "They asked to stop"; the email of a
// contact who asked to stop is changed by an Owner only. An Owner or a Marketer
// records "They agreed"; after a stop only an Owner can. That is the one
// place where a person lifts a stop, so a confirmation says what it means
// first. An Owner also removes a suppression entry here, after a
// confirmation; that gives no consent by itself.
//
// An Owner deletes the contact here when the person asks for it (issues #163
// and #221; docs/kernel.md section 20): "Delete on request", then a confirm
// step that says what happens and that it cannot be undone. Afterwards the
// same address says that the contact was deleted and links to the Contacts
// screen's Deletions on request tab, which shows which plugins confirmed.
//
// The kernel enforces each of these rules (worker/kernel/consent.ts,
// contact-save.ts, deletion.ts). This page leaves out the buttons a
// role cannot use and says who can. Names are people's or plugins' text:
// shown as text, hidden characters as markers.
import type { ChannelConsent, ConsentRecorder, ContactConsent, ContactFieldsInput, ContactSummary, ContactSuppression, KernelClient, WorkspaceUser } from "./client.ts";
import { errorBox, errorMessages } from "./common.ts";
import { CONTACT_INPUTS, contactInputs, fieldValue, typedContact } from "./contacts-view.ts";
import { formatValue, type FormatOptions } from "./format.ts";
import { textContent, h, hOn, type FormValues, type VNode } from "./vdom.ts";
import { lines, screen } from "./arrange.ts";
import { pluginLabel } from "./names.ts";
import type { DialogHost } from "./dialog.ts";
import { MountActions, mayRun, type Target } from "./mount-actions.ts";
import type { MountAction } from "./client.ts";
import { reveal } from "./visible.ts";

export type ContactOptions = {
  client: KernelClient;
  onChange: () => void;
  format?: FormatOptions;
  // Issue #295: the dialog a plugin action with input opens, focus by id,
  // and a nudge to ask for activity after an action ran.
  dialog?: DialogHost;
  focus?: (id: string) => void;
  started?: () => void;
};

// A contact a plugin action runs on, from its page (issue #295).
export const contactPageTarget = (id: string): Target => ({ key: `page:${id}`, base: { contactId: id }, ids: "contact-plugin" });

export type ConsentChannel = "email";
const CHANNELS: readonly ConsentChannel[] = ["email"];
// The words for the channel. `none`, `can` and `stays` are whole phrases.
const WORDS = {
  email: { title: "Email", messages: "marketing email", address: "email address", add: "an email address", none: "No marketing email goes", can: "marketing email can go", stays: "marketing email stays blocked" },
} as const;

// The answer to the last action. With a channel it is shown in that
// channel's card, beside the button the person pressed (on a phone the top
// of the page is out of sight by then); without one, under the title.
// "note": the save went through, and something the person asked for in it
// was not done, so it is not shown as a success.
type Status = { kind: "ok" | "note" | "error"; title?: string; messages: string[]; channel?: ConsentChannel };
// The step a person is asked to confirm: lifting a stop, taking an entry off
// the suppression list, or deleting the contact.
type Confirm = { kind: "agree"; channel: ConsentChannel } | { kind: "remove"; id: string } | { kind: "delete" } | null;
// Makes a button's or a form's handler one that belongs to the page it was
// drawn on (see `render`).
type Live = <A extends unknown[]>(fn: (...args: A) => void | Promise<void>) => (...args: A) => void | Promise<void>;

const one = (v: unknown) => reveal(String(v ?? ""), { newlines: false });
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

// The kernel's own reasons on a consent record (worker/kernel/consent.ts).
const BY_USER = "recorded by a workspace user";
const BY_USER_MCP = "recorded by a workspace user through an MCP client";
// The stop the kernel writes for a contact whose address an Owner takes off
// the do-not-contact list, so that consent from before the deletion cannot
// count again (worker/kernel/do-not-contact.ts).
const DNC_REMOVED = "removed from the do-not-contact list";
// Issue #342: a plugin's CRM.recordConsent or withdrawConsent. The plugin's
// own label for where (such as a hook's name) follows, as plain text.
const BY_PLUGIN = "recorded by a plugin";
const HOW_AGREED: Record<string, string> = {
  [BY_USER]: "They told your team",
  [BY_USER_MCP]: "They told your team, and it was recorded through an MCP client",
  "public form": "They ticked the consent box on a public form",
  [BY_PLUGIN]: "They agreed through the plugin",
};
const HOW_STOPPED: Record<string, string> = {
  [BY_USER]: "They told your team",
  [BY_USER_MCP]: "They told your team, and it was recorded through an MCP client",
  [BY_PLUGIN]: "They asked to stop through the plugin",
  "unsubscribe link": "They pressed the unsubscribe link in an email",
  "spam complaint": "They marked an email as spam",
  [DNC_REMOVED]: "Their address was taken off the do-not-contact list, which gives no consent",
};

// Who a record names: the workspace user, else the plugin, else the kernel.
// A plugin picks its own name freely (it may call itself "opensignoff"), so
// it is always said to be a plugin, with its id (issue #280 review).
function recorder(by: ConsentRecorder | undefined, source: string): string {
  if (by) return by.name ? one(by.name) : "A workspace user";
  if (source === "core") return "opensignoff";
  const label = pluginLabel(source);
  return label === null ? `The plugin ${one(source)}` : `The plugin ${label} (${one(source)})`;
}

// How it was recorded, in the app's words, with a plugin's label after it.
function howText(words: Record<string, string>, how: string, label: string | null | undefined): string {
  const said = words[how] ?? one(how);
  return label ? `${said} (${one(label)})` : said;
}

const stopped = (c: ChannelConsent) => !c.consent.valid && c.consent.status === "withdrawn";

function statusBox(st: Status): VNode {
  if (st.kind === "error") return errorBox(st.title ?? "That did not work.", st.messages);
  return h("div", { class: st.kind === "ok" ? "notice ok" : "notice", role: "status", id: "contact-status" }, st.messages.join(" "));
}

// The state as words with a drawn mark: never by colour alone.
function stateBadge(c: ChannelConsent["consent"]): VNode {
  if (c.valid) return h("span", { class: "badge state-approved" }, "Agreed");
  switch (c.status) {
    case "withdrawn":
      return h("span", { class: "badge state-rejected" }, "Asked to stop");
    case "do_not_contact":
      return h("span", { class: "badge state-rejected" }, "On the do-not-contact list");
    default:
      return h("span", { class: "badge" }, "None recorded");
  }
}

export class ContactView {
  readonly #o: ContactOptions;
  // The contact the rest of the state belongs to, as last shown, and who
  // looked at it.
  #id: string | null = null;
  #shown: ContactSummary | null = null;
  #owner = false;
  #editing = false;
  #editKeep: FormValues | null = null;
  #confirm: Confirm = null;
  #status: Status | undefined;
  // What to say once the contact was deleted on request: from then on there
  // is no contact to show at this address.
  #deleted: string[] | null = null;
  // Counts each time the page turns to another contact or is left. What a
  // person presses, and what the kernel answers, belongs to the page as it
  // was then (see `#gone`).
  #epoch = 0;
  // Issue #295: the plugins' actions on a contact.
  readonly #actions: MountActions;
  #mountActions: readonly MountAction[] | null = null;

  constructor(o: ContactOptions) {
    this.#o = o;
    this.#actions = new MountActions({ client: o.client, dialog: o.dialog, focus: o.focus, started: o.started, shown: () => this.#o.onChange() });
  }

  // The plugin actions, for tests (they drive them as the DOM would).
  get actions(): MountActions {
    return this.#actions;
  }

  // True once the page with this count is no longer the one this view is on.
  // Nothing may be recorded for, or said on, another contact's page, and
  // there are two ways to get there:
  // - a person presses a button and opens another contact before the kernel
  //   answers: every handler asks this after each answer, drops the answer
  //   and does nothing more;
  // - the page stays on the screen while the next contact loads, and a
  //   person presses a button on it: `render` binds every handler to the
  //   page it drew, and a press on an earlier page does nothing.
  #gone(epoch: number): boolean {
    return epoch !== this.#epoch;
  }

  // Nothing typed, asked or answered survives leaving the page, or opening
  // another contact.
  leave(route: string): void {
    if (route !== "contact") this.#reset(null);
  }

  #reset(id: string | null): void {
    this.#epoch++;
    this.#id = id;
    this.#shown = null;
    this.#editing = false;
    this.#editKeep = null;
    this.#confirm = null;
    this.#status = undefined;
    this.#deleted = null;
    this.#actions.reset();
    this.#mountActions = null;
  }

  async render(me: WorkspaceUser, id: string): Promise<VNode> {
    if (id !== this.#id) this.#reset(id);
    this.#owner = me.role === "owner";
    // Every button and form drawn below acts only while this is still the
    // page the view is on.
    const epoch = this.#epoch;
    const live: Live =
      (fn) =>
      (...args) =>
        this.#gone(epoch) ? undefined : fn(...args);
    // Deleted here a moment ago: nothing about the person is shown again.
    if (this.#deleted) {
      return h(
        "section",
        { class: "contacts", id: "contact" },
        h("h1", {}, "Contact deleted"),
        h("div", { class: "notice ok", role: "status", id: "contact-status" }, this.#deleted.join(" ")),
        h("p", {}, h("a", { class: "button", href: "#/contacts/suppressed", id: "contact-deleted-log" }, "Open Suppressed")),
      );
    }
    let contact: ContactSummary;
    try {
      contact = await this.#o.client.getContact(id);
    } catch (err) {
      return h("section", { class: "contacts", id: "contact" }, h("h1", {}, "Contact"), errorBox("Could not load the contact.", errorMessages(err)));
    }
    // Save compares what was typed with this, so it is kept only while this
    // is the page the view is on.
    if (!this.#gone(epoch)) this.#shown = contact;
    let consent: ContactConsent | Error;
    try {
      consent = await this.#o.client.getContactConsent(id);
    } catch (err) {
      consent = err instanceof Error ? err : new Error(String(err));
    }
    // Issue #295: without them the page is the app's own.
    if (this.#mountActions === null) {
      try {
        this.#mountActions = (await this.#o.client.contactMounts()).actions;
      } catch {
        this.#mountActions = [];
      }
    }
    const actions = this.#mountActions.filter((a) => mayRun(a, me));
    const st = this.#status;
    const loaded = consent;
    const fields = contact.fields ?? [];
    return screen("contact", { class: "contacts", id: "contact" }, {
      title: h("h1", {}, contact.name && contact.name.text.trim() !== "" ? one(contact.name.text) : "Contact without a name"),
      // A channel's answer goes here too when its card cannot be shown.
      _status: st && (!st.channel || loaded instanceof Error) ? statusBox(st) : null,
      details: this.#details(contact, live, false),
      fields: fields.length && !this.#editing ? h("div", { class: "card" }, h("h2", {}, "From plugins"), lines("contact", "fields", fields.map((f) => ({ title: one(f.title.text), text: [fieldValue(f), " (from ", one(f.displayName.text), ")"] })), h("dl", { class: "meta" }, fields.map((f) => [h("dt", {}, one(f.title.text)), h("dd", {}, fieldValue(f), " ", h("span", { class: "muted" }, "(from ", one(f.displayName.text), ")"))])))) : null,
      actions: actions.length ? h("div", { class: "card", id: "contact-plugin-actions" }, h("h2", {}, "Plugin actions"), this.#actions.groups(actions, me, contactPageTarget(contact.id)), this.#actions.result(contactPageTarget(contact.id))) : null,
      consent: [h("h2", {}, "Marketing consent"),
      h("p", { class: "muted" }, "What a marketing email to this person relies on. Record only what the person told you: each record is kept with your name and the time."),
      loaded instanceof Error ? errorBox("Could not load the consent records.", errorMessages(loaded)) : CHANNELS.map((channel) => this.#channel(me, contact, channel, loaded[channel], live))],
      delete: this.#deletion(live),
    }, {
      // The app's own page has the plugins' details among the others.
      build: (p) => [p.title, p._status, this.#details(contact, live, true), p.actions, p.consent, p.delete],
    });
  }

  // Issue #163, here since issue #221: an Owner deletes the contact when the
  // person asks for it. Final, so it asks for a confirm step first, like
  // Unpublish and Disable. Another role reads who can.
  #deletion(live: Live): VNode[] {
    const title = h("h2", {}, "Delete on request");
    if (!this.#owner) return [title, h("p", { class: "muted", id: "contact-delete-hint" }, "Only an Owner can delete a contact when the person asks for it.")];
    return [
      title,
      h(
        "div",
        { class: "card", id: "contact-delete-card" },
        h("p", { class: "muted" }, "When this person asks you to delete what you hold about them, delete the contact here. Plugins are told and must confirm."),
        this.#confirm?.kind === "delete"
          ? h(
              "div",
              { class: "confirm" },
              h(
                "span",
                {},
                "Delete this contact for good? Their history and consent records are removed, waiting messages to them are withdrawn, and every plugin is told to delete what it keeps. Their email address goes on the do-not-contact list, so they never get marketing again, even if they are added back. This cannot be undone.",
              ),
              hOn("button", { type: "button", class: "danger", id: "contact-delete-now" }, { click: live(() => this.deleteContact()) }, "Delete for good"),
              hOn("button", { type: "button", id: "contact-delete-cancel" }, { click: live(() => ((this.#confirm = null), this.#o.onChange())) }, "Cancel"),
            )
          : hOn("button", { type: "button", class: "danger", id: "contact-delete" }, { click: live(() => ((this.#confirm = { kind: "delete" }), (this.#status = undefined), this.#o.onChange())) }, "Delete on request"),
      ),
    ];
  }

  #details(contact: ContactSummary, live: Live, withFields: boolean): VNode {
    const fmt = (s: string) => formatValue(s, "datetime", this.#o.format);
    if (this.#editing) {
      const typed = this.#editKeep ? typedContact(this.#editKeep) : { name: contact.name?.text ?? "", email: contact.email ?? "", phone: contact.phone ?? "" };
      return h(
        "div",
        { class: "card", id: "contact-details" },
        h("h2", {}, "Details"),
        hOn(
          "form",
          { class: "form", id: "form-contact-edit" },
          { submit: live((v: FormValues) => this.save(v)) },
          contactInputs("contact-edit", typed),
          h("p", { class: "muted small" }, "An empty box keeps what is stored: an email or a phone can be replaced here, not removed. What the person said about marketing stays with the contact, so put in a new address only when it is this person's."),
          h("div", { class: "buttons" }, h("button", { type: "submit", class: "primary" }, "Save"), hOn("button", { type: "button", id: "contact-edit-cancel" }, { click: live(() => ((this.#editing = false), (this.#editKeep = null), (this.#status = undefined), this.#o.onChange())) }, "Cancel")),
        ),
      );
    }
    const none = (what: string) => h("span", { class: "muted" }, what);
    const fields = withFields ? (contact.fields ?? []) : [];
    return h(
      "div",
      { class: "card", id: "contact-details" },
      h("h2", {}, "Details"),
      h(
        "dl",
        { class: "meta" },
        h("dt", {}, "Name"),
        h("dd", {}, contact.name && contact.name.text.trim() !== "" ? one(contact.name.text) : none("No name")),
        h("dt", {}, "Email"),
        h("dd", {}, contact.email ? one(contact.email) : none("No email address")),
        h("dt", {}, "Phone"),
        h("dd", {}, contact.phone ? one(contact.phone) : none("No phone number")),
        // Contract 0.4 (issue #168): what plugins keep on the contact, each
        // naming its plugin. Plugin text and data, shown as text.
        fields.length === 0
          ? null
          : [
              h("dt", {}, "From plugins"),
              h(
                "dd",
                { id: "contact-plugin-details" },
                fields.map((f) => h("div", {}, h("strong", {}, one(f.title.text)), ": ", fieldValue(f), " ", h("span", { class: "muted" }, "(from ", one(f.displayName.text), ")"))),
              ),
            ],
        h("dt", {}, "Updated"),
        h("dd", {}, h("time", { datetime: contact.updatedAt }, fmt(contact.updatedAt))),
      ),
      hOn("button", { type: "button", id: "contact-edit" }, { click: live(() => ((this.#editing = true), (this.#status = undefined), this.#o.onChange())) }, "Edit"),
    );
  }

  // The email channel: the state, the record behind it, the
  // suppression list, and what this role may record.
  #channel(me: WorkspaceUser, contact: ContactSummary, channel: ConsentChannel, c: ChannelConsent, live: Live): VNode {
    const w = WORDS[channel];
    const fmt = (s: string) => formatValue(s, "datetime", this.#o.format);
    const when = (iso: string) => h("time", { datetime: iso }, fmt(iso));
    const address = contact.email;
    const s = c.consent;
    const stop = stopped(c);
    const listed = !s.valid && s.status === "do_not_contact";
    const suppressed = c.suppressions.length > 0;
    // Whether the channel has an address a message can go to is the kernel's
    // answer, never worked out here (consent.ts noAddressFor): its sentence
    // when the contact has no address, or one that is not valid; null when
    // there is one.
    const noAddress = c.noAddress;
    // An address is stored, and it is not one a message can go to.
    const unusable = !!address && noAddress !== null;

    // Who recorded it, how and when.
    const rows: [string, VNode | string][] = [["Address", address ? one(address) : h("span", { class: "muted" }, "No email address")]];
    if (s.valid) {
      rows.push(["Recorded by", recorder(s.recordedBy, s.source)], ["How", howText(HOW_AGREED, s.how, s.label)], ["When", when(s.givenAt)]);
      // The exact statement they agreed to (a form's box, a plugin's record).
      // Line breaks are kept as the person saw them; other hidden
      // characters are shown as markers.
      if (s.text) rows.push(["Wording", reveal(s.text)]);
    } else if (stop) {
      if (c.withdrawal) rows.push(["Recorded by", recorder(c.withdrawal.recordedBy, c.withdrawal.source ?? "core")], ["How", howText(HOW_STOPPED, c.withdrawal.how, c.withdrawal.label)], ["When", when(c.withdrawal.at)]);
      else if (s.at) rows.push(["When", when(s.at)]);
    } else if (s.at) {
      rows.push(["Listed", when(s.at)]);
    }

    // What it means for a send.
    const line = listed
      ? `This ${w.address} belonged to a contact who was deleted on request, so ${lower(w.none)} to it while it is on the do-not-contact list. An Owner can take it off that list under Contacts, Suppressed; that gives no consent by itself.`
      : s.valid
        ? noAddress !== null
          ? // Consent is on record (a plugin's, or one from before the
            // address stopped being one), and nothing can be sent on it.
            `${w.none} to this person: there is no ${w.address} a message can go to.`
          : suppressed
            ? `${w.none} to this person while the ${w.address} is on the suppression list.`
            : `${cap(w.can)} to this person.`
        : `${w.none} to this person.`;
    // What puts an address right that is not one, under Details.
    const fix = "correct the address";

    // The kernel's rules (worker/kernel/consent.ts recordByUser), so no role
    // is shown a button the kernel would refuse: "agreed" needs an address a
    // message can go to.
    const mayAgree = me.role === "owner" || (me.role === "marketer" && !stop);
    const agreed = s.valid && s.basis === "express";
    const showAgree = mayAgree && !listed && !agreed && noAddress === null;
    const showStop = !stop && !listed;
    const hint =
      listed || agreed
        ? null
        : !mayAgree
          ? stop
            ? "Only an Owner can record that this person agreed again."
            : "Only an Owner or a Marketer can record that a person agreed."
          : !address
            ? `Add ${w.add} under Details before you record that they agreed.`
            : null;
    const confirming = showAgree && stop && this.#confirm?.kind === "agree" && this.#confirm.channel === channel;
    const st = this.#status?.channel === channel ? this.#status : null;

    return h(
      "div",
      { class: "card", id: `consent-${channel}` },
      h("h3", {}, w.title),
      h("p", { class: "chips" }, stateBadge(s), suppressed ? h("span", { class: "badge state-rejected" }, "On the suppression list") : null),
      h("p", { id: `consent-${channel}-line` }, line),
      h(
        "dl",
        { class: "meta" },
        rows.map(([k, v]) => [h("dt", {}, k), h("dd", {}, v)]),
      ),
      unusable
        ? h(
            "p",
            { class: "muted small", id: `consent-${channel}-no-address` },
            // The kernel's sentence, then who can put the address right: the
            // kernel keeps the address of a contact who asked to stop as it
            // is stored, for everyone but an Owner (contact-save.ts).
            noAddress,
            " ",
            stop && me.role !== "owner" ? `This person asked to stop ${w.messages}, so only an Owner can ${fix} under Details.` : `${cap(fix)} under Details.`,
          )
        : null,
      c.suppressions.map((e, i) => this.#suppression(me, channel, e, i, live)),
      st ? statusBox(st) : null,
      confirming
        ? this.#liftConfirm(channel, c, live)
        : showAgree || showStop
          ? h(
              "div",
              { class: "buttons" },
              showAgree ? hOn("button", { type: "button", id: `consent-${channel}-agree` }, { click: live(() => this.agree(channel)) }, "They agreed") : null,
              showStop ? hOn("button", { type: "button", id: `consent-${channel}-stop` }, { click: live(() => this.record(channel, "withdrawn")) }, "They asked to stop") : null,
            )
          : null,
      hint ? h("p", { class: "muted small", id: `consent-${channel}-hint` }, hint) : null,
    );
  }

  // An entry of the suppression list for this contact's address, in the
  // kernel's words. Only an Owner is sent its id, and only an Owner removes
  // it.
  #suppression(me: WorkspaceUser, channel: ConsentChannel, e: ContactSuppression, index: number, live: Live): VNode {
    const fmt = (s: string) => formatValue(s, "datetime", this.#o.format);
    const id = e.id;
    return h(
      "div",
      { class: "notice", id: `consent-${channel}-suppression-${index}` },
      h("p", {}, h("strong", {}, "On the suppression list. "), e.text),
      h("p", { class: "muted small" }, "Since ", h("time", { datetime: e.since }, fmt(e.since)), "."),
      me.role !== "owner" || id === undefined
        ? // The kernel's words for a bounce already say who can remove it.
          e.reason === "hard_bounce"
          ? null
          : h("p", { class: "muted small" }, "Only an Owner can remove an entry from the suppression list.")
        : this.#confirm?.kind === "remove" && this.#confirm.id === id
          ? h(
              "div",
              { class: "confirm" },
              h("span", {}, `Remove this ${WORDS[channel].address} from the suppression list? Removing it gives no consent by itself: marketing goes to this person only if they agreed.`),
              hOn("button", { type: "button", class: "danger", id: `suppression-remove-now-${id}` }, { click: live(() => this.removeSuppression(id, channel)) }, "Remove from the list"),
              hOn("button", { type: "button", id: `suppression-remove-cancel-${id}` }, { click: live(() => ((this.#confirm = null), this.#o.onChange())) }, "Cancel"),
            )
          : hOn("button", { type: "button", class: "danger", id: `suppression-remove-${id}` }, { click: live(() => ((this.#confirm = { kind: "remove", id }), (this.#status = undefined), this.#o.onChange())) }, "Remove from the list"),
    );
  }

  // Before an Owner's "agreed" lifts a stop: what the stop was, and what
  // recording "agreed" does.
  #liftConfirm(channel: ConsentChannel, c: ChannelConsent, live: Live): VNode {
    const w = WORDS[channel];
    const fmt = (s: string) => formatValue(s, "datetime", this.#o.format);
    const at = c.withdrawal?.at ?? (!c.consent.valid ? c.consent.at : null);
    const how = c.withdrawal ? howText(HOW_STOPPED, c.withdrawal.how, c.withdrawal.label) : null;
    // The stop the kernel wrote when an Owner took the address off the
    // do-not-contact list is not something the person said.
    const offTheList = c.withdrawal?.how === DNC_REMOVED;
    return h(
      "div",
      { class: "notice", id: `consent-${channel}-confirm` },
      h("p", {}, h("strong", {}, "Record that this person agreed again?")),
      h(
        "p",
        {},
        offTheList ? `A stop on ${w.messages} was recorded for this person` : `This person asked to stop ${w.messages}`,
        at ? [" on ", h("time", { datetime: at }, fmt(at))] : null,
        offTheList ? `, when their ${w.address} was taken off the do-not-contact list, which gives no consent` : how ? ` (${lower(how)})` : "",
        `. Recording that they agreed lifts that stop, and ${w.can} to them again. Do it only if they told you they want these messages again.`,
      ),
      c.suppressions.length > 0 ? h("p", { class: "attention" }, `Their ${w.address} is also on the suppression list, so ${w.stays} until you remove that entry.`) : null,
      h(
        "div",
        { class: "buttons" },
        hOn("button", { type: "button", class: "primary", id: `consent-${channel}-agree-now` }, { click: live(() => this.record(channel, "express")) }, "Yes, they agreed again"),
        hOn("button", { type: "button", id: `consent-${channel}-agree-cancel` }, { click: live(() => ((this.#confirm = null), this.#o.onChange())) }, "Cancel"),
      ),
    );
  }

  // Public so tests can drive them the same way the DOM applier does.

  async save(values: FormValues): Promise<void> {
    const id = this.#id;
    const shown = this.#shown;
    const epoch = this.#epoch;
    if (id === null || shown === null) return;
    // Only a box that was changed goes to the kernel, so the timeline entry
    // names the fields the person changed.
    const stored = { name: shown.name?.text ?? "", email: shown.email ?? "", phone: shown.phone ?? "" };
    const typed = typedContact(values);
    const input: { -readonly [K in keyof ContactFieldsInput]: ContactFieldsInput[K] } = {};
    for (const k of CONTACT_INPUTS) {
      const v = typed[k];
      if (v !== undefined && v !== stored[k].trim()) input[k] = v;
    }
    try {
      const answer = Object.keys(input).length > 0 ? await this.#o.client.updateContact(id, input) : null;
      if (this.#gone(epoch)) return;
      this.#editing = false;
      this.#editKeep = null;
      const done = answer?.changed ? "The contact was changed." : "Nothing was changed.";
      this.#status = { kind: "ok", messages: [done] };
    } catch (err) {
      if (this.#gone(epoch)) return;
      // The form stays open with what was typed.
      this.#editKeep = values;
      this.#status = { kind: "error", title: "Could not change the contact.", messages: errorMessages(err) };
    }
    this.#o.onChange();
  }

  // "They agreed". The page may be older than the person's last word, so the
  // kernel is asked again first: when a stop stands by now, an Owner gets
  // the confirmation that says what lifting it means before anything is
  // recorded. Anyone else is answered by the kernel, which refuses.
  // When the page has turned to another contact by the time the kernel
  // answers, nothing is recorded, for this contact or for that one.
  async agree(channel: ConsentChannel): Promise<void> {
    const id = this.#id;
    const epoch = this.#epoch;
    if (id === null) return;
    this.#status = undefined;
    let now: ContactConsent;
    try {
      now = await this.#o.client.getContactConsent(id);
    } catch (err) {
      if (this.#gone(epoch)) return;
      this.#status = { kind: "error", title: "Could not record it.", messages: errorMessages(err), channel };
      this.#o.onChange();
      return;
    }
    if (this.#gone(epoch)) return;
    if (this.#owner && stopped(now[channel])) {
      this.#confirm = { kind: "agree", channel };
      this.#o.onChange();
      return;
    }
    await this.#record(id, epoch, channel, "express");
  }

  // "They asked to stop", and "Yes, they agreed again" after the confirm
  // step: for the contact the page shows when the button is pressed.
  async record(channel: ConsentChannel, basis: "express" | "withdrawn"): Promise<void> {
    if (this.#id !== null) await this.#record(this.#id, this.#epoch, channel, basis);
  }

  // Records for the contact the button was pressed for: the id comes from
  // the press, never from the page as it is when an answer arrives.
  async #record(id: string, epoch: number, channel: ConsentChannel, basis: "express" | "withdrawn"): Promise<void> {
    const w = WORDS[channel];
    this.#confirm = null;
    try {
      await this.#o.client.recordConsent(id, channel, basis);
      if (this.#gone(epoch)) return;
      const messages = basis === "withdrawn" ? [`Recorded: this person asked to stop ${w.messages}.`, "Only an Owner can record that they agreed again."] : [`Recorded: this person agreed to ${w.messages}.`];
      if (basis === "express") {
        // "Agreed" takes no address off the suppression list.
        const now = await this.#o.client.getContactConsent(id).catch(() => null);
        if (this.#gone(epoch)) return;
        if (now && now[channel].suppressions.length > 0) messages.push(`Their ${w.address} is still on the suppression list, so ${w.stays} until an Owner removes that entry.`);
      }
      this.#status = { kind: "ok", messages, channel };
    } catch (err) {
      if (this.#gone(epoch)) return;
      this.#status = { kind: "error", title: "Could not record it.", messages: errorMessages(err), channel };
    }
    this.#o.onChange();
  }

  // "Delete for good", after the confirm step. The kernel does it (Owner
  // only): this page then has no contact to show.
  async deleteContact(): Promise<void> {
    const id = this.#id;
    const epoch = this.#epoch;
    if (id === null) return;
    this.#confirm = null;
    try {
      const d = await this.#o.client.deleteContact(id);
      // Another contact's page must never read "Contact deleted".
      if (this.#gone(epoch)) return;
      const told = d.plugins.length;
      this.#editing = false;
      this.#editKeep = null;
      this.#status = undefined;
      this.#deleted = [
        "The contact was deleted.",
        told === 0 ? "No plugin could hold their data." : `${told} plugin${told === 1 ? " was" : "s were"} asked to delete what ${told === 1 ? "it keeps" : "they keep"}; Suppressed shows who confirmed.`,
        ...(d.warning ? [d.warning] : []),
      ];
    } catch (err) {
      if (this.#gone(epoch)) return;
      this.#status = { kind: "error", title: "Could not delete the contact.", messages: errorMessages(err) };
    }
    this.#o.onChange();
  }

  async removeSuppression(entryId: string, channel?: ConsentChannel): Promise<void> {
    const epoch = this.#epoch;
    this.#confirm = null;
    try {
      await this.#o.client.removeSuppression(entryId);
      if (this.#gone(epoch)) return;
      this.#status = { kind: "ok", messages: ["Removed from the suppression list.", "That gives no consent by itself: marketing goes to this person only if they agreed."], channel };
    } catch (err) {
      if (this.#gone(epoch)) return;
      this.#status = { kind: "error", title: "Could not remove the entry.", messages: errorMessages(err), channel };
    }
    this.#o.onChange();
  }
}
