// The Pages view and the business identity settings screen (issue #93,
// docs/kernel.md section 14).
//
// Pages: every live public page, with Unpublish for Owners and Marketers.
// Unpublish takes a page down at once with no sign-off (it removes something
// from the public, docs/public.md section 6), so it asks for a confirm step
// first, like Disable on the team page. Titles are plugin text: shown as text,
// hidden characters as markers.
//
// Draft previews (Owners and Marketers): the unexpired one-hour previews a
// plugin's check made (PAGES.check, docs/public.md section 9a) that this
// person may open, read-only, each linking to the kernel's sandboxed preview
// route. An Owner sees all of them, a Marketer only their own.
//
// Business identity: the business name and a mailing or web address that the
// kernel adds under every consent form. Anyone can read it; only an Owner
// sets it (the kernel enforces both).
//
// Email sender (issue #214), on the same screen: the address every email is
// sent from, with an optional name and reply-to address, and whether an
// email channel is connected. Anyone can read it; only an Owner sets it. A
// save replaces all three values (the kernel's rule), so the form always
// sends all three.
import type { DraftPreviewInfo, EmailSettings, KernelClient, LivePages, Role, WorkspaceUser } from "./client.ts";
import { errorBox, errorMessages } from "./common.ts";
import { formatValue, type FormatOptions } from "./format.ts";
import { h, hOn, type FormValues, type VNode } from "./vdom.ts";
import { reveal } from "./visible.ts";

export type PagesOptions = {
  client: KernelClient;
  onChange: () => void;
  format?: FormatOptions;
};

type Status = { kind: "ok" | "error"; messages: string[]; keep?: { name: string; address: string } };
type SenderValues = { fromAddress: string; fromName: string; replyTo: string };
type SenderStatus = { kind: "ok" | "error"; messages: string[]; keep?: SenderValues };

const MAY_UNPUBLISH: readonly Role[] = ["owner", "marketer"];

// What carries an email now, in plain words (GET /api/settings/email
// `carrier`). A kernel that does not say falls back to `connected`, which
// tells only whether the deploy has Cloudflare Email Service.
function emailChannelLine(s: EmailSettings): VNode {
  const carrier = s.carrier === undefined ? (s.connected ? "cloudflare-email" : null) : s.carrier;
  if (carrier === null) {
    return h(
      "p",
      { class: "notice error", id: "email-channel" },
      "Email channel: not connected, so no email can be sent yet. It is connected when this opensignoff has Cloudflare Email Service turned on (whoever deployed it does that, see docs/deploy.md), or when an Owner has picked an email provider plugin.",
    );
  }
  if (carrier === "cloudflare-email") {
    return h("p", { class: "notice ok", id: "email-channel" }, "Email channel: connected. Emails go out through Cloudflare Email Service, which sends only from a domain that is set up for it in Cloudflare.");
  }
  if (carrier === "test-email") return h("p", { class: "notice", id: "email-channel" }, "Email channel: a test channel. Emails are recorded for tests and none is really sent.");
  // A plugin's name is that plugin's own text: shown revealed, as text.
  const plugin = carrier.startsWith("plugin:") ? carrier.slice("plugin:".length) : carrier;
  return h("p", { class: "notice ok", id: "email-channel" }, "Email channel: connected. Emails go out through the provider plugin ", h("code", {}, reveal(plugin, { newlines: false })), ".");
}

function status(s: Pick<Status, "kind" | "messages"> | undefined, title: string): VNode | null {
  if (!s) return null;
  return s.kind === "ok" ? h("div", { class: "notice ok", role: "status" }, s.messages.join(" ")) : errorBox(title, s.messages);
}

export class PagesViews {
  readonly #o: PagesOptions;
  #confirm: string | null = null;
  #pagesStatus: Status | undefined;
  #identityStatus: Status | undefined;
  #senderStatus: SenderStatus | undefined;

  constructor(o: PagesOptions) {
    this.#o = o;
  }

  // Messages and confirm steps do not survive leaving their page.
  leave(route: string): void {
    if (route !== "pages") {
      this.#confirm = null;
      this.#pagesStatus = undefined;
    }
    if (route !== "business") {
      this.#identityStatus = undefined;
      this.#senderStatus = undefined;
    }
  }

  // ------------------------------------------------------------ pages

  async pages(me: WorkspaceUser): Promise<VNode> {
    let live: LivePages;
    try {
      live = await this.#o.client.listPages();
    } catch (err) {
      return h("section", { class: "pages" }, h("h1", {}, "Public pages"), errorBox("Could not load the public pages.", errorMessages(err)));
    }
    const may = MAY_UNPUBLISH.includes(me.role);
    let previews: readonly DraftPreviewInfo[] | Error | null = null;
    if (may) {
      try {
        previews = await this.#o.client.listDraftPreviews();
      } catch (err) {
        previews = err instanceof Error ? err : new Error(String(err));
      }
    }
    const fmt = (s: string) => formatValue(s, "datetime", this.#o.format);
    const one = (v: unknown) => reveal(String(v ?? ""), { newlines: false });
    return h(
      "section",
      { class: "pages" },
      h("h1", {}, "Public pages"),
      h("p", { class: "muted" }, "Pages live on your public site. Each one was approved in the approval inbox. Unpublish takes a page down at once, without a sign-off."),
      live.publicOrigin ? null : h("p", { class: "notice" }, "The public address of this workspace is not configured yet, so the full address of each page is not known."),
      status(this.#pagesStatus, "Could not unpublish the page."),
      live.pages.length === 0
        ? h("p", { class: "muted" }, "No page is live.")
        : h(
            "table",
            { class: "table", id: "pages-table" },
            h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "Address"), h("th", { scope: "col" }, "Title (written by the plugin)"), h("th", { scope: "col" }, "Plugin"), h("th", { scope: "col" }, "Published"), may ? h("th", { scope: "col" }, "") : null)),
            h(
              "tbody",
              {},
              live.pages.map((p) =>
                h(
                  "tr",
                  { id: `page-${p.path}` },
                  h("td", {}, h("code", {}, one(p.url ?? p.path))),
                  h("td", {}, one(p.title)),
                  h("td", {}, h("code", {}, one(p.plugin))),
                  h("td", {}, h("time", { datetime: p.publishedAt }, fmt(p.publishedAt)), p.forms.length ? h("small", { class: "muted" }, ` ${p.forms.length} form${p.forms.length === 1 ? "" : "s"}`) : null),
                  may ? h("td", {}, this.#unpublishControl(p.path)) : null,
                ),
              ),
            ),
          ),
      previews === null ? null : this.#draftPreviews(previews, fmt, one),
    );
  }

  #draftPreviews(previews: readonly DraftPreviewInfo[] | Error, fmt: (s: string) => string, one: (v: unknown) => string): VNode {
    const body =
      previews instanceof Error
        ? errorBox("Could not load the draft previews.", errorMessages(previews))
        : previews.length === 0
          ? h("p", { class: "muted" }, "No draft preview is open.")
          : h(
              "table",
              { class: "table", id: "draft-previews-table" },
              h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "Address"), h("th", { scope: "col" }, "Plugin"), h("th", { scope: "col" }, "Created"), h("th", { scope: "col" }, ""))),
              h(
                "tbody",
                {},
                previews.map((p) =>
                  h(
                    "tr",
                    { id: `draft-preview-${p.id}` },
                    h("td", {}, h("code", {}, one(p.path))),
                    h("td", {}, h("code", {}, one(p.plugin))),
                    h("td", {}, h("time", { datetime: p.createdAt }, fmt(p.createdAt))),
                    h("td", {}, h("a", { href: p.preview, target: "_blank", rel: "noopener noreferrer", id: `open-preview-${p.id}` }, "Open preview")),
                  ),
                ),
              ),
            );
    return h(
      "section",
      { class: "draft-previews" },
      h("h2", {}, "Draft previews"),
      h("p", { class: "muted" }, "Pages a plugin checked but that are not published. Each preview is kept for one hour and opens in a sandboxed tab. Nothing here is public."),
      body,
    );
  }

  #unpublishControl(path: string): VNode {
    if (this.#confirm !== path) {
      return hOn("button", { type: "button", class: "danger", id: `unpublish-${path}` }, { click: () => ((this.#confirm = path), this.#o.onChange()) }, "Unpublish");
    }
    return h(
      "div",
      { class: "confirm" },
      h("span", {}, "Take this page down now? Visitors get \"not found\" from the next request."),
      hOn("button", { type: "button", class: "danger", id: `unpublish-now-${path}` }, { click: () => this.unpublish(path) }, "Unpublish now"),
      hOn("button", { type: "button", id: `unpublish-cancel-${path}` }, { click: () => ((this.#confirm = null), this.#o.onChange()) }, "Cancel"),
    );
  }

  // Public so tests can drive it the same way the DOM applier does.
  async unpublish(path: string): Promise<void> {
    this.#confirm = null;
    try {
      const r = await this.#o.client.unpublishPage(path);
      this.#pagesStatus = { kind: "ok", messages: [`The page ${reveal(r.path, { newlines: false })} is no longer public.`] };
    } catch (err) {
      this.#pagesStatus = { kind: "error", messages: errorMessages(err) };
    }
    this.#o.onChange();
  }

  // ------------------------------------------------------------ identity

  async business(me: WorkspaceUser): Promise<VNode> {
    let identity;
    try {
      identity = await this.#o.client.getBusinessIdentity();
    } catch (err) {
      return h("section", { class: "account" }, h("h1", {}, "Business name and address"), errorBox("Could not load the business name and address.", errorMessages(err)));
    }
    const intro = h(
      "p",
      { class: "muted" },
      "Every consent form on your public pages shows this name and a mailing or web address, so visitors know who is asking (anti-spam laws such as CASL require it). A page with a consent form cannot be published until both are set.",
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
        await this.#emailSender(me),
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
      await this.#emailSender(me),
    );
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
