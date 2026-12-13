// The Plugins screen (#/plugins): the installed plugins as a grid of app
// tiles (issue #270), each with its icon (or a tile of its initials), its
// name and version, and a badge when an update waits for sign-off or it is
// failing. A tile opens the plugin's own page, which carries its
// permissions, its log and the uninstall request (plugin-view.ts). For an
// Owner, the kept data of uninstalled plugins follows (issue #166,
// docs/loader.md "Uninstall path").
//
// Deleting kept data needs no sign-off (it publishes, sends, spends and
// installs nothing), but asks for a confirm step first.
import type { KeptDataInfo, KernelClient, PluginSummary, WorkspaceUser } from "./client.ts";
import { errorBox, errorMessage, errorMessages } from "./common.ts";
import { formatValue, type FormatOptions } from "./format.ts";
import { pluginIcon } from "./icon.ts";
import { pageHref } from "./plugin-view.ts";
import { h, hOn, type VNode } from "./vdom.ts";
import { reveal } from "./visible.ts";

export type PluginsHomeOptions = { client: KernelClient; onChange: () => void; format?: FormatOptions };

type Status = { kind: "ok" | "error"; messages: string[] };

function status(s: Status | undefined, title: string): VNode | null {
  if (!s) return null;
  return s.kind === "ok" ? h("div", { class: "notice ok", role: "status" }, s.messages.join(" ")) : errorBox(title, s.messages);
}

const one = (v: unknown) => reveal(String(v ?? ""), { newlines: false });

// One app tile: the icon, the name under it, the version and the badges.
export function pluginTile(p: PluginSummary): VNode {
  return h(
    "li",
    { id: `plugin-${p.name}` },
    h(
      "a",
      { class: "plugin-tile", href: pageHref(p.name, "") },
      pluginIcon(p, "tile"),
      h("span", { class: "tile-name" }, one(p.displayName)),
      h("small", {}, one(p.version)),
      p.updateWaiting ? h("span", { class: "badge state-pending", id: `update-waiting-${p.name}` }, "Update waiting") : null,
      p.failing ? h("span", { class: "badge state-rejected", id: `failing-${p.name}` }, "Failing") : null,
    ),
  );
}

export class PluginsHome {
  readonly #o: PluginsHomeOptions;
  // The kept data waiting for the delete confirm.
  #confirmDelete: string | null = null;
  #status: Status | undefined;

  constructor(o: PluginsHomeOptions) {
    this.#o = o;
  }

  // Messages and open forms do not survive leaving the screen.
  leave(route: string): void {
    if (route === "plugins") return;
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
      plugins.length ? h("ul", { class: "plugin-grid", id: "plugin-grid" }, plugins.map(pluginTile)) : h("p", { class: "card empty" }, "No plugins are installed."),
      h("p", {}, h("a", { href: "#/approvals" }, "Open the approval inbox")),
      kept === null ? null : this.#kept(kept),
      owner
        ? h("p", { class: "muted" }, "Owner: open a plugin to see its permissions and log, or to uninstall it. Invite people on the ", h("a", { href: "#/team" }, "Team"), " page, and connect your AI client with a token from ", h("a", { href: "#/tokens" }, "MCP tokens"), ".")
        : null,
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

  // Public so tests can drive it the same way the DOM applier does.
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
