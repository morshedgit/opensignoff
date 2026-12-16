// The Business settings screen (docs/kernel.md section 14).
//
// Business identity: the business name and a mailing or web address that the
// kernel adds to the footer of every email.
// Anyone can read it; only an Owner sets it (the kernel enforces both).
//
// Email sender (issue #214), on the same screen: the address every email is
// sent from, with an optional name and reply-to address, and whether an
// email channel is connected. Anyone can read it; only an Owner sets it. A
// save replaces all three values (the kernel's rule), so the form always
// sends all three.
//
// Senders (issue #258), on the same screen: the email sender above is the
// default; other sender identities are listed, and an Owner asks to add one
// (an Owner approves it in the inbox), optionally only for named users.
import type { EmailSettings, KernelClient, SenderIdentity, WorkspaceUser } from "./client.ts";
import { errorBox, errorMessages } from "./common.ts";
import type { FormatOptions } from "./format.ts";
import { h, hOn, type FormValues, type VNode } from "./vdom.ts";
import { reveal } from "./visible.ts";

export type BusinessOptions = {
  client: KernelClient;
  onChange: () => void;
  format?: FormatOptions;
};

type Status = { kind: "ok" | "error"; messages: string[]; keep?: { name: string; address: string } };
type SenderValues = { fromAddress: string; fromName: string; replyTo: string };
type SenderStatus = { kind: "ok" | "error"; messages: string[]; keep?: SenderValues };

// What carries an email now, in plain words (GET /api/settings/email
// `carrier`). A kernel that does not say falls back to `connected`, which
// tells only whether the deploy has Cloudflare Email Service.
function emailChannelLine(s: EmailSettings): VNode {
  const carrier = s.carrier === undefined ? (s.connected ? "cloudflare-email" : null) : s.carrier;
  if (carrier === null) {
    return h(
      "p",
      { class: "notice error", id: "email-channel" },
      "Email channel: not connected, so no email can be sent yet. It is connected when this opensignoff has Cloudflare Email Service turned on (whoever deployed it does that, see docs/deploy.md).",
    );
  }
  if (carrier === "test-email") return h("p", { class: "notice", id: "email-channel" }, "Email channel: a test channel. Emails are recorded for tests and none is really sent.");
  return h("p", { class: "notice ok", id: "email-channel" }, "Email channel: connected. Emails go out through Cloudflare Email Service, which sends only from a domain that is set up for it in Cloudflare.");
}

function status(s: Pick<Status, "kind" | "messages"> | undefined, title: string): VNode | null {
  if (!s) return null;
  return s.kind === "ok" ? h("div", { class: "notice ok", role: "status" }, s.messages.join(" ")) : errorBox(title, s.messages);
}

export class BusinessView {
  readonly #o: BusinessOptions;
  #identityStatus: Status | undefined;
  #senderStatus: SenderStatus | undefined;
  #identitiesStatus: SenderStatus | undefined;

  constructor(o: BusinessOptions) {
    this.#o = o;
  }

  // Messages do not survive leaving the page.
  leave(route: string): void {
    if (route !== "business") {
      this.#identityStatus = undefined;
      this.#senderStatus = undefined;
      this.#identitiesStatus = undefined;
    }
  }

  async business(me: WorkspaceUser): Promise<VNode> {
    // Issue #331: the three parts are asked for side by side; each shows its
    // own error.
    const sender = this.#emailSender(me);
    const senders = me.role === "owner" ? this.#senders() : null;
    let identity;
    try {
      identity = await this.#o.client.getBusinessIdentity();
    } catch (err) {
      return h("section", { class: "account" }, h("h1", {}, "Business name and address"), errorBox("Could not load the business name and address.", errorMessages(err)));
    }
    const intro = h(
      "p",
      { class: "muted" },
      "Every email opensignoff sends carries this name and a mailing or web address in its footer, so people know who is writing (anti-spam laws such as CASL require it). No email is sent until both are set.",
    );
    if (me.role !== "owner") {
      return h(
        "section",
        { class: "account" },
        h("h1", {}, "Business name and address"),
        intro,
        identity
          ? h("dl", { class: "meta", id: "business-identity" }, h("dt", {}, "Name"), h("dd", {}, reveal(identity.name)), h("dt", {}, "Address"), h("dd", {}, reveal(identity.address)))
          : h("p", {}, "Not set yet."),
        h("p", { class: "muted" }, "Only an Owner can change these."),
        await sender,
      );
    }
    const keep = this.#identityStatus?.keep;
    return h(
      "section",
      { class: "account" },
      h("h1", {}, "Business name and address"),
      intro,
      status(this.#identityStatus, "Could not save."),
      hOn(
        "form",
        { class: "form card", id: "form-business" },
        { submit: (v) => this.saveBusiness(v) },
        h("div", { class: "field" }, h("label", { for: "f-business-name" }, "Business name"), h("input", { id: "f-business-name", name: "name", required: true, value: keep?.name ?? identity?.name ?? "", autocomplete: "organization" })),
        h(
          "div",
          { class: "field" },
          h("label", { for: "f-business-address" }, "Mailing or web address"),
          h("input", { id: "f-business-address", name: "address", required: true, value: keep?.address ?? identity?.address ?? "" }),
          h("small", { class: "muted" }, "One line, for example a street address or your website."),
        ),
        h("button", { type: "submit", class: "primary" }, "Save"),
      ),
      await sender,
      await senders,
    );
  }

  // Issue #258: the sender identities besides the default, and the form that
  // asks to add one. Owners only (this part of the screen is theirs).
  async #senders(): Promise<VNode> {
    const head = h("h2", {}, "Other senders");
    let senders: readonly SenderIdentity[];
    let users: readonly WorkspaceUser[];
    try {
      [senders, users] = await Promise.all([this.#o.client.listSenders(), this.#o.client.listUsers()]);
    } catch (err) {
      return h("section", { class: "senders", id: "senders" }, head, errorBox("Could not load the senders.", errorMessages(err)));
    }
    const email = (id: string) => users.find((u) => u.id === id)?.email ?? id;
    const others = senders.filter((s) => !s.default);
    const keep = this.#identitiesStatus?.keep;
    return h(
      "section",
      { class: "senders", id: "senders" },
      head,
      h("p", { class: "muted" }, "An approvable item can be sent from one of these instead of the email sender above. Adding one needs an Owner's approval in the inbox, because it is who your business appears to be. opensignoff cannot ask Cloudflare Email Service which domains it may send from, so the domain is as you declare it; an email from a domain it cannot use is refused."),
      others.length
        ? h(
            "ul",
            { id: "senders-list" },
            others.map((s) =>
              h(
                "li",
                {},
                s.name === null ? reveal(s.address, { newlines: false }) : [reveal(s.name, { newlines: false }), " <", reveal(s.address, { newlines: false }), ">"],
                s.replyTo ? [", replies to ", reveal(s.replyTo, { newlines: false })] : "",
                s.users ? `, only for ${s.users.map(email).join(", ")}` : ", for everyone",
              ),
            ),
          )
        : h("p", { id: "senders-list" }, "None yet."),
      status(this.#identitiesStatus, "Could not ask to add the sender."),
      hOn(
        "form",
        { class: "form card", id: "form-sender-add" },
        { submit: (v) => this.requestSender(v) },
        h("div", { class: "field" }, h("label", { for: "f-identity-address" }, "From address"), h("input", { id: "f-identity-address", name: "address", type: "email", required: true, value: keep?.fromAddress ?? "", autocomplete: "off" })),
        h("div", { class: "field" }, h("label", { for: "f-identity-name" }, "From name (optional)"), h("input", { id: "f-identity-name", name: "name", type: "text", value: keep?.fromName ?? "", autocomplete: "off" })),
        h("div", { class: "field" }, h("label", { for: "f-identity-reply" }, "Replies go to (optional)"), h("input", { id: "f-identity-reply", name: "replyTo", type: "email", value: keep?.replyTo ?? "", autocomplete: "off" })),
        h(
          "fieldset",
          { class: "field" },
          h("legend", {}, "Only for these people (optional; none ticked: everyone)"),
          users.filter((u) => !u.disabled).map((u) => h("label", { class: "check" }, h("input", { type: "checkbox", name: `u:${u.id}` }), reveal(u.email, { newlines: false }))),
        ),
        h("button", { type: "submit", class: "primary" }, "Ask to add it"),
      ),
    );
  }

  // Public so tests can drive it the same way the DOM applier does.
  async requestSender(values: FormValues): Promise<void> {
    const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
    const keep: SenderValues = { fromAddress: text(values.address), fromName: text(values.name), replyTo: text(values.replyTo) };
    const users = Object.keys(values).filter((k) => k.startsWith("u:") && (values[k] === true || values[k] === "on")).map((k) => k.slice(2));
    try {
      await this.#o.client.requestSender({ address: keep.fromAddress, name: keep.fromName, replyTo: keep.replyTo, users: users.length ? users : null });
      this.#identitiesStatus = { kind: "ok", messages: ["Asked. It is waiting in the approval inbox for an Owner's sign-off."] };
    } catch (err) {
      this.#identitiesStatus = { kind: "error", messages: errorMessages(err), keep };
    }
    this.#o.onChange();
  }

  // Issue #214: the sender of every email, and whether an email channel is
  // connected. An Owner gets the form; other roles read the values.
  async #emailSender(me: WorkspaceUser): Promise<VNode> {
    const head = h("h2", {}, "Email sender");
    let settings: EmailSettings;
    try {
      settings = await this.#o.client.getEmailSettings();
    } catch (err) {
      return h("section", { class: "email-sender", id: "email-sender" }, head, errorBox("Could not load the email sender.", errorMessages(err)));
    }
    const sender = settings.sender;
    const intro = h("p", { class: "muted" }, "Every email opensignoff sends goes out from this address, and no email is sent until it is set. The footer of every email also carries the business name and address above.");
    if (me.role !== "owner") {
      return h(
        "section",
        { class: "email-sender", id: "email-sender" },
        head,
        intro,
        emailChannelLine(settings),
        sender
          ? h(
              "dl",
              { class: "meta", id: "email-sender-values" },
              h("dt", {}, "From address"),
              h("dd", {}, reveal(sender.fromAddress, { newlines: false })),
              h("dt", {}, "From name"),
              h("dd", {}, sender.fromName === null ? "(none)" : reveal(sender.fromName, { newlines: false })),
              h("dt", {}, "Replies go to"),
              h("dd", {}, sender.replyTo === null ? "(the from address)" : reveal(sender.replyTo, { newlines: false })),
            )
          : h("p", { id: "email-sender-values" }, "Not set yet."),
        h("p", { class: "muted" }, "Only an Owner can change these."),
      );
    }
    const keep = this.#senderStatus?.keep;
    return h(
      "section",
      { class: "email-sender", id: "email-sender" },
      head,
      intro,
      emailChannelLine(settings),
      sender ? null : h("p", { class: "attention", id: "email-sender-missing" }, "No sender address is set yet."),
      status(this.#senderStatus, "Could not save the email sender."),
      hOn(
        "form",
        { class: "form card", id: "form-email-sender" },
        { submit: (v) => this.saveEmailSender(v) },
        h(
          "div",
          { class: "field" },
          h("label", { for: "f-sender-address" }, "From address"),
          h("input", { id: "f-sender-address", name: "fromAddress", type: "email", required: true, value: keep?.fromAddress ?? sender?.fromAddress ?? "", autocomplete: "off" }),
          h("small", { class: "muted" }, "A plain address, for example hello@example.com."),
        ),
        h(
          "div",
          { class: "field" },
          h("label", { for: "f-sender-name" }, "From name (optional)"),
          h("input", { id: "f-sender-name", name: "fromName", type: "text", value: keep?.fromName ?? sender?.fromName ?? "", autocomplete: "off" }),
          h("small", { class: "muted" }, "The name people see next to the address, for example your business name. At most 100 characters."),
        ),
        h(
          "div",
          { class: "field" },
          h("label", { for: "f-sender-reply" }, "Replies go to (optional)"),
          h("input", { id: "f-sender-reply", name: "replyTo", type: "email", value: keep?.replyTo ?? sender?.replyTo ?? "", autocomplete: "off" }),
          h("small", { class: "muted" }, "Leave empty and replies go to the from address."),
        ),
        h("button", { type: "submit", class: "primary" }, "Save"),
      ),
    );
  }

  // Public so tests can drive it the same way the DOM applier does. All
  // three values are sent: the kernel replaces the stored ones with them.
  async saveEmailSender(values: FormValues): Promise<void> {
    const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
    const keep: SenderValues = { fromAddress: text(values.fromAddress), fromName: text(values.fromName), replyTo: text(values.replyTo) };
    if (keep.fromAddress === "") {
      this.#senderStatus = { kind: "error", messages: ["Fill in the from address."], keep };
      return this.#o.onChange();
    }
    try {
      await this.#o.client.setEmailSender(keep);
      this.#senderStatus = { kind: "ok", messages: ["Saved."] };
    } catch (err) {
      this.#senderStatus = { kind: "error", messages: errorMessages(err), keep };
    }
    this.#o.onChange();
  }

  // Public so tests can drive it the same way the DOM applier does.
  async saveBusiness(values: FormValues): Promise<void> {
    const name = typeof values.name === "string" ? values.name : "";
    const address = typeof values.address === "string" ? values.address : "";
    if (name.trim() === "" || address.trim() === "") {
      this.#identityStatus = { kind: "error", messages: ["Fill in both the name and the address."], keep: { name, address } };
      return this.#o.onChange();
    }
    try {
      await this.#o.client.setBusinessIdentity({ name, address });
      this.#identityStatus = { kind: "ok", messages: ["Saved."] };
    } catch (err) {
      this.#identityStatus = { kind: "error", messages: errorMessages(err), keep: { name, address } };
    }
    this.#o.onChange();
  }
}
