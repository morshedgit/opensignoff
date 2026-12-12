// Hash routes of the admin shell. The shell is one static page; plugins are
// installed at run time, so their pages cannot be prebuilt.
//
//   #/                          Home: a page of cards (issue #154)
//   #/plugins                   installed plugins (Owner: uninstall, kept data)
//   #/plugins/<name>/<page>     a plugin page from its ui.json
//   #/approvals                 approvals waiting for a decision
//   #/approvals/all             every approval
//   #/approvals/requested       what you asked for, read only (issue #52)
//   #/team                      workspace users and invites (Owner)
//   #/tokens                    MCP tokens (Owner)
//   #/pages                     live public pages, with Unpublish (issue #93)
//   #/contacts                  contacts, the People tab: the list, add one (issues #218, #221)
//   #/contacts/deletions        deletions on request (Owner, issues #163, #221)
//   #/contacts/do-not-contact   the do-not-contact list (Owner, issues #189, #221)
//   #/contacts/suppressions     the suppression list (Owner, issue #218)
//   #/contacts/<id>             one contact: details, consent per channel; Owner: delete on request (issues #163, #218)
//   #/segments                 segments; Owner and Marketer build them (issue #158)
//   #/store[/<kind>[/<id>|/new]] the store: every kind, one list and one editor (docs/store.md)
//   #/settings/business         business name and address (Owner sets it)
//   #/settings/sending          sending limits (Owner sets them, issue #164)
//   #/automations/<name>        a plugin's automations (Owner, Marketer; #167)
//   #/campaigns                 campaigns: make one, follow, stop (Owner, Marketer; #160)
//   #/campaigns/<id>            one campaign and its frozen recipients (#160)
//   #/sign-in                   sign in
//   #/setup                     create the first Owner with the setup token
//   #/invite                    an invited user sets a password
//
// Every route but the last three needs a session: the shell asks the kernel
// who is signed in (GET /api/me) on each render and shows the sign-in form in
// place of the page when nobody is.
import { KernelApiError, type KernelClient, type WorkspaceUser } from "./client.ts";
import { AccountViews } from "./account.ts";
import { ApprovalInbox } from "./approvals.ts";
import type { Copy } from "./clipboard.ts";
import { errorBox, errorMessage } from "./common.ts";
import type { FormatOptions } from "./format.ts";
import { contactsTab, ContactsView, type After, type ContactsTab } from "./contacts-view.ts";
import { ContactView } from "./contact-view.ts";
import { SuppressionsView } from "./suppressions-view.ts";
import { PagesViews } from "./pages-view.ts";
import { PluginView } from "./plugin-view.ts";
import { PluginsHome } from "./plugins-home.ts";
import { HomeView } from "./home-view.ts";
import { EMPTY_NAV, loadNavData, settingsTabs, sidebar, topBar, type MenuFrame, type NavData } from "./nav.ts";
import { AREAS, areaOfHref, soonScreen } from "./areas.ts";
import { soonView } from "./soon-view.ts";
import { pageHref } from "./plugin-view.ts";
import { reveal } from "./visible.ts";
import { SegmentsView } from "./segments-view.ts";
import { StoreView } from "./store-view.ts";
import { SendingView } from "./sending-view.ts";
import { AutomationsView } from "./automations-view.ts";
import { CampaignsView } from "./campaigns-view.ts";
import { h, type VElement, type VNode } from "./vdom.ts";

export type Route =
  | { kind: "home" }
  | { kind: "plugins" }
  | { kind: "plugin"; plugin: string; page?: string }
  | { kind: "approvals"; filter: "pending" | "all" | "requested" }
  | { kind: "team" }
  | { kind: "tokens" }
  | { kind: "pages" }
  | { kind: "contacts"; tab: ContactsTab }
  | { kind: "contact"; id: string }
  | { kind: "segments" }
  | { kind: "store"; thingKind?: string; id?: string }
  | { kind: "business" }
  | { kind: "sending" }
  | { kind: "automations"; plugin?: string }
  | { kind: "campaigns" }
  | { kind: "campaign"; id: string }
  // A screen that does not exist yet (areas.ts, soon-view.ts).
  | { kind: "soon"; area: string; id: string }
  | { kind: "sign-in" }
  | { kind: "setup" }
  | { kind: "invite" }
  | { kind: "not-found"; hash: string };

const SIMPLE = ["plugins", "team", "tokens", "pages", "segments", "campaigns", "sign-in", "setup", "invite"] as const;
const CAMPAIGN_ID = /^[0-9a-f-]{36}$/;
// A contact's id as the kernel writes it into an unsubscribe link: letters,
// digits and dashes.
const CONTACT_ID = /^[A-Za-z0-9-]{1,64}$/;

const NAME = /^[a-z][a-z0-9-]{1,39}$/;
// A kind ("template", or a plugin's "<plugin>.<name>") and a thing's id.
const STORE_KIND = /^[a-z][a-z0-9-]{0,39}(\.[a-z][a-zA-Z0-9]{0,39})?$/;
const STORE_ID = /^[A-Za-z0-9_-]{1,100}$/;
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
  if (parts.length === 1 && (SIMPLE as readonly string[]).includes(parts[0])) return { kind: parts[0] as (typeof SIMPLE)[number] };
  if (parts[0] === "store" && parts.length === 1) return { kind: "store" };
  if (parts[0] === "store" && STORE_KIND.test(parts[1] ?? "") && parts.length === 2) return { kind: "store", thingKind: parts[1] };
  if (parts[0] === "store" && STORE_KIND.test(parts[1] ?? "") && STORE_ID.test(parts[2] ?? "") && parts.length === 3) return { kind: "store", thingKind: parts[1], id: parts[2] };
  if (parts[0] === "settings" && parts[1] === "business" && parts.length === 2) return { kind: "business" };
  if (parts[0] === "settings" && parts[1] === "sending" && parts.length === 2) return { kind: "sending" };
  if (parts[0] === "automations" && parts.length === 1) return { kind: "automations" };
  if (parts[0] === "automations" && NAME.test(parts[1] ?? "") && parts.length === 2) return { kind: "automations", plugin: parts[1] };
  if (parts[0] === "campaigns" && CAMPAIGN_ID.test(parts[1] ?? "") && parts.length === 2) return { kind: "campaign", id: parts[1] };
  if (parts[0] === "contacts" && parts.length === 1) return { kind: "contacts", tab: "people" };
  // A tab's own address first: no contact has one of these words as its id.
  const tab = parts[0] === "contacts" && parts.length === 2 ? contactsTab(parts[1]) : null;
  if (tab) return { kind: "contacts", tab };
  if (parts[0] === "contacts" && CONTACT_ID.test(parts[1] ?? "") && parts.length === 2) return { kind: "contact", id: parts[1] };
  if (parts.length === 2 && soonScreen(parts[0], parts[1])) return { kind: "soon", area: parts[0], id: parts[1] };
  if (parts[0] === "approvals" && parts.length === 1) return { kind: "approvals", filter: "pending" };
  if (parts[0] === "approvals" && parts[1] === "all" && parts.length === 2) return { kind: "approvals", filter: "all" };
  if (parts[0] === "approvals" && parts[1] === "requested" && parts.length === 2) return { kind: "approvals", filter: "requested" };
  if (parts[0] === "plugins" && NAME.test(parts[1] ?? "") && parts.length <= 3) {
    if (parts.length === 3 && parts[2] !== "" && !PAGE.test(parts[2])) return { kind: "not-found", hash };
    return { kind: "plugin", plugin: parts[1], page: parts[2] || undefined };
  }
  return { kind: "not-found", hash };
}

const NAV_MAX_AGE_MS = 15_000;

// The hash that opens a route, to mark its sidebar link.
function hashOf(route: Route): string {
  switch (route.kind) {
    case "home":
      return "#/";
    case "approvals":
      return "#/approvals";
    case "business":
      return "#/settings/business";
    case "sending":
      return "#/settings/sending";
    case "plugin":
      return route.page ? `#/plugins/${encodeURIComponent(route.plugin)}/${encodeURIComponent(route.page)}` : "";
    // A plugin's automations, one campaign, one contact and every tab of
    // Contacts are marked under their list.
    case "automations":
      return "#/automations";
    case "campaign":
      return "#/campaigns";
    case "store":
      return route.thingKind ? `#/store/${encodeURIComponent(route.thingKind)}` : "#/store";
    case "contacts":
    case "contact":
      return "#/contacts";
    case "soon":
      return `#/${route.area}/${route.id}`;
    case "not-found":
      return "";
    default:
      return `#/${route.kind}`;
  }
}

// The name of the open page, for the phone's top bar.
function labelOf(route: Route, nav: NavData): string {
  switch (route.kind) {
    case "home":
      return "Home";
    case "approvals":
      return "Approvals";
    case "plugins":
      return "Plugins";
    case "plugin": {
      const p = nav.plugins?.find((x) => x.name === route.plugin);
      return reveal(p?.displayName ?? route.plugin, { newlines: false });
    }
    case "team":
    case "tokens":
    case "business":
    case "sending":
      return "Settings";
    case "pages":
      return "Pages";
    case "contacts":
    case "contact":
      return "Contacts";
    case "segments":
      return "Segments";
    case "store":
      return "Library";
    case "automations":
      return "Automations";
    case "campaigns":
    case "campaign":
      return "Campaigns";
    case "soon":
      return soonScreen(route.area, route.id)?.item.label ?? "";
    default:
      return "Page not found";
  }
}

// Every table gets a frame of its own that scrolls sideways, so a wide table
// never pushes the page wider than a phone. Done here, once, for every view.
export function frameTables(node: VNode): VNode {
  if (node.kind !== "el") return node;
  const copy: VElement = { ...node, children: node.children.map(frameTables) };
  return node.tag === "table" ? h("div", { class: "table-card" }, copy) : copy;
}

export type ShellOptions = {
  // Opens a route (sets location.hash in the browser). Without it the shell
  // only re-renders.
  navigate?: (hash: string) => void;
  // location.origin, for the addresses shown with an invite code or an MCP
  // token.
  origin?: string;
  // Copies a shown value from inside a click (clipboard.ts, issue #214).
  // Without it the Copy buttons say to copy by hand.
  copy?: Copy;
  // Puts a node in the place of the element that has its id, in the page as
  // it is shown, and touches no other node (dom.ts replaceById, issue #221).
  // A search box changes the list under it this way while the person types.
  // Without it the shell draws the whole page again.
  replace?: (node: VNode) => void;
  // The wait before a search asks the kernel (contacts-view.ts). Without it
  // the wait is a timer; a test hands in its own and needs no clock.
  after?: After;
};

// Keeps per-view state (form messages, table pages) between re-renders of
// the same route, and starts fresh when the route changes plugin or the
// signed-in user changes.
export class Shell {
  readonly #client: KernelClient;
  readonly #rerender: () => void;
  readonly #format?: FormatOptions;
  readonly #navigate: (hash: string) => void;
  readonly #replace?: (node: VNode) => void;
  readonly #after?: After;
  readonly #account: AccountViews;
  #pages: PagesViews;
  #contacts: ContactsView;
  #contact: ContactView;
  #sending: SendingView;
  #segments: SegmentsView;
  #store: StoreView;
  #automations: AutomationsView;
  #campaigns: CampaignsView;
  #plugins: PluginsHome;
  #home: HomeView;
  #nav: { at: number; data: NavData } | null = null;
  #view: { plugin: string; view: PluginView } | null = null;
  #inbox: ApprovalInbox | null = null;
  #userId: string | null = null;

  constructor(client: KernelClient, rerender: () => void, format?: FormatOptions, opts: ShellOptions = {}) {
    this.#client = client;
    this.#rerender = rerender;
    this.#format = format;
    this.#navigate = opts.navigate ?? (() => rerender());
    // A part of the page that takes the place of the one shown gets its
    // tables framed, as the whole page does.
    const replace = opts.replace;
    this.#replace = replace ? (node) => replace(frameTables(node)) : undefined;
    this.#after = opts.after;
    this.#pages = new PagesViews({ client, onChange: rerender, format });
    this.#contacts = this.#contactsView();
    this.#contact = new ContactView({ client, onChange: rerender, format });
    this.#sending = new SendingView({ client, onChange: rerender, format });
    this.#segments = new SegmentsView({ client, onChange: rerender, format });
    this.#store = new StoreView({ client, onChange: rerender, navigate: (hash) => this.#navigate(hash) });
    this.#automations = new AutomationsView({ client, onChange: rerender, format });
    this.#campaigns = new CampaignsView({ client, onChange: rerender, format });
    this.#plugins = new PluginsHome({ client, onChange: rerender, format });
    this.#home = new HomeView({ client, format });
    this.#account = new AccountViews({
      client,
      onChange: rerender,
      format,
      origin: opts.origin,
      copy: opts.copy,
      onSignedIn: (user, go) => {
        this.#forget(user.id);
        if (go) this.#navigate(go);
        else rerender();
      },
      onSignedOut: () => {
        this.#forget(null);
        this.#navigate("#/sign-in");
      },
    });
  }

  // The Contacts screen, with the part that draws its Suppression list tab.
  #contactsView(): ContactsView {
    const o = { client: this.#client, onChange: this.#rerender, format: this.#format };
    const replace = this.#replace;
    // Only the view in use changes the page. One that was dropped when the
    // signed-in user changed (#forget) may still get an answer to a search;
    // that answer is not shown to the next user.
    const view: ContactsView = new ContactsView({ ...o, after: this.#after, replace: replace ? (node) => void (view === this.#contacts && replace(node)) : undefined }, new SuppressionsView(o));
    return view;
  }

  // Drops every cached view when the signed-in user changes, so the next
  // user never sees the last one's pages, messages or one-time codes.
  #forget(userId: string | null): void {
    if (userId === this.#userId) return;
    this.#userId = userId;
    this.#view = null;
    this.#inbox = null;
    this.#pages = new PagesViews({ client: this.#client, onChange: this.#rerender, format: this.#format });
    this.#contacts = this.#contactsView();
    this.#contact = new ContactView({ client: this.#client, onChange: this.#rerender, format: this.#format });
    this.#sending = new SendingView({ client: this.#client, onChange: this.#rerender, format: this.#format });
    this.#segments = new SegmentsView({ client: this.#client, onChange: this.#rerender, format: this.#format });
    this.#store = new StoreView({ client: this.#client, onChange: this.#rerender, navigate: (hash) => this.#navigate(hash) });
    this.#automations = new AutomationsView({ client: this.#client, onChange: this.#rerender, format: this.#format });
    this.#campaigns = new CampaignsView({ client: this.#client, onChange: this.#rerender, format: this.#format });
    this.#plugins = new PluginsHome({ client: this.#client, onChange: this.#rerender, format: this.#format });
    this.#home = new HomeView({ client: this.#client, format: this.#format });
    this.#nav = null;
    this.#account.reset();
  }

  // A signed-in page is the frame. Any other page (sign in, setup, an invite,
  // the kernel not answering) gets the plain header with the wordmark.
  async render(route: Route): Promise<VNode> {
    const page = await this.#render(route);
    if (page.kind === "el" && page.attrs.id === "frame") return page;
    return h("div", { class: "plain" }, h("header", { class: "top" }, h("a", { class: "brand", href: "#/" }, "opensignoff")), h("div", { class: "plain-page" }, page));
  }

  async #render(route: Route): Promise<VNode> {
    this.#account.leave(route.kind);
    this.#pages.leave(route.kind);
    this.#contacts.leave(route.kind);
    this.#contact.leave(route.kind);
    this.#sending.leave(route.kind);
    this.#segments.leave(route.kind);
    this.#store.leave(route.kind);
    this.#automations.leave(route.kind);
    this.#campaigns.leave(route.kind);
    this.#plugins.leave(route.kind);
    if (route.kind === "sign-in" || route.kind === "setup" || route.kind === "invite") {
      // Someone already signed in has no use for these forms: open the plugin
      // list. Any failure to ask (not signed in, network) shows the form.
      let signedIn: WorkspaceUser | null = null;
      try {
        signedIn = await this.#client.me();
      } catch {
        // fall through to the form
      }
      if (signedIn) {
        this.#forget(signedIn.id);
        this.#navigate("#/");
        return this.#render({ kind: "home" });
      }
      if (route.kind === "sign-in") return this.#account.signIn(undefined, "#/");
      return route.kind === "setup" ? this.#account.setup() : this.#account.acceptInvite();
    }
    let me: WorkspaceUser;
    try {
      me = await this.#client.me();
    } catch (err) {
      if (err instanceof KernelApiError && err.status === 401) {
        this.#forget(null);
        return this.#account.signIn("Sign in to continue.");
      }
      return h("section", {}, h("h1", {}, "opensignoff"), errorBox("Could not reach the kernel API.", [errorMessage(err)]));
    }
    this.#forget(me.id);
    // The sidebar's plugin groups are read again on Home and Plugins, and
    // otherwise at most every 15 seconds, so a form's re-render does not ask
    // every plugin for its pages again.
    if (!this.#nav || route.kind === "home" || route.kind === "plugins" || route.kind === "business" || Date.now() - this.#nav.at > NAV_MAX_AGE_MS) this.#nav = { at: Date.now(), data: await loadNavData(this.#client) };
    const nav: NavData = this.#nav?.data ?? EMPTY_NAV;
    const [page, waiting] = await Promise.all([this.#page(route, me, nav), this.#waiting()]);
    const current = hashOf(route);
    const frame: MenuFrame = { business: nav.business, waiting, session: this.#account.sessionBar(me) };
    // The settings pages share one menu entry, so they get tabs to each other.
    const tabs = settingsTabs(me);
    const settings = tabs.some((t) => t.href === current)
      ? h("nav", { class: "tabs", id: "settings-tabs", "aria-label": "Settings" }, tabs.map((t) => h("a", { href: t.href, class: t.href === current ? "tab active" : "tab", "aria-current": t.href === current ? "page" : null }, t.label)))
      : null;
    // The business area of the open page, above its heading.
    const area = areaOfHref(current) ?? (route.kind === "plugin" ? this.#pluginArea(nav, current) : null);
    return h(
      "div",
      { class: "frame", id: "frame" },
      sidebar(me, nav, current, frame),
      // Shown by menu.ts while the phone's menu is open; a press closes it.
      h("button", { type: "button", class: "scrim", id: "menu-scrim", "aria-label": "Close the menu", hidden: true }),
      h("div", { class: "col", id: "page" }, topBar(labelOf(route, nav), frame), h("div", { class: "content" }, settings ? h("p", { class: "crumb muted small" }, "Settings") : null, settings, area ? h("p", { class: "crumb muted small" }, area.label) : null, frameTables(page))),
    );
  }

  // How many approvals wait, for the menu. Null when it could not be read:
  // the menu then shows no number, and the page says what went wrong.
  async #waiting(): Promise<number | null> {
    try {
      return (await this.#client.listApprovals({ state: "pending" })).length;
    } catch {
      return null;
    }
  }

  #pluginArea(nav: NavData, current: string) {
    for (const a of AREAS) if (a.group && nav.groups.get(a.group)?.some((e) => pageHref(e.plugin, e.page) === current)) return a;
    return null;
  }

  async #page(route: Exclude<Route, { kind: "sign-in" | "setup" | "invite" }>, me: WorkspaceUser, nav: NavData): Promise<VNode> {
    switch (route.kind) {
      case "team":
        return this.#account.team(me);
      case "tokens":
        return this.#account.tokens(me);
      case "pages":
        return this.#pages.pages(me);
      case "contacts":
        return this.#contacts.render(me, route.tab);
      case "contact":
        return this.#contact.render(me, route.id);
      case "business":
        return this.#pages.business(me);
      case "sending":
        return this.#sending.render(me);
      case "segments":
        return this.#segments.render(me);
      case "store":
        return route.thingKind ? (route.id ? this.#store.edit(me, route.thingKind, route.id) : this.#store.list(me, route.thingKind)) : this.#store.index();
      case "automations":
        return route.plugin ? this.#automations.render(me, route.plugin) : this.#automations.index(me, nav.plugins);
      case "campaigns":
        return this.#campaigns.render(me);
      case "campaign":
        return this.#campaigns.renderOne(me, route.id);
      case "soon": {
        const s = soonScreen(route.area, route.id);
        return s ? soonView(s.area, s.item, me.role) : h("section", {}, h("h1", {}, "Page not found"));
      }
      case "home":
        return this.#home.render(me, nav.cards);
      case "plugins":
        return this.#plugins.render(me);
      case "plugin":
        return this.#plugin(route.plugin, route.page);
      case "approvals":
        this.#inbox ??= new ApprovalInbox({ client: this.#client, onChange: this.#rerender, format: this.#format });
        return this.#inbox.render(route.filter);
      case "not-found":
        return h("section", {}, h("h1", {}, "Page not found"), h("p", {}, h("a", { href: "#/" }, "Back to Home")));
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
}
