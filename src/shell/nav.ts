// The sidebar and the data behind it (issue #154, contract 0.4).
//
// The menu (issue #210) has Home and Approvals on top, then the business
// areas (areas.ts) as sections that fold, one open at a time, then Plugins
// and Settings, and the signed-in person at the foot. Kernel screens are
// shown by role. A page an installed plugin put in a group with `group` in
// its ui.json is listed inside the area of the same name (Marketing, Sales,
// Analytics); the groups Workflows and Library are sections of their own that
// exist only while a plugin fills them.
//
// Everything a plugin supplies here (its name, a page title) is text, never
// markup, and each entry says it comes from the plugin. A plugin's ui.json is
// checked again by checkUi before a single label is used.
import type { KernelClient, PluginSummary, WorkspaceUser } from "./client.ts";
import { h, type VNode } from "./vdom.ts";
import { reveal } from "./visible.ts";
import { checkUi, type StatCardDef } from "./ui.ts";
import { pageHref } from "./plugin-view.ts";
import { AREAS, areaOfHref, visibleItems } from "./areas.ts";

// The fixed list of groups, in the order the sidebar shows them. The ui.json
// schema lists the same ids.
export const NAV_GROUPS = [
  { id: "marketing", label: "Marketing" },
  // Not "Automations": that is a kernel section (issue #167), and a plugin's
  // heading must never read like it.
  { id: "workflows", label: "Workflows" },
  { id: "sales", label: "Sales" },
  { id: "library", label: "Library" },
  { id: "analytics", label: "Analytics" },
] as const;
export type NavGroupId = (typeof NAV_GROUPS)[number]["id"];

export type NavEntry = { readonly plugin: string; readonly pluginName: string; readonly page: string; readonly title: string };
export type HomeCardDef = { readonly plugin: string; readonly pluginName: string; readonly def: StatCardDef };

export type NavData = {
  // null when the plugin list could not be read (the sidebar then shows only
  // the fixed sections).
  readonly plugins: readonly PluginSummary[] | null;
  readonly groups: ReadonlyMap<NavGroupId, readonly NavEntry[]>;
  readonly cards: readonly HomeCardDef[];
  // The business name for the menu's header, null when none is set or it
  // could not be read.
  readonly business: string | null;
};

// At most this many plugin cards on Home, in all and from one plugin.
export const MAX_HOME_CARDS = 12;
export const MAX_HOME_CARDS_PER_PLUGIN = 4;

const GROUP_IDS = new Set<string>(NAV_GROUPS.map((g) => g.id));

export const EMPTY_NAV: NavData = { plugins: null, groups: new Map(), cards: [], business: null };

async function businessName(client: KernelClient): Promise<string | null> {
  try {
    return (await client.getBusinessIdentity())?.name || null;
  } catch {
    return null;
  }
}

// Reads the installed plugins and each one's ui.json. A plugin whose ui.json
// cannot be read or does not pass the check adds nothing; that never stops
// the page.
export async function loadNavData(client: KernelClient): Promise<NavData> {
  const name = businessName(client);
  let plugins: PluginSummary[];
  try {
    plugins = await client.listPlugins();
  } catch {
    return { ...EMPTY_NAV, business: await name };
  }
  const uis = await Promise.all(
    plugins.map(async (p) => {
      try {
        return { p, ui: await client.getPluginUi(p.name) };
      } catch {
        return null;
      }
    }),
  );
  const groups = new Map<NavGroupId, NavEntry[]>();
  const cards: HomeCardDef[] = [];
  for (const entry of uis) {
    if (!entry) continue;
    const checked = checkUi(entry.ui.ui);
    if (!checked.ok) continue;
    const raw = (entry.ui.ui as { pages: { id: string; group?: unknown }[] }).pages;
    let fromThisPlugin = 0;
    checked.pages.forEach((page, i) => {
      const group = raw[i]?.group;
      if (typeof group === "string" && GROUP_IDS.has(group)) {
        const list = groups.get(group as NavGroupId) ?? [];
        list.push({ plugin: entry.p.name, pluginName: entry.p.displayName, page: page.id, title: page.title });
        groups.set(group as NavGroupId, list);
      }
      for (const c of page.components) {
        if (!c.ok || c.def.type !== "StatCard" || c.def.home !== true) continue;
        if (fromThisPlugin >= MAX_HOME_CARDS_PER_PLUGIN || cards.length >= MAX_HOME_CARDS) continue;
        fromThisPlugin++;
        cards.push({ plugin: entry.p.name, pluginName: entry.p.displayName, def: c.def });
      }
    });
  }
  return { plugins, groups, cards, business: await name };
}

const one = (s: string) => reveal(s, { newlines: false });

// Which menu section is open. One at a time, like the design. The browser
// folds and unfolds a section in place (menu.ts) and writes the choice here,
// so the next render draws the same section open. A fold never re-renders
// the page: that would throw away what the person was typing.
export const menuState: { open: string | null } = { open: "nav-area-marketing" };

// What the frame adds around the menu: the business name for the header, how
// many approvals wait (null when that could not be read), the name of the
// open page for the phone's top bar, and the signed-in block for the foot.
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

type ItemOptions = { icon?: string; count?: number | null; soon?: boolean; id?: string };

function item(href: string, label: string, current: string, o: ItemOptions = {}): VNode {
  return h(
    "li",
    {},
    h(
      "a",
      { class: "ni", href, id: o.id ?? null, ...(href === current ? { "aria-current": "page" } : {}) },
      o.icon ? icon(o.icon) : null,
      h("span", { class: "lab" }, label),
      count(o.count ?? null),
      o.soon ? h("span", { class: "soon" }, "soon") : null,
    ),
  );
}

// A page a plugin put in the menu: its title and the plugin's name, both as
// text, the name on a line of its own outside the link.
function pluginItem(e: NavEntry, current: string): VNode {
  const href = pageHref(e.plugin, e.page);
  return h(
    "li",
    { class: "from-plugin" },
    h("a", { class: "ni", href, title: `A page from the plugin ${one(e.pluginName)}`, ...(href === current ? { "aria-current": "page" } : {}) }, one(e.title)),
    " ",
    h("small", { class: "plugin-mark" }, `plugin: ${one(e.pluginName)}`),
  );
}

// A section that folds: a button with aria-expanded and the list it controls.
function section(id: string, label: string, iconName: string, open: boolean, ...lists: (VNode | null)[]): VNode {
  return h(
    "div",
    { class: "grp", id },
    h("button", { type: "button", class: "gh fold", "aria-expanded": open ? "true" : "false", "aria-controls": `${id}-items` }, icon(iconName), h("span", { class: "lab" }, label), icon("chev")),
    h("div", { class: "sub", id: `${id}-items`, hidden: !open }, lists),
  );
}

// The plugin groups that are not a business area keep a section of their own.
const OWN_GROUPS: readonly { id: NavGroupId; icon: string }[] = [
  { id: "workflows", icon: "flow" },
  { id: "library", icon: "layers" },
];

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

// The section of the menu that holds `current`, or null.
function sectionOf(data: NavData, current: string): string | null {
  if (!current) return null;
  const area = areaOfHref(current);
  if (area) return `nav-area-${area.id}`;
  for (const g of NAV_GROUPS) {
    if (!data.groups.get(g.id)?.some((e) => pageHref(e.plugin, e.page) === current)) continue;
    const inArea = AREAS.find((a) => a.group === g.id);
    return inArea ? `nav-area-${inArea.id}` : `nav-group-${g.id}`;
  }
  return null;
}

// `current` is the hash of the open page, to mark its link and open its
// section.
export function sidebar(me: WorkspaceUser, data: NavData, current: string, frame: MenuFrame): VNode {
  const here = sectionOf(data, current);
  if (here) menuState.open = here;
  const open = (id: string) => menuState.open === id;
  const settings = settingsHref(me);
  const onSettings = settingsTabs(me).some((t) => t.href === current);
  return h(
    "nav",
    { class: "side", id: "sidebar", "aria-label": "Main" },
    h("a", { class: "side-brand", href: "#/" }, frame.business ? [h("strong", {}, one(frame.business)), h("span", {}, "opensignoff")] : h("strong", {}, "opensignoff")),
    h("ul", { class: "nav" }, item("#/", "Home", current, { icon: "home" }), item("#/approvals", "Approvals", current, { icon: "check", count: frame.waiting })),
    h(
      "div",
      { class: "nav" },
      h("p", { class: "navlabel" }, "Business areas"),
      AREAS.map((a) => {
        const entries = (a.group && data.groups.get(a.group)) || [];
        return section(
          `nav-area-${a.id}`,
          a.label,
          a.icon,
          open(`nav-area-${a.id}`),
          h("ul", { class: "nav" }, visibleItems(a, me.role).map((i) => item(i.href, i.label, current, { soon: !!i.soon }))),
          entries.length ? h("ul", { class: "nav", id: `nav-group-${a.group}` }, entries.map((e) => pluginItem(e, current))) : null,
        );
      }),
      OWN_GROUPS.map((g) => {
        const entries = data.groups.get(g.id);
        if (!entries?.length) return null;
        const label = NAV_GROUPS.find((x) => x.id === g.id)!.label;
        return section(`nav-group-${g.id}`, label, g.icon, open(`nav-group-${g.id}`), h("ul", { class: "nav" }, entries.map((e) => pluginItem(e, current))));
      }),
    ),
    h(
      "div",
      { class: "nav" },
      h("p", { class: "navlabel" }, "Platform"),
      h(
        "ul",
        { class: "nav" },
        item("#/plugins", "Plugins", current, { icon: "puzzle" }),
        settings ? h("li", {}, h("a", { class: "ni", id: "nav-settings", href: settings, ...(onSettings ? { "aria-current": "page" } : {}) }, icon("sliders"), h("span", { class: "lab" }, "Settings"))) : null,
      ),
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
