// The Pages view and the business identity settings screen (issue #93,
// docs/kernel.md section 14).
//
// Pages: every live public page, with Unpublish for Owners and Marketers.
// Unpublish takes a page down at once with no sign-off (it removes something
// from the public, docs/public.md section 6), so it asks for a confirm step
// first, like Disable on the team page. Titles are plugin text: shown as text,
// hidden characters as markers.
//
// Business identity: the business name and a mailing or web address that the
// kernel adds under every consent form. Anyone can read it; only an Owner
// sets it (the kernel enforces both).
import type { KernelClient, LivePages, Role, WorkspaceUser } from "./client.ts";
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

const MAY_UNPUBLISH: readonly Role[] = ["owner", "marketer"];

function status(s: Status | undefined, title: string): VNode | null {
  if (!s) return null;
  return s.kind === "ok" ? h("div", { class: "notice ok", role: "status" }, s.messages.join(" ")) : errorBox(title, s.messages);
}

export class PagesViews {
  readonly #o: PagesOptions;
  #confirm: string | null = null;
  #pagesStatus: Status | undefined;
  #identityStatus: Status | undefined;

  constructor(o: PagesOptions) {
    this.#o = o;
  }

  // Messages and confirm steps do not survive leaving their page.
  leave(route: string): void {
    if (route !== "pages") {
      this.#confirm = null;
      this.#pagesStatus = undefined;
    }
    if (route !== "business") this.#identityStatus = undefined;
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
    );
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
