// The sidebar and the data behind it.
//
// The menu has the kernel's sections, Home, Contacts and Approvals, then one
// entry per kind of thing an installed plugin keeps in the store (GET
// /api/kinds, each opening the store's list of it), then Plugins and
// Settings, and the signed-in person at the foot.
//
// Everything a plugin supplies here (a kind's title, its name) is text, never
// markup, and each kind's entry says which plugin keeps it. A plugin's
// ui.json is checked by checkUi before one of its Home cards is used.
import type { KernelClient, KindInfo, PluginSummary, WorkspaceUser } from "./client.ts";
import { h, type VNode } from "./vdom.ts";
import { reveal } from "./visible.ts";
import { checkUi, type StatCardDef } from "./ui.ts";
import { storeHref } from "./store-view.ts";

export type HomeCardDef = { readonly plugin: string; readonly pluginName: string; readonly def: StatCardDef };

export type NavData = {
  // null when the plugin list could not be read.
  readonly plugins: readonly PluginSummary[] | null;
  // The kinds plugins keep in the store; empty when none or unreadable.
  readonly kinds: readonly KindInfo[];
  readonly cards: readonly HomeCardDef[];
  // The business name for the menu's header, null when none is set or it
  // could not be read.
  readonly business: string | null;
};

// At most this many plugin cards on Home, in all and from one plugin.
export const MAX_HOME_CARDS = 12;
export const MAX_HOME_CARDS_PER_PLUGIN = 4;

export const EMPTY_NAV: NavData = { plugins: null, kinds: [], cards: [], business: null };

async function quietly<T>(p: Promise<T>, fallback: T): Promise<T> {
  try {
    return await p;
  } catch {
    return fallback;
  }
}

// Reads the installed plugins, each one's ui.json (for its Home cards) and
// the store's kinds. A plugin whose ui.json cannot be read or does not pass
// the check adds no card; that never stops the page.
export async function loadNavData(client: KernelClient): Promise<NavData> {
  const name = quietly(client.getBusinessIdentity().then((b) => b?.name || null), null);
  const kinds = quietly(client.listKinds(), [] as readonly KindInfo[]);
  let plugins: PluginSummary[];
  try {
    plugins = await client.listPlugins();
  } catch {
    return { ...EMPTY_NAV, kinds: await kinds, business: await name };
  }
  const uis = await Promise.all(plugins.map((p) => quietly(client.getPluginUi(p.name).then((ui) => ({ p, ui })), null)));
  const cards: HomeCardDef[] = [];
  for (const entry of uis) {
    if (!entry) continue;
    const checked = checkUi(entry.ui.ui);
    if (!checked.ok) continue;
    let fromThisPlugin = 0;
    for (const page of checked.pages) {
      for (const c of page.components) {
        if (!c.ok || c.def.type !== "StatCard" || c.def.home !== true) continue;
        if (fromThisPlugin >= MAX_HOME_CARDS_PER_PLUGIN || cards.length >= MAX_HOME_CARDS) continue;
        fromThisPlugin++;
        cards.push({ plugin: entry.p.name, pluginName: entry.p.displayName, def: c.def });
      }
    }
  }
  return { plugins, kinds: await kinds, cards, business: await name };
}

const one = (s: string) => reveal(s, { newlines: false });

// What the frame adds around the menu: the business name for the header, how
// many approvals wait (null when that could not be read), and the signed-in
// block for the foot.
export type MenuFrame = {
  readonly business: string | null;
  readonly waiting: number | null;
  readonly session: VNode;
};

// An icon is an empty span painted by the stylesheet from one of the shell's
// own files. There is no svg element in the node tree.
export function icon(name: string): VNode {
  return h("span", { class: `ic ic-${name}`, "aria-hidden": "true" });
}

function count(n: number | null): VNode | null {
  return n ? h("span", { class: "count", title: "Waiting for a decision" }, String(n)) : null;
}

const here = (href: string, current: string) => (href === current ? { "aria-current": "page" } : {});

function item(href: string, label: string, current: string, iconName: string, n: number | null = null, id?: string): VNode {
  return h("li", {}, h("a", { class: "ni", href, id: id ?? null, ...here(href, current) }, icon(iconName), h("span", { class: "lab" }, label), count(n)));
}

// A kind a plugin keeps: its title and the plugin's name, both as text, the
// name on a line of its own outside the link.
function kindItem(k: KindInfo, current: string): VNode {
  const href = storeHref(k.name);
  return h(
    "li",
    { class: "from-plugin" },
    h("a", { class: "ni", href, title: `Kept by the plugin ${one(k.owner)}`, ...here(href, current) }, one(k.plural)),
    " ",
    h("small", { class: "plugin-mark" }, `plugin: ${one(k.owner)}`),
  );
}

// The first settings page this person may open, or null (Staff).
export function settingsHref(me: WorkspaceUser): string | null {
  return me.role === "owner" ? "#/settings/business" : me.role === "marketer" ? "#/settings/sending" : null;
}

// The settings pages this person may open, in the order of the tabs.
export function settingsTabs(me: WorkspaceUser): readonly { href: string; label: string }[] {
  const owner = me.role === "owner";
  const tabs: { href: string; label: string }[] = [];
  if (owner) tabs.push({ href: "#/settings/business", label: "Business" });
  if (owner || me.role === "marketer") tabs.push({ href: "#/settings/sending", label: "Sending limits" });
  if (owner) tabs.push({ href: "#/team", label: "Team" }, { href: "#/tokens", label: "MCP tokens" });
  return tabs;
}

// `current` is the hash of the open page, to mark its link.
export function sidebar(me: WorkspaceUser, data: NavData, current: string, frame: MenuFrame): VNode {
  const settings = settingsHref(me);
  const onSettings = settingsTabs(me).some((t) => t.href === current);
  return h(
    "nav",
    { class: "side", id: "sidebar", "aria-label": "Main" },
    h("a", { class: "side-brand", href: "#/" }, frame.business ? [h("strong", {}, one(frame.business)), h("span", {}, "opensignoff")] : h("strong", {}, "opensignoff")),
    h("ul", { class: "nav" }, item("#/", "Home", current, "home"), item("#/contacts", "Contacts", current, "case"), item("#/approvals", "Approvals", current, "check", frame.waiting)),
    data.kinds.length ? h("div", { class: "nav" }, h("p", { class: "navlabel" }, "From your plugins"), h("ul", { class: "nav", id: "nav-kinds" }, data.kinds.map((k) => kindItem(k, current)))) : null,
    h(
      "ul",
      { class: "nav" },
      item("#/plugins", "Plugins", current, "puzzle"),
      settings ? h("li", {}, h("a", { class: "ni", id: "nav-settings", href: settings, ...(onSettings ? { "aria-current": "page" } : {}) }, icon("sliders"), h("span", { class: "lab" }, "Settings"))) : null,
    ),
    frame.session,
  );
}

// The phone's top bar: the menu button, the open page's name over the
// business name, and a way to the approvals with how many wait.
export function topBar(label: string, frame: MenuFrame): VNode {
  return h(
    "header",
    { class: "mbar" },
    h("button", { type: "button", class: "icon-button", id: "menu-button", "aria-label": "Open the menu", "aria-expanded": "false", "aria-controls": "sidebar" }, icon("menu")),
    h("div", { class: "mbar-title" }, h("strong", {}, label), h("span", {}, frame.business ? one(frame.business) : "opensignoff")),
    h("a", { class: "button small", href: "#/approvals" }, "Approvals", count(frame.waiting)),
  );
}
