// The sidebar and the data behind it.
//
// The menu has Home (with Activity as its second tab) and Approvals; then
// Contacts, the areas plugins name (a store kind's `menu`, or a page's), and
// Media. A plugin may put entries in Contacts and Media as in any other area.
// There is one area per label across every plugin: since issue #259 each an area with an icon that
// folds, in the active layout's order and then by label, each entry sorted
// by `order` and then by name; then, under "From your plugins", every kind
// that names no section (GET /api/kinds, each opening the store's list of
// it); then the app's own areas, Plugins and Settings (issue #454), drawn
// by the same code as the plugins' areas; and the signed-in person at the
// foot.
//
// Everything a plugin supplies here (a section label, a kind's title, its
// name) is text, never markup, and each entry says which plugin it is from.
// A plugin's ui.json is checked by checkUi before one of its Home cards or
// settings pages is used.
import type { AppearanceInfo, ExperienceInfo, KernelClient, KindInfo, PluginSummary, WorkspaceUser } from "./client.ts";
import { areaIcon, type LayoutDecl } from "../../contract/v0/theme.ts";
import { h, type VNode } from "./vdom.ts";
import { reveal } from "./visible.ts";
import { allComponents, checkUi, flatComponents, type StatCardDef } from "./ui.ts";
import { pluginIcon } from "./icon.ts";
import { storeHref } from "./store-view.ts";
import { topKind } from "./kinds.ts";
import { menuPageHref, pageHref, settingsPageHref } from "./plugin-view.ts";

export type HomeCardDef = { readonly plugin: string; readonly pluginName: string; readonly icon?: string | null; readonly def: StatCardDef };

// One entry of a menu area: its label (text, revealed when drawn) and its
// address. `from` names the plugin it comes from, in its tooltip only;
// `icon` puts that plugin's icon by the label; `group` puts it under a small
// label of that name, after the entries with none.
export type AreaEntry = {
  readonly label: string;
  readonly href: string;
  readonly from?: string;
  readonly icon?: { readonly name: string; readonly displayName: string; readonly icon?: string | null };
  readonly group?: string;
};

// An entry a plugin placed in a menu section: a store kind's list. Every
// string is the plugin's text.
export type PlacedEntry = AreaEntry & { readonly section: string; readonly order?: number; readonly plugin: string };

// A form on a plugin page, for the command palette (issue #280). Every
// string is the plugin's text.
export type PaletteForm = { readonly label: string; readonly page: string; readonly href: string; readonly pluginName: string };

export type NavData = {
  // null when the plugin list could not be read.
  readonly plugins: readonly PluginSummary[] | null;
  // The kinds plugins keep in the store; empty when none or unreadable.
  readonly kinds: readonly KindInfo[];
  readonly cards: readonly HomeCardDef[];
  // The ui.json pages with `settings: true` (issue #287), each also an
  // entry of the Settings area.
  readonly settings?: readonly SettingsPage[];
  // The whole pages plugins put in the menu: a ui.json page with a menu, or
  // a page experience.
  readonly pages?: readonly PlacedEntry[];
  // The forms on plugin pages, for the command palette (issue #280): what
  // a person can run, by the form's title, opening its page.
  readonly forms?: readonly PaletteForm[];
  // The business name for the menu's header, null when none is set or it
  // could not be read.
  readonly business: string | null;
  // The active theme and layout (issue #259); null when unreadable.
  readonly appearance?: AppearanceInfo | null;
};

// The active layout as the contract declares it, or null.
export const layoutOf = (data: Pick<NavData, "appearance">): LayoutDecl | null => (data.appearance?.layout as LayoutDecl | null | undefined) ?? null;

// At most this many plugin cards on Home, in all and from one plugin.
export const MAX_HOME_CARDS = 12;
export const MAX_HOME_CARDS_PER_PLUGIN = 4;

// A plugin's settings page (issue #287): an entry of the Settings area named
// for the plugin (and the page, when the plugin has more than one). Every
// string is the plugin's text.
export type SettingsPage = { readonly plugin: string; readonly pluginName: string; readonly icon?: string | null; readonly page: string; readonly label: string; readonly href: string };

export const EMPTY_NAV: NavData = { plugins: null, kinds: [], cards: [], settings: [], business: null };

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
export async function loadNavData(client: KernelClient, plain = false): Promise<NavData> {
  const name = quietly(client.getBusinessIdentity().then((b) => b?.name || null), null);
  const kinds = quietly(client.listKinds(), [] as readonly KindInfo[]);
  // Read like the rest: a failure (or a client without it) leaves the app's own.
  // `plain`: as if no theme, layout or kit were active (/?plain).
  const appearance = plain ? Promise.resolve(null) : quietly(Promise.resolve().then(() => client.getAppearance()), null);
  let plugins: PluginSummary[];
  try {
    plugins = await client.listPlugins();
  } catch {
    return { ...EMPTY_NAV, kinds: await kinds, business: await name, appearance: await appearance };
  }
  const pages: PlacedEntry[] = (await quietly(Promise.resolve().then(() => client.experiences()), [] as readonly ExperienceInfo[]))
    .filter((e) => e.mount === "page" && e.menu)
    .map((e) => ({ section: e.menu!.section, order: e.menu!.order, label: e.title, href: menuPageHref(e.plugin, e.id), plugin: e.plugin, from: e.plugin }));
  const uis = await Promise.all(plugins.map((p) => quietly(client.getPluginUi(p.name).then((ui) => ({ p, ui })), null)));
  const cards: HomeCardDef[] = [];
  const settings: SettingsPage[] = [];
  const forms: PaletteForm[] = [];
  for (const entry of uis) {
    if (!entry) continue;
    const checked = checkUi(entry.ui.ui);
    if (!checked.ok) continue;
    const own = checked.pages.filter((page) => page.settings === true);
    for (const page of own) settings.push({ plugin: entry.p.name, pluginName: entry.p.displayName, icon: entry.p.icon ?? null, page: page.id, label: own.length > 1 ? `${entry.p.displayName}: ${page.title}` : entry.p.displayName, href: settingsPageHref(entry.p.name, page.id) });
    for (const page of checked.pages) if (page.menu) pages.push({ section: page.menu.section, order: page.menu.order, label: page.title, href: menuPageHref(entry.p.name, page.id), plugin: entry.p.name, from: entry.p.name });
    for (const page of checked.pages) {
      for (const c of flatComponents(page.components)) {
        if (c.ok && c.def.type === "Form") forms.push({ label: c.def.title ?? c.def.submitLabel ?? page.title, page: page.title, href: page.menu ? menuPageHref(entry.p.name, page.id) : pageHref(entry.p.name, page.id), pluginName: entry.p.displayName });
      }
    }
    let fromThisPlugin = 0;
    // A Home card may sit on a page or in the components list (issue #467).
    for (const c of allComponents(checked)) {
      if (!c.ok || c.def.type !== "StatCard" || c.def.home !== true) continue;
      if (fromThisPlugin >= MAX_HOME_CARDS_PER_PLUGIN || cards.length >= MAX_HOME_CARDS) continue;
      fromThisPlugin++;
      cards.push({ plugin: entry.p.name, pluginName: entry.p.displayName, icon: entry.p.icon ?? null, def: c.def });
    }
  }
  // Issue #259: a layout that lists Home cards ("<plugin>.<card id>") shows
  // those, in its order; the kernel's own cards keep their place above them.
  const a = await appearance;
  const home = a?.layout?.home;
  const ordered = home ? home.flatMap((ref) => cards.filter((c) => `${c.plugin}.${c.def.id}` === ref)) : cards;
  settings.sort((x, y) => x.label.localeCompare(y.label) || x.plugin.localeCompare(y.plugin));
  return { plugins, kinds: await kinds, cards: ordered, settings, pages, forms, business: await name, appearance: a };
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
  // The menu areas this person closed in this browser (keys: labels in
  // lower case; menu.ts keeps them).
  readonly closedAreas?: ReadonlySet<string>;
};

// An icon is an empty span painted by the stylesheet from one of the shell's
// own files. There is no svg element in the node tree.
export function icon(name: string): VNode {
  return h("span", { class: `ic ic-${name}`, "aria-hidden": "true" });
}

// The Approvals badge: how many wait for this person's decision. Always
// there, hidden at none, so the count read after the page is drawn can be
// put in its place by its id (issue #331). The menu and the phone's top bar
// each have one.
export function waitingCount(n: number | null | undefined, id: "approvals-count" | "approvals-count-bar"): VNode {
  return h("span", { class: "count", id, title: "Waiting for a decision", hidden: !n }, n ? String(n) : "");
}

// The Activity badge: how much work runs (issue #261). Always there, hidden
// at none, so a poll can put the new number in its place by its id. The
// menu and the phone's top bar each have one.
export function runningCount(n: number | null | undefined, id: "activity-count" | "activity-count-bar"): VNode {
  return h("span", { class: "count", id, title: "Running", hidden: !n }, n ? String(n) : "");
}

const here = (href: string, current: string) => (href === current ? { "aria-current": "page" } : {});

function item(href: string, label: string, current: string, iconName: string, id?: string, badge?: VNode): VNode {
  return h("li", {}, h("a", { class: "ni", href, id: id ?? null, ...here(href, current) }, icon(iconName), h("span", { class: "lab" }, label), badge ?? null));
}

// A kind a plugin keeps: its title as text. The plugin is named only in the
// link's tooltip (issue #280); the Plugins screen shows it.
function kindItem(k: KindInfo, current: string): VNode {
  const href = storeHref(k.name);
  return h(
    "li",
    { class: "from-plugin" },
    h("a", { class: "ni", href, title: `Kept by the plugin ${one(k.owner)}`, ...here(href, current) }, one(k.plural)),
  );
}

// The sections plugins name, each with its entries: sections in the active
// layout's order (issue #259), the rest by label; entries by order (an entry
// without one after those with one), then by name. Each section is an area
// with an icon: the layout's, else the suggested area's, else the generic
// one. `key` is the label in lower case; the validator keeps the app's own
// area labels (Plugins, Settings) from plugins, so keys never clash.
export type MenuArea<E extends AreaEntry = AreaEntry> = { key: string; label: string; icon: string; entries: E[] };
export function menuSections(data: Pick<NavData, "kinds" | "pages">, layout: LayoutDecl | null = null): MenuArea<PlacedEntry>[] {
  const all: PlacedEntry[] = data.kinds.flatMap((k) => (k.menu && topKind(data.kinds, k) === k ? [{ section: k.menu.section, order: k.menu.order, label: k.plural, href: storeHref(k.name), plugin: k.owner, from: k.owner }] : []));
  all.push(...(data.pages ?? []));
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
  const placed = (layout?.sections ?? []).map((s) => s.name.toLowerCase());
  const at = (key: string) => (placed.includes(key) ? placed.indexOf(key) : placed.length);
  return [...bySection.entries()]
    .sort(([a], [b]) => at(a) - at(b) || a.localeCompare(b))
    .map(([key, s]) => ({ key, label: s.label, icon: areaIcon(s.label, layout), entries: s.entries.sort((a, b) => byRank(a, b) || a.label.localeCompare(b.label) || a.plugin.localeCompare(b.plugin)) }));
}

// One area of the menu: a button that folds it, with its icon and label, and
// its entries, those with a group after the rest: each group a list of its
// own, named by its label (role="group", issue #454).
// It is open unless the person closed it in this browser; the area holding
// the open page is always open. `id` names its parts: the plugins' areas by
// place, the app's own by key.
function areaNode(s: MenuArea, id: string | number, current: string, closed: ReadonlySet<string>): VNode {
  const open = !closed.has(s.key) || s.entries.some((e) => e.href === current);
  const groups = [...new Set(s.entries.flatMap((e) => (e.group ? [e.group] : [])))];
  return h(
    "div",
    { class: "nav area", id: `nav-section-${id}` },
    h("button", { type: "button", class: "gh", id: `area-${id}`, value: s.key, "aria-expanded": open ? "true" : "false", "aria-controls": `nav-area-${id}` }, icon(s.icon), h("span", { class: "lab navlabel" }, one(s.label)), icon("chev")),
    h(
      "ul",
      { class: "nav sub", id: `nav-area-${id}`, hidden: !open },
      s.entries.filter((e) => !e.group).map((e) => areaItem(e, current)),
      groups.map((g) =>
        h(
          "li",
          { class: "group" },
          h("span", { class: "navlabel", "aria-hidden": "true" }, one(g)),
          h("ul", { class: "nav", role: "group", "aria-label": one(g) }, s.entries.filter((e) => e.group === g).map((e) => areaItem(e, current))),
        ),
      ),
    ),
  );
}

// An entry in an area: its name as text; one from a plugin names the plugin
// in its tooltip, with its icon when it has one.
function areaItem(e: AreaEntry, current: string): VNode {
  return h(
    "li",
    e.from ? { class: "from-plugin" } : {},
    h("a", { class: "ni", href: e.href, title: e.from ? `From the plugin ${one(e.from)}` : null, ...here(e.href, current) }, e.icon ? pluginIcon(e.icon, "mini") : null, e.icon ? h("span", { class: "lab" }, one(e.label)) : one(e.label)),
  );
}

// The first settings page this person may open, or null (Staff).
export function settingsHref(me: WorkspaceUser): string | null {
  return me.role === "owner" ? "#/settings/business" : me.role === "marketer" ? "#/settings/sending" : null;
}

// The settings pages this person may open, in order: the app's own, then
// plugins' settings pages (issue #287) for whoever sees Settings at all
// (Owners and Marketers). A plugin's page carries the plugin, so the menu
// shows it apart, under Plugin settings, with the plugin's icon: a plugin named
// "Team" cannot pass for the app's own page.
export function settingsEntries(me: WorkspaceUser, plugins: readonly SettingsPage[] = []): readonly AreaEntry[] {
  const owner = me.role === "owner";
  const entries: AreaEntry[] = [];
  if (owner) entries.push({ href: "#/settings/business", label: "Business" });
  if (owner || me.role === "marketer") entries.push({ href: "#/settings/sending", label: "Sending limits" });
  if (owner) entries.push({ href: "#/settings/appearance", label: "Appearance" }, { href: "#/team", label: "Team" }, { href: "#/settings/signin", label: "Sign-in" }, { href: "#/tokens", label: "AI apps" }, { href: "#/settings/backups", label: "Backups" });
  if (settingsHref(me)) entries.push(...plugins.map((p) => ({ href: p.href, label: p.label, from: `${p.pluginName} (${p.plugin})`, icon: { name: p.plugin, displayName: p.pluginName, icon: p.icon }, group: "Plugin settings" })));
  return entries;
}

// The app's own areas at the foot of the menu (issue #454), drawn like the
// plugins' areas: Plugins, with Installed and Catalog, and Settings, with
// the settings pages this person may open. An area with no entries is left
// out, so Staff have no Settings.
export function ownAreas(me: WorkspaceUser, data: Pick<NavData, "settings">): MenuArea[] {
  const areas: MenuArea[] = [
    { key: "plugins", label: "Plugins", icon: "puzzle", entries: [{ href: "#/plugins", label: "Installed" }, { href: "#/catalog", label: "Catalog" }] },
    { key: "settings", label: "Settings", icon: "sliders", entries: [...settingsEntries(me, data.settings)] },
  ];
  return areas.filter((a) => a.entries.length > 0);
}

// Contacts and Media are the app's own and take plugins' entries too: each is
// an area while it has more than the app's one screen, else a plain link.
// `key` is the label in lower case, as in menuSections.
function sharedArea(key: "contacts" | "media", me: WorkspaceUser, sections: readonly MenuArea<PlacedEntry>[]): MenuArea {
  const placed: readonly AreaEntry[] = sections.find((s) => s.key === key)?.entries ?? [];
  if (key === "media") return { key, label: "Media", icon: "image", entries: [{ href: "#/media", label: placed.length ? "All files" : "Media" }, ...placed] };
  const blocked = me.role === "owner" ? [{ href: "#/contacts/suppressed", label: "Suppressed" }] : [];
  return { key, label: "Contacts", icon: "case", entries: [{ href: "#/contacts", label: placed.length + blocked.length ? "All contacts" : "Contacts" }, ...placed, ...blocked] };
}

// `current` is the hash of the open page, to mark its link.
export function sidebar(me: WorkspaceUser, data: NavData, current: string, frame: MenuFrame): VNode {
  const closed = frame.closedAreas ?? new Set<string>();
  const unplaced = data.kinds.filter((k) => !k.menu);
  const sections = menuSections(data, layoutOf(data));
  const shared = (key: "contacts" | "media"): VNode => {
    const area = sharedArea(key, me, sections);
    return area.entries.length > 1 ? areaNode(area, key, current, closed) : h("ul", { class: "nav" }, item(area.entries[0].href, area.label, current, area.icon));
  };
  return h(
    "nav",
    { class: "side", id: "sidebar", "aria-label": "Main" },
    h(
      "a",
      { class: "side-brand", href: "#/" },
      // The active theme's logo (issue #259): an uploaded image, from the
      // kernel's own address.
      data.appearance?.theme?.logo ? h("img", { class: "logo", src: `/api/files/${encodeURIComponent(data.appearance.theme.logo)}`, alt: "" }) : null,
      frame.business ? [h("strong", {}, one(frame.business)), h("span", {}, "opensignoff")] : h("strong", {}, "opensignoff"),
    ),
    h(
      "ul",
      { class: "nav" },
      item("#/", "Home", current, "home", "nav-activity", runningCount(frame.running, "activity-count")),
      item("#/approvals", "Approvals", current, "check", undefined, waitingCount(frame.waiting, "approvals-count")),
    ),
    shared("contacts"),
    sections.filter((s) => s.key !== "contacts" && s.key !== "media").map((s, i) => areaNode(s, i, current, closed)),
    shared("media"),
    unplaced.length ? h("div", { class: "nav" }, h("p", { class: "navlabel" }, "From your plugins"), h("ul", { class: "nav", id: "nav-kinds" }, unplaced.map((k) => kindItem(k, current)))) : null,
    ownAreas(me, data).map((s) => areaNode(s, s.key, current, closed)),
    frame.session,
  );
}

// One step of the breadcrumb: a label (text; plugin text already revealed)
// and, for a step above the open page that has one, its address.
export type Crumb = { readonly label: string; readonly href?: string };

// The top bar over the page (issue #280), sticky in the content panel: the
// menu button (on a phone), the breadcrumb, the search button that opens
// the command palette, and on a phone the approvals and activity, which the
// menu shows otherwise. `mac` names the ⌘ key instead of Ctrl.
export function topBar(crumbs: readonly Crumb[], frame: MenuFrame, mac = false): VNode {
  const last = crumbs.length - 1;
  return h(
    "header",
    { class: "mbar", id: "topbar" },
    h("button", { type: "button", class: "icon-button phone-only", id: "menu-button", "aria-label": "Open the menu", "aria-expanded": "false", "aria-controls": "sidebar" }, icon("menu")),
    h(
      "nav",
      { class: "crumbs", id: "crumbs", "aria-label": "Breadcrumb" },
      h("ol", {}, crumbs.map((c, i) => h("li", {}, c.href && i < last ? h("a", { href: c.href }, c.label) : h("span", i === last ? { "aria-current": "page" } : {}, c.label)))),
    ),
    h("button", { type: "button", class: "search-button", id: "search-button", "aria-haspopup": "dialog", "aria-keyshortcuts": mac ? "Meta+K" : "Control+K" }, icon("search"), h("span", { class: "lab" }, "Search"), h("kbd", {}, mac ? "⌘K" : "Ctrl K")),
    h("a", { class: "button small phone-only", href: "#/approvals" }, "Approvals", waitingCount(frame.waiting, "approvals-count-bar")),
    h("a", { class: "button small phone-only", href: "#/activity", "aria-label": "Activity" }, icon("flow"), runningCount(frame.running, "activity-count-bar")),
  );
}
