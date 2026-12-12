// The Plugins screen (the shell's home, #/): the installed plugins, and for
// an Owner the uninstall request and the kept data of uninstalled plugins
// (issue #166, docs/loader.md "Uninstall path").
//
// Uninstall only asks: it creates a kernel.uninstall sign-off that an Owner
// approves in the inbox, where the card lists the pages, sign-offs, runs and
// keys it stops. The Owner chooses here whether the plugin's database is kept
// for the kernel's retention time or deleted when the sign-off is approved.
// Deleting kept data needs no sign-off (it publishes, sends, spends and
// installs nothing), but asks for a confirm step first, like Unpublish.
import type { KeptDataInfo, KernelClient, PluginSummary, WorkspaceUser } from "./client.ts";
import { errorBox, errorMessage, errorMessages } from "./common.ts";
import { formatValue, type FormatOptions } from "./format.ts";
import { pageHref } from "./plugin-view.ts";
import { h, hOn, type FormValues, type VNode } from "./vdom.ts";
import { reveal } from "./visible.ts";

export type PluginsHomeOptions = { client: KernelClient; onChange: () => void; format?: FormatOptions };

type Status = { kind: "ok" | "error"; messages: string[] };

function status(s: Status | undefined, title: string): VNode | null {
  if (!s) return null;
  return s.kind === "ok" ? h("div", { class: "notice ok", role: "status" }, s.messages.join(" ")) : errorBox(title, s.messages);
}

const one = (v: unknown) => reveal(String(v ?? ""), { newlines: false });

export class PluginsHome {
  readonly #o: PluginsHomeOptions;
  // The plugin whose uninstall form is open, and the kept data waiting for
  // the delete confirm.
  #uninstalling: string | null = null;
  #confirmDelete: string | null = null;
  #status: Status | undefined;

  constructor(o: PluginsHomeOptions) {
    this.#o = o;
  }

  // Messages and open forms do not survive leaving the screen.
  leave(route: string): void {
    if (route === "plugins") return;
    this.#uninstalling = null;
    this.#confirmDelete = null;
    this.#status = undefined;
  }

  async render(me: WorkspaceUser): Promise<VNode> {
    let plugins: PluginSummary[];
    try {
      plugins = await this.#o.client.listPlugins();
    } catch (err) {
      return h("section", {}, h("h1", {}, "Plugins"), errorBox("Could not reach the kernel API.", [errorMessage(err)]));
    }
    const owner = me.role === "owner";
    let kept: readonly KeptDataInfo[] | Error | null = null;
    if (owner) {
      try {
        kept = await this.#o.client.listKeptData();
      } catch (err) {
        kept = err instanceof Error ? err : new Error(String(err));
      }
    }
    return h(
      "section",
      {},
      h("h1", {}, "Plugins"),
      status(this.#status, "That did not work."),
      plugins.length
        ? h(
            "ul",
            { class: "plugin-list" },
            plugins.map((p) =>
              h(
                "li",
                { class: "card", id: `plugin-${p.name}` },
                h("a", { href: pageHref(p.name, "") }, p.displayName),
                " ",
                h("small", { class: "muted" }, `${p.name} ${p.version}`),
                // Issue #167: an Owner or a Marketer turns automations on there.
                me.role !== "staff" ? [" ", h("a", { href: `#/automations/${encodeURIComponent(p.name)}`, class: "muted" }, "Automations")] : null,
                owner ? this.#uninstallControl(p) : null,
              ),
            ),
          )
        : h("p", { class: "card empty" }, "No plugins are installed."),
      h("p", {}, h("a", { href: "#/approvals" }, "Open the approval inbox")),
      kept === null ? null : this.#kept(kept),
      owner
        ? h("p", { class: "muted" }, "Owner: invite people on the ", h("a", { href: "#/team" }, "Team"), " page, and connect your AI client with a token from ", h("a", { href: "#/tokens" }, "MCP tokens"), ".")
        : null,
    );
  }

  #uninstallControl(p: PluginSummary): VNode {
    if (this.#uninstalling !== p.name) {
      return h("div", {}, hOn("button", { type: "button", class: "danger", id: `uninstall-${p.name}` }, { click: () => ((this.#uninstalling = p.name), (this.#status = undefined), this.#o.onChange()) }, "Uninstall..."));
    }
    return hOn(
      "form",
      { class: "form confirm", id: `form-uninstall-${p.name}` },
      { submit: (v) => this.requestUninstall(p.name, v) },
      h("p", {}, "Asks for an uninstall sign-off. Once an Owner approves it in the inbox, the plugin stops, its waiting sign-offs are withdrawn, its public pages are taken down and its keys are removed. Its log stays."),
      h(
        "div",
        { class: "field" },
        h("label", { for: `f-uninstall-delete-${p.name}` }, h("input", { type: "checkbox", id: `f-uninstall-delete-${p.name}`, name: "deleteData", value: "1" }), " Delete its data when the uninstall is approved"),
        h("small", { class: "muted" }, "Otherwise its database is kept for 30 days, and reinstalling the plugin can restore it."),
      ),
      h("button", { type: "submit", class: "danger", id: `uninstall-ask-${p.name}` }, "Ask to uninstall"),
      hOn("button", { type: "button", id: `uninstall-cancel-${p.name}` }, { click: () => ((this.#uninstalling = null), this.#o.onChange()) }, "Cancel"),
    );
  }

  #kept(kept: readonly KeptDataInfo[] | Error): VNode {
    const fmt = (s: string) => formatValue(s, "datetime", this.#o.format);
    const body =
      kept instanceof Error
        ? errorBox("Could not load the kept data.", errorMessages(kept))
        : kept.length === 0
          ? h("p", { class: "muted" }, "No data of an uninstalled plugin is kept.")
          : h(
              "table",
              { class: "table", id: "kept-data-table" },
              h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "Plugin"), h("th", { scope: "col" }, "Version"), h("th", { scope: "col" }, "Uninstalled"), h("th", { scope: "col" }, "Deleted on"), h("th", { scope: "col" }, ""))),
              h(
                "tbody",
                {},
                kept.map((k) =>
                  h(
                    "tr",
                    { id: `kept-${k.name}` },
                    h("td", {}, h("code", {}, one(k.name)), " ", h("small", { class: "muted" }, one(k.displayName))),
                    h("td", {}, one(k.version)),
                    h("td", {}, h("time", { datetime: k.uninstalledAt }, fmt(k.uninstalledAt))),
                    h("td", {}, h("time", { datetime: k.deleteAfter }, fmt(k.deleteAfter))),
                    h("td", {}, this.#deleteControl(k.name)),
                  ),
                ),
              ),
            );
    return h(
      "section",
      { class: "kept-data" },
      h("h2", {}, "Data of uninstalled plugins"),
      h("p", { class: "muted" }, "An uninstalled plugin's database is kept until the date shown, then deleted. Reinstalling the plugin can restore it."),
      body,
    );
  }

  #deleteControl(name: string): VNode {
    if (this.#confirmDelete !== name) {
      return hOn("button", { type: "button", class: "danger", id: `kept-delete-${name}` }, { click: () => ((this.#confirmDelete = name), this.#o.onChange()) }, "Delete now");
    }
    return h(
      "div",
      { class: "confirm" },
      h("span", {}, "Delete this data now? It cannot be restored."),
      hOn("button", { type: "button", class: "danger", id: `kept-delete-now-${name}` }, { click: () => this.deleteKeptData(name) }, "Delete now"),
      hOn("button", { type: "button", id: `kept-delete-cancel-${name}` }, { click: () => ((this.#confirmDelete = null), this.#o.onChange()) }, "Cancel"),
    );
  }

  // Public so tests can drive them the same way the DOM applier does.
  async requestUninstall(plugin: string, values: FormValues): Promise<void> {
    const deleteData = values.deleteData === true || values.deleteData === "1";
    try {
      await this.#o.client.requestUninstall(plugin, deleteData);
      this.#uninstalling = null;
      this.#status = { kind: "ok", messages: [`An uninstall sign-off for ${one(plugin)} is waiting in the approval inbox. Nothing changes until an Owner approves it.`] };
    } catch (err) {
      this.#status = { kind: "error", messages: errorMessages(err) };
    }
    this.#o.onChange();
  }

  async deleteKeptData(plugin: string): Promise<void> {
    this.#confirmDelete = null;
    try {
      await this.#o.client.deleteKeptData(plugin);
      this.#status = { kind: "ok", messages: [`The kept data of ${one(plugin)} was deleted.`] };
    } catch (err) {
      this.#status = { kind: "error", messages: errorMessages(err) };
    }
    this.#o.onChange();
  }
}
