// The sidebar and the data behind it.
//
// The menu has the kernel's sections, Home, Contacts and Approvals; then the
// sections plugins name (a store kind's or a ui.json page's `menu`), one per
// label across every plugin, in the order of their labels, each entry sorted
// by `order` and then by name; then, under "From your plugins", every kind
// that names no section (GET /api/kinds, each opening the store's list of
// it); then Plugins and Settings, and the signed-in person at the foot.
//
// Everything a plugin supplies here (a section label, a kind's title, its
// name) is text, never markup, and each entry says which plugin it is from.
// A plugin's ui.json is checked by checkUi before one of its Home cards or
// placed pages is used.
import type { KernelClient, KindInfo, PluginSummary, WorkspaceUser } from "./client.ts";
import { h, type VNode } from "./vdom.ts";
import { reveal } from "./visible.ts";
import { checkUi, flatComponents, type StatCardDef } from "./ui.ts";
import { storeHref } from "./store-view.ts";
import { pageHref } from "./plugin-view.ts";

export type HomeCardDef = { readonly plugin: string; readonly pluginName: string; readonly def: StatCardDef };

// An entry a plugin placed in a menu section: a store kind's list or one of
// its ui.json pages. Every string is the plugin's text.
export type PlacedEntry = { readonly section: string; readonly order?: number; readonly label: string; readonly href: string; readonly plugin: string };

export type NavData = {
  // null when the plugin list could not be read.
  readonly plugins: readonly PluginSummary[] | null;
  // The kinds plugins keep in the store; empty when none or unreadable.
  readonly kinds: readonly KindInfo[];
  readonly cards: readonly HomeCardDef[];
  // The ui.json pages that name a menu section.
  readonly pages: readonly PlacedEntry[];
  // The business name for the menu's header, null when none is set or it
  // could not be read.
  readonly business: string | null;
};

// At most this many plugin cards on Home, in all and from one plugin.
export const MAX_HOME_CARDS = 12;
export const MAX_HOME_CARDS_PER_PLUGIN = 4;

export const EMPTY_NAV: NavData = { plugins: null, kinds: [], cards: [], pages: [], business: null };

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
  const pages: PlacedEntry[] = [];
  for (const entry of uis) {
    if (!entry) continue;
    const checked = checkUi(entry.ui.ui);
    if (!checked.ok) continue;
    for (const page of checked.pages) {
      if (page.menu) pages.push({ section: page.menu.section, order: page.menu.order, label: page.title, href: pageHref(entry.p.name, page.id), plugin: entry.p.name });
    }
    let fromThisPlugin = 0;
    for (const page of checked.pages) {
      for (const c of flatComponents(page.components)) {
        if (!c.ok || c.def.type !== "StatCard" || c.def.home !== true) continue;
        if (fromThisPlugin >= MAX_HOME_CARDS_PER_PLUGIN || cards.length >= MAX_HOME_CARDS) continue;
        fromThisPlugin++;
        cards.push({ plugin: entry.p.name, pluginName: entry.p.displayName, def: c.def });
      }
    }
  }
  return { plugins, kinds: await kinds, cards, pages, business: await name };
}

const one = (s: string) => reveal(s, { newlines: false });

// What the frame adds around the menu: the business name for the header, how
// many approvals wait and how much work runs (null when that could not be
// read), and the signed-in block for the foot.
export type MenuFrame = {
  readonly business: string | null;
  readonly waiting: number | null;
  readonly running?: number | null;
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

// The Activity badge: how much work runs (issue #261). Always there, hidden
// at none, so a poll can put the new number in its place by its id. The
// menu and the phone's top bar each have one.
export function runningCount(n: number | null | undefined, id: "activity-count" | "activity-count-bar"): VNode {
  return h("span", { class: "count", id, title: "Running", hidden: !n }, n ? String(n) : "");
}

const here = (href: string, current: string) => (href === current ? { "aria-current": "page" } : {});

function item(href: string, label: string, current: string, iconName: string, n: number | null = null, id?: string, badge?: VNode): VNode {
  return h("li", {}, h("a", { class: "ni", href, id: id ?? null, ...here(href, current) }, icon(iconName), h("span", { class: "lab" }, label), badge ?? count(n)));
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

// The sections plugins name, each with its entries: sections by label,
// entries by order (an entry without one after those with one), then by name.
export function menuSections(data: Pick<NavData, "kinds" | "pages">): { label: string; entries: PlacedEntry[] }[] {
  const all: PlacedEntry[] = [
    ...data.kinds.flatMap((k) => (k.menu ? [{ section: k.menu.section, order: k.menu.order, label: k.plural, href: storeHref(k.name), plugin: k.owner }] : [])),
    ...data.pages,
  ];
  // Labels that differ only in case are one section, shown as the first
  // entry spelled it.
  const bySection = new Map<string, { label: string; entries: PlacedEntry[] }>();
  for (const e of all) {
    const key = e.section.toLowerCase();
    const s = bySection.get(key);
    if (s) s.entries.push(e);
    else bySection.set(key, { label: e.section, entries: [e] });
  }
  const rank = (e: PlacedEntry) => e.order ?? Number.POSITIVE_INFINITY;
  const byRank = (a: PlacedEntry, b: PlacedEntry) => (rank(a) === rank(b) ? 0 : rank(a) < rank(b) ? -1 : 1);
  return [...bySection.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, s]) => ({ label: s.label, entries: s.entries.sort((a, b) => byRank(a, b) || a.label.localeCompare(b.label) || a.plugin.localeCompare(b.plugin)) }));
}

// An entry in a plugin's section: its name and the plugin's, both as text.
function placedItem(e: PlacedEntry, current: string): VNode {
  return h(
    "li",
    { class: "from-plugin" },
    h("a", { class: "ni", href: e.href, title: `From the plugin ${one(e.plugin)}`, ...here(e.href, current) }, one(e.label)),
    " ",
    h("small", { class: "plugin-mark" }, `plugin: ${one(e.plugin)}`),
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
  const unplaced = data.kinds.filter((k) => !k.menu);
  return h(
    "nav",
    { class: "side", id: "sidebar", "aria-label": "Main" },
    h("a", { class: "side-brand", href: "#/" }, frame.business ? [h("strong", {}, one(frame.business)), h("span", {}, "opensignoff")] : h("strong", {}, "opensignoff")),
    h(
      "ul",
      { class: "nav" },
      item("#/", "Home", current, "home"),
      item("#/contacts", "Contacts", current, "case"),
      item("#/approvals", "Approvals", current, "check", frame.waiting),
      item("#/activity", "Activity", current, "flow", null, "nav-activity", runningCount(frame.running, "activity-count")),
    ),
    menuSections(data).map((s, i) => h("div", { class: "nav", id: `nav-section-${i}` }, h("p", { class: "navlabel" }, one(s.label)), h("ul", { class: "nav" }, s.entries.map((e) => placedItem(e, current))))),
    unplaced.length ? h("div", { class: "nav" }, h("p", { class: "navlabel" }, "From your plugins"), h("ul", { class: "nav", id: "nav-kinds" }, unplaced.map((k) => kindItem(k, current)))) : null,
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
    h("a", { class: "button small", href: "#/activity", "aria-label": "Activity" }, icon("flow"), runningCount(frame.running, "activity-count-bar")),
  );
}
