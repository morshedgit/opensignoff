// The Plugins screen (#/plugins): the installed plugins as a grid of app
// tiles (issue #270), each with its icon (or a tile of its initials), its
// name and version, and a badge when an update waits for sign-off or it is
// failing. A tile opens the plugin's own page, which carries its
// permissions, its log and the uninstall request (plugin-view.ts). For an
// Owner, the kept data of uninstalled plugins follows (issue #166,
// docs/loader.md "Uninstall path").
//
// Both are entries of the menu's Plugins area, Installed and Catalog (issue
// #454).
//
// The Catalog (#/catalog, issue #343, docs/catalog.md): the plugins
// shipped with the release, each with its icon, name, version, description
// and permissions in plain words, and what this workspace has of it. An
// Owner asks for an install or an upgrade from here; the ticket is the
// normal install or upgrade card in the approval inbox, and nothing changes
// until it is approved.
//
// Deleting kept data needs no sign-off (it publishes, sends, spends and
// installs nothing), but asks for a confirm step first.
import type { CatalogPlugin, KeptDataInfo, KernelClient, PluginSummary, WorkspaceUser } from "./client.ts";
import { errorBox, errorMessage, errorMessages, firstSentence, Folds } from "./common.ts";
import { formatValue, type FormatOptions } from "./format.ts";
import { pluginIcon } from "./icon.ts";
import { pageHref } from "./plugin-view.ts";
import { relationsLine } from "./approvals.ts";
import { h, hOn, type Child, type VNode } from "./vdom.ts";
import { lines, screen, type Line } from "./arrange.ts";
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
      p.updateWaiting ? h("span", { class: "badge state-pending", id: `update-waiting-${p.name}` }, "Update waiting") : null,
      p.failing ? h("span", { class: "badge state-rejected", id: `failing-${p.name}` }, "Failing") : null,
    ),
  );
}

// What this workspace has of a catalog plugin, in plain words.
export function catalogState(p: CatalogPlugin): { label: string; cls: string; detail: string | null } {
  switch (p.state) {
    case "available":
      return { label: "Not installed", cls: "", detail: null };
    case "catalog":
      return { label: "Installed", cls: "state-approved", detail: null };
    case "update":
      return { label: "Update available", cls: "state-pending", detail: `Installed: catalog version ${one(p.installedVersion)}. The update shows every change and waits for sign-off; the plugin's data is kept.` };
    case "own":
      return {
        label: "Your own version",
        cls: "state-changes_requested",
        detail: `Installed: version ${one(p.installedVersion)}, ${p.basedOn ? `based on catalog ${one(p.basedOn)}, changed in this workspace, so it no longer follows the catalog` : "not installed from the catalog"}. Switching to the catalog's version ${one(p.version)} replaces this workspace's own changes; the card shows every difference, and the plugin's data is kept.`,
      };
  }
}

export class PluginsHome {
  readonly #o: PluginsHomeOptions;
  // The kept data waiting for the delete confirm.
  #confirmDelete: string | null = null;
  #status: Status | undefined;
  readonly #folds = new Folds();

  constructor(o: PluginsHomeOptions) {
    this.#o = o;
  }

  // Messages and open forms do not survive leaving the screen.
  leave(route: string): void {
    if (route === "plugins" || route === "catalog") return;
    this.#confirmDelete = null;
    this.#status = undefined;
    this.#folds.clear();
  }

  async render(me: WorkspaceUser, tab: "installed" | "catalog" = "installed"): Promise<VNode> {
    if (tab === "catalog") return this.#catalog(me);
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
    return screen("plugins", {}, {
      title: h("h1", {}, "Plugins"),
      _status: status(this.#status, "That did not work."),
      list: plugins.length ? lines("plugins", "list", plugins.map((p) => ({ title: one(p.displayName), text: [p.updateWaiting ? "Update waiting" : null, p.failing ? "Failing" : null].filter(Boolean).join(", "), tone: p.failing ? "bad" : p.updateWaiting ? "wait" : "good", href: pageHref(p.name, ""), id: `plugin-${p.name}`, picture: pluginIcon(p, "tile") })), h("ul", { class: "plugin-grid", id: "plugin-grid" }, plugins.map(pluginTile))) : h("p", { class: "card empty" }, "No plugins are installed."),
      add: h("p", {}, h("a", { class: "button", href: "#/catalog" }, "Add a plugin")),
      kept: kept === null || (!(kept instanceof Error) && kept.length === 0) ? null : this.#kept(kept),
    });
  }

  async #catalog(me: WorkspaceUser): Promise<VNode> {
    let list: readonly CatalogPlugin[];
    try {
      list = await this.#o.client.listCatalog();
    } catch (err) {
      return h("section", {}, h("h1", {}, "Catalog"), errorBox("Could not load the catalog.", errorMessages(err)));
    }
    const owner = me.role === "owner";
    const sorted = [...list].sort((a, b) => Number(a.state !== "available") - Number(b.state !== "available"));
    return screen("catalog", {}, {
      title: h("h1", {}, "Catalog"),
      intro: h("p", { class: "muted" }, "Add something to the app. You see what a plugin may do, and approve it, before it runs."),
      _status: status(this.#status, "That did not work."),
      list: list.length ? lines("catalog", "list", sorted.map((p) => this.#catalogLine(p, owner)), h("ul", { class: "catalog-list", id: "catalog-list" }, sorted.map((p) => this.#catalogItem(p, owner)))) : h("p", { class: "card empty" }, "This release has no catalog."),
    });
  }

  #catalogItem(p: CatalogPlugin, owner: boolean): VNode {
    const state = catalogState(p);
    // Its first sentence says what it is for; the rest is one press away.
    const short = firstSentence(p.description);
    // An own version is the workspace's choice, so switching is not offered
    // up front.
    const quiet = p.state === "own";
    return h(
      "li",
      { id: `catalog-${p.name}`, class: "card catalog-item" },
      h("div", { class: "catalog-head" }, pluginIcon(p, "head"), h("div", {}, h("strong", { class: "tile-name" }, one(p.displayName)), h("p", { class: "muted" }, short))),
      h("div", { class: "catalog-foot" }, p.state === "available" ? null : h("span", { class: `badge ${state.cls}`, id: `catalog-state-${p.name}` }, state.label), owner && !quiet ? this.#catalogAction(p) : null),
      this.#catalogRest(p, owner),
    );
  }

  #catalogLine(p: CatalogPlugin, owner: boolean): Line {
    const state = catalogState(p);
    return { title: one(p.displayName), text: [firstSentence(p.description), p.state === "available" ? null : [" ", h("span", { class: `badge ${state.cls}`, id: `catalog-state-${p.name}` }, state.label)]], tone: p.state === "update" ? "wait" : p.state === "available" ? undefined : "good", id: `catalog-${p.name}`, picture: pluginIcon(p, "head"), actions: [owner && p.state !== "own" ? this.#catalogAction(p) : null, this.#catalogRest(p, owner)] };
  }

  #catalogRest(p: CatalogPlugin, owner: boolean): Child[] {
    const state = catalogState(p);
    const said = one(p.description);
    const short = firstSentence(p.description);
    const quiet = p.state === "own";
    const needs = (p.uses ?? []).filter((u) => u.required && !u.installed).map((u) => one(u.displayName ?? u.plugin));
    return [
      // What it cannot do without, so it is not found out after installing.
      needs.length ? h("p", { class: "muted small", id: `catalog-needs-${p.name}` }, `Install ${needs.join(" and ")} first.`) : null,
      this.#folds.node(`catalog-more-${p.name}`, "More", [
        short !== said ? h("p", {}, said) : null,
        h("h4", {}, "What it may do"),
        p.scopes.length ? h("ul", { id: `catalog-scopes-${p.name}` }, p.scopes.map((s) => h("li", {}, one(s.title), s.needsApproval ? h("small", { class: "muted" }, " (each use waits for your sign-off)") : null))) : h("p", { class: "muted" }, "Nothing with your data."),
        state.detail ? h("p", { class: "muted", id: `catalog-detail-${p.name}` }, state.detail) : null,
        owner && quiet ? this.#catalogAction(p) : null,
        h("h4", {}, "Details for your developer"),
        h("p", { class: "muted small" }, h("code", {}, one(p.name)), ` version ${one(p.version)}`),
        // Issue #349: the plugins it works with, and the ones that use it.
        relationsLine(`catalog-relations-${p.name}`, p.uses, p.usedBy),
      ]),
    ];
  }

  #catalogAction(p: CatalogPlugin): VNode | null {
    if (p.waiting) return h("p", {}, h("a", { href: p.waitingId ? `#/approvals/t/${encodeURIComponent(p.waitingId)}` : "#/approvals" }, "Waiting for your approval"));
    if (p.blocked) return h("p", { class: "notice", id: `catalog-blocked-${p.name}` }, one(p.blocked));
    if (!p.offer) return null;
    const label = p.offer === "install" ? "Install" : p.state === "own" ? "Switch to the catalog version" : `Update to ${one(p.version)}`;
    return h(
      "div",
      { class: "buttons" },
      hOn("button", { type: "button", class: p.state === "own" ? "danger" : "primary", id: `catalog-request-${p.name}` }, { click: () => this.requestFromCatalog(p.name) }, label),
    );
  }

  // Public so tests can drive it the same way the DOM applier does.
  async requestFromCatalog(plugin: string): Promise<void> {
    try {
      const r = await this.#o.client.requestFromCatalog(plugin);
      this.#status = { kind: "ok", messages: [`The ${r.mode === "install" ? "install" : "upgrade"} of ${one(plugin)} waits for sign-off in the approval inbox, with its permissions and files. Nothing changes until it is approved.`] };
    } catch (err) {
      this.#status = { kind: "error", messages: errorMessages(err) };
    }
    this.#o.onChange();
  }

  #kept(kept: readonly KeptDataInfo[] | Error): VNode {
    const fmt = (s: string) => formatValue(s, "datetime", this.#o.format);
    const body =
      kept instanceof Error
        ? errorBox("Could not load the kept data.", errorMessages(kept))
        : kept.length === 0
          ? h("p", { class: "muted" }, "No data of an uninstalled plugin is kept.")
          : lines("plugins", "kept", kept.map((k) => ({ title: one(k.displayName), text: `Version ${one(k.version)}, uninstalled ${fmt(k.uninstalledAt)}. Deleted on ${fmt(k.deleteAfter)}`, tone: "wait", id: `kept-${k.name}`, actions: this.#deleteControl(k.name) })), h(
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
            ));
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
