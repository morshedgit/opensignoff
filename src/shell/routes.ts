// Hash routes of the admin shell. The shell is one static page; plugins are
// installed at run time, so their pages cannot be prebuilt.
//
//   #/                          installed plugins
//   #/plugins/<name>/<page>     a plugin page from its ui.json
//   #/approvals                 approvals waiting for a decision
//   #/approvals/all             every approval
import type { KernelClient } from "./client.ts";
import { ApprovalInbox } from "./approvals.ts";
import { errorBox, errorMessage } from "./common.ts";
import type { FormatOptions } from "./format.ts";
import { PluginView, pageHref } from "./plugin-view.ts";
import { h, type VNode } from "./vdom.ts";

export type Route =
  | { kind: "home" }
  | { kind: "plugin"; plugin: string; page?: string }
  | { kind: "approvals"; filter: "pending" | "all" }
  | { kind: "not-found"; hash: string };

const NAME = /^[a-z][a-z0-9-]{1,39}$/;
const PAGE = /^[a-z][a-z0-9-]{0,39}$/;

export function parseHash(hash: string): Route {
  const raw = hash.replace(/^#/, "");
  if (raw === "" || raw === "/") return { kind: "home" };
  let parts: string[];
  try {
    parts = raw.replace(/^\//, "").split("/").map(decodeURIComponent);
  } catch {
    return { kind: "not-found", hash };
  }
  if (parts[0] === "approvals" && parts.length === 1) return { kind: "approvals", filter: "pending" };
  if (parts[0] === "approvals" && parts[1] === "all" && parts.length === 2) return { kind: "approvals", filter: "all" };
  if (parts[0] === "plugins" && NAME.test(parts[1] ?? "") && parts.length <= 3) {
    if (parts.length === 3 && parts[2] !== "" && !PAGE.test(parts[2])) return { kind: "not-found", hash };
    return { kind: "plugin", plugin: parts[1], page: parts[2] || undefined };
  }
  return { kind: "not-found", hash };
}

// Keeps per-view state (form messages, table pages) between re-renders of
// the same route, and starts fresh when the route changes plugin.
export class Shell {
  readonly #client: KernelClient;
  readonly #rerender: () => void;
  readonly #format?: FormatOptions;
  #view: { plugin: string; view: PluginView } | null = null;
  #inbox: ApprovalInbox | null = null;

  constructor(client: KernelClient, rerender: () => void, format?: FormatOptions) {
    this.#client = client;
    this.#rerender = rerender;
    this.#format = format;
  }

  async render(route: Route): Promise<VNode> {
    switch (route.kind) {
      case "home":
        return this.#home();
      case "plugin":
        return this.#plugin(route.plugin, route.page);
      case "approvals":
        this.#inbox ??= new ApprovalInbox({ client: this.#client, onChange: this.#rerender, format: this.#format });
        return this.#inbox.render(route.filter);
      case "not-found":
        return h("section", {}, h("h1", {}, "Page not found"), h("p", {}, h("a", { href: "#/" }, "Back to the plugin list")));
    }
  }

  // The view for a plugin, kept while the route stays on that plugin.
  async pluginView(plugin: string): Promise<PluginView> {
    if (this.#view?.plugin !== plugin) {
      const ui = await this.#client.getPluginUi(plugin);
      this.#view = { plugin, view: new PluginView({ client: this.#client, plugin: ui, onChange: this.#rerender, format: this.#format }) };
    }
    return this.#view.view;
  }

  async #plugin(plugin: string, page?: string): Promise<VNode> {
    try {
      return await (await this.pluginView(plugin)).render(page);
    } catch (err) {
      return h("section", {}, h("h1", {}, plugin), errorBox("Could not load this plugin.", [errorMessage(err)]));
    }
  }

  async #home(): Promise<VNode> {
    let plugins;
    try {
      plugins = await this.#client.listPlugins();
    } catch (err) {
      return h("section", {}, h("h1", {}, "Plugins"), errorBox("Could not reach the kernel API.", [errorMessage(err)]));
    }
    return h(
      "section",
      {},
      h("h1", {}, "Plugins"),
      plugins.length
        ? h("ul", { class: "plugin-list" }, plugins.map((p) => h("li", { class: "card" }, h("a", { href: pageHref(p.name, "") }, p.displayName), " ", h("small", { class: "muted" }, `${p.name} ${p.version}`))))
        : h("p", { class: "muted" }, "No plugins are installed."),
      h("p", {}, h("a", { href: "#/approvals" }, "Open the approval inbox")),
    );
  }
}
