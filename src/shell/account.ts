// Sign-in, first-run setup, accepting an invite, the team page and MCP
// tokens (issue #29). Every call goes through the kernel API that already
// existed (docs/kernel.md section 2, docs/mcp.md section 2); nothing here is
// enforced only in the shell.
//
// Secrets: the shell never puts a password, setup token, invite code or MCP
// token back into a form after a failed submit (only email and name are
// kept), never writes one to the console, the URL or browser storage, and
// shows an invite code or an MCP token only until the person clicks "Done"
// or leaves the page. The kernel returns each of them once and keeps only a
// hash, so after that it cannot be shown again.
//
// One exception the person asks for (issue #214): "Copy token" on the token
// card puts the shown MCP token on the clipboard, inside that click and
// nowhere else. The token is read from memory when the button is pressed; it
// is never an attribute of the page, and the note about the copy never
// repeats it.
import { KernelApiError, type Invite, type KernelClient, type McpTokenInfo, type Role, type WorkspaceUser } from "./client.ts";
import { lines, screen } from "./arrange.ts";
import type { Copy, CopyOutcome } from "./clipboard.ts";
import { errorBox, errorMessages, Folds, timeNode } from "./common.ts";
import { formatValue, type FormatOptions } from "./format.ts";
import { h, hOn, type Attrs, type Child, type FormValues, type VNode } from "./vdom.ts";

// The kernel's own minimum (worker/kernel/identity.ts PASSWORD_MIN). The
// shell checks it first so the person gets the message before a request.
export const PASSWORD_MIN = 12;

export const ROLE_LABEL: Record<Role, string> = { owner: "Owner", marketer: "Marketer", staff: "Staff" };
const ROLES: readonly Role[] = ["staff", "marketer", "owner"];

type FormState = { kind: "ok" | "error"; messages: string[]; keep?: Record<string, string> };

export type AccountOptions = {
  client: KernelClient;
  // Re-render the current route.
  onChange: () => void;
  // A session was created (sign-in, setup, accepted invite). `go` is the
  // route to open next; without it the current route is rendered again.
  onSignedIn: (user: WorkspaceUser, go?: string) => void;
  onSignedOut: () => void;
  // The site's origin (location.origin), for the addresses shown next to an
  // invite code or an MCP token. Left out in tests.
  origin?: string;
  // Copies a shown value from inside a click (clipboard.ts, issue #214).
  // Without it the Copy buttons say to copy by hand.
  copy?: Copy;
  format?: FormatOptions;
};

// What the token card's Copy buttons copy, and the element that shows each.
type Copied = "token" | "address";
const COPY_SHOWN: Record<Copied, { id: string; word: string }> = { token: { id: "new-token", word: "token" }, address: { id: "mcp-address", word: "address" } };

const str = (v: string | boolean | undefined): string => (typeof v === "string" ? v : "");

function field(form: string, name: string, label: string, attrs: Attrs, help?: string): VNode {
  const id = `f-${form}-${name}`;
  return h("div", { class: "field" }, h("label", { for: id }, label), h("input", { id, name, ...attrs }), help ? h("small", { class: "muted" }, help) : null);
}

function statusBox(state: FormState | undefined, title: string): VNode | null {
  if (!state) return null;
  if (state.kind === "ok") return h("div", { class: "notice ok", role: "status" }, state.messages.join(" "));
  return errorBox(title, state.messages);
}

// Problems with a new password and its repeat, before any request.
function newPasswordProblems(password: string, again: string): string[] {
  if (password.length < PASSWORD_MIN) return [`Use a password of at least ${PASSWORD_MIN} characters.`];
  if (password !== again) return ["The two passwords are not the same."];
  return [];
}

const appMay = (t: McpTokenInfo): string => `${t.mayBuild === false ? "Daily work only" : "Daily work, and building plugins"}${t.mayApprove ? ". It may approve for you" : ""}.`;

export class AccountViews {
  readonly #o: AccountOptions;
  readonly #forms = new Map<string, FormState>();
  // Shown once: cleared by "Done", by leaving the page, and on sign-out.
  #shownInvite: Invite | null = null;
  #shownToken: { token: string; info: McpTokenInfo; userLabel: string } | null = null;
  // What the last Copy button on the token card did. It goes with the card.
  #copyNote: { what: Copied; outcome: CopyOutcome | "by-hand" } | null = null;
  #confirmRevoke: string | null = null;
  readonly #folds = new Folds();
  #confirmDisable: string | null = null;
  #confirmEnable: string | null = null;
  // Bumped when the person leaves the page or the signed-in user changes. A
  // request that finishes after that drops its one-time result instead of
  // holding it in memory.
  #epoch = 0;
  #route: string | null = null;

  constructor(o: AccountOptions) {
    this.#o = o;
  }

  // Called by the shell on every render with the route being shown: one-time
  // codes and messages do not survive leaving their page.
  leave(route: string): void {
    if (route !== this.#route) this.#epoch++;
    this.#route = route;
    if (route !== "team") {
      this.#shownInvite = null;
      this.#confirmDisable = null;
      this.#confirmEnable = null;
      this.#forms.delete("invite-user");
      this.#forms.delete("team");
      this.#forms.delete("disable");
      this.#forms.delete("enable");
    }
    if (route !== "tokens") {
      this.#shownToken = null;
      this.#copyNote = null;
      this.#confirmRevoke = null;
      this.#forms.delete("new-token");
      this.#forms.delete("tokens");
    }
    if (route === "setup" || route === "invite") this.#forms.delete("sign-in");
    if (route !== "setup") this.#forms.delete("setup");
    if (route !== "invite") this.#forms.delete("accept-invite");
  }

  // Everything the shell holds for the last user. Called on sign-in and
  // sign-out.
  reset(): void {
    this.#epoch++;
    this.#forms.clear();
    this.#shownInvite = null;
    this.#shownToken = null;
    this.#copyNote = null;
    this.#confirmRevoke = null;
    this.#confirmDisable = null;
    this.#confirmEnable = null;
  }

  // ------------------------------------------------------------ sign-in

  // `go`: the route to open after signing in. Left out when the form stands
  // in for a page that needs a session, so that page renders next.
  // Issue #375: `providers` is a button per sign-in provider (signin-view.ts),
  // `passwords` false hides the password form, `problem` is how a provider
  // sign-in that came back ended.
  signIn(note?: string, go?: string, o: { providers?: VNode | null; passwords?: boolean; problem?: string } = {}): VNode {
    const state = this.#forms.get("sign-in");
    const passwords = o.passwords ?? true;
    return screen("sign-in", { class: "account" }, {
      title: h("h1", {}, "Sign in"),
      note: note ? h("p", { class: "muted" }, note) : null,
      _problem: o.problem ? h("div", { class: "notice error", role: "alert", id: "signin-problem" }, o.problem) : null,
      _status: statusBox(state, "Could not sign in."),
      providers: o.providers ?? null,
      password: passwords
        ? hOn(
            "form",
            { class: "form", id: "form-sign-in" },
            { submit: (v) => this.submitSignIn(v, go) },
            field("sign-in", "email", "Email", { type: "email", autocomplete: "username", required: true, value: state?.keep?.email }),
            field("sign-in", "password", "Password", { type: "password", autocomplete: "current-password", required: true }),
            h("button", { type: "submit", class: "primary" }, "Sign in"),
          )
        : h("p", { class: "muted", id: "passwords-off" }, "Password sign-in is turned off for this workspace."),
      links: h(
        "div",
        { class: "signin-links" },
        h("p", {}, "Have an invite code? ", h("a", { href: "#/invite" }, "Join the workspace"), "."),
        h("p", {}, "First time here? ", h("a", { href: "#/setup" }, "Set up the workspace"), "."),
        h("p", {}, "An Owner who cannot sign in? ", h("a", { href: "#/recover" }, "Recover with the setup token"), "."),
      ),
    }, {
      // One card in the middle of the page: the other account first, then the
      // password, with a line between them.
      build: (p) => h("div", { class: "signin" }, h("div", { class: "card signin-card" }, p.title, p.note, p._problem, p._status, p.providers, p.providers && passwords ? h("p", { class: "signin-or" }, h("span", {}, "or")) : null, p.password), p.links),
    });
  }

  async submitSignIn(v: FormValues, go?: string): Promise<void> {
    const email = str(v.email).trim();
    const password = str(v.password);
    if (!email || !password) {
      this.#forms.set("sign-in", { kind: "error", messages: ["Enter your email and password."], keep: { email } });
      return this.#o.onChange();
    }
    try {
      const user = await this.#o.client.login(email, password);
      this.#forms.delete("sign-in");
      this.#o.onSignedIn(user, go);
    } catch (err) {
      this.#forms.set("sign-in", { kind: "error", messages: errorMessages(err), keep: { email } });
      this.#o.onChange();
    }
  }

  // ------------------------------------------------------------ first Owner

  setup(): VNode {
    const state = this.#forms.get("setup");
    return screen("setup", { class: "account" }, {
      title: h("h1", {}, "Set up the workspace"),
      intro: h(
        "p",
        { class: "muted" },
        "This creates the first Owner. It works only once, while the workspace has no users. You need the setup token that npm run setup printed when it installed the workspace.",
      ),
      _status: statusBox(state, "Could not set up the workspace."),
      form: hOn(
        "form",
        { class: "form card", id: "form-setup" },
        { submit: (v) => this.submitSetup(v) },
        field("setup", "token", "Setup token", { type: "password", autocomplete: "one-time-code", required: true }),
        field("setup", "name", "Your name", { type: "text", autocomplete: "name", required: true, value: state?.keep?.name }),
        field("setup", "email", "Your email", { type: "email", autocomplete: "username", required: true, value: state?.keep?.email }, "You sign in with this email."),
        field("setup", "password", "New password", { type: "password", autocomplete: "new-password", required: true }, `At least ${PASSWORD_MIN} characters.`),
        field("setup", "password2", "New password again", { type: "password", autocomplete: "new-password", required: true }),
        h("button", { type: "submit", class: "primary" }, "Create the Owner"),
      ),
      links: h("p", {}, "Already set up? ", h("a", { href: "#/sign-in" }, "Sign in"), "."),
    }, { build: (p) => h("div", { class: "signin" }, Object.values(p)) });
  }

  async submitSetup(v: FormValues): Promise<void> {
    const keep = { name: str(v.name).trim(), email: str(v.email).trim() };
    const token = str(v.token).trim();
    const problems: string[] = [];
    if (!token) problems.push("Enter the setup token.");
    if (!keep.name) problems.push("Enter your name.");
    if (!keep.email) problems.push("Enter your email.");
    problems.push(...newPasswordProblems(str(v.password), str(v.password2)));
    if (problems.length) {
      this.#forms.set("setup", { kind: "error", messages: problems, keep });
      return this.#o.onChange();
    }
    try {
      const user = await this.#o.client.setup({ token, name: keep.name, email: keep.email, password: str(v.password) });
      this.#forms.delete("setup");
      this.#o.onSignedIn(user, "#/");
    } catch (err) {
      this.#forms.set("setup", { kind: "error", messages: errorMessages(err), keep });
      this.#o.onChange();
    }
  }

  // ------------------------------------------------------------ invite

  // Issue #375: `providers` are submit buttons (name "provider") that join
  // through a provider instead of a password; `start` opens that provider.
  acceptInvite(o: { providers?: VNode | null; passwords?: boolean; start?: (provider: string, token: string) => Promise<void> } = {}): VNode {
    const state = this.#forms.get("accept-invite");
    const passwords = o.passwords ?? true;
    this.#startProvider = o.start;
    return screen("join", { class: "account" }, {
      title: h("h1", {}, "Join the workspace"),
      intro: h("p", { class: "muted" }, passwords ? "Paste the invite code the workspace Owner gave you and choose a password. The code works once." : "Paste the invite code the workspace Owner gave you. The code works once."),
      _status: statusBox(state, "Could not accept the invite."),
      form: hOn(
        "form",
        { class: "form card", id: "form-accept-invite" },
        { submit: (v) => this.submitAcceptInvite(v) },
        field("accept-invite", "token", "Invite code", { type: "text", autocomplete: "off", required: true }),
        passwords
          ? [
              field("accept-invite", "password", "New password", { type: "password", autocomplete: "new-password", required: true }, `At least ${PASSWORD_MIN} characters.`),
              field("accept-invite", "password2", "New password again", { type: "password", autocomplete: "new-password", required: true }),
              h("button", { type: "submit", class: "primary" }, "Create password and sign in"),
            ]
          : null,
        o.providers ?? null,
      ),
      links: h("p", {}, "Already joined? ", h("a", { href: "#/sign-in" }, "Sign in"), "."),
    }, { build: (p) => h("div", { class: "signin" }, Object.values(p)) });
  }
  #startProvider: ((provider: string, token: string) => Promise<void>) | undefined;

  async submitAcceptInvite(v: FormValues): Promise<void> {
    const token = str(v.token).trim();
    const provider = str(v.provider);
    if (provider && this.#startProvider) {
      if (!token) {
        this.#forms.set("accept-invite", { kind: "error", messages: ["Paste the invite code."] });
        return this.#o.onChange();
      }
      this.#forms.delete("accept-invite");
      return this.#startProvider(provider, token);
    }
    const problems = token ? [] : ["Paste the invite code."];
    problems.push(...newPasswordProblems(str(v.password), str(v.password2)));
    if (problems.length) {
      this.#forms.set("accept-invite", { kind: "error", messages: problems });
      return this.#o.onChange();
    }
    try {
      const user = await this.#o.client.acceptInvite(token, str(v.password));
      this.#forms.delete("accept-invite");
      this.#o.onSignedIn(user, "#/");
    } catch (err) {
      this.#forms.set("accept-invite", { kind: "error", messages: errorMessages(err) });
      this.#o.onChange();
    }
  }

  // ------------------------------------------------------------ session bar

  sessionBar(me: WorkspaceUser): VNode {
    const state = this.#forms.get("sign-out");
    return h(
      "div",
      // The foot of the menu (issue #210).
      { class: "who", id: "session" },
      h("span", {}, "Signed in as ", h("strong", {}, me.name), ` (${me.email}), ${ROLE_LABEL[me.role] ?? me.role}`),
      h("a", { href: "#/profile", id: "profile-link" }, "Profile"),
      hOn("button", { type: "button", id: "sign-out" }, { click: () => this.signOut() }, "Sign out"),
      state ? statusBox(state, "Could not sign out.") : null,
    );
  }

  async signOut(): Promise<void> {
    try {
      await this.#o.client.logout();
    } catch (err) {
      // 401: the session had already ended, so the person is signed out.
      if (!(err instanceof KernelApiError && err.status === 401)) {
        this.#forms.set("sign-out", { kind: "error", messages: errorMessages(err) });
        return this.#o.onChange();
      }
    }
    this.reset();
    this.#o.onSignedOut();
  }

  // ------------------------------------------------------------ team

  async team(me: WorkspaceUser): Promise<VNode> {
    if (me.role !== "owner") return ownerOnly("Team");
    let users: WorkspaceUser[];
    try {
      users = await this.#o.client.listUsers();
    } catch (err) {
      return h("section", {}, h("h1", {}, "Team"), errorBox("Could not load the team.", errorMessages(err)));
    }
    const inviteState = this.#forms.get("invite-user");
    const controls = (u: (typeof users)[number]): Child[] => [
      u.disabled ? this.#enableControl(u) : null,
      u.disabled || u.active
        ? null
        : hOn("form", { id: `reinvite-${u.id}` }, { submit: () => this.reissue(u) }, h("button", { type: "submit" }, "New invite code")),
      // The kernel refuses disabling yourself; the button is only hidden here.
      u.disabled || u.id === me.id ? null : this.#disableControl(u),
    ];
    const state = (u: (typeof users)[number]) => (u.disabled ? "Disabled" : u.active ? "Active" : "Invited, has not set a password yet");
    return screen("team", { class: "account" }, {
      title: h("h1", {}, "Team"),
      _invite: this.#shownInvite ? this.#inviteCard(this.#shownInvite) : null,
      _team: statusBox(this.#forms.get("team"), "Could not make a new invite code."),
      _disable: statusBox(this.#forms.get("disable"), "Could not disable the user."),
      _enable: statusBox(this.#forms.get("enable"), "Could not enable the user."),
      people: lines("team", "people", users.map((u) => ({ title: `${u.name}${u.id === me.id ? " (you)" : ""}`, text: `${u.email}, ${ROLE_LABEL[u.role] ?? u.role}. ${state(u)}`, tone: u.disabled ? "bad" : u.active ? "good" : "wait", id: `user-${u.id}`, actions: controls(u) })), h(
        "table",
        { class: "table card", id: "users" },
        h("thead", {}, h("tr", {}, ["Name", "Email", "Role", "Status", ""].map((c) => h("th", { scope: "col" }, c)))),
        h(
          "tbody",
          {},
          users.map((u) =>
            h(
              "tr",
              { id: `user-${u.id}` },
              h("td", {}, u.name, u.id === me.id ? " (you)" : ""),
              h("td", {}, u.email),
              h("td", {}, ROLE_LABEL[u.role] ?? u.role),
              h("td", {}, state(u)),
              h("td", {}, controls(u)),
            ),
          ),
        ),
      )),
      invite: [h("h2", {}, "Invite someone"),
      h(
        "p",
        { class: "muted" },
        "An Owner can do everything. Marketers and Staff use the plugins and approve only what is addressed to them; Marketers can also add files.",
      ),
      statusBox(inviteState, "Could not invite."),
      hOn(
        "form",
        { class: "form card", id: "form-invite-user" },
        { submit: (v) => this.submitInvite(v) },
        field("invite-user", "name", "Name", { type: "text", autocomplete: "off", required: true, value: inviteState?.keep?.name }),
        field("invite-user", "email", "Email", { type: "email", autocomplete: "off", required: true, value: inviteState?.keep?.email }),
        h(
          "div",
          { class: "field" },
          h("label", { for: "f-invite-user-role" }, "Role"),
          h(
            "select",
            { id: "f-invite-user-role", name: "role" },
            ROLES.map((r) => h("option", { value: r, selected: (inviteState?.keep?.role ?? "staff") === r }, ROLE_LABEL[r])),
          ),
        ),
        h("button", { type: "submit", class: "primary" }, "Create invite code"),
      )],
    });
  }

  #inviteCard(inv: Invite): VNode {
    const page = `${this.#o.origin ?? ""}/#/invite`;
    return h(
      "div",
      { class: "card one-time", id: "shown-invite", role: "status" },
      h("h2", {}, `Invite code for ${inv.user.name} (${inv.user.email})`),
      h("p", {}, "Send them both lines below, for example in a password manager or a private message. The code works once and stops working on ", formatValue(inv.expiresAt, "datetime", this.#o.format), ". It is shown only now."),
      h("dl", { class: "meta" }, h("dt", {}, "Page to open"), h("dd", {}, h("code", {}, page)), h("dt", {}, "Invite code"), h("dd", {}, h("pre", { class: "secret", id: "invite-code" }, inv.inviteToken))),
      hOn("button", { type: "button", id: "hide-invite" }, { click: () => ((this.#shownInvite = null), this.#o.onChange()) }, "Done, hide the code"),
    );
  }

  async submitInvite(v: FormValues): Promise<void> {
    const keep = { name: str(v.name).trim(), email: str(v.email).trim(), role: str(v.role) };
    const problems: string[] = [];
    if (!keep.name) problems.push("Enter a name.");
    if (!keep.email) problems.push("Enter an email.");
    if (!ROLES.includes(keep.role as Role)) problems.push("Choose a role.");
    if (problems.length) {
      this.#forms.set("invite-user", { kind: "error", messages: problems, keep });
      return this.#o.onChange();
    }
    const epoch = this.#epoch;
    try {
      const invite = await this.#o.client.inviteUser({ name: keep.name, email: keep.email, role: keep.role as Role });
      if (epoch !== this.#epoch) return;
      this.#shownInvite = invite;
      this.#forms.delete("invite-user");
    } catch (err) {
      if (epoch !== this.#epoch) return;
      this.#forms.set("invite-user", { kind: "error", messages: errorMessages(err), keep });
    }
    this.#o.onChange();
  }

  async reissue(u: WorkspaceUser): Promise<void> {
    const epoch = this.#epoch;
    try {
      const invite = await this.#o.client.reissueInvite(u.id);
      if (epoch !== this.#epoch) return;
      this.#shownInvite = invite;
      this.#forms.delete("team");
    } catch (err) {
      if (epoch !== this.#epoch) return;
      this.#forms.set("team", { kind: "error", messages: errorMessages(err) });
    }
    this.#o.onChange();
  }

  #disableControl(u: WorkspaceUser): VNode {
    if (this.#confirmDisable !== u.id) {
      return hOn("button", { type: "button", class: "danger", id: `disable-${u.id}` }, { click: () => ((this.#confirmDisable = u.id), this.#o.onChange()) }, "Disable");
    }
    return h(
      "div",
      { class: "confirm" },
      h("span", {}, `${u.name} is signed out everywhere, cannot sign in again, and every MCP token for them stops working. An Owner can enable them again later; their sessions and tokens stay ended.`),
      hOn("button", { type: "button", class: "danger", id: `disable-now-${u.id}` }, { click: () => this.disable(u) }, "Disable now"),
      hOn("button", { type: "button", id: `disable-cancel-${u.id}` }, { click: () => ((this.#confirmDisable = null), this.#o.onChange()) }, "Cancel"),
    );
  }

  #enableControl(u: WorkspaceUser): VNode {
    if (this.#confirmEnable !== u.id) {
      return hOn("button", { type: "button", id: `enable-${u.id}` }, { click: () => ((this.#confirmEnable = u.id), this.#o.onChange()) }, "Enable");
    }
    return h(
      "div",
      { class: "confirm" },
      h(
        "span",
        {},
        `${u.name} will be able to sign in again with their existing password, or with a new invite code if they never set one. Their old sessions and AI apps stay ended; connect their AI apps again on the AI apps page.`,
      ),
      hOn("button", { type: "button", class: "primary", id: `enable-now-${u.id}` }, { click: () => this.enable(u) }, "Enable now"),
      hOn("button", { type: "button", id: `enable-cancel-${u.id}` }, { click: () => ((this.#confirmEnable = null), this.#o.onChange()) }, "Cancel"),
    );
  }

  async enable(u: WorkspaceUser): Promise<void> {
    try {
      const r = await this.#o.client.enableUser(u.id);
      this.#forms.set("enable", {
        kind: "ok",
        messages: [r.active ? `${u.name} is enabled and can sign in with their existing password.` : `${u.name} is enabled but has no password yet. Use New invite code to let them set one.`],
      });
    } catch (err) {
      this.#forms.set("enable", { kind: "error", messages: errorMessages(err) });
    }
    this.#confirmEnable = null;
    this.#o.onChange();
  }

  async disable(u: WorkspaceUser): Promise<void> {
    try {
      const r = await this.#o.client.disableUser(u.id);
      const tokens = r.tokensRevoked === 1 ? "1 MCP token" : `${r.tokensRevoked} MCP tokens`;
      this.#forms.set("disable", { kind: "ok", messages: [`${u.name} is disabled. They were signed out and ${tokens} for them ${r.tokensRevoked === 1 ? "was" : "were"} revoked.`] });
      if (this.#shownInvite?.user.id === u.id) this.#shownInvite = null;
    } catch (err) {
      this.#forms.set("disable", { kind: "error", messages: errorMessages(err) });
    }
    this.#confirmDisable = null;
    this.#o.onChange();
  }

  // ------------------------------------------------------------ MCP tokens

  async tokens(me: WorkspaceUser): Promise<VNode> {
    if (me.role !== "owner") return ownerOnly("AI apps");
    let tokens: McpTokenInfo[];
    let users: WorkspaceUser[];
    try {
      [tokens, users] = await Promise.all([this.#o.client.listMcpTokens(), this.#o.client.listUsers()]);
    } catch (err) {
      return h("section", {}, h("h1", {}, "AI apps"), errorBox("Could not load the tokens.", errorMessages(err)));
    }
    const byId = new Map(users.map((u) => [u.id, u]));
    const who = (id: string) => {
      const u = byId.get(id);
      return u ? `${u.name} (${u.email})` : id;
    };
    const active = users.filter((u) => u.active);
    const newState = this.#forms.get("new-token");
    const live = tokens.filter((t) => !t.revokedAt);
    const ended = tokens.filter((t) => t.revokedAt);
    // Each date is a `time` element, so a cell keeps it on one line.
    const when = (v: string | null) => (v ? timeNode(v, "datetime", this.#o.format) : "Never");
    return screen("ai-apps", { class: "account" }, {
      title: h("h1", {}, "AI apps"),
      intro: h("p", { class: "muted" }, "Apps such as Claude and ChatGPT that work here for you. Whatever they send, publish or install still waits for approval."),
      _token: this.#shownToken ? this.#tokenCard(this.#shownToken) : null,
      _status: statusBox(this.#forms.get("tokens"), "Could not change the app."),
      connect: this.#folds.node(
        "connect-app",
        "Connect an app",
        [
          h("h2", {}, "Sign in from the app"),
          h("p", { id: "oauth-note" }, "In Claude or ChatGPT, add a connector with the address ", h("code", {}, this.#mcpUrl()), " and sign in when it asks. The app then acts as you."),
          h("h2", {}, "Or use a token"),
          h("p", { class: "muted" }, "For an app that can't sign in, such as Claude Code on a server."),
          statusBox(newState, "Could not create the token."),
          active.length ? this.#tokenForm(me, active, users, newState?.keep) : h("p", { class: "muted" }, "No active users."),
        ],
        { button: true, open: newState !== undefined },
      ),
      apps: live.length ? lines("ai-apps", "apps", live.map((t) => ({ title: t.label, text: this.#appSaid(t, who(t.userId), when), tone: "good", id: `token-${t.id}`, actions: this.#appChange(t, when) })), h("ul", { class: "app-list", id: "tokens" }, live.map((t) => this.#appItem(t, who(t.userId), when)))) : h("p", { class: "muted" }, "No app is connected yet."),
      ended: ended.length ? this.#folds.node("tokens-ended", ended.length === 1 ? "1 app you disconnected" : `${ended.length} apps you disconnected`, lines("ai-apps", "ended", ended.map((t) => ({ title: t.label, text: who(t.userId), when: ["Disconnected ", when(t.revokedAt)], id: `token-${t.id}` })), h("ul", {}, ended.map((t) => h("li", { id: `token-${t.id}` }, t.label, h("small", { class: "muted" }, " ", who(t.userId), ", disconnected ", when(t.revokedAt))))))) : null,
    });
  }

  // One app: what it is, when it was last here and what it may do. What an
  // Owner changes about it is folded.
  #appItem(t: McpTokenInfo, who: string, when: (v: string | null) => Child): VNode {
    return h(
      "li",
      { id: `token-${t.id}`, class: "card step" },
      h("strong", {}, t.label),
      h("p", { class: "muted" }, this.#appUsed(t, who, when)),
      h("p", {}, appMay(t)),
      this.#appChange(t, when),
    );
  }

  #appUsed(t: McpTokenInfo, who: string, when: (v: string | null) => Child): Child[] {
    return ["As ", who, t.lastUsedAt ? [", last used ", when(t.lastUsedAt)] : ", never used", "."];
  }

  #appSaid(t: McpTokenInfo, who: string, when: (v: string | null) => Child): Child[] {
    return [this.#appUsed(t, who, when), " ", appMay(t)];
  }

  #appChange(t: McpTokenInfo, when: (v: string | null) => Child): VNode {
    return this.#folds.node(
      `app-change-${t.id}`,
      "Change or disconnect",
      [
        h("p", {}, t.mayBuild === false ? "It is not shown the tools that build plugins." : "You approve every plugin it builds."),
        hOn("button", { type: "button", id: `build-switch-${t.id}` }, { click: () => this.setMayBuild(t, t.mayBuild === false) }, t.mayBuild === false ? "Allow building" : "Daily work only"),
        t.clientId ? null : [h("p", { class: t.mayApprove ? "warn" : "muted" }, MAY_APPROVE_HINT), hOn("button", { type: "button", id: `approve-switch-${t.id}` }, { click: () => this.setMayApprove(t, !t.mayApprove) }, t.mayApprove ? "Stop it approving" : "Let it approve for me")],
        h("p", { class: "muted small" }, t.clientId ? "Signed in " : "Token made ", when(t.createdAt), "."),
        this.#revokeControl(t),
      ],
      { open: this.#confirmRevoke === t.id },
    );
  }

  #tokenForm(me: WorkspaceUser, active: readonly WorkspaceUser[], users: WorkspaceUser[], keep: Record<string, string> | undefined): VNode {
    return hOn(
      "form",
      { class: "form", id: "form-new-token" },
      { submit: (v) => this.submitToken(v, users) },
      field("new-token", "label", "Name", { type: "text", autocomplete: "off", required: true, placeholder: "Claude on my laptop", value: keep?.label }),
      h(
        "div",
        { class: "field" },
        h("label", { for: "f-new-token-userId" }, "Acts as"),
        h(
          "select",
          { id: "f-new-token-userId", name: "userId" },
          active.map((u) => h("option", { value: u.id, selected: (keep?.userId ?? me.id) === u.id }, `${u.name}, ${ROLE_LABEL[u.role] ?? u.role} (${u.email})`)),
        ),
      ),
      h("div", { class: "field check" }, h("input", { type: "checkbox", id: "f-new-token-mayBuild", name: "mayBuild", checked: keep?.mayBuild !== "no" }), h("label", { for: "f-new-token-mayBuild" }, "May build and change plugins"), h("small", { class: "muted" }, "Off: daily work only. You approve every plugin either way.")),
      h("div", { class: "field check" }, h("input", { type: "checkbox", id: "f-new-token-mayApprove", name: "mayApprove", checked: keep?.mayApprove === "yes" }), h("label", { for: "f-new-token-mayApprove" }, "May approve for you"), h("small", { class: "muted", id: "may-approve-note" }, MAY_APPROVE_HINT)),
      h("button", { type: "submit", class: "primary" }, "Create the token"),
    );
  }

  #revokeControl(t: McpTokenInfo): VNode {
    if (this.#confirmRevoke !== t.id) {
      return hOn("button", { type: "button", class: "danger", id: `revoke-${t.id}` }, { click: () => ((this.#confirmRevoke = t.id), this.#o.onChange()) }, "Disconnect");
    }
    return h(
      "div",
      { class: "confirm" },
      h("span", {}, "It can do nothing here from now on."),
      hOn("button", { type: "button", class: "danger", id: `revoke-now-${t.id}` }, { click: () => this.revoke(t) }, "Disconnect now"),
      hOn("button", { type: "button", id: `revoke-cancel-${t.id}` }, { click: () => ((this.#confirmRevoke = null), this.#o.onChange()) }, "Cancel"),
    );
  }

  // The address an AI client connects to.
  #mcpUrl(): string {
    return `${this.#o.origin ?? ""}/mcp`;
  }

  #tokenCard(shown: { token: string; info: McpTokenInfo; userLabel: string }): VNode {
    const note = this.#copyNote;
    const word = note ? COPY_SHOWN[note.what].word : "";
    return h(
      "div",
      { class: "card one-time", id: "shown-token", role: "status" },
      h("h2", {}, `New token "${shown.info.label}" for ${shown.userLabel}`),
      h("p", {}, h("strong", {}, "Copy it now."), " It is shown only this once: the server keeps only a fingerprint of it. Store it in your password manager."),
      h("pre", { class: "secret", id: "new-token" }, shown.token),
      // Issue #214. Neither button carries the value: it is read when pressed.
      h(
        "p",
        { class: "copy-buttons" },
        hOn("button", { type: "button", id: "copy-token" }, { click: () => this.copyShown("token") }, "Copy token"),
        " ",
        hOn("button", { type: "button", id: "copy-address" }, { click: () => this.copyShown("address") }, "Copy address"),
      ),
      note
        ? h(
            "p",
            { class: note.outcome === "copied" ? "notice ok" : "notice", id: "copy-note" },
            note.outcome === "copied"
              ? `The ${word} is copied.`
              : note.outcome === "selected"
                ? `Your browser did not allow copying, so the ${word} is selected instead. Copy it by hand.`
                : `Copying is not available here. Select the ${word} and copy it by hand.`,
          )
        : null,
      h(
        "dl",
        { class: "meta" },
        h("dt", {}, "Server address"),
        h("dd", {}, h("code", { id: "mcp-address" }, this.#mcpUrl())),
        h("dt", {}, "Header"),
        h("dd", {}, h("code", {}, "Authorization: Bearer "), "followed by the token"),
      ),
      // The steps in the words of Claude's own dialog (its connector
      // documentation, read 2026-12-11; docs/mcp.md section 6).
      h("h3", {}, "Add it to Claude"),
      h(
        "ol",
        { class: "steps", id: "token-steps" },
        h("li", {}, "In Claude, open Customize, then Connectors, and add a custom connector."),
        h("li", {}, "Paste the server address."),
        h("li", {}, 'For "Sign-in method", choose "API key".'),
        h("li", {}, 'For "Send as", choose "Authorization: Bearer".'),
        h("li", {}, "Paste the token alone, without the word Bearer."),
      ),
      // The dialog's other form: the person types the header's name and its
      // whole value there, so the word Bearer is theirs to type.
      h("p", { id: "token-steps-headers" }, 'Where the dialog has "Request headers" instead: the header name is ', h("code", {}, "Authorization"), " and the value is ", h("code", {}, "Bearer "), "followed by the token. The value is sent exactly as typed."),
      h("p", { class: "muted" }, "Another AI client: give it the server address, and send the token in the header shown above."),
      hOn("button", { type: "button", id: "hide-token" }, { click: () => ((this.#shownToken = null), (this.#copyNote = null), this.#o.onChange()) }, "Done, hide the token"),
    );
  }

  // Public so tests can drive it the same way the DOM applier does. The copy
  // starts before the first await here, so it runs inside the person's
  // click. The token goes to the clipboard and nowhere else.
  async copyShown(what: Copied): Promise<void> {
    const shown = this.#shownToken;
    if (!shown) return;
    const epoch = this.#epoch;
    const copy = this.#o.copy;
    let outcome: CopyOutcome | "by-hand" = "by-hand";
    if (copy) {
      try {
        outcome = await copy(what === "token" ? shown.token : this.#mcpUrl(), COPY_SHOWN[what].id);
      } catch {
        outcome = "by-hand";
      }
    }
    // The card may be gone by now (Done, another page, signed out).
    if (epoch !== this.#epoch || this.#shownToken !== shown) return;
    this.#copyNote = { what, outcome };
    this.#o.onChange();
  }

  async submitToken(v: FormValues, users: WorkspaceUser[]): Promise<void> {
    const keep = { userId: str(v.userId), label: str(v.label).trim(), mayApprove: v.mayApprove === true ? "yes" : "", mayBuild: v.mayBuild === false ? "no" : "" };
    if (!keep.userId || !keep.label) {
      this.#forms.set("new-token", { kind: "error", messages: [keep.userId ? "Enter a label." : "Choose who the token acts as."], keep });
      return this.#o.onChange();
    }
    const epoch = this.#epoch;
    try {
      const r = await this.#o.client.createMcpToken(keep.userId, keep.label, keep.mayApprove === "yes", keep.mayBuild !== "no");
      if (epoch !== this.#epoch) return;
      const u = users.find((x) => x.id === r.info.userId);
      this.#shownToken = { token: r.token, info: r.info, userLabel: u ? `${u.name} (${u.email})` : r.info.userId };
      this.#copyNote = null;
      this.#confirmRevoke = null;
      this.#forms.delete("new-token");
      this.#forms.delete("tokens");
    } catch (err) {
      if (epoch !== this.#epoch) return;
      this.#forms.set("new-token", { kind: "error", messages: errorMessages(err), keep });
    }
    this.#o.onChange();
  }

  async setMayBuild(t: McpTokenInfo, on: boolean): Promise<void> {
    try {
      await this.#o.client.setMcpTokenMayBuild(t.id, on);
      this.#forms.set("tokens", { kind: "ok", messages: [on ? `"${t.label}" may now build and change plugins. You still approve each one.` : `"${t.label}" is for daily work only now.`] });
    } catch (err) {
      this.#forms.set("tokens", { kind: "error", messages: errorMessages(err) });
    }
    this.#o.onChange();
  }

  async setMayApprove(t: McpTokenInfo, on: boolean): Promise<void> {
    try {
      await this.#o.client.setMcpTokenMayApprove(t.id, on);
      this.#forms.set("tokens", { kind: "ok", messages: [on ? `"${t.label}" may now approve for you.` : `"${t.label}" may no longer approve. It gives you a link to Approvals instead.`] });
    } catch (err) {
      this.#forms.set("tokens", { kind: "error", messages: errorMessages(err) });
    }
    this.#o.onChange();
  }

  async revoke(t: McpTokenInfo): Promise<void> {
    try {
      await this.#o.client.revokeMcpToken(t.id);
      this.#forms.set("tokens", { kind: "ok", messages: [`"${t.label}" is disconnected. It can do nothing here from now on.`] });
      // The shown token is gone too if it was this one.
      if (this.#shownToken?.info.id === t.id) {
        this.#shownToken = null;
        this.#copyNote = null;
      }
    } catch (err) {
      this.#forms.set("tokens", { kind: "error", messages: errorMessages(err) });
    }
    this.#confirmRevoke = null;
    this.#o.onChange();
  }
}

// The approve switch, said plainly (docs/mcp.md section 5).
const MAY_APPROVE_HINT =
  "The app asks yes or no in its own chat, and that answer decides. We cannot tell who answered: whoever can use the app can approve whatever the person it acts as may. Off, it gives a link to Approvals instead.";

function ownerOnly(title: string): VNode {
  return h("section", {}, h("h1", {}, title), h("p", { class: "notice error", role: "alert" }, "Only an Owner can open this page."));
}
