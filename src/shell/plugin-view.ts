// Renders one page of a plugin's ui.json. Data comes from the plugin's query
// actions through the kernel client; forms and Kanban moves call its command
// actions. Every value from the plugin or its data becomes a text node.
//
// After a command succeeds, the view calls `onChange` so the app renders the
// page again with fresh data.
import type { CredentialInfo, InboundInfo, KernelClient, PluginUi, ShellApprovalSummary, WorkspaceUser } from "./client.ts";
import { byPlugin, consentLines, failureView, headlineNode, relationsLine, scopeItem } from "./approvals.ts";
import { pluginIcon } from "./icon.ts";
import { errorBox, errorMessage, errorMessages, FOLD_HOSTS_OVER, hostList, stateLabel, statNote, timeNode, firstSentence } from "./common.ts";
import { formatValue, plain, toText } from "./format.ts";
import { checkUi, type ViewDef, type ApprovalCardDef, type CheckedComponent, type CheckedPage, type DataTableDef, type FormDef, type FormField, type KanbanDef, type SectionDef, type StatCardDef, type SummaryDef } from "./ui.ts";
import { reveal } from "./visible.ts";
import { h, hOn, type FormFiles, type FormValues, type VNode, previewFrame } from "./vdom.ts";
import { lines, screen } from "./arrange.ts";
import type { FormatOptions } from "./format.ts";

// How many of the newest log lines the plugin's About panel shows.
export const ABOUT_LOG_LINES = 20;

// The label of each field a key's kind takes (GET /api/plugins/:name/
// credentials gives the fields, issue #352). A new kind of key adds its
// fields here; an unknown field shows its own name.
export const FIELD_LABELS: Readonly<Record<string, string>> = {
  secret: "Key",
  clientId: "Client id",
  clientSecret: "Client secret",
  refreshToken: "Refresh token",
  // Issue #353: an access key the core signs with (kind s3-sigv4).
  accessKeyId: "Access key id",
  secretAccessKey: "Secret access key",
  region: "Region",
  service: "Service",
};

// Fields that are not secret, or have a usual value: shown as text with that
// value already filled in, or hidden with it. Every other field is a
// password input with no value.
export const FIELD_INPUTS: Readonly<Record<string, { type: "text" | "hidden"; value?: string; hint?: string }>> = {
  accessKeyId: { type: "text" },
  region: { type: "text", value: "auto", hint: "auto for Cloudflare R2; the bucket's region elsewhere, such as us-west-004 or us-east-2." },
  service: { type: "hidden", value: "s3" },
};

type FormState = { kind: "ok" | "error"; messages: string[]; values?: FormValues };

export type PluginViewOptions = {
  client: KernelClient;
  plugin: PluginUi;
  // Called after a command changed data; the app re-renders the page.
  onChange: () => void;
  format?: FormatOptions;
  // Issue #266: puts a component drawn again in place of the element with
  // its id. With it, the page shows at once and fills in as data arrives.
  fill?: (node: VNode) => void;
};

// What a component's data is now.
type Got = { state: "ready"; value: unknown } | { state: "error"; error: unknown } | { state: "busy" };
const BUSY: Got = { state: "busy" };
const APPROVALS = "approvals:";
// The most sources POST /api/plugins/:name/queries takes in one request.
export const QUERY_BATCH = 20;
type DataDef = DataTableDef | KanbanDef | StatCardDef | SummaryDef | ApprovalCardDef;

function dataKeyOf(def: DataDef): string {
  return def.type === "ApprovalCard" ? `${APPROVALS}${def.status ?? "pending"}` : def.source;
}

// The data a component (and the components in a Section) waits for.
function dataKeys(c: CheckedComponent): string[] {
  if (!c.ok) return [];
  const def = c.def;
  if (def.type === "Section") return def.components.flatMap(dataKeys);
  if (def.type === "Form" || def.type === "View") return [];
  return [dataKeyOf(def)];
}

function usersOf(components: CheckedComponent[], key: string): CheckedComponent[] {
  return components.flatMap((c) => (!c.ok ? [] : c.def.type === "Section" ? usersOf(c.def.components, key) : dataKeys(c).includes(key) ? [c] : []));
}

// The id a data component's outer element has, busy or filled, so a fill
// finds it.
function slotId(def: DataDef): string {
  switch (def.type) {
    case "StatCard":
      return `stat-${def.id}`;
    case "Summary":
      return `summary-${def.id}`;
    case "ApprovalCard":
      return `approvals-${def.id}`;
    default:
      return `slot-${def.id}`;
  }
}

export class PluginView {
  readonly #opts: PluginViewOptions;
  readonly #forms = new Map<string, FormState>();
  readonly #tablePage = new Map<string, number>();
  readonly #kanbanStatus = new Map<string, FormState>();
  // Sections and form groups the person opened or closed (issue #260), by
  // id, so drawing the page again leaves them as they were.
  readonly #folds = new Map<string, boolean>();
  // Issue #266: the last data each source gave, so drawing the page again
  // shows it while fresh data is asked for, and the number of the newest
  // render, so data for an older one is not filled in.
  readonly #last = new Map<string, Got>();
  #gen = 0;
  // The About panel (issue #270): open or closed, and the uninstall form.
  #aboutOpen = false;
  #uninstalling = false;
  #uninstallStatus: FormState | undefined;
  // Issue #341: calls from outside. The key just created is shown once,
  // then forgotten; a revoke asks to confirm first.
  #shownKey: { label: string; secret: string } | null = null;
  #revoking: string | null = null;
  #inboundStatus: FormState | undefined;
  #keysStatus: FormState | undefined;
  #websiteStatus: FormState | undefined;

  constructor(opts: PluginViewOptions) {
    this.#opts = opts;
  }

  // The page ids and titles, for navigation. Empty when ui.json is invalid.
  pages(): { id: string; title: string }[] {
    const checked = checkUi(this.#opts.plugin.ui);
    return checked.ok ? checked.pages.map((p) => ({ id: p.id, title: p.title })) : [];
  }

  // `me`: who is signed in; an Owner also sees the log and Uninstall in the
  // plugin's About panel (issue #270).
  async render(pageId?: string, me?: Pick<WorkspaceUser, "role">): Promise<VNode> {
    const { plugin } = this.#opts;
    const checked = checkUi(plugin.ui);
    const owner = me?.role === "owner";
    // What it does and whether it works; the rest is folded below.
    const { node: keys, missing } = owner ? await this.#keys() : { node: null, missing: null };
    const state = owner ? await this.#state(missing) : null;
    const title =
      h("header", { class: "plugin-head" }, pluginIcon(plugin, "head"), h("h1", {}, plugin.displayName), state);
    const said = plugin.description ? h("p", { class: "muted", id: "plugin-description" }, firstSentence(plugin.description)) : null;
    const about = await this.#about(me);
    if (!checked.ok) {
      return h("section", { class: "plugin" }, title, said, keys, about, errorBox("This plugin's ui.json is not valid, so nothing is shown.", checked.problems));
    }
    // Issue #287: these pages manage the plugin itself and are tabs on its own
    // screen. A page with a menu shows content: it is only in the menu.
    const own = checked.pages.filter((p) => !p.menu);
    const page = own.find((p) => p.id === pageId) ?? own[0];
    if (!page) return screen("plugin", { class: "plugin" }, { title, about: said, places: await this.#places(checked.pages), setup: keys ?? h("p", { class: "muted" }, "This plugin has nothing to set up."), manage: about });
    // One page needs no tab to itself.
    const tabs =
      own.length > 1
        ? h(
            "nav",
            { class: "tabs", "aria-label": "Plugin pages" },
            own.map((p) => h("a", { href: pageHref(plugin.name, p.id), class: p.id === page.id ? "tab active" : "tab", "aria-current": p.id === page.id ? "page" : null }, p.title)),
          )
        : null;
    return screen("plugin", { class: "plugin" }, { title, about: said, tabs, page: [own.length > 1 ? h("h2", {}, page.title) : null, await this.#renderComponents(page)], setup: keys, manage: about });
  }

  // Where in the menu its things are.
  async #places(pages: readonly CheckedPage[]): Promise<VNode | null> {
    const { plugin, client } = this.#opts;
    const kinds = await Promise.resolve()
      .then(() => client.listKinds())
      .then((all) => all.filter((k) => k.owner === plugin.name && k.menu))
      .catch(() => []);
    const links = [...kinds.map((k) => ({ href: `#/store/${encodeURIComponent(k.name)}`, label: k.plural })), ...pages.filter((p) => p.menu).map((p) => ({ href: `#/page/${plugin.name}/${encodeURIComponent(p.id)}`, label: p.title }))];
    return links.length ? lines("plugin", "places", links.map((l) => ({ title: reveal(l.label, { newlines: false }), href: l.href })), h("p", { class: "buttons", id: "plugin-places" }, links.map((l) => h("a", { class: "button", href: l.href }, `Open ${reveal(l.label, { newlines: false })}`)))) : null;
  }

  // Working, failing, missing a key or an update waiting.
  async #state(missing: string | null): Promise<VNode | null> {
    const p = await Promise.resolve()
      .then(() => this.#opts.client.listPlugins())
      .then((all) => all.find((x) => x.name === this.#opts.plugin.name))
      .catch(() => undefined);
    if (!p) return null;
    const [cls, words] = p.failing ? ["state-rejected", "Something is failing"] : p.updateWaiting ? ["state-pending", "Update waiting for you"] : missing ? ["state-pending", missing] : ["state-approved", "Working"];
    return h("span", { class: `badge ${cls}`, id: "plugin-state" }, words);
  }

  // The keys and the website it uses, and what is not connected yet.
  async #keys(): Promise<{ node: VNode | null; missing: string | null }> {
    const { plugin, client } = this.#opts;
    if (!client.getCredentials) return { node: null, missing: null };
    try {
      const creds = await client.getCredentials(plugin.name);
      const site = creds.find((c) => c.kind === "website");
      const keys = creds.filter((c) => c.kind !== "website");
      const parts = [site ? this.#websiteSection(site) : null, this.#keysSection(keys)].filter((n) => n !== null);
      return { node: parts.length ? h("div", {}, parts) : null, missing: keys.some((c) => !c.connected) ? "Needs a key" : site && !site.connected ? "Needs your website" : null };
    } catch (err) {
      return { node: errorBox("Could not load its keys.", errorMessages(err)), missing: null };
    }
  }

  // A whole page in the menu: its title and components, as any screen of the
  // app, and whose it is, so it cannot pass for one of the app's own. Null when
  // the plugin has no such page.
  async renderMenuPage(pageId: string): Promise<VNode | null> {
    const checked = checkUi(this.#opts.plugin.ui);
    const page = checked.ok ? checked.pages.find((p) => p.id === pageId && p.menu) : undefined;
    return page ? h("section", { class: "plugin", id: "plugin-page" }, h("header", { class: "page-head" }, h("h1", {}, page.title)), h("p", { class: "muted small", id: "plugin-page-from" }, `From the plugin ${this.#opts.plugin.displayName} (${this.#opts.plugin.name})`), await this.#renderComponents(page)) : null;
  }

  // A page with `settings: true` as an entry under Settings (issue #287): its
  // title and components, under the plugin's name. Null when the plugin has
  // no such page.
  async renderSettings(pageId: string): Promise<VNode | null> {
    const { plugin } = this.#opts;
    const checked = checkUi(plugin.ui);
    const page = checked.ok ? checked.pages.find((p) => p.id === pageId && p.settings === true) : undefined;
    if (!page) return null;
    // Named as the plugin's, with its id, so a plugin called "Team" cannot
    // pass for the app's own settings.
    return h(
      "section",
      { class: "plugin", id: "plugin-settings" },
      h("header", { class: "plugin-head" }, pluginIcon(plugin, "head"), h("h1", {}, page.title)),
      h("p", { class: "muted small", id: "plugin-settings-from" }, `From the plugin ${plugin.displayName} (${plugin.name})`),
      await this.#renderComponents(page),
    );
  }

  // The plugin's own page carries what it may do, its log and the uninstall
  // request (issue #270), folded under one line so its pages come first.
  // An Owner's only: the kernel gives the scopes and the log to Owners.
  async #about(me?: Pick<WorkspaceUser, "role">): Promise<VNode | null> {
    const { plugin, client } = this.#opts;
    const owner = me?.role === "owner";
    if (!owner) return null;
    const scopes = consentLines(plugin.scopes ?? []);
    let log: VNode | null = null;
    let inbound: VNode | null = null;
    if (this.#aboutOpen && client.getInbound) {
      try {
        inbound = this.#inboundSection(await client.getInbound(plugin.name));
      } catch (err) {
        inbound = errorBox("Could not load the calls from outside.", errorMessages(err));
      }
    }
    if (this.#aboutOpen) {
      try {
        const lines = (await client.getPluginLog(plugin.name)).slice(0, ABOUT_LOG_LINES);
        log = lines.length
          ? h("ul", { id: "plugin-log" }, lines.map((l) => h("li", {}, h("time", { datetime: l.at }, formatValue(l.at, "datetime", this.#opts.format)), " ", h("code", {}, reveal(l.kind, { newlines: false })), " ", reveal(l.message, { newlines: false }))))
          : h("p", { class: "muted", id: "plugin-log" }, "Nothing is in its log yet.");
      } catch (err) {
        log = errorBox("Could not load the log.", errorMessages(err));
      }
    }
    return hOn(
      "details",
      { class: "plugin-about", id: "plugin-about", open: this.#aboutOpen },
      {
        toggle: (o) => {
          const load = o && !this.#aboutOpen;
          this.#aboutOpen = o;
          if (!load) return;
          // Only this part is drawn again: the whole page would empty a key
          // being typed above.
          const fill = this.#opts.fill;
          if (fill) void this.#about(me).then((n) => n && fill(n));
          else this.#opts.onChange();
        },
      },
      h("summary", {}, "Permissions, log and uninstall"),
      h("h3", {}, "What it may do"),
      scopes.length ? h("ul", { id: "plugin-permissions" }, scopes.map((s) => scopeItem(s, undefined))) : h("p", { class: "muted", id: "plugin-permissions" }, "It holds no permissions."),
      inbound,
      h("h3", {}, "Log"),
      h("p", { class: "muted" }, `The newest ${ABOUT_LOG_LINES} lines. Your AI app can read the rest.`),
      log,
      h("h3", {}, "Details for your developer"),
      h("p", { class: "muted small", id: "plugin-version" }, h("code", {}, plugin.name), ` version ${plugin.version}`),
      // Issue #349: the plugins it works with and those that use it.
      relationsLine("plugin-relations", plugin.worksWith, plugin.usedBy),
      h("h3", {}, "Uninstall"),
      this.#uninstallStatus ? (this.#uninstallStatus.kind === "ok" ? h("div", { class: "notice ok", role: "status" }, this.#uninstallStatus.messages.join(" ")) : errorBox("That did not work.", this.#uninstallStatus.messages)) : null,
      this.#uninstallControl(),
    );
  }

  // The keys its manifest declares, connected or not, with a form to connect
  // each: one password input per field the kernel names for the key's kind
  // (issue #352), labelled from FIELD_LABELS. Stored in the vault; never
  // shown again, never to the plugin.
  #keysSection(creds: readonly CredentialInfo[]): VNode | null {
    if (!creds.length) return null;
    const name = this.#opts.plugin.name;
    const st = this.#keysStatus;
    const field = (cred: string, f: string) => {
      const id = `f-key-${cred}-${f}`;
      const shape = FIELD_INPUTS[f];
      if (shape?.type === "hidden") return h("input", { id, name: f, type: "hidden", value: shape.value ?? "" });
      return h(
        "div",
        { class: "field" },
        h("label", { for: id }, FIELD_LABELS[f] ?? f),
        h("input", { id, name: f, type: shape?.type ?? "password", required: true, autocomplete: "off", ...(shape?.value !== undefined ? { value: shape.value } : {}) }),
        shape?.hint ? h("small", { class: "muted" }, shape.hint) : null,
      );
    };
    return h(
      "section",
      { id: "plugin-keys", class: "card step" },
      h("h2", {}, "Keys it uses"),
      h("p", { class: "muted" }, "Kept locked away. The plugin never sees them."),
      st ? (st.kind === "ok" ? h("div", { class: "notice ok", role: "status", id: "keys-status" }, st.messages.join(" ")) : errorBox("That did not work.", st.messages)) : null,
      creds.map((c) =>
        hOn(
          "form",
          { class: "form", id: `form-key-${name}-${c.name}` },
          { submit: (v) => this.connectKey(c, v) },
          h("h4", {}, h("code", {}, c.name), " ", h("small", { class: "muted", id: `key-state-${c.name}` }, c.connected ? `connected ${c.updatedAt ? formatValue(c.updatedAt, "datetime", this.#opts.format) : ""}` : "not connected")),
          h("p", { class: "muted small" }, reveal(c.description, { newlines: false }), c.hosts.length > FOLD_HOSTS_OVER ? " Sent to these websites:" : ` Sent to ${c.hosts.join(", ")}.`),
          c.hosts.length > FOLD_HOSTS_OVER ? hostList(c.hosts) : null,
          c.oauth2 ? h("p", { class: "muted small" }, "For your developer: an OAuth 2.0 client, with tokens from ", h("code", {}, reveal(c.oauth2.tokenUrl, { newlines: false })), ".") : null,
          c.fields.map((f) => field(c.name, f)),
          h("button", { type: "submit", id: `key-connect-${c.name}` }, c.connected ? "Replace" : "Connect"),
        ),
      ),
    );
  }

  // The one website of the business's own it may read (manifest
  // http.website). The app's form, so the person sees what the address does.
  #websiteSection(c: CredentialInfo): VNode {
    const st = this.#websiteStatus;
    return h(
      "section",
      { id: "plugin-website", class: "card step" },
      h("h2", {}, "The website it reads"),
      byPlugin("which website", reveal(c.description, { newlines: false })),
      st ? (st.kind === "ok" ? h("div", { class: "notice ok", role: "status", id: "website-status" }, st.messages.join(" ")) : errorBox("That did not work.", st.messages)) : null,
      hOn(
        "form",
        { class: "form", id: "form-website" },
        { submit: (v) => this.connectWebsite(c, v) },
        h(
          "div",
          { class: "field" },
          h("label", { for: "f-website" }, "Address"),
          h("input", { id: "f-website", name: "address", type: "text", required: true, autocomplete: "off", value: String(st?.values?.address ?? c.address ?? ""), placeholder: c.example ? reveal(c.example, { newlines: false }) : "https://example.com" }),
          h("small", { class: "muted" }, "Saving lets this plugin read this website. Its requests can include details, so name only one you trust."),
        ),
        h("button", { type: "submit", id: "website-save" }, "Save"),
      ),
    );
  }

  async connectWebsite(c: CredentialInfo, values: FormValues): Promise<void> {
    try {
      await this.#opts.client.connectCredential!(this.#opts.plugin.name, c.name, { address: String(values.address ?? "") });
      this.#websiteStatus = { kind: "ok", messages: ["Saved."] };
    } catch (err) {
      this.#websiteStatus = { kind: "error", messages: errorMessages(err), values };
    }
    this.#opts.onChange();
  }

  async connectKey(c: CredentialInfo, values: FormValues): Promise<void> {
    try {
      await this.#opts.client.connectCredential!(this.#opts.plugin.name, c.name, Object.fromEntries(c.fields.map((f) => [f, String(values[f] ?? "")])));
      this.#keysStatus = { kind: "ok", messages: [`The key ${c.name} is connected.`] };
    } catch (err) {
      this.#keysStatus = { kind: "error", messages: errorMessages(err) };
    }
    this.#opts.onChange();
  }

  // Issue #341: where outside systems call the plugin, its keys (create,
  // shown once; revoke) and, when its manifest allows them, calls without a
  // key from the websites the Owner lists. Nothing when it takes no calls.
  #inboundSection(info: InboundInfo): VNode | null {
    if (!info.declared) return null;
    const name = this.#opts.plugin.name;
    const fmt = (s: string) => formatValue(s, "datetime", this.#opts.format);
    const st = this.#inboundStatus;
    const shown = this.#shownKey;
    return h(
      "section",
      { id: "plugin-inbound" },
      h("h3", {}, "Calls from outside"),
      h("p", {}, "Other systems, such as your website or a booking or payment service, can call this plugin. The plugin decides what a call means, with only the permissions above."),
      info.endpoint ? h("dl", { class: "meta" }, h("dt", {}, "Address"), h("dd", {}, h("code", { id: "inbound-endpoint" }, info.endpoint))) : h("p", { class: "muted", id: "inbound-endpoint" }, "The address appears once this workspace's public host (PUBLIC_ORIGIN) is set."),
      st ? (st.kind === "ok" ? h("div", { class: "notice ok", role: "status", id: "inbound-status" }, st.messages.join(" ")) : errorBox("That did not work.", st.messages)) : null,
      shown
        ? h(
            "div",
            { class: "card one-time", id: "inbound-shown-key", role: "status" },
            h("p", {}, h("strong", {}, "Copy it now."), ` The key "${reveal(shown.label, { newlines: false })}" is shown only this once. The caller sends it as Authorization: Bearer <key>.`),
            h("pre", { class: "secret", id: "inbound-new-key" }, shown.secret),
            hOn("button", { type: "button", id: "inbound-key-done" }, { click: () => ((this.#shownKey = null), this.#opts.onChange()) }, "I copied it"),
          )
        : null,
      h("h4", {}, "Keys"),
      info.keys.length
        ? h(
            "ul",
            { id: "inbound-keys" },
            info.keys.map((k) =>
              h(
                "li",
                { id: `inbound-key-${k.id}` },
                h("strong", {}, reveal(k.label, { newlines: false })),
                " ",
                h("small", { class: "muted" }, `made ${fmt(k.createdAt)}, ${k.lastUsedAt ? `last used ${fmt(k.lastUsedAt)}` : "never used"}`),
                " ",
                this.#revoking === k.id
                  ? h(
                      "span",
                      { class: "confirm" },
                      "Revoke it? Callers using it are refused at once. ",
                      hOn("button", { type: "button", class: "danger", id: `inbound-revoke-now-${k.id}` }, { click: () => this.revokeInboundKey(k.id) }, "Revoke"),
                      hOn("button", { type: "button", id: `inbound-revoke-cancel-${k.id}` }, { click: () => ((this.#revoking = null), this.#opts.onChange()) }, "Cancel"),
                    )
                  : hOn("button", { type: "button", class: "danger", id: `inbound-revoke-${k.id}` }, { click: () => ((this.#revoking = k.id), (this.#inboundStatus = undefined), this.#opts.onChange()) }, "Revoke..."),
              ),
            ),
          )
        : h("p", { class: "muted", id: "inbound-keys" }, "No keys yet. A call without a valid key is refused."),
      hOn(
        "form",
        { class: "form", id: `form-inbound-key-${name}` },
        { submit: (v) => this.createInboundKey(v) },
        h("div", { class: "field" }, h("label", { for: `f-inbound-label-${name}` }, "Label"), h("input", { id: `f-inbound-label-${name}`, name: "label", required: true, placeholder: "Website" })),
        h("button", { type: "submit", id: `inbound-create-${name}` }, "Create a key"),
      ),
      info.declared.public ? this.#publicForm(info) : null,
    );
  }

  #publicForm(info: InboundInfo): VNode {
    const name = this.#opts.plugin.name;
    return hOn(
      "form",
      { class: "form", id: `form-inbound-public-${name}` },
      { submit: (v) => this.setInboundPublic(v) },
      h("h4", {}, "Calls without a key"),
      h("p", { class: "attention" }, "Pages on the websites you list can call this plugin without a key, so anyone visiting them can. Turn this on only for what the plugin treats as untrusted, such as a sign-up box."),
      h("div", { class: "field" }, h("label", { for: `f-inbound-public-${name}` }, h("input", { type: "checkbox", id: `f-inbound-public-${name}`, name: "enabled", value: "1", checked: info.public.enabled }), " Allow calls without a key")),
      h(
        "div",
        { class: "field" },
        h("label", { for: `f-inbound-origins-${name}` }, "Websites allowed, one per line"),
        h("textarea", { id: `f-inbound-origins-${name}`, name: "origins", rows: 3, placeholder: "https://www.example.com" }, info.public.origins.join("\n")),
      ),
      h("button", { type: "submit", id: `inbound-public-save-${name}` }, "Save"),
    );
  }

  // Public so tests can drive them the same way the DOM applier does.
  async createInboundKey(values: FormValues): Promise<void> {
    const label = String(values.label ?? "").trim();
    try {
      const made = await this.#opts.client.createInboundKey!(this.#opts.plugin.name, label);
      this.#shownKey = { label: made.key.label, secret: made.secret };
      this.#inboundStatus = undefined;
    } catch (err) {
      this.#inboundStatus = { kind: "error", messages: errorMessages(err) };
    }
    this.#opts.onChange();
  }

  async revokeInboundKey(id: string): Promise<void> {
    this.#revoking = null;
    try {
      await this.#opts.client.revokeInboundKey!(this.#opts.plugin.name, id);
      this.#inboundStatus = { kind: "ok", messages: ["The key is revoked. Calls with it are refused."] };
    } catch (err) {
      this.#inboundStatus = { kind: "error", messages: errorMessages(err) };
    }
    this.#opts.onChange();
  }

  async setInboundPublic(values: FormValues): Promise<void> {
    const enabled = values.enabled === true || values.enabled === "1";
    const origins = String(values.origins ?? "")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s !== "");
    try {
      const p = await this.#opts.client.setInboundPublic!(this.#opts.plugin.name, enabled, origins);
      this.#inboundStatus = { kind: "ok", messages: [p.enabled ? `Calls without a key are allowed from ${p.origins.length === 1 ? "1 website" : `${p.origins.length} websites`}.` : "Calls without a key are off."] };
    } catch (err) {
      this.#inboundStatus = { kind: "error", messages: errorMessages(err) };
    }
    this.#opts.onChange();
  }

  #uninstallControl(): VNode {
    const name = this.#opts.plugin.name;
    if (!this.#uninstalling) {
      return h("div", {}, hOn("button", { type: "button", class: "danger", id: `uninstall-${name}` }, { click: () => ((this.#uninstalling = true), (this.#uninstallStatus = undefined), this.#opts.onChange()) }, "Uninstall..."));
    }
    return hOn(
      "form",
      { class: "form confirm", id: `form-uninstall-${name}` },
      { submit: (v) => this.requestUninstall(v) },
      h("p", {}, "Asks for an uninstall sign-off. Once an Owner approves it in the inbox, the plugin stops, its waiting sign-offs are withdrawn, its public pages are taken down and its keys are removed. Its log stays."),
      h(
        "div",
        { class: "field" },
        h("label", { for: `f-uninstall-delete-${name}` }, h("input", { type: "checkbox", id: `f-uninstall-delete-${name}`, name: "deleteData", value: "1" }), " Delete its data when the uninstall is approved"),
        h("small", { class: "muted" }, "Otherwise its database is kept for 30 days, and reinstalling the plugin can restore it."),
      ),
      h("button", { type: "submit", class: "danger", id: `uninstall-ask-${name}` }, "Ask to uninstall"),
      hOn("button", { type: "button", id: `uninstall-cancel-${name}` }, { click: () => ((this.#uninstalling = false), this.#opts.onChange()) }, "Cancel"),
    );
  }

  // Public so tests can drive it the same way the DOM applier does.
  async requestUninstall(values: FormValues): Promise<void> {
    const name = this.#opts.plugin.name;
    const deleteData = values.deleteData === true || values.deleteData === "1";
    try {
      await this.#opts.client.requestUninstall(name, deleteData);
      this.#uninstalling = false;
      this.#uninstallStatus = { kind: "ok", messages: [`An uninstall sign-off for ${reveal(name, { newlines: false })} is waiting in the approval inbox. Nothing changes until an Owner approves it.`] };
    } catch (err) {
      this.#uninstallStatus = { kind: "error", messages: errorMessages(err) };
    }
    this.#opts.onChange();
  }

  // Issue #266: with `fill`, the page is drawn at once, each component that
  // waits for data in its busy state (or with the data it showed last), and
  // each is drawn again through `fill` as its data arrives. Without it (the
  // tests' renders), the page waits for its data as before.
  async #renderComponents(page: CheckedPage): Promise<VNode> {
    const gen = ++this.#gen;
    const keys = [...new Set(page.components.flatMap(dataKeys))];
    const loads = this.#load(keys);
    const fill = this.#opts.fill;
    if (!fill) {
      const got = new Map(await Promise.all([...loads].map(async ([k, p]) => [k, await p] as const)));
      for (const [k, g] of got) this.#last.set(k, g);
      return h("div", { class: "components" }, page.components.map((c) => this.#renderComponent(c, (k) => got.get(k) ?? BUSY)));
    }
    const now = (k: string) => this.#last.get(k) ?? BUSY;
    for (const [key, p] of loads) {
      void p.then((got) => {
        this.#last.set(key, got);
        // A newer render, or another page, has the screen now.
        if (gen !== this.#gen) return;
        for (const c of usersOf(page.components, key)) fill(this.#renderComponent(c, now));
      });
    }
    return h("div", { class: "components" }, page.components.map((c) => this.#renderComponent(c, now)));
  }

  // Stops filling the page this view drew last: the app shows another page.
  leave(): void {
    this.#gen++;
  }

  // The page's queries in requests of at most QUERY_BATCH sources (the
  // kernel's limit), sent side by side, when the client can batch them (one
  // supervisor call each on the kernel), else one per query; ApprovalCards
  // ask for their approvals.
  #load(keys: string[]): Map<string, Promise<Got>> {
    const { client, plugin } = this.#opts;
    const out = new Map<string, Promise<Got>>();
    const sources = keys.filter((k) => !k.startsWith(APPROVALS));
    if (sources.length && client.runQueries) {
      for (let i = 0; i < sources.length; i += QUERY_BATCH) {
        const part = sources.slice(i, i + QUERY_BATCH);
        const batch = client.runQueries(plugin.name, part);
        for (const s of part) {
          out.set(
            s,
            batch.then(
              (r): Got => {
                const o = r[s];
                return o?.ok ? { state: "ready", value: o.result } : { state: "error", error: o ? o.error : new Error("The kernel gave no answer for this query.") };
              },
              (error): Got => ({ state: "error", error }),
            ),
          );
        }
      }
    } else {
      for (const s of sources) out.set(s, client.runAction(plugin.name, s, {}).then((value): Got => ({ state: "ready", value }), (error): Got => ({ state: "error", error })));
    }
    for (const k of keys.filter((k) => k.startsWith(APPROVALS))) {
      // Only approvals the plugin caused through a scope; the kernel's own
      // install and update items for this plugin (scope null) are not.
      const state = k.slice(APPROVALS.length) as NonNullable<ApprovalCardDef["status"]>;
      out.set(k, client.listApprovals({ plugin: plugin.name, state }).then((list): Got => ({ state: "ready", value: list.filter((a) => a.scope !== null) }), (error): Got => ({ state: "error", error })));
    }
    return out;
  }

  #renderComponent(c: CheckedComponent, get: (key: string) => Got): VNode {
    if (!c.ok) {
      const label = c.id ? `Component "${c.id}" (${c.type}) cannot be shown.` : `A component (${c.type}) cannot be shown.`;
      return h("div", { class: "component" }, errorBox(label, c.problems));
    }
    const def = c.def;
    switch (def.type) {
      case "Form":
        return this.#form(def);
      case "View":
        return this.#view(def);
      case "Section":
        return this.#section(def, def.components.map((x) => this.#renderComponent(x, get)));
    }
    const got = get(dataKeyOf(def));
    const id = slotId(def);
    if (got.state === "busy") {
      const title = def.type === "StatCard" ? def.label : def.type === "ApprovalCard" ? (def.title ?? "Approvals") : def.title;
      // The classes of the filled card, so nothing moves when it fills.
      const wide = def.type === "DataTable" || def.type === "Kanban" ? " wide" : def.type === "Summary" ? " summary" : def.type === "StatCard" ? " stat" : "";
      return h("div", { class: `component card busy${wide}`, id, "aria-busy": "true" }, title ? h("h3", {}, title) : null, h("p", { class: "muted" }, "Loading…"));
    }
    if (got.state === "error") return h("div", { class: "component", id }, errorBox(`Could not load "${def.id}".`, [errorMessage(got.error)]));
    try {
      switch (def.type) {
        case "DataTable":
          return this.#table(def, got.value);
        case "Kanban":
          return this.#kanban(def, got.value);
        case "StatCard":
          return this.#stat(def, got.value);
        case "ApprovalCard":
          return this.#approvals(def, got.value as ShellApprovalSummary[]);
        case "Summary":
          return this.#summary(def, got.value);
      }
    } catch (err) {
      return h("div", { class: "component", id }, errorBox(`Could not load "${def.id}".`, [errorMessage(err)]));
    }
  }

  // ---------------------------------------------------------------- View

  // The plugin's own HTML in a frame (contract 0.5): the kernel serves it as
  // the plugin wrote it, in a sandbox with no script and no same-origin
  // access (api.ts). Editing goes through a Form.
  #view(def: ViewDef): VNode {
    const src = `/api/plugins/${this.#opts.plugin.name}/views/${def.id}`;
    return h(
      "div",
      { class: "component card view" },
      h("h3", {}, def.title),
      h("p", { class: "muted" }, `Shown by the plugin ${this.#opts.plugin.displayName}.`),
      previewFrame(src, def.title, (def.height ?? 480) > 640 ? "plugin-view tall" : "plugin-view"),
    );
  }

  // ---------------------------------------------------------------- Summary and Section (issue #260)

  // Three to five key facts from one query, as a row of labelled values.
  #summary(def: SummaryDef, result: unknown): VNode {
    const obj = result && typeof result === "object" ? (result as Record<string, unknown>) : {};
    return h(
      "div",
      { class: "component card summary", id: `summary-${def.id}` },
      def.title ? h("h3", {}, def.title) : null,
      h("dl", { class: "facts" }, def.items.map((i) => h("div", {}, h("dt", {}, i.label), h("dd", {}, formatValue(obj[i.field], i.format, this.#opts.format))))),
    );
  }

  // A titled panel that folds, closed unless the plugin or the person
  // opened it. Its closed line shows the title and the plugin's summary.
  #section(def: SectionDef, children: VNode[]): VNode {
    return this.#fold(`section-${def.id}`, def.open === true, "component card section", [h("strong", {}, reveal(def.title, { newlines: false })), def.summary ? h("small", { class: "muted" }, " ", reveal(def.summary, { newlines: false })) : null], [h("div", { class: "components" }, children)]);
  }

  #fold(id: string, initial: boolean, cls: string, line: (VNode | string | null)[], body: VNode[]): VNode {
    const open = this.#folds.get(id) ?? initial;
    return hOn("details", { class: cls, id, open }, { toggle: (o) => void this.#folds.set(id, o) }, h("summary", {}, line), body);
  }

  // ---------------------------------------------------------------- Form

  #form(def: FormDef): VNode {
    const state = this.#forms.get(def.id);
    const values = state?.kind === "error" ? (state.values ?? {}) : {};
    // Fields no group names first, then each group (issue #260), closed
    // unless it opens itself; one holding a required field is shown open, so
    // nothing required is hidden.
    const groups = def.groups ?? [];
    const grouped = new Set(groups.flatMap((g) => g.fields));
    const byName = new Map(def.fields.map((f) => [f.name, f]));
    const fields = [
      def.fields.filter((f) => !grouped.has(f.name)).map((f) => field(def.id, f, values[f.name])),
      groups.map((g, i) => {
        const inner = g.fields.flatMap((n) => (byName.has(n) ? [byName.get(n)!] : []));
        const id = `group-${def.id}-${i}`;
        const shown = inner.map((f) => field(def.id, f, values[f.name]));
        if (inner.some((f) => f.required === true)) return h("details", { class: "group", id, open: true }, h("summary", {}, reveal(g.title, { newlines: false })), shown);
        return this.#fold(id, g.open === true, "group", [reveal(g.title, { newlines: false })], shown);
      }),
    ];
    const status = state
      ? h("div", { class: state.kind === "ok" ? "notice ok" : "notice error", role: state.kind === "ok" ? "status" : "alert" }, state.messages.length === 1 ? state.messages[0] : h("ul", {}, state.messages.map((m) => h("li", {}, m))))
      : null;
    return h(
      "div",
      { class: "component card" },
      def.title ? h("h3", {}, def.title) : null,
      hOn("form", { class: "form", id: `form-${def.id}` }, { submit: (v, f) => this.submitForm(def, v, f), busy: "Sending…" }, fields, status, h("button", { type: "submit", class: "primary" }, def.submitLabel ?? "Submit")),
    );
  }

  // Public so tests can drive it the same way the DOM applier does.
  async submitForm(def: FormDef, values: FormValues, chosen: FormFiles = {}): Promise<void> {
    const { input, problems, files } = formInput(def, values, chosen);
    if (problems.length) {
      this.#forms.set(def.id, { kind: "error", messages: problems, values });
      this.#opts.onChange();
      return;
    }
    // Issue #262: a chosen file is uploaded first; the action gets its id.
    for (const [name, file] of Object.entries(files)) {
      try {
        input[name] = (await this.#opts.client.uploadFile(file, fileName(file))).id;
      } catch (err) {
        const label = def.fields.find((f) => f.name === name)?.label ?? name;
        const messages = (err as { status?: unknown }).status === 403 ? [`${label}: only an Owner or a Marketer can upload files.`] : errorMessages(err).map((m) => `${label}: ${m}`);
        this.#forms.set(def.id, { kind: "error", messages, values });
        this.#opts.onChange();
        return;
      }
    }
    try {
      const result = await this.#opts.client.runAction(this.#opts.plugin.name, def.action, input);
      const refused = refusal(result);
      this.#forms.set(def.id, refused ? { kind: "error", messages: refused, values } : { kind: "ok", messages: ["Saved."] });
    } catch (err) {
      this.#forms.set(def.id, { kind: "error", messages: errorMessages(err), values });
    }
    this.#opts.onChange();
  }

  // ---------------------------------------------------------------- DataTable

  #table(def: DataTableDef, result: unknown): VNode {
    const rows = rowsOf(result);
    const size = def.pageSize ?? 25;
    const pages = Math.max(1, Math.ceil(rows.length / size));
    const index = Math.min(this.#tablePage.get(def.id) ?? 0, pages - 1);
    const visible = rows.slice(index * size, (index + 1) * size);
    const body = visible.length
      ? visible.map((row) => h("tr", {}, def.columns.map((col) => h("td", {}, cell(row[col.field], col.format, this.#opts.format)))))
      : [h("tr", {}, h("td", { colspan: def.columns.length, class: "muted" }, "Nothing here yet."))];
    const pager =
      pages > 1
        ? h(
            "div",
            { class: "pager" },
            hOn("button", { type: "button", disabled: index === 0 }, { click: () => this.#setTablePage(def.id, index - 1) }, "Previous"),
            h("span", {}, `Page ${index + 1} of ${pages}`),
            hOn("button", { type: "button", disabled: index >= pages - 1 }, { click: () => this.#setTablePage(def.id, index + 1) }, "Next"),
          )
        : null;
    return h(
      "div",
      { class: "component card", id: `slot-${def.id}` },
      def.title ? h("h3", {}, def.title) : null,
      h("table", { class: "table", id: `table-${def.id}` }, h("thead", {}, h("tr", {}, def.columns.map((c) => h("th", { scope: "col" }, c.label)))), h("tbody", {}, body)),
      pager,
    );
  }

  #setTablePage(id: string, page: number): void {
    this.#tablePage.set(id, Math.max(0, page));
    this.#opts.onChange();
  }

  // ---------------------------------------------------------------- Kanban

  #kanban(def: KanbanDef, result: unknown): VNode {
    const rows = rowsOf(result);
    const laneValues = new Set(def.lanes.map((l) => l.value));
    const lanes = def.lanes.map((lane) => ({ label: lane.label, value: lane.value, rows: rows.filter((r) => toText(r[def.groupBy]) === lane.value) }));
    const stray = rows.filter((r) => !laneValues.has(toText(r[def.groupBy])));
    const status = this.#kanbanStatus.get(def.id);
    const card = (row: Record<string, unknown>, current: string | null) =>
      h(
        "li",
        { class: "kanban-card" },
        h("strong", {}, toText(row[def.card.title])),
        def.card.subtitle ? h("small", { class: "muted" }, toText(row[def.card.subtitle])) : null,
        def.move && "id" in row
          ? hOn(
              "form",
              { class: "move" },
              { submit: (v) => this.moveCard(def, row.id, String(v.to ?? "")), busy: "Moving…" },
              h(
                "select",
                { name: "to", "aria-label": "Move to" },
                def.lanes.filter((l) => l.value !== current).map((l) => h("option", { value: l.value }, l.label)),
              ),
              h("button", { type: "submit" }, "Move"),
            )
          : null,
      );
    return h(
      "div",
      { class: "component card", id: `slot-${def.id}` },
      def.title ? h("h3", {}, def.title) : null,
      status ? h("div", { class: `notice ${status.kind}`, role: "alert" }, status.messages.join(" ")) : null,
      h(
        "div",
        { class: "kanban", id: `kanban-${def.id}` },
        lanes.map((lane) => h("section", { class: "lane" }, h("h4", {}, `${lane.label} (${lane.rows.length})`), h("ul", {}, lane.rows.map((r) => card(r, lane.value))))),
        stray.length ? h("section", { class: "lane" }, h("h4", {}, `Not in a lane (${stray.length})`), h("ul", {}, stray.map((r) => card(r, null)))) : null,
      ),
    );
  }

  // `id` is the row's own value (an integer, for example), passed back
  // unchanged so it matches the move action's inputSchema.
  async moveCard(def: KanbanDef, id: unknown, to: string): Promise<void> {
    if (!def.move) return;
    try {
      await this.#opts.client.runAction(this.#opts.plugin.name, def.move, { id: plain(id) as never, to });
      this.#kanbanStatus.delete(def.id);
    } catch (err) {
      this.#kanbanStatus.set(def.id, { kind: "error", messages: errorMessages(err) });
    }
    this.#opts.onChange();
  }

  // ---------------------------------------------------------------- StatCard

  #stat(def: StatCardDef, result: unknown): VNode {
    const obj = result && typeof result === "object" ? (result as Record<string, unknown>) : {};
    return h("div", { class: "component card stat", id: `stat-${def.id}` }, h("small", { class: "muted" }, def.label), h("p", { class: "stat-value" }, formatValue(obj[def.field], def.format, this.#opts.format)), statNote(obj));
  }

  // ---------------------------------------------------------------- ApprovalCard

  #approvals(def: ApprovalCardDef, approvals: ShellApprovalSummary[]): VNode {
    const items = approvals.length
      ? h(
          "ul",
          { class: "approval-list" },
          approvals.map((a) => {
            const failed = failureView(a);
            return h("li", {}, h("span", { class: `badge state-${failed ? "rejected" : a.state}` }, failed ? "Approved, but it failed" : stateLabel(a.state)), " ", headlineNode(a), failed ? h("small", { class: "muted" }, " ", reveal(failed.reason)) : null, " ", h("a", { href: typeof a.approvalId === "string" ? `#/approvals/t/${encodeURIComponent(a.approvalId)}` : "#/approvals/all" }, failed ? "Details" : "Review"));
          }),
        )
      : h("p", { class: "muted" }, "Nothing here.");
    return h("div", { class: "component card", id: `approvals-${def.id}` }, h("h3", {}, def.title ?? "Approvals"), items);
  }
}

// ------------------------------------------------------------------ helpers

export function pageHref(plugin: string, page: string): string {
  return `#/plugins/${encodeURIComponent(plugin)}/${encodeURIComponent(page)}`;
}

// A plugin's settings page under Settings (issue #287).
// A page a plugin put in the menu.
export function menuPageHref(plugin: string, page: string): string {
  return `#/page/${encodeURIComponent(plugin)}/${encodeURIComponent(page)}`;
}

export function settingsPageHref(plugin: string, page: string): string {
  return `#/settings/plugin/${encodeURIComponent(plugin)}/${encodeURIComponent(page)}`;
}

function field(formId: string, f: FormField, value: string | boolean | undefined): VNode {
  const id = `f-${formId}-${f.name}`;
  const common = { id, name: f.name, required: f.required === true, placeholder: f.placeholder };
  const label = h("label", { for: id }, f.label, f.required ? h("span", { class: "req", "aria-label": "required" }, " *") : null);
  const strValue = typeof value === "string" ? value : undefined;
  let control: VNode;
  switch (f.input) {
    case "textarea":
      control = h("textarea", { ...common, rows: 3 }, strValue ?? "");
      break;
    case "select":
      control = h(
        "select",
        { id, name: f.name, required: f.required === true },
        h("option", { value: "" }, f.required ? "Choose one" : "None"),
        (f.options ?? []).map((o) => h("option", { value: o.value, selected: o.value === strValue }, o.label)),
      );
      break;
    case "checkbox":
      return h("div", { class: "field check" }, h("input", { id, name: f.name, type: "checkbox", checked: value === true }), label);
    // Issue #262: the kernel keeps images, PDFs and text files; it finds the
    // type in the bytes, so `accept` only helps the picker.
    case "file":
      control = h("input", { id, name: f.name, type: "file", required: f.required === true, accept: "image/png,image/jpeg,image/gif,image/webp,image/avif,image/svg+xml,application/pdf,text/plain" });
      break;
    default: {
      const type = { text: "text", email: "email", phone: "tel", number: "number", date: "date" }[f.input];
      control = h("input", { ...common, type, value: strValue });
    }
  }
  return h("div", { class: "field" }, label, control);
}

// Turns raw form values into the action input: numbers become numbers,
// checkboxes booleans, empty optional fields are left out. The kernel checks
// the result against the action's inputSchema again.
// A file field's chosen file is returned in `files`, to upload before the
// action runs; its id then goes in the input as a string.
export function formInput(def: FormDef, values: FormValues, chosen: FormFiles = {}): { input: Record<string, unknown>; problems: string[]; files: FormFiles } {
  const input: Record<string, unknown> = {};
  const problems: string[] = [];
  const files: FormFiles = {};
  for (const f of def.fields) {
    const raw = values[f.name];
    if (f.input === "checkbox") {
      input[f.name] = raw === true;
      continue;
    }
    if (f.input === "file") {
      const file = chosen[f.name];
      if (file && file.size > 0) files[f.name] = file;
      else if (f.required) problems.push(`${f.label}: choose a file.`);
      continue;
    }
    const s = typeof raw === "string" ? raw : "";
    if (s.trim() === "") {
      if (f.required) problems.push(`${f.label} is required.`);
      continue;
    }
    if (f.input === "number") {
      const n = Number(s);
      if (!Number.isFinite(n)) problems.push(`${f.label} must be a number.`);
      else input[f.name] = n;
      continue;
    }
    if (f.input === "select" && !(f.options ?? []).some((o) => o.value === s)) {
      problems.push(`${f.label}: choose one of the listed options.`);
      continue;
    }
    input[f.name] = s;
  }
  return { input, problems, files };
}

// A File has its own name; a plain Blob gets "file" (the kernel adds the
// extension of the type it finds).
const fileName = (b: Blob): string => (typeof (b as { name?: unknown }).name === "string" && (b as File).name ? (b as File).name : "file");

function rowsOf(result: unknown): Record<string, unknown>[] {
  const rows = result && typeof result === "object" ? (result as { rows?: unknown }).rows : undefined;
  return Array.isArray(rows) ? rows.filter((r): r is Record<string, unknown> => !!r && typeof r === "object" && !Array.isArray(r)) : [];
}

function cell(value: unknown, format: DataTableDef["columns"][number]["format"], opts?: FormatOptions): VNode | string {
  // A date stays on one line, like the dates in the kernel's own tables.
  if (format === "date" || format === "datetime") return timeNode(value, format, opts);
  const s = formatValue(value, format, opts);
  return format === "badge" && s ? h("span", { class: "badge" }, s) : s;
}

// An action that answers { ok: false, problems } declined to do the work.
// Each problem's message is plugin text and is shown as text only.
export function refusal(result: unknown): string[] | null {
  if (typeof result !== "object" || result === null) return null;
  const r = result as { ok?: unknown; problems?: unknown };
  if (r.ok !== false || !Array.isArray(r.problems)) return null;
  const messages = r.problems.map((p) => (typeof p === "string" ? p : typeof (p as { message?: unknown } | null)?.message === "string" ? (p as { message: string }).message : "")).filter((m) => m !== "");
  return messages.length ? messages : ["The plugin refused this and gave no reason."];
}
