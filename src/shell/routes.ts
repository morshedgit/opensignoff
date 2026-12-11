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
//   #/contacts                  contacts; Owner: delete on request (issue #163)
//   #/segments                  segments; Owner and Marketer build them (issue #158)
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
import { errorBox, errorMessage } from "./common.ts";
import type { FormatOptions } from "./format.ts";
import { ContactsView } from "./contacts-view.ts";
import { PagesViews } from "./pages-view.ts";
import { PluginView } from "./plugin-view.ts";
import { PluginsHome } from "./plugins-home.ts";
import { HomeView } from "./home-view.ts";
import { EMPTY_NAV, loadNavData, sidebar, type NavData } from "./nav.ts";
import { SegmentsView } from "./segments-view.ts";
import { SendingView } from "./sending-view.ts";
import { AutomationsView } from "./automations-view.ts";
import { CampaignsView } from "./campaigns-view.ts";
import { h, type VNode } from "./vdom.ts";

export type Route =
  | { kind: "home" }
  | { kind: "plugins" }
  | { kind: "plugin"; plugin: string; page?: string }
  | { kind: "approvals"; filter: "pending" | "all" | "requested" }
  | { kind: "team" }
  | { kind: "tokens" }
  | { kind: "pages" }
  | { kind: "contacts" }
  | { kind: "segments" }
  | { kind: "business" }
  | { kind: "sending" }
  | { kind: "automations"; plugin?: string }
  | { kind: "campaigns" }
  | { kind: "campaign"; id: string }
  | { kind: "sign-in" }
  | { kind: "setup" }
  | { kind: "invite" }
  | { kind: "not-found"; hash: string };

const SIMPLE = ["plugins", "team", "tokens", "pages", "contacts", "segments", "campaigns", "sign-in", "setup", "invite"] as const;
const CAMPAIGN_ID = /^[0-9a-f-]{36}$/;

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
  if (parts.length === 1 && (SIMPLE as readonly string[]).includes(parts[0])) return { kind: parts[0] as (typeof SIMPLE)[number] };
  if (parts[0] === "settings" && parts[1] === "business" && parts.length === 2) return { kind: "business" };
  if (parts[0] === "settings" && parts[1] === "sending" && parts.length === 2) return { kind: "sending" };
  if (parts[0] === "automations" && parts.length === 1) return { kind: "automations" };
  if (parts[0] === "automations" && NAME.test(parts[1] ?? "") && parts.length === 2) return { kind: "automations", plugin: parts[1] };
  if (parts[0] === "campaigns" && CAMPAIGN_ID.test(parts[1] ?? "") && parts.length === 2) return { kind: "campaign", id: parts[1] };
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
    case "automations":
      return route.plugin ? "" : "#/automations";
    case "campaign":
      return "";
    case "not-found":
      return "";
    default:
      return `#/${route.kind}`;
  }
}

export type ShellOptions = {
  // Opens a route (sets location.hash in the browser). Without it the shell
  // only re-renders.
  navigate?: (hash: string) => void;
  // location.origin, for the addresses shown with an invite code or an MCP
  // token.
  origin?: string;
};

// Keeps per-view state (form messages, table pages) between re-renders of
// the same route, and starts fresh when the route changes plugin or the
// signed-in user changes.
export class Shell {
  readonly #client: KernelClient;
  readonly #rerender: () => void;
  readonly #format?: FormatOptions;
  readonly #navigate: (hash: string) => void;
  readonly #account: AccountViews;
  #pages: PagesViews;
  #contacts: ContactsView;
  #sending: SendingView;
  #segments: SegmentsView;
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
    this.#pages = new PagesViews({ client, onChange: rerender, format });
    this.#contacts = new ContactsView({ client, onChange: rerender, format });
    this.#sending = new SendingView({ client, onChange: rerender, format });
    this.#segments = new SegmentsView({ client, onChange: rerender, format });
    this.#automations = new AutomationsView({ client, onChange: rerender, format });
    this.#campaigns = new CampaignsView({ client, onChange: rerender, format });
    this.#plugins = new PluginsHome({ client, onChange: rerender, format });
    this.#home = new HomeView({ client, format });
    this.#account = new AccountViews({
      client,
      onChange: rerender,
      format,
      origin: opts.origin,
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

  // Drops every cached view when the signed-in user changes, so the next
  // user never sees the last one's pages, messages or one-time codes.
  #forget(userId: string | null): void {
    if (userId === this.#userId) return;
    this.#userId = userId;
    this.#view = null;
    this.#inbox = null;
    this.#pages = new PagesViews({ client: this.#client, onChange: this.#rerender, format: this.#format });
    this.#contacts = new ContactsView({ client: this.#client, onChange: this.#rerender, format: this.#format });
    this.#sending = new SendingView({ client: this.#client, onChange: this.#rerender, format: this.#format });
    this.#segments = new SegmentsView({ client: this.#client, onChange: this.#rerender, format: this.#format });
    this.#automations = new AutomationsView({ client: this.#client, onChange: this.#rerender, format: this.#format });
    this.#campaigns = new CampaignsView({ client: this.#client, onChange: this.#rerender, format: this.#format });
    this.#plugins = new PluginsHome({ client: this.#client, onChange: this.#rerender, format: this.#format });
    this.#home = new HomeView({ client: this.#client, format: this.#format });
    this.#nav = null;
    this.#account.reset();
  }

  async render(route: Route): Promise<VNode> {
    this.#account.leave(route.kind);
    this.#pages.leave(route.kind);
    this.#contacts.leave(route.kind);
    this.#sending.leave(route.kind);
    this.#segments.leave(route.kind);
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
        return this.render({ kind: "home" });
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
    if (!this.#nav || route.kind === "home" || route.kind === "plugins" || Date.now() - this.#nav.at > NAV_MAX_AGE_MS) this.#nav = { at: Date.now(), data: await loadNavData(this.#client) };
    const nav: NavData = this.#nav?.data ?? EMPTY_NAV;
    const page = await this.#page(route, me, nav);
    return h("div", { class: "layout" }, sidebar(me, nav, hashOf(route)), h("div", { class: "content" }, this.#account.sessionBar(me), page));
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
        return this.#contacts.render(me);
      case "business":
        return this.#pages.business(me);
      case "sending":
        return this.#sending.render(me);
      case "segments":
        return this.#segments.render(me);
      case "automations":
        return route.plugin ? this.#automations.render(me, route.plugin) : this.#automations.index(me, nav.plugins);
      case "campaigns":
        return this.#campaigns.render(me);
      case "campaign":
        return this.#campaigns.renderOne(me, route.id);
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
