// The sidebar and the data behind it (issue #154, contract 0.4).
//
// Fixed kernel sections (Home, Approvals, Contacts, Pages, Plugins, Settings)
// are shown by role. After them come groups (Marketing, Automations, Sales,
// Library, Analytics) that exist only when an installed plugin put a page in
// them with `group` in its ui.json. A group with no page is not shown at all.
//
// Everything a plugin supplies here (its name, a page title) is text, never
// markup, and each entry says it comes from the plugin. A plugin's ui.json is
// checked again by checkUi before a single label is used.
import type { KernelClient, PluginSummary, WorkspaceUser } from "./client.ts";
import { h, type VNode } from "./vdom.ts";
import { reveal } from "./visible.ts";
import { checkUi, type StatCardDef } from "./ui.ts";
import { pageHref } from "./plugin-view.ts";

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
};

// At most this many plugin cards on Home, in all and from one plugin.
export const MAX_HOME_CARDS = 12;
export const MAX_HOME_CARDS_PER_PLUGIN = 4;

const GROUP_IDS = new Set<string>(NAV_GROUPS.map((g) => g.id));

export const EMPTY_NAV: NavData = { plugins: null, groups: new Map(), cards: [] };

// Reads the installed plugins and each one's ui.json. A plugin whose ui.json
// cannot be read or does not pass the check adds nothing; that never stops
// the page.
export async function loadNavData(client: KernelClient): Promise<NavData> {
  let plugins: PluginSummary[];
  try {
    plugins = await client.listPlugins();
  } catch {
    return EMPTY_NAV;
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
  return { plugins, groups, cards };
}

const one = (s: string) => reveal(s, { newlines: false });

function link(href: string, label: string, current: string): VNode {
  return h("li", {}, h("a", { href, ...(href === current ? { "aria-current": "page" } : {}) }, label));
}

// `current` is the hash of the open page, to mark its link.
export function sidebar(me: WorkspaceUser, data: NavData, current: string): VNode {
  const owner = me.role === "owner";
  const settings: VNode[] = [];
  if (owner) settings.push(link("#/settings/business", "Business", current));
  if (owner || me.role === "marketer") settings.push(link("#/settings/sending", "Sending limits", current));
  if (owner) settings.push(link("#/team", "Team", current), link("#/tokens", "MCP tokens", current));
  return h(
    "nav",
    { class: "sidebar", id: "sidebar", "aria-label": "Main" },
    h(
      "ul",
      { class: "nav-list" },
      link("#/", "Home", current),
      link("#/approvals", "Approvals", current),
      link("#/contacts", "Contacts", current),
      link("#/segments", "Segments", current),
      me.role === "staff" ? null : link("#/automations", "Automations", current),
      me.role === "staff" ? null : link("#/campaigns", "Campaigns", current),
      link("#/pages", "Pages", current),
      link("#/plugins", "Plugins", current),
    ),
    settings.length ? h("section", { class: "nav-group", id: "nav-settings" }, h("h2", {}, "Settings"), h("ul", { class: "nav-list" }, settings)) : null,
    NAV_GROUPS.map((g) => {
      const entries = data.groups.get(g.id);
      if (!entries?.length) return null;
      return h(
        "section",
        { class: "nav-group", id: `nav-group-${g.id}` },
        h("h2", {}, g.label),
        h(
          "ul",
          { class: "nav-list" },
          entries.map((e) => {
            const href = pageHref(e.plugin, e.page);
            return h(
              "li",
              {},
              h("a", { href, title: `A page from the plugin ${one(e.pluginName)}`, ...(href === current ? { "aria-current": "page" } : {}) }, one(e.title)),
              " ",
              h("small", { class: "plugin-mark muted" }, `plugin: ${one(e.pluginName)}`),
            );
          }),
        ),
      );
    }),
  );
}
