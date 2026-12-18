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
import type { Copy, CopyOutcome } from "./clipboard.ts";
import { errorBox, errorMessages, timeNode } from "./common.ts";
import { formatValue, type FormatOptions } from "./format.ts";
import { h, hOn, type Attrs, type FormValues, type VNode } from "./vdom.ts";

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

export class AccountViews {
  readonly #o: AccountOptions;
  readonly #forms = new Map<string, FormState>();
  // Shown once: cleared by "Done", by leaving the page, and on sign-out.
  #shownInvite: Invite | null = null;
  #shownToken: { token: string; info: McpTokenInfo; userLabel: string } | null = null;
  // What the last Copy button on the token card did. It goes with the card.
  #copyNote: { what: Copied; outcome: CopyOutcome | "by-hand" } | null = null;
  #confirmRevoke: string | null = null;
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
    return h(
      "section",
      { class: "account" },
      h("h1", {}, "Sign in"),
      note ? h("p", { class: "muted" }, note) : null,
      o.problem ? h("div", { class: "notice error", role: "alert", id: "signin-problem" }, o.problem) : null,
      statusBox(state, "Could not sign in."),
      o.providers ?? null,
      passwords
        ? hOn(
            "form",
            { class: "form card", id: "form-sign-in" },
            { submit: (v) => this.submitSignIn(v, go) },
            field("sign-in", "email", "Email", { type: "email", autocomplete: "username", required: true, value: state?.keep?.email }),
            field("sign-in", "password", "Password", { type: "password", autocomplete: "current-password", required: true }),
            h("button", { type: "submit", class: "primary" }, "Sign in"),
          )
        : h("p", { class: "muted", id: "passwords-off" }, "Password sign-in is turned off for this workspace."),
      h("p", {}, "First time here? ", h("a", { href: "#/setup" }, "Set up the workspace"), "."),
      h("p", {}, "Have an invite code? ", h("a", { href: "#/invite" }, "Join the workspace"), "."),
      h("p", {}, "An Owner who cannot sign in? ", h("a", { href: "#/recover" }, "Recover with the setup token"), "."),
    );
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
    return h(
      "section",
      { class: "account" },
      h("h1", {}, "Set up the workspace"),
      h(
        "p",
        { class: "muted" },
        "This creates the first Owner. It works only once, while the workspace has no users. You need the setup token that npm run setup printed when it installed the workspace.",
      ),
      statusBox(state, "Could not set up the workspace."),
      hOn(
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
      h("p", {}, "Already set up? ", h("a", { href: "#/sign-in" }, "Sign in"), "."),
    );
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
    return h(
      "section",
      { class: "account" },
      h("h1", {}, "Join the workspace"),
      h("p", { class: "muted" }, passwords ? "Paste the invite code the workspace Owner gave you and choose a password. The code works once." : "Paste the invite code the workspace Owner gave you. The code works once."),
      statusBox(state, "Could not accept the invite."),
      hOn(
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
      h("p", {}, "Already joined? ", h("a", { href: "#/sign-in" }, "Sign in"), "."),
    );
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
    return h(
      "section",
      { class: "account" },
      h("h1", {}, "Team"),
      this.#shownInvite ? this.#inviteCard(this.#shownInvite) : null,
      statusBox(this.#forms.get("team"), "Could not make a new invite code."),
      statusBox(this.#forms.get("disable"), "Could not disable the user."),
      statusBox(this.#forms.get("enable"), "Could not enable the user."),
      h(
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
              h("td", {}, u.disabled ? "Disabled" : u.active ? "Active" : "Invited, has not set a password yet"),
              h(
                "td",
                {},
                u.disabled ? this.#enableControl(u) : null,
                u.disabled || u.active
                  ? null
                  : hOn("form", { id: `reinvite-${u.id}` }, { submit: () => this.reissue(u) }, h("button", { type: "submit" }, "New invite code")),
                // The kernel refuses disabling yourself; the button is only hidden here.
                u.disabled || u.id === me.id ? null : this.#disableControl(u),
              ),
            ),
          ),
        ),
      ),
      h("h2", {}, "Invite someone"),
      h(
        "p",
        { class: "muted" },
        "Owner: everything, including this page, MCP tokens and every approval. Marketer and Staff: use the plugins, and approve only the sign-offs addressed to them. Marketers can also upload files, and over MCP preview plugins and request sign-offs.",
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
      ),
    );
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
        `${u.name} will be able to sign in again with their existing password, or with a new invite code if they never set one. Their old sessions and MCP tokens stay ended; make new MCP tokens on the MCP tokens page.`,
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
    if (me.role !== "owner") return ownerOnly("MCP tokens");
    let tokens: McpTokenInfo[];
    let users: WorkspaceUser[];
    try {
      [tokens, users] = await Promise.all([this.#o.client.listMcpTokens(), this.#o.client.listUsers()]);
    } catch (err) {
      return h("section", {}, h("h1", {}, "MCP tokens"), errorBox("Could not load the tokens.", errorMessages(err)));
    }
    const byId = new Map(users.map((u) => [u.id, u]));
    const who = (id: string) => {
      const u = byId.get(id);
      return u ? `${u.name} (${u.email})` : id;
    };
    const active = users.filter((u) => u.active);
    const newState = this.#forms.get("new-token");
    // Each date is a `time` element, so a cell keeps it on one line.
    const when = (v: string | null) => (v ? timeNode(v, "datetime", this.#o.format) : "Never");
    return h(
      "section",
      { class: "account" },
      h("h1", {}, "MCP tokens"),
      h(
        "p",
        { class: "muted" },
        "A token lets an AI client (Claude Code, claude.ai or the Claude desktop app) use this workspace as one person, with that person's role. Anything it asks to send, publish or install still waits for a sign-off: in the approval inbox, or from the AI client itself if you let the token approve.",
      ),
      h(
        "p",
        { class: "muted", id: "oauth-note" },
        `An AI app that signs in instead (ChatGPT, or Claude without a token) needs only the address ${this.#mcpUrl()}: the person signs in here and allows it, and it acts as them. Those sign-ins are listed here too, marked "Signed in"; they never may approve.`,
      ),
      this.#shownToken ? this.#tokenCard(this.#shownToken) : null,
      statusBox(this.#forms.get("tokens"), "Could not change the token."),
      h("p", { class: "muted", id: "may-approve-note" }, `May approve: ${MAY_APPROVE_HINT}`),
      tokens.length
        ? h(
            "table",
            { class: "table card", id: "tokens" },
            h("thead", {}, h("tr", {}, ["Label", "Acts as", "Created", "Last used", "Status", "May approve", ""].map((c) => h("th", { scope: "col" }, c)))),
            h(
              "tbody",
              {},
              tokens.map((t) =>
                h(
                  "tr",
                  { id: `token-${t.id}` },
                  h("td", {}, t.label, t.clientId ? h("small", { class: "muted" }, " Signed in") : null),
                  h("td", {}, who(t.userId)),
                  h("td", {}, when(t.createdAt)),
                  h("td", {}, when(t.lastUsedAt)),
                  h("td", {}, t.revokedAt ? ["Revoked ", when(t.revokedAt)] : "Active"),
                  h(
                    "td",
                    {},
                    t.mayApprove ? "Yes " : "No ",
                    t.revokedAt || t.clientId
                      ? null
                      : hOn("button", { type: "button", id: `approve-switch-${t.id}` }, { click: () => this.setMayApprove(t, !t.mayApprove) }, t.mayApprove ? "Turn off" : "Turn on"),
                  ),
                  h("td", {}, t.revokedAt ? null : this.#revokeControl(t)),
                ),
              ),
            ),
          )
        : h("p", { class: "muted" }, "No tokens yet."),
      h("h2", {}, "Create a token"),
      statusBox(newState, "Could not create the token."),
      active.length
        ? hOn(
            "form",
            { class: "form card", id: "form-new-token" },
            { submit: (v) => this.submitToken(v, users) },
            h(
              "div",
              { class: "field" },
              h("label", { for: "f-new-token-userId" }, "Acts as"),
              h(
                "select",
                { id: "f-new-token-userId", name: "userId" },
                active.map((u) => h("option", { value: u.id, selected: (newState?.keep?.userId ?? me.id) === u.id }, `${u.name} (${u.email}), ${ROLE_LABEL[u.role] ?? u.role}`)),
              ),
            ),
            field("new-token", "label", "Label", { type: "text", autocomplete: "off", required: true, placeholder: "Claude on my laptop", value: newState?.keep?.label }, "So you can tell your tokens apart, for example the app and the computer it is on."),
            h(
              "div",
              { class: "field check" },
              h("label", { for: "f-new-token-mayApprove" }, h("input", { type: "checkbox", id: "f-new-token-mayApprove", name: "mayApprove", checked: newState?.keep?.mayApprove === "yes" }), " May approve from the AI client"),
              h("small", { class: "muted" }, "Off unless you tick it. See the note above."),
            ),
            h("button", { type: "submit", class: "primary" }, "Create token"),
          )
        : h("p", { class: "muted" }, "No active users."),
    );
  }

  #revokeControl(t: McpTokenInfo): VNode {
    if (this.#confirmRevoke !== t.id) {
      return hOn("button", { type: "button", class: "danger", id: `revoke-${t.id}` }, { click: () => ((this.#confirmRevoke = t.id), this.#o.onChange()) }, "Revoke");
    }
    return h(
      "div",
      { class: "confirm" },
      h("span", {}, "Any AI client using this token is refused from now on."),
      hOn("button", { type: "button", class: "danger", id: `revoke-now-${t.id}` }, { click: () => this.revoke(t) }, "Revoke now"),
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
    const keep = { userId: str(v.userId), label: str(v.label).trim(), mayApprove: v.mayApprove === true ? "yes" : "" };
    if (!keep.userId || !keep.label) {
      this.#forms.set("new-token", { kind: "error", messages: [keep.userId ? "Enter a label." : "Choose who the token acts as."], keep });
      return this.#o.onChange();
    }
    const epoch = this.#epoch;
    try {
      const r = await this.#o.client.createMcpToken(keep.userId, keep.label, keep.mayApprove === "yes");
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

  async setMayApprove(t: McpTokenInfo, on: boolean): Promise<void> {
    try {
      await this.#o.client.setMcpTokenMayApprove(t.id, on);
      this.#forms.set("tokens", { kind: "ok", messages: [on ? `An AI client with token "${t.label}" may now approve.` : `Token "${t.label}" may no longer approve; it gets the inbox link instead.`] });
    } catch (err) {
      this.#forms.set("tokens", { kind: "error", messages: errorMessages(err) });
    }
    this.#o.onChange();
  }

  async revoke(t: McpTokenInfo): Promise<void> {
    try {
      await this.#o.client.revokeMcpToken(t.id);
      this.#forms.set("tokens", { kind: "ok", messages: [`Token "${t.label}" is revoked. Any AI client using it is refused from now on.`] });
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
  "the AI client asks its user yes or no and that answer decides, but opensignoff cannot tell who answered. Anything that holds the token can approve whatever the person's role may decide. Off, the client gets the link to the approval inbox instead.";

function ownerOnly(title: string): VNode {
  return h("section", {}, h("h1", {}, title), h("p", { class: "notice error", role: "alert" }, "Only an Owner can open this page."));
}
