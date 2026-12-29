// Hash routes of the admin shell. The shell is one static page; plugins are
// installed at run time, so their pages cannot be prebuilt.
//
//   #/                          Home: a page of cards (issue #154)
//   #/contacts                  contacts, the People tab: the list, add one (issues #218, #221)
//   #/contacts/suppressed       who gets no marketing (Owner, issues #163, #189, #218)
//   #/page/<plugin>/<page>      a page a plugin put in the menu
//   #/contacts/<id>             one contact: details, consent per channel; Owner: delete on request (issues #163, #218)
//   #/media[/<id>]              the workspace's files; one file's details (issue #288)
//   #/approvals                 approvals waiting for a decision
//   #/approvals/all             every approval
//   #/approvals/t/<id>          one approval, opened by a link that names it (issue #444)
//   #/approvals/requested       what you asked for, read only (issue #52)
//   #/activity                  work running and finished lately (issue #261)
//   #/store/<kind>[/<id>|/new]  a kind a plugin keeps in the store: its list and editor (docs/store.md)
//   #/plugins                   installed plugins as tiles (Owner: kept data)
//   #/catalog                   the plugins shipped with the release (issue #343)
//   #/plugins/<name>            the plugin's own page (permissions; Owner: log, uninstall)
//   #/plugins/<name>/<page>     a plugin page from its ui.json
//   #/settings/business         business name and address, email sender (Owner sets them)
//   #/settings/sending          sending limits (Owner sets them, issue #164)
//   #/settings/backups          backups and restore (Owner, issue #351)
//   #/settings/plugin/<name>/<page>  a plugin's page with settings: true (Owner, Marketer; issue #287)
//   #/team                      workspace users and invites (Owner)
//   #/tokens                    AI apps (Owner)
//   #/settings/signin           sign-in providers and the password switch (Owner, issue #375)
//   #/profile[/<note>]          your own sign-in: link and unlink providers (issue #375); AI apps signed in as you (issue #406)
//   #/authorize/<handle>        an AI app asks to sign in as you over MCP: Allow or Deny (issue #406)
//   #/sign-in[/<reason>]        sign in (a reason: how a provider sign-in came back)
//   #/setup                     create the first Owner with the setup token
//   #/invite                    an invited user joins with a password or a provider
//   #/recover                   an Owner's sign-in reset with the setup token (issue #375)
//
// Every route but the last four needs a session: the shell asks the kernel
// who is signed in (GET /api/me, kept a short while in the client cache) on
// each render and shows the sign-in form in place of the page when nobody is.
//
// Issue #331: every view reads through one client cache (cache.ts), so what
// a page reads around itself is reused across routes. A page draws its frame
// with the counts it last knew and fills in the approvals badge, the
// running count and the notices as they arrive: no page waits for them.
import { KernelApiError, type ActivityInfo, type ActivityNotice, type ActivitySummary, type KernelClient, type SigninOptions, type WorkspaceUser } from "./client.ts";
import { ActivityPoller, ActivityView, noticesRegion, type Timer } from "./activity-view.ts";
import { AccountViews } from "./account.ts";
import { PROFILE_NOTES, SIGNIN_NOTES, SigninViews } from "./signin-view.ts";
import { ApprovalInbox } from "./approvals.ts";
import { BusinessView } from "./business-view.ts";
import type { Copy } from "./clipboard.ts";
import { errorBox, errorMessage } from "./common.ts";
import type { FormatOptions } from "./format.ts";
import { contactsTab, ContactsView, type After, type ContactsTab } from "./contacts-view.ts";
import { ContactView } from "./contact-view.ts";
import { SuppressionsView } from "./suppressions-view.ts";
import { menuPageHref, PluginView, settingsPageHref } from "./plugin-view.ts";
import { PluginsHome } from "./plugins-home.ts";
import { HomeView } from "./home-view.ts";
import { EMPTY_NAV, loadNavData, menuSections, layoutOf, ownAreas, runningCount, settingsHref, sidebar, topBar, waitingCount, type Crumb, type MenuArea, type MenuFrame, type NavData } from "./nav.ts";
import { setPluginNames } from "./names.ts";
import type { PaletteItem } from "./palette.ts";
import { reveal } from "./visible.ts";
import { StoreView, storeHref } from "./store-view.ts";
import { MediaView } from "./media-view.ts";
import type { DialogHost } from "./dialog.ts";
import { SendingView } from "./sending-view.ts";
import { BackupsView } from "./backups-view.ts";
import { AppearanceView, type ModeStore } from "./appearance-view.ts";
import type { AreaStore } from "./menu.ts";
import { topKind } from "./kinds.ts";
import { arrange, type Look } from "./arrange.ts";
import type { ScreensDecl } from "../../contract/v0/screens.ts";
import { findAll, h, textContent, type VElement, type VNode } from "./vdom.ts";
import { Experiences, type ExperienceHost, type Timers, type ViewMemory } from "./experience.ts";
import { cachedClient, ClientCache } from "./cache.ts";

export type Route =
  | { kind: "home" }
  | { kind: "plugins" }
  | { kind: "catalog" }
  | { kind: "plugin"; plugin: string; page?: string }
  | { kind: "plugin-settings"; plugin: string; page: string }
  | { kind: "menu-page"; plugin: string; page: string }
  | { kind: "approvals"; filter: "pending" | "all" | "requested" }
  | { kind: "approval"; id: string }
  | { kind: "activity" }
  | { kind: "team" }
  | { kind: "tokens" }
  | { kind: "contacts"; tab: ContactsTab }
  | { kind: "contact"; id: string }
  | { kind: "media"; id?: string }
  | { kind: "store"; thingKind: string; id?: string }
  | { kind: "business" }
  | { kind: "sending" }
  | { kind: "backups" }
  | { kind: "appearance" }
  | { kind: "components" }
  | { kind: "signin-settings" }
  | { kind: "profile"; note?: string }
  | { kind: "authorize"; handle: string }
  | { kind: "sign-in"; reason?: string }
  | { kind: "setup" }
  | { kind: "invite" }
  | { kind: "recover" }
  | { kind: "not-found"; hash: string };

const SIMPLE = ["plugins", "catalog", "activity", "team", "tokens", "profile", "sign-in", "setup", "invite", "recover"] as const;
// The pages anyone may open without a session.
type PublicRoute = "sign-in" | "setup" | "invite" | "recover";
// A contact's id as the kernel writes it into an unsubscribe link: letters,
// digits and dashes.
const APPROVAL_ID = /^[A-Za-z0-9_-]{1,100}$/;
const CONTACT_ID = /^[A-Za-z0-9-]{1,64}$/;

const NAME = /^[a-z][a-z0-9-]{1,39}$/;
// A plugin's kind, "<plugin>.<name>", and a thing's id.
const STORE_KIND = /^[a-z][a-z0-9-]{1,39}\.[a-z][a-zA-Z0-9]{0,47}$/;
const STORE_ID = /^[A-Za-z0-9_-]{1,100}$/;
const PAGE = /^[a-z][a-z0-9-]{0,39}$/;
// A menu page is a ui.json page or a page experience, whose id has no dash.
const MENU_PAGE = /^[a-z][a-zA-Z0-9-]{0,47}$/;
// A file's id (worker/kernel/media.ts FILE_ID).
const MEDIA_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// An OAuth consent page's handle (worker/kernel/mcp-oauth.ts): base64url.
const CONSENT_HANDLE = /^[A-Za-z0-9_-]{16,200}$/;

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
  if (parts[0] === "store" && STORE_KIND.test(parts[1] ?? "") && parts.length === 2) return { kind: "store", thingKind: parts[1] };
  if (parts[0] === "store" && STORE_KIND.test(parts[1] ?? "") && STORE_ID.test(parts[2] ?? "") && parts.length === 3) return { kind: "store", thingKind: parts[1], id: parts[2] };
  if (parts[0] === "settings" && parts[1] === "business" && parts.length === 2) return { kind: "business" };
  if (parts[0] === "settings" && parts[1] === "sending" && parts.length === 2) return { kind: "sending" };
  if (parts[0] === "settings" && parts[1] === "backups" && parts.length === 2) return { kind: "backups" };
  if (parts[0] === "settings" && parts[1] === "appearance" && parts.length === 2) return { kind: "appearance" };
  if (parts[0] === "settings" && parts[1] === "appearance" && parts[2] === "components" && parts.length === 3) return { kind: "components" };
  if (parts[0] === "settings" && parts[1] === "signin" && parts.length === 2) return { kind: "signin-settings" };
  if (parts[0] === "sign-in" && parts.length === 2 && Object.hasOwn(SIGNIN_NOTES, parts[1])) return { kind: "sign-in", reason: parts[1] };
  if (parts[0] === "profile" && parts.length === 2 && Object.hasOwn(PROFILE_NOTES, parts[1])) return { kind: "profile", note: parts[1] };
  if (parts[0] === "authorize" && parts.length === 2 && CONSENT_HANDLE.test(parts[1])) return { kind: "authorize", handle: parts[1] };
  if (parts[0] === "settings" && parts[1] === "plugin" && NAME.test(parts[2] ?? "") && PAGE.test(parts[3] ?? "") && parts.length === 4) return { kind: "plugin-settings", plugin: parts[2], page: parts[3] };
  if (parts[0] === "page" && NAME.test(parts[1] ?? "") && MENU_PAGE.test(parts[2] ?? "") && parts.length === 3) return { kind: "menu-page", plugin: parts[1], page: parts[2] };
  if (parts[0] === "contacts" && parts.length === 1) return { kind: "contacts", tab: "people" };
  // A tab's own address first: no contact has one of these words as its id.
  const tab = parts[0] === "contacts" && parts.length === 2 ? contactsTab(parts[1]) : null;
  if (tab) return { kind: "contacts", tab };
  if (parts[0] === "contacts" && CONTACT_ID.test(parts[1] ?? "") && parts.length === 2) return { kind: "contact", id: parts[1] };
  if (parts[0] === "media" && parts.length === 1) return { kind: "media" };
  if (parts[0] === "media" && MEDIA_ID.test(parts[1] ?? "") && parts.length === 2) return { kind: "media", id: parts[1] };
  if (parts[0] === "approvals" && parts.length === 1) return { kind: "approvals", filter: "pending" };
  if (parts[0] === "approvals" && parts[1] === "all" && parts.length === 2) return { kind: "approvals", filter: "all" };
  if (parts[0] === "approvals" && parts[1] === "requested" && parts.length === 2) return { kind: "approvals", filter: "requested" };
  if (parts[0] === "approvals" && parts[1] === "t" && APPROVAL_ID.test(parts[2] ?? "") && parts.length === 3) return { kind: "approval", id: parts[2] };
  if (parts[0] === "plugins" && NAME.test(parts[1] ?? "") && parts.length <= 3) {
    if (parts.length === 3 && parts[2] !== "" && !PAGE.test(parts[2])) return { kind: "not-found", hash };
    return { kind: "plugin", plugin: parts[1], page: parts[2] || undefined };
  }
  return { kind: "not-found", hash };
}

// The hash that opens a route, to mark its sidebar link.
function hashOf(route: Route): string {
  switch (route.kind) {
    case "home":
      return "#/";
    case "approvals":
      return "#/approvals";
    case "approval":
      return `#/approvals/t/${route.id}`;
    case "business":
      return "#/settings/business";
    case "sending":
      return "#/settings/sending";
    case "backups":
      return "#/settings/backups";
    case "appearance":
      return "#/settings/appearance";
    case "components":
      return "#/settings/appearance/components";
    case "signin-settings":
      return "#/settings/signin";
    case "profile":
      return "#/profile";
    case "authorize":
      return `#/authorize/${encodeURIComponent(route.handle)}`;
    case "sign-in":
      return "#/sign-in";
    case "plugin-settings":
      return settingsPageHref(route.plugin, route.page);
    case "menu-page":
      return menuPageHref(route.plugin, route.page);
    // Activity is Home's second tab.
    case "activity":
      return "#/";
    // A plugin's pages are marked under Installed.
    case "plugin":
      return "#/plugins";
    // One thing is marked under its kind's list.
    case "store":
      return storeHref(route.thingKind);
    // One contact and every tab of Contacts are marked under their list.
    case "contacts":
      return route.tab === "suppressed" ? "#/contacts/suppressed" : "#/contacts";
    case "contact":
      return "#/contacts";
    case "media":
      return "#/media";
    case "not-found":
      return "";
    default:
      return `#/${route.kind}`;
  }
}

const one = (s: string) => reveal(s, { newlines: false });

// The breadcrumb of the open page (issue #280): where it sits in the menu,
// then the page. A detail page (a thing, a contact, a plugin's page) ends
// with its own heading. It takes the place of the links back that sat
// above page titles. `own` is the app's own menu areas for this person
// (Plugins and Settings, issue #454): a page of one is "Area › Entry".
export function crumbsOf(route: Route, nav: NavData, page: VNode, own: readonly MenuArea[]): Crumb[] {
  const heading = () => {
    const h1 = findAll(page, (e) => e.tag === "h1")[0];
    return h1 ? textContent(h1) : "";
  };
  const tail = (c: Crumb[]) => (c.length && c[c.length - 1].label ? c : c.slice(0, -1));
  // The area and entry of `href`; with `item`, the entry links back to its
  // page and the item follows, as a kind's list and its thing do.
  const inArea = (href: string, fallback: string, item?: Crumb): Crumb[] => {
    const a = own.find((x) => x.entries.some((e) => e.href === href));
    const e = a?.entries.find((x) => x.href === href);
    const at: Crumb[] = a && e ? [{ label: one(a.label) }, { label: one(e.label), href: item ? href : undefined }] : [{ label: fallback, href: item ? href : undefined }];
    return item ? [...at, item] : at;
  };
  switch (route.kind) {
    case "components":
      return [...inArea("#/settings/appearance", "Settings").map((c) => (c.label === "Appearance" ? { ...c, href: "#/settings/appearance" } : c)), { label: "Components" }];
    case "home":
      return [{ label: "Home" }];
    case "approvals":
      return [{ label: "Approvals" }];
    case "approval":
      return [{ label: "Approvals", href: "#/approvals" }, { label: "Approval" }];
    case "activity":
      return [{ label: "Home", href: "#/" }, { label: "Activity" }];
    case "plugins":
    case "catalog":
      return inArea(hashOf(route), "Plugins");
    case "plugin": {
      const p = nav.plugins?.find((x) => x.name === route.plugin);
      return inArea("#/plugins", "Plugins", { label: p ? one(p.displayName) : heading() });
    }
    case "team":
    case "tokens":
    case "business":
    case "sending":
    case "backups":
    case "appearance":
    case "signin-settings":
    case "plugin-settings":
      return inArea(hashOf(route), "Settings");
    case "contacts":
      return route.tab === "suppressed" ? [{ label: "Contacts", href: "#/contacts" }, { label: "Suppressed" }] : [{ label: "Contacts" }];
    case "menu-page": {
      const s = menuSections(nav, layoutOf(nav)).find((x) => x.entries.some((e) => e.href === hashOf(route)));
      return [...(s ? [{ label: one(s.label) }] : []), { label: heading() }];
    }
    case "contact":
      return tail([{ label: "Contacts", href: "#/contacts" }, { label: heading() }]);
    case "media": {
      if (!route.id) return [{ label: "Media" }];
      const details = findAll(page, (e) => e.attrs.id === "media-details")[0];
      const h2 = details ? findAll(details, (e) => e.tag === "h2")[0] : undefined;
      return tail([{ label: "Media", href: "#/media" }, { label: h2 ? textContent(h2) : "" }]);
    }
    case "store": {
      const k = nav.kinds.find((x) => x.name === route.thingKind);
      const area = menuSections(nav, layoutOf(nav)).find((s) => s.entries.some((e) => e.href === storeHref(k ? topKind(nav.kinds, k).name : route.thingKind)));
      const list: Crumb = { label: k ? one(k.plural) : "List", href: route.id ? storeHref(route.thingKind) : undefined };
      const top = k && topKind(nav.kinds, k);
      const above: Crumb[] = top && top !== k ? [{ label: one(top.plural), href: storeHref(top.name) }] : [];
      return [...(area ? [{ label: one(area.label) }] : []), ...above, list, ...(route.id ? tail([{ label: heading() }]) : [])];
    }
    case "profile":
      return [{ label: "Profile" }];
    case "authorize":
      return [{ label: "Allow an AI app" }];
    default:
      return [{ label: "Page not found" }];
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
  // Opens a sign-in provider's page (location.assign in the browser, issue
  // #375). Without it nothing opens.
  leave?: (url: string) => void;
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
  // Issue #288: moves the keyboard focus to the element with this id once
  // it is shown (an image field after a pick). Without it focus stays where
  // the browser leaves it.
  focus?: (id: string) => void;
  // Issue #266: like `replace`, for a plugin page's components filling in as
  // their data arrives. While the page is being drawn, the app keeps the
  // node and puts it in after (app.ts); it never draws the page again for
  // it. Without it a plugin page waits for all its data before it shows.
  fill?: (node: VNode) => void;
  // The wait before a search asks the kernel (contacts-view.ts). Without it
  // the wait is a timer; a test hands in its own and needs no clock.
  after?: After;
  // Issue #261: the timer the activity poller waits with, and whether the
  // page is shown. Without a timer nothing polls (a test ticks by hand
  // through pollActivity).
  timer?: Timer;
  visible?: () => boolean;
  // Issue #259: the menu areas the person closed in this browser, and what
  // to do after the Owner chooses another theme (the browser asks for the
  // stylesheet again).
  // The app without a layout or a design kit (app.ts, ?plain).
  plain?: boolean;
  areas?: AreaStore;
  themeChanged?: () => void;
  // Issue #277: light or dark, the person's choice in this browser.
  mode?: ModeStore;
  // Issue #280: a Mac's keyboard, so hints name ⌘ rather than Ctrl.
  mac?: boolean;
  // Issue #289: the modal dialog an action with input opens (dialog.ts).
  dialog?: DialogHost;
  // Issue #296: where the person's choice of view is kept (this browser),
  // and, for tests, the experience frames' timers and tokens.
  views?: ViewMemory;
  experienceTimers?: Timers;
  experienceToken?: () => string;
  // Issue #331: the client cache's clock and how long it keeps a read. For
  // tests; the browser uses the defaults.
  cache?: ClientCache;
};

// Keeps per-view state (form messages, table pages) between re-renders of
// the same route, and starts fresh when the route changes plugin or the
// signed-in user changes.
export class Shell {
  readonly #client: KernelClient;
  readonly #cache: ClientCache;
  readonly #rerender: () => void;
  readonly #format?: FormatOptions;
  readonly #navigate: (hash: string) => void;
  readonly #replace?: (node: VNode) => void;
  readonly #focus?: (id: string) => void;
  readonly #fill?: (node: VNode) => void;
  readonly #dialog?: DialogHost;
  readonly #after?: After;
  readonly #areas?: AreaStore;
  readonly #plain: boolean;
  readonly #mode?: ModeStore;
  readonly #themeChanged: () => void;
  readonly #mac: boolean;
  readonly #copy?: Copy;
  readonly #viewMemory?: ViewMemory;
  readonly #experienceTimers?: Timers;
  readonly #experienceToken?: () => string;
  #experiences!: Experiences;
  // Who is signed in, for the command palette; null when nobody is.
  #me: WorkspaceUser | null = null;
  // The active theme as last read ("" for none), so a theme an Owner approved
  // elsewhere (an install) reloads the stylesheet when the menu is read again.
  #themeKey: string | undefined;
  #appearance!: AppearanceView;
  readonly #account: AccountViews;
  readonly #signin: SigninViews;
  #business!: BusinessView;
  #contacts!: ContactsView;
  #contact!: ContactView;
  #sending!: SendingView;
  #backups!: BackupsView;
  #store!: StoreView;
  #media!: MediaView;
  #plugins!: PluginsHome;
  #home!: HomeView;
  #nav: { data: NavData } | null = null;
  // Issue #331: the approvals waiting and the activity summary as last read,
  // drawn with the frame; the next read fills them in by id.
  #waiting: number | null = null;
  #summaryNow: ActivitySummary | null = null;
  #framing: Promise<void> = Promise.resolve();
  #view: { plugin: string; view: PluginView } | null = null;
  #inbox: ApprovalInbox | null = null;
  #userId: string | null = null;
  #activity!: ActivityView;
  readonly #poller: ActivityPoller;
  readonly #polls: boolean;
  #route: Route["kind"] | null = null;
  #notices: readonly ActivityNotice[] = [];

  constructor(client: KernelClient, rerender: () => void, format?: FormatOptions, opts: ShellOptions = {}) {
    this.#cache = opts.cache ?? new ClientCache();
    // A session that ended clears the cache, so the next render asks who
    // is signed in and shows the sign-in form; the view that met the end
    // asks for that render, as before.
    this.#client = cachedClient(client, this.#cache);
    this.#rerender = rerender;
    this.#format = format;
    this.#navigate = opts.navigate ?? (() => rerender());
    // A part of the page that takes the place of the one shown gets its
    // tables framed, as the whole page does.
    const replace = opts.replace;
    this.#replace = replace ? (node) => replace(frameTables(arrange(node, this.#look()))) : undefined;
    this.#focus = opts.focus;
    const fill = opts.fill;
    this.#fill = fill ? (node) => fill(frameTables(arrange(node, this.#look()))) : undefined;
    this.#dialog = opts.dialog;
    this.#after = opts.after;
    this.#areas = opts.areas;
    this.#mode = opts.mode;
    this.#plain = opts.plain ?? false;
    this.#themeChanged = opts.themeChanged ?? (() => {});
    this.#mac = opts.mac ?? false;
    this.#copy = opts.copy;
    this.#viewMemory = opts.views;
    this.#experienceTimers = opts.experienceTimers;
    this.#experienceToken = opts.experienceToken;
    this.#polls = !!opts.timer;
    this.#poller = new ActivityPoller({
      client: this.#client,
      visible: opts.visible ?? (() => true),
      wantsList: () => (this.#route === "activity" ? "all" : this.#route === "store" ? this.#store.shownIds : null),
      apply: (summary, list) => this.#applyActivity(summary, list),
      after: opts.timer ?? (() => () => {}),
    });
    this.#views();
    this.#account = new AccountViews({
      client: this.#client,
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
    this.#signin = new SigninViews({
      client: this.#client,
      onChange: rerender,
      format,
      leave: opts.leave ?? (() => {}),
      onSignedIn: (user, go) => {
        this.#forget(user.id);
        if (go) this.#navigate(go);
        else rerender();
      },
    });
  }

  // Every cached view, made fresh.
  #views(): void {
    const o = { client: this.#client, onChange: this.#rerender, format: this.#format };
    this.#business = new BusinessView(o);
    this.#contacts = this.#contactsView();
    // Issue #295: plugin actions open the same dialog as the store's.
    const mounted = { dialog: this.#dialog, focus: this.#focus, started: () => this.#poller.kick() };
    this.#contact = new ContactView({ ...o, ...mounted });
    this.#sending = new SendingView(o);
    this.#backups = new BackupsView(o);
    this.#store = new StoreView({ client: this.#client, onChange: this.#rerender, navigate: (hash) => this.#navigate(hash), replace: this.#replace, focus: this.#focus, started: () => this.#poller.kick(), fill: this.#fill, dialog: this.#dialog, format: this.#format, iconOf: (kind) => this.#kindIcon(kind), copy: this.#copy });
    this.#media = new MediaView({ client: this.#client, onChange: this.#rerender, navigate: (hash) => this.#navigate(hash), format: this.#format, replace: this.#replace, ...mounted });
    this.#activity = new ActivityView(this.#client);
    this.#experiences = new Experiences({ dialog: this.#dialog, client: this.#client, navigate: (hash) => this.#navigate(hash), changed: this.#rerender, memory: this.#viewMemory, timers: this.#experienceTimers, token: this.#experienceToken });
    this.#plugins = new PluginsHome(o);
    this.#home = new HomeView({ client: this.#client, format: this.#format });
    this.#appearance = new AppearanceView({ plain: this.#plain, client: this.#client, onChange: () => {
      // The menu and Home follow the new layout at once.
      this.#nav = null;
      // Asked for here, so the next read of the menu does not ask again.
      this.#themeKey = undefined;
      this.#themeChanged();
      this.#rerender();
    }, mode: this.#mode, redraw: () => this.#rerender() });
  }

  // Issue #296: the channels of the experience frames on the page (app.ts
  // hands it each frame's element and every message the window gets).
  get experienceHost(): ExperienceHost {
    return this.#experiences.host;
  }

  // Issue #288: the icon of the menu area a kind sits in, for a card with no
  // cover image; a kind outside the areas gets a generic one.
  #kindIcon(kind: string): string {
    const nav = this.#nav?.data ?? EMPTY_NAV;
    const k = nav.kinds.find((x) => x.name === kind);
    return menuSections(nav, layoutOf(nav)).find((s) => s.entries.some((e) => e.href === storeHref(k ? topKind(nav.kinds, k).name : kind)))?.icon ?? "layers";
  }

  // The Contacts screen, with the part that draws its Suppression list tab.
  #contactsView(): ContactsView {
    const o = { client: this.#client, onChange: this.#rerender, format: this.#format };
    const replace = this.#replace;
    // Only the view in use changes the page. One that was dropped when the
    // signed-in user changed (#forget) may still get an answer to a search;
    // that answer is not shown to the next user.
    const view: ContactsView = new ContactsView({ ...o, dialog: this.#dialog, focus: this.#focus, started: () => this.#poller.kick(), after: this.#after, replace: replace ? (node) => void (view === this.#contacts && replace(node)) : undefined }, new SuppressionsView(o));
    return view;
  }

  // Drops every cached view when the signed-in user changes, so the next
  // user never sees the last one's pages, messages or one-time codes.
  #forget(userId: string | null): void {
    if (userId === null) this.#me = null;
    if (userId === this.#userId) return;
    const before = this.#userId;
    this.#userId = userId;
    this.#view = null;
    this.#inbox = null;
    this.#views();
    this.#nav = null;
    this.#notices = [];
    this.#waiting = null;
    this.#summaryNow = null;
    // Nothing the last user read is shown to the next. Signing in from
    // nobody keeps what was read for this user on the way (who is signed
    // in); a signed-out read is never kept, as it failed.
    if (before !== null) this.#cache.clear();
    this.#poller.stop();
    this.#account.reset();
    this.#signin?.reset();
  }

  // The sign-in form with a button per sign-in provider (issue #375).
  // How the active layout arranges the app's screens (arrange.ts), and the
  // folds it made that the person opened or closed.
  readonly #layoutFolds = new Map<string, boolean>();
  #foldsOf = "";
  #look(): Look | null {
    const a = this.#nav?.data.appearance;
    return a ? { screens: layoutOf(this.#nav!.data)?.screens, parts: a.components?.parts, css: a.components?.css, folds: this.#layoutFolds } : null;
  }

  // The same for the pages before sign-in, which ask the kernel for it.
  #publicScreens: ScreensDecl | null = null;
  async #publicOptions(): Promise<SigninOptions | null> {
    const options = await this.#signin.options();
    if (options) this.#publicScreens = options.screens ?? null;
    return options;
  }

  async #signInPage(note?: string, go?: string, reason?: string, next?: string): Promise<VNode> {
    const options = await this.#publicOptions();
    return this.#account.signIn(note, go, { providers: this.#signin.buttons(options, next), passwords: options?.passwords, problem: reason ? SIGNIN_NOTES[reason] : undefined });
  }

  // A signed-in page is the frame. Any other page (sign in, setup, an invite,
  // the kernel not answering) gets the plain header with the wordmark.
  async render(route: Route): Promise<VNode> {
    const page = await this.#render(route);
    if (page.kind === "el" && page.attrs.id === "frame") return page;
    return h("div", { class: "plain" }, h("header", { class: "top" }, h("a", { class: "brand", href: "#/" }, "opensignoff")), h("div", { class: "plain-page" }, frameTables(arrange(page, { screens: this.#publicScreens ?? undefined }))));
  }

  async #render(route: Route): Promise<VNode> {
    // Another page, another person: a fold opened on one is closed on the next.
    const place = JSON.stringify(route);
    if (place !== this.#foldsOf) this.#layoutFolds.clear();
    this.#foldsOf = place;
    this.#route = route.kind;
    this.#account.leave(route.kind);
    this.#signin.leave(route.kind);
    this.#business.leave(route.kind);
    this.#contacts.leave(route.kind);
    this.#contact.leave(route.kind);
    this.#sending.leave(route.kind);
    this.#backups.leave(route.kind);
    this.#store.leave(route.kind);
    this.#media.leave(route.kind);
    this.#plugins.leave(route.kind);
    // Data still on its way for the plugin page shown last is not filled in.
    this.#view?.view.leave();
    if (route.kind === "sign-in" || route.kind === "setup" || route.kind === "invite" || route.kind === "recover") {
      // Someone already signed in has no use for these forms: open Home. Any
      // failure to ask (not signed in, network) shows the form.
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
      if (route.kind === "sign-in") return this.#signInPage(undefined, "#/", route.reason);
      if (route.kind !== "invite") await this.#publicOptions();
      if (route.kind === "recover") return this.#signin.recover();
      if (route.kind === "setup") return this.#account.setup();
      const options = await this.#publicOptions();
      return this.#account.acceptInvite({ providers: this.#signin.inviteButtons(options), passwords: options?.passwords, start: (provider, token) => this.#signin.start(provider, token) });
    }
    let me: WorkspaceUser;
    try {
      me = await this.#client.me();
    } catch (err) {
      if (err instanceof KernelApiError && err.status === 401) {
        this.#forget(null);
        // The consent page of an AI app (issue #409): a provider sign-in comes back to it.
        return this.#signInPage("Sign in to continue.", undefined, undefined, route.kind === "authorize" ? `authorize/${route.handle}` : undefined);
      }
      return h("section", {}, h("h1", {}, "opensignoff"), errorBox("Could not reach the kernel API.", [errorMessage(err)]));
    }
    this.#forget(me.id);
    this.#me = me;
    // The menu's kinds and Home's cards, through the client cache (issue
    // #331): read again after a change made here or a short age, so a click
    // or a form's re-render does not ask every plugin for its pages again.
    const data = await loadNavData(this.#client);
    this.#nav = { data: this.#plain ? { ...data, appearance: null } : data };
    const appearance = this.#nav?.data.appearance;
    if (appearance) {
      const key = `${appearance.theme ? (appearance.theme.key ?? appearance.theme.plugin) : ""} ${appearance.kit?.app ? `${appearance.kit.plugin}@${appearance.kit.version}` : ""}`;
      if (this.#themeKey !== undefined && key !== this.#themeKey) this.#themeChanged();
      this.#themeKey = key;
    }
    const nav: NavData = this.#nav?.data ?? EMPTY_NAV;
    setPluginNames(nav.plugins);
    // Issue #331: the page alone is waited for. The approvals badge, the
    // running count and the notices are read beside it, drawn as last read
    // and filled in when the read arrives.
    this.#framing = this.#refreshFrame(me.id);
    const page = await this.#page(route, me);
    const summary = this.#summaryNow;
    // A list that is a tab of another one's marks that one in the menu.
    const under = route.kind === "store" && !route.id ? nav.kinds.find((k) => k.name === route.thingKind) : undefined;
    const current = under ? storeHref(topKind(nav.kinds, under).name) : hashOf(route);
    const frame: MenuFrame = { business: nav.business, waiting: this.#waiting, running: summary ? summary.running : null, session: this.#account.sessionBar(me), closedAreas: this.#areas?.closed() };
    const framed = frameTables(arrange(page, this.#look()));
    return h(
      "div",
      { class: "frame", id: "frame" },
      sidebar(me, nav, current, frame),
      // Shown by menu.ts while the phone's menu is open; a press closes it.
      h("button", { type: "button", class: "scrim", id: "menu-scrim", "aria-label": "Close the menu", hidden: true }),
      // Issue #280: the page is an inset panel that scrolls on its own, the
      // top bar sticky at its top.
      h("div", { class: "col", id: "page" }, topBar(crumbsOf(route, nav, framed, ownAreas(me, nav)), frame, this.#mac), h("div", { class: "content", id: "content" }, this.#noticesNode(), framed)),
    );
  }

  // Issue #331: the approvals waiting (the counts, never the list) and the
  // activity summary (the running count, how many move, this user's notices
  // about work that ended, issue #261), read side by side after the page is
  // drawn. What changed is put in by id (fill or replace; the app has
  // both); a shell with neither shows it at its next render. One that could
  // not be read keeps what was shown.
  async #refreshFrame(userId: string): Promise<void> {
    const [waiting, summary] = await Promise.all([
      Promise.resolve()
        .then(() => this.#client.approvalCounts())
        .then(
          (c) => (typeof c?.counts?.pending === "number" ? c.counts.pending : null),
          () => null,
        ),
      Promise.resolve()
        .then(() => this.#client.activitySummary())
        .catch(() => null),
    ]);
    if (userId !== this.#userId) return;
    const changed: VNode[] = [];
    // Only what shows differently is put in: none and unknown both show no
    // number.
    if (waiting !== null && waiting !== (this.#waiting ?? 0)) {
      changed.push(waitingCount(waiting, "approvals-count"), waitingCount(waiting, "approvals-count-bar"));
    }
    if (waiting !== null) this.#waiting = waiting;
    if (summary) {
      // Poll only while something moves (issue #261).
      if (this.#polls) this.#poller.watch(summary.moving > 0);
      const before = this.#summaryNow;
      this.#summaryNow = summary;
      if ((before?.running ?? 0) !== summary.running) changed.push(runningCount(summary.running, "activity-count"), runningCount(summary.running, "activity-count-bar"));
      if (JSON.stringify(this.#notices) !== JSON.stringify(summary.notices)) {
        this.#notices = summary.notices;
        changed.push(this.#noticesNode());
      }
    }
    const put = this.#fill ?? this.#replace;
    if (put) for (const node of changed) put(node);
  }

  // The frame's reads, as the last render started them. For tests.
  settled(): Promise<void> {
    return this.#framing;
  }

  #noticesNode(): VNode {
    return noticesRegion(this.#notices, async (id) => {
      try {
        await this.#client.dismissNotice(id);
      } catch {
        // It shows again on the next render.
      }
      this.#notices = this.#notices.filter((n) => n.id !== id);
      if (this.#replace) this.#replace(this.#noticesNode());
      else this.#rerender();
    });
  }

  // What a poll read, put in place by id: the badges, the notices, each
  // shown row's status and the Activity list. The rest of the page, a form
  // being typed in included, stays as it is.
  #applyActivity(summary: ActivitySummary, list: readonly ActivityInfo[] | null): void {
    const replace = this.#replace;
    this.#notices = summary.notices;
    this.#summaryNow = summary;
    if (!replace) return this.#rerender();
    replace(runningCount(summary.running, "activity-count"));
    replace(runningCount(summary.running, "activity-count-bar"));
    replace(this.#noticesNode());
    if (!list) return;
    if (this.#route === "store") for (const node of this.#store.activityNodes(list)) replace(node);
    if (this.#route === "activity") replace(this.#activity.list(list));
  }

  // The page is shown again (it was hidden): ask for activity now.
  pageShown(): void {
    if (this.#polls) this.#poller.kick();
  }

  // One poll, as the timer would run it. For tests.
  pollActivity(): Promise<void> {
    return this.#poller.tick();
  }

  // Whether a poll waits on the timer. For tests.
  get polling(): boolean {
    return this.#poller.scheduled;
  }

  async #page(route: Exclude<Route, { kind: PublicRoute }>, me: WorkspaceUser): Promise<VNode> {
    switch (route.kind) {
      case "team":
        return this.#account.team(me);
      case "tokens":
        return this.#account.tokens(me);
      case "signin-settings":
        return this.#signin.settings(me);
      case "profile":
        return this.#signin.profile(me, route.note);
      case "authorize":
        return this.#signin.authorize(me, route.handle);
      // Issue #296: plugins' view modes and panels around the core screens.
      case "contacts":
        return route.tab === "people" ? this.#experiences.list(me, "contacts", undefined, () => this.#contacts.render(me, route.tab)) : this.#contacts.render(me, route.tab);
      case "contact":
        return this.#experiences.detail(me, "contact", undefined, route.id, () => this.#contact.render(me, route.id));
      case "media":
        return route.id ? this.#experiences.detail(me, "file", undefined, route.id, () => this.#media.render(me, route.id)) : this.#experiences.list(me, "media", undefined, () => this.#media.render(me));
      case "business":
        return this.#business.business(me);
      case "sending":
        return this.#sending.render(me);
      case "backups":
        return this.#backups.render(me);
      case "appearance":
        return this.#appearance.render(me);
      case "components":
        return this.#appearance.components();
      case "store": {
        const kindInfo = (this.#nav?.data ?? EMPTY_NAV).kinds.find((x) => x.name === route.thingKind);
        const defaultPanel = kindInfo?.detail?.panel ? `${kindInfo.owner}/${kindInfo.detail.panel}` : undefined;
        return route.id
          ? route.id === "new"
            ? this.#store.edit(me, route.thingKind, route.id)
            : this.#experiences.detail(me, "thing", route.thingKind, route.id, () => this.#store.edit(me, route.thingKind, route.id!), defaultPanel, (panels) => this.#store.edit(me, route.thingKind, route.id!, panels))
          : this.#experiences.list(me, "kind", route.thingKind, () => this.#store.list(me, route.thingKind));
      }
      case "home":
        return this.#home.render(me, (this.#nav?.data ?? EMPTY_NAV).cards);
      case "plugins":
        return this.#plugins.render(me);
      case "catalog":
        return this.#plugins.render(me, "catalog");
      case "plugin":
        return this.#plugin(route.plugin, route.page, me);
      case "menu-page":
        return this.#menuPage(route.plugin, route.page, me);
      case "plugin-settings":
        return this.#pluginSettings(route.plugin, route.page, me);
      case "approvals":
        this.#inbox ??= new ApprovalInbox({ client: this.#client, onChange: this.#rerender, format: this.#format });
        return this.#inbox.render(route.filter);
      case "approval":
        this.#inbox ??= new ApprovalInbox({ client: this.#client, onChange: this.#rerender, format: this.#format });
        return this.#inbox.renderOne(route.id);
      case "activity":
        return this.#activity.render();
      case "not-found":
        return h("section", {}, h("h1", {}, "Page not found"), h("p", {}, h("a", { href: "#/" }, "Back to Home")));
    }
  }

  // What the command palette lists for the person signed in (issue #280):
  // the menu's entries, settings pages and plugin pages they may open, the
  // forms on plugin pages, "New <kind>" for those who may write, and each
  // kind's things by name (the first page of each, read now). Null when
  // nobody is signed in. A list that cannot be read is left out.
  async paletteItems(): Promise<PaletteItem[] | null> {
    const me = this.#me;
    if (!me) return null;
    const nav = this.#nav?.data ?? EMPTY_NAV;
    const writer = me.role === "owner" || me.role === "marketer";
    const items: PaletteItem[] = [
      { group: "Go to", label: "Home", href: "#/" },
      { group: "Go to", label: "Contacts", href: "#/contacts" },
      { group: "Go to", label: "Media", href: "#/media" },
      { group: "Go to", label: "Approvals", href: "#/approvals" },
      { group: "Go to", label: "Activity", href: "#/activity" },
    ];
    for (const area of menuSections(nav, layoutOf(nav))) for (const e of area.entries) items.push({ group: "Go to", label: one(e.label), hint: one(area.label), href: e.href });
    for (const k of nav.kinds.filter((x) => !x.menu || topKind(nav.kinds, x) !== x)) items.push({ group: "Go to", label: one(k.plural), href: storeHref(k.name) });
    for (const area of ownAreas(me, nav)) for (const e of area.entries) items.push({ group: "Go to", label: one(e.label), hint: area.label, href: e.href });
    for (const p of nav.plugins ?? []) items.push({ group: "Go to", label: one(p.displayName), hint: "Plugin", href: `#/plugins/${p.name}` });
    for (const f of nav.forms ?? []) items.push({ group: "Actions", label: one(f.label), hint: `${one(f.page)}, ${one(f.pluginName)}`, href: f.href });
    if (writer) {
      items.push({ group: "Create", label: "New contact", href: "#/contacts" });
      for (const k of nav.kinds) items.push({ group: "Create", label: `New ${one(k.title).toLowerCase()}`, href: storeHref(k.name, "new") });
    }
    const lists = await Promise.all(nav.kinds.map((k) => this.#client.listThings(k.name).then((r) => ({ k, things: r.things }), () => null)));
    for (const l of lists) {
      if (!l) continue;
      for (const t of l.things) {
        const name = t.name && typeof t.name === "object" && (t.name as { kind?: unknown }).kind === "untrusted_text" ? String((t.name as { text: unknown }).text) : String(t.name ?? "");
        items.push({ group: "Items", label: one(name), hint: one(l.k.title), href: storeHref(l.k.name, t.id) });
      }
    }
    return items;
  }

  // The view for a plugin, kept while the route stays on that plugin.
  async pluginView(plugin: string): Promise<PluginView> {
    if (this.#view?.plugin !== plugin) {
      const ui = await this.#client.getPluginUi(plugin);
      this.#view = { plugin, view: new PluginView({ client: this.#client, plugin: ui, onChange: this.#rerender, format: this.#format, fill: this.#fill }) };
    }
    return this.#view.view;
  }

  // A plugin's settings page under Settings (issue #287), for those who see
  // Settings; anyone may still open it on the plugin's own screen.
  async #pluginSettings(plugin: string, page: string, me: WorkspaceUser): Promise<VNode> {
    if (!settingsHref(me)) return h("section", {}, h("h1", {}, "Settings"), h("p", {}, "Settings are for Owners and Marketers."));
    try {
      const shown = await (await this.pluginView(plugin)).renderSettings(page);
      return shown ?? h("section", {}, h("h1", {}, "Page not found"), h("p", {}, h("a", { href: "#/" }, "Back to Home")));
    } catch (err) {
      return h("section", {}, h("h1", {}, plugin), errorBox("Could not load this plugin.", [errorMessage(err)]));
    }
  }

  // A page a plugin put in the menu: its components, or its own code.
  async #menuPage(plugin: string, page: string, me: WorkspaceUser): Promise<VNode> {
    try {
      const shown = (await this.#experiences.page(me, plugin, page)) ?? (await (await this.pluginView(plugin)).renderMenuPage(page));
      return shown ?? h("section", {}, h("h1", {}, "Page not found"), h("p", {}, h("a", { href: "#/" }, "Back to Home")));
    } catch (err) {
      return h("section", {}, h("h1", {}, plugin), errorBox("Could not load this page.", [errorMessage(err)]));
    }
  }

  async #plugin(plugin: string, page: string | undefined, me: WorkspaceUser): Promise<VNode> {
    try {
      return await (await this.pluginView(plugin)).render(page, me);
    } catch (err) {
      return h("section", {}, h("h1", {}, plugin), errorBox("Could not load this plugin.", [errorMessage(err)]));
    }
  }
}
