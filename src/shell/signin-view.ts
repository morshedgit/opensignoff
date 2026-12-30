// Sign-in providers in the app (issue #375, docs/kernel.md section 37): the
// buttons on the sign-in and invite pages, Profile (link and unlink), Owner
// recovery with the setup token, and Settings, Sign-in (the providers and the
// password switch). Every screen is drawn from what the kernel lists: the
// providers, the presets and the settings form's fields are data, so nothing
// here knows any one provider.
//
// Secrets: the client secret and the setup token are never put back into a
// form after a failed submit, and the kernel never sends a secret back.
import { type KernelClient, type McpTokenInfo, type MySignin, type OAuthConsentInfo, type SigninConfig, type SigninField, type SigninOptions, type SigninPreset, type SigninProvider, type SigninSettings, type WorkspaceUser } from "./client.ts";
import { lines, screen } from "./arrange.ts";
import { errorBox, errorMessages, timeNode } from "./common.ts";
import type { FormatOptions } from "./format.ts";
import { h, hOn, type FormValues, type Child, type VNode } from "./vdom.ts";

export type SigninViewOptions = {
  client: KernelClient;
  onChange: () => void;
  // Opens a provider's sign-in page (location.assign in the browser).
  leave: (url: string) => void;
  onSignedIn: (user: WorkspaceUser, go?: string) => void;
  format?: FormatOptions;
};

type Status = { kind: "ok" | "error"; messages: string[]; keep?: Record<string, string> };
const str = (v: string | boolean | undefined): string => (typeof v === "string" ? v : "");
// What the kernel's Microsoft preset leaves open in its address.
const TENANT = "TENANT-ID";
const ROLE_WORD = { owner: "Owner", marketer: "Marketer", staff: "Staff" } as const;

// What the callback's redirect says (worker/kernel/api.ts), in plain words.
export const SIGNIN_NOTES: Record<string, string> = {
  refused: "That sign-in did not work. Use an account linked to your profile, or one whose confirmed email is the one your Owner added. Or sign in another way.",
  limited: "Too many failed sign-in attempts. Wait a few minutes and try again.",
  taken: "That account is already linked to someone else in this workspace.",
};
export const PROFILE_NOTES: Record<string, { ok: boolean; text: string }> = {
  linked: { ok: true, text: "The account is linked. You can sign in with it from now on." },
  "not-linked": { ok: false, text: "The account was not linked. Try again." },
  taken: { ok: false, text: "That account is already linked to someone else in this workspace." },
  limited: { ok: false, text: "Too many failed sign-in attempts. Wait a few minutes and try again." },
};

function field(form: string, name: string, label: string, attrs: Record<string, string | boolean | undefined>, help?: string): VNode {
  const id = `f-${form}-${name}`;
  return h("div", { class: "field" }, h("label", { for: id }, label), h("input", { id, name, ...attrs }), help ? h("small", { class: "muted" }, help) : null);
}
function statusBox(s: Status | undefined, title: string): VNode | null {
  if (!s) return null;
  return s.kind === "ok" ? h("div", { class: "notice ok", role: "status" }, s.messages.join(" ")) : errorBox(title, s.messages);
}

export class SigninViews {
  readonly #o: SigninViewOptions;
  readonly #status = new Map<string, Status>();
  // The provider form open in Settings: a preset for a new one, or the id of
  // one being changed.
  #editing: { preset: string } | { id: string } | null = null;
  #confirmRemove: string | null = null;
  #confirmPasswordsOff = false;
  #route: string | null = null;

  constructor(o: SigninViewOptions) {
    this.#o = o;
  }

  leave(route: string): void {
    if (route === this.#route) return;
    this.#route = route;
    this.#status.clear();
    this.#editing = null;
    this.#confirmRemove = null;
    this.#confirmPasswordsOff = false;
  }

  reset(): void {
    this.#status.clear();
    this.#editing = null;
    this.#confirmRemove = null;
    this.#confirmPasswordsOff = false;
  }

  // The providers and the password switch for the sign-in page; null when
  // the kernel could not be asked (the password form is shown alone).
  async options(): Promise<SigninOptions | null> {
    try {
      return await this.#o.client.signinOptions();
    } catch {
      return null;
    }
  }

  // ------------------------------------------------------------ buttons

  // One button per enabled provider, for the sign-in page.
  buttons(options: SigninOptions | null, next?: string): VNode | null {
    if (!options || options.providers.length === 0) return null;
    return h(
      "div",
      { class: "buttons", id: "signin-providers" },
      statusBox(this.#status.get("buttons"), "Could not start the sign-in."),
      options.providers.map((p) => hOn("button", { type: "button", id: `signin-with-${p.id}` }, { click: () => this.start(p.id, undefined, next), busy: "Opening…" }, `Sign in with ${p.label}`)),
    );
  }

  // The same, as submit buttons of the invite form, which bring its code.
  inviteButtons(options: SigninOptions | null): VNode | null {
    if (!options || options.providers.length === 0) return null;
    return h(
      "div",
      { class: "buttons", id: "invite-providers" },
      statusBox(this.#status.get("buttons"), "Could not start joining."),
      h("p", { class: "muted" }, options.passwords ? "Or join without a password, with an account you already have:" : "Join with an account you already have:"),
      options.providers.map((p) => h("button", { type: "submit", name: "provider", value: p.id, formnovalidate: "", id: `invite-with-${p.id}` }, `Join with ${p.label}`)),
    );
  }

  async start(providerId: string, inviteToken?: string, next?: string): Promise<void> {
    try {
      const { url } = await (next ? this.#o.client.startSignin(providerId, inviteToken, next) : this.#o.client.startSignin(providerId, inviteToken));
      this.#status.delete("buttons");
      this.#o.leave(url);
    } catch (err) {
      this.#status.set("buttons", { kind: "error", messages: errorMessages(err) });
      this.#o.onChange();
    }
  }

  // ------------------------------------------------------------ profile

  async profile(me: WorkspaceUser, note?: string): Promise<VNode> {
    let mine: MySignin;
    let grants: McpTokenInfo[];
    try {
      [mine, grants] = await Promise.all([this.#o.client.mySignin(), this.#o.client.listMcpGrants()]);
    } catch (err) {
      return h("section", {}, h("h1", {}, "Profile"), errorBox("Could not load your sign-in.", errorMessages(err)));
    }
    const said = note ? PROFILE_NOTES[note] : undefined;
    const linked = new Set(mine.logins.map((l) => l.providerId));
    const unlink = (l: (typeof mine.logins)[number]) => hOn("button", { type: "button", id: `unlink-${l.providerId}` }, { click: () => this.unlink(l.providerId, l.label) }, "Remove");
    const free = mine.providers.filter((p) => !linked.has(p.id));
    return screen("profile", { class: "account", id: "profile" }, {
      title: h("h1", {}, "Profile"),
      person: h("p", {}, h("strong", {}, me.name), ` (${me.email})`),
      _note: said ? h("div", { class: said.ok ? "notice ok" : "notice error", role: said.ok ? "status" : "alert", id: "profile-note" }, said.text) : null,
      _status: statusBox(this.#status.get("profile"), "Could not change your sign-in."),
      ways: [h("h2", {}, "How you sign in"),
      h("p", { class: "muted", id: "profile-password" }, mine.hasPassword ? (mine.passwords ? "With your email and password." : "Password sign-in is turned off for this workspace.") : "You have no password."),
      mine.logins.length
        ? lines("profile", "ways", mine.logins.map((l) => ({ title: l.label, text: l.email ?? "Email not shared", when: ["Linked ", timeNode(l.linkedAt, "datetime", this.#o.format)], tone: "good", id: `login-${l.providerId}`, actions: unlink(l) })), h(
            "table",
            { class: "table card", id: "my-logins" },
            h("thead", {}, h("tr", {}, ["Provider", "Account email", "Linked", ""].map((c) => h("th", { scope: "col" }, c)))),
            h(
              "tbody",
              {},
              mine.logins.map((l) =>
                h(
                  "tr",
                  { id: `login-${l.providerId}` },
                  h("td", {}, l.label),
                  h("td", {}, l.email ?? "Not shared"),
                  h("td", {}, timeNode(l.linkedAt, "datetime", this.#o.format)),
                  h("td", {}, unlink(l)),
                ),
              ),
            ),
          ))
        : h("p", { class: "muted" }, "No sign-in provider is linked.")],
      link: free.length
        ? [
            h("h2", {}, "Link an account"),
            h("p", { class: "muted" }, "After linking, that account signs you in even if its email is not the one here."),
            h(
              "div",
              { class: "buttons", id: "link-providers" },
              free.map((p) => hOn("button", { type: "button", id: `link-${p.id}` }, { click: () => this.link(p.id), busy: "Opening…" }, `Link ${p.label}`)),
            ),
          ]
        : null,
      apps: this.#appsSignedIn(grants.filter((g) => g.revokedAt === null)),
    });
  }

  // Issue #406: the AI apps signed in as you with OAuth, each with Revoke.
  #appsSignedIn(grants: McpTokenInfo[]): (VNode | null)[] {
    const revoke = (g: McpTokenInfo) => hOn("button", { type: "button", class: "danger", id: `revoke-grant-${g.id}` }, { click: () => this.revokeGrant(g) }, "Revoke");
    return [
      h("h2", {}, "AI apps signed in as you"),
      statusBox(this.#status.get("grants"), "Could not revoke."),
      grants.length
        ? lines("profile", "apps", grants.map((g) => ({ title: g.label, text: ["Last used: ", g.lastUsedAt ? timeNode(g.lastUsedAt, "datetime", this.#o.format) : "never"], when: ["Allowed ", timeNode(g.createdAt, "datetime", this.#o.format)], tone: "good", id: `grant-${g.id}`, actions: revoke(g) })), h(
            "table",
            { class: "table card", id: "my-grants" },
            h("thead", {}, h("tr", {}, ["App", "Allowed", "Last used", ""].map((c) => h("th", { scope: "col" }, c)))),
            h(
              "tbody",
              {},
              grants.map((g) =>
                h(
                  "tr",
                  { id: `grant-${g.id}` },
                  h("td", {}, g.label),
                  h("td", {}, timeNode(g.createdAt, "datetime", this.#o.format)),
                  h("td", {}, g.lastUsedAt ? timeNode(g.lastUsedAt, "datetime", this.#o.format) : "Never"),
                  h("td", {}, revoke(g)),
                ),
              ),
            ),
          ))
        : h("p", { class: "muted" }, "None. An AI app that signs in to this workspace as you is listed here, and you can revoke it."),
    ];
  }

  async revokeGrant(g: McpTokenInfo): Promise<void> {
    try {
      await this.#o.client.revokeMcpGrant(g.id);
      this.#status.set("grants", { kind: "ok", messages: [`${g.label} is signed out. It is refused from now on.`] });
    } catch (err) {
      this.#status.set("grants", { kind: "error", messages: errorMessages(err) });
    }
    this.#o.onChange();
  }

  // ------------------------------------------------------------ authorize

  // Issue #406: an AI app asks to act as the signed-in person over MCP
  // (#/authorize/<handle>). Shows which app, where access goes and as whom,
  // with which role; Allow or Deny sends the browser back to the app.
  async authorize(me: WorkspaceUser, handle: string): Promise<VNode> {
    let info: OAuthConsentInfo;
    try {
      info = await this.#o.client.oauthConsent(handle);
    } catch (err) {
      return h("section", { class: "account", id: "authorize" }, h("h1", {}, "Allow an AI app"), errorBox("This sign-in request cannot be used.", errorMessages(err)));
    }
    const role = ROLE_WORD[info.user.role] ?? info.user.role;
    return screen("authorize", { class: "account", id: "authorize" }, {
      title: h("h1", {}, `Allow ${info.clientName} to use this workspace as you?`),
      _status: statusBox(this.#status.get("authorize"), "Could not finish."),
      facts: h(
        "div",
        {},
        h("p", {}, "App: ", h("strong", { id: "authorize-client" }, info.clientName), info.clientDomain ? ` (published by ${info.clientDomain})` : h("small", { class: "muted" }, " (the app gave this name itself; it is not checked)")),
        h("p", {}, "Access goes to: ", h("strong", { id: "authorize-host" }, info.redirectHost)),
        info.redirectIsLoopback ? h("div", { class: "notice error", role: "alert" }, "This sends access to an app on your own computer. Continue only if you just started signing in from it.") : null,
        h("p", {}, "Acts as: ", h("strong", { id: "authorize-user" }, `${info.user.name} (${info.user.email})`), `, ${role}`),
        h(
          "p",
          { class: "muted" },
          `It can do over MCP what a ${role} can do, and nothing more. Anything it asks to send, publish or install waits for a sign-off in the approval inbox; it can never approve. Revoke it any time on your Profile.`,
        ),
      ),
      decision: h(
          "div",
          { class: "buttons" },
          hOn("button", { type: "button", class: "primary", id: "authorize-allow" }, { click: () => this.decide(handle, "allow"), busy: "Allowing…" }, "Allow"),
          hOn("button", { type: "button", id: "authorize-deny" }, { click: () => this.decide(handle, "deny"), busy: "Denying…" }, "Deny"),
        ),
    }, { build: (p) => [p.title, p._status, h("div", { class: "card" }, p.facts, p.decision)] });
  }

  async decide(handle: string, decision: "allow" | "deny"): Promise<void> {
    try {
      const { redirectTo } = await this.#o.client.decideOAuthConsent(handle, decision);
      this.#status.delete("authorize");
      this.#o.leave(redirectTo);
    } catch (err) {
      this.#status.set("authorize", { kind: "error", messages: errorMessages(err) });
      this.#o.onChange();
    }
  }

  async link(providerId: string): Promise<void> {
    try {
      const { url } = await this.#o.client.linkProvider(providerId);
      this.#o.leave(url);
    } catch (err) {
      this.#status.set("profile", { kind: "error", messages: errorMessages(err) });
      this.#o.onChange();
    }
  }

  async unlink(providerId: string, label: string): Promise<void> {
    try {
      await this.#o.client.unlinkProvider(providerId);
      this.#status.set("profile", { kind: "ok", messages: [`${label} is no longer linked.`] });
    } catch (err) {
      this.#status.set("profile", { kind: "error", messages: errorMessages(err) });
    }
    this.#o.onChange();
  }

  // ------------------------------------------------------------ recovery

  async recover(): Promise<VNode> {
    const state = this.#status.get("recover");
    const options = await this.options();
    return screen("recover", { class: "account", id: "recover" }, {
      title: h("h1", {}, "Recover an Owner's sign-in"),
      intro: h(
        "p",
        { class: "muted" },
        "For an Owner who cannot sign in. You need the setup token that npm run setup printed when it installed the workspace. Set a new password (this also turns password sign-in back on and removes your provider links), or link a provider account. Either way your other sessions end and the other Owners are told.",
      ),
      _status: statusBox(state, "Could not recover the sign-in."),
      form: hOn(
        "form",
        { class: "form card", id: "form-recover" },
        { submit: (v) => this.submitRecover(v) },
        field("recover", "token", "Setup token", { type: "password", autocomplete: "one-time-code", required: true }),
        field("recover", "email", "The Owner's email", { type: "email", autocomplete: "username", required: true, value: state?.keep?.email }),
        field("recover", "password", "New password", { type: "password", autocomplete: "new-password" }, "Leave it empty to link a provider instead."),
        h("button", { type: "submit", class: "primary" }, "Set the password and sign in"),
        options?.providers.length ? options.providers.map((p) => h("button", { type: "submit", name: "provider", value: p.id, id: `recover-with-${p.id}` }, `Link ${p.label} instead`)) : null,
      ),
      links: h("p", {}, h("a", { href: "#/sign-in" }, "Back to sign in"), "."),
    }, { build: (p) => h("div", { class: "signin" }, Object.values(p)) });
  }

  async submitRecover(v: FormValues): Promise<void> {
    const keep = { email: str(v.email).trim() };
    const token = str(v.token).trim();
    const provider = str(v.provider);
    const password = str(v.password);
    const problems: string[] = [];
    if (!token) problems.push("Enter the setup token.");
    if (!keep.email) problems.push("Enter the Owner's email.");
    if (!provider && !password) problems.push("Enter a new password, or choose a provider to link.");
    if (problems.length) {
      this.#status.set("recover", { kind: "error", messages: problems, keep });
      return this.#o.onChange();
    }
    try {
      const r = await this.#o.client.recoverSignin(provider ? { token, email: keep.email, provider } : { token, email: keep.email, password });
      this.#status.delete("recover");
      if ("url" in r) this.#o.leave(r.url);
      else this.#o.onSignedIn(r.user, "#/");
    } catch (err) {
      this.#status.set("recover", { kind: "error", messages: errorMessages(err), keep });
      this.#o.onChange();
    }
  }

  // ------------------------------------------------------------ settings

  async settings(me: WorkspaceUser): Promise<VNode> {
    if (me.role !== "owner") return h("section", {}, h("h1", {}, "Sign-in"), h("p", { class: "notice error", role: "alert" }, "Only an Owner can open this page."));
    let s: SigninSettings;
    try {
      s = await this.#o.client.signinSettings();
    } catch (err) {
      return h("section", {}, h("h1", {}, "Sign-in"), errorBox("Could not load the sign-in settings.", errorMessages(err)));
    }
    const editing = this.#editing;
    const state = (p: (typeof s.providers)[number]) => (!p.secretSet ? "No client secret" : p.enabled ? "On" : "Off");
    const controls = (p: (typeof s.providers)[number]): Child[] => [
      hOn("button", { type: "button", id: `edit-${p.id}` }, { click: () => ((this.#editing = { id: p.id }), this.#o.onChange()) }, "Edit"),
      " ",
      hOn("button", { type: "button", id: `toggle-${p.id}` }, { click: () => this.toggle(p) }, p.enabled ? "Turn off" : "Turn on"),
      " ",
      this.#removeControl(p),
    ];
    return screen("sign-in-settings", { class: "account", id: "signin-settings" }, {
      title: h("h1", {}, "Sign-in"),
      intro: h(
        "p",
        { class: "muted" },
        "Let your team sign in with an account they already have. Only people you added on the Team page can sign in, whichever way they use.",
      ),
      _status: statusBox(this.#status.get("settings"), "Could not change the sign-in settings."),
      passwords: [h("h2", {}, "Passwords"),
      h(
        "div",
        { class: "card", id: "password-switch" },
        h("p", {}, s.passwords ? "Password sign-in is allowed." : "Password sign-in is turned off: people sign in only with a provider."),
        h("p", { class: "muted" }, "You can turn it off once every Owner has another way to sign in. An Owner who gets locked out can come back with the setup token, on the sign-in page."),
        this.#passwordSwitch(s),
      )],
      providers: [h("h2", {}, "Other ways to sign in"),
      s.available
        ? null
        : h(
            "p",
            { class: "card", id: "signin-unavailable", role: "status" },
            "Sign-in providers cannot be used on this deploy: it has no app host (APP_HOST) for a provider to send people back to, so no sign-in button is shown. Set the app host (docs/deploy.md section 8), deploy again, and the callback addresses appear here.",
          ),
      s.providers.length
        ? lines("sign-in-settings", "providers", s.providers.map((p) => ({ title: p.label, text: `${state(p)}, ${p.linked} ${p.linked === 1 ? "person" : "people"} linked`, tone: p.secretSet && p.enabled ? "good" : "wait", id: `provider-${p.id}`, actions: controls(p) })), h(
            "table",
            { class: "table card", id: "signin-providers-table" },
            h("thead", {}, h("tr", {}, ["Name", "Status", "People linked", ""].map((c) => h("th", { scope: "col" }, c)))),
            h(
              "tbody",
              {},
              s.providers.map((p) =>
                h(
                  "tr",
                  { id: `provider-${p.id}` },
                  h("td", {}, p.label),
                  h("td", {}, state(p)),
                  h("td", {}, String(p.linked)),
                  h("td", {}, controls(p)),
                ),
              ),
            ),
          ))
        : h("p", { class: "muted" }, "None yet.")],
      form: editing ? this.#form(s, editing) : null,
      add: editing
        ? null
        : [
            h("h2", {}, "Add another way"),
            h(
              "div",
              { class: "buttons", id: "signin-presets" },
              s.presets.map((p) => hOn("button", { type: "button", id: `preset-${p.id}` }, { click: () => ((this.#editing = { preset: p.id }), this.#status.delete("form"), this.#o.onChange()) }, p.custom ? (p.config.kind === "oidc" ? "Another provider" : "Another provider (OAuth 2.0)") : p.label)),
            ),
          ],
    });
  }

  // Turning passwords off names, first, everyone it would leave with no way
  // in: they are invited again and their sessions end.
  #passwordSwitch(s: SigninSettings): VNode {
    if (s.passwords && this.#confirmPasswordsOff && s.strandedIfOff.length) {
      return h(
        "div",
        { class: "confirm", id: "passwords-off-confirm" },
        h("p", {}, `${s.strandedIfOff.length === 1 ? "This person has" : `These ${s.strandedIfOff.length} people have`} no linked provider, so they could no longer sign in. They will be invited again: their sessions and MCP tokens end, and you make each a new invite code on the Team page to join with a provider.`),
        h("ul", { id: "passwords-off-people" }, s.strandedIfOff.map((u) => h("li", {}, `${u.name} (${u.email}), ${u.role}`))),
        hOn("button", { type: "button", class: "danger", id: "passwords-off-now" }, { click: () => ((this.#confirmPasswordsOff = false), this.setPasswords(false)) }, "Turn off password sign-in"),
        hOn("button", { type: "button", id: "passwords-off-cancel" }, { click: () => ((this.#confirmPasswordsOff = false), this.#o.onChange()) }, "Cancel"),
      );
    }
    const click = () => {
      if (s.passwords && s.strandedIfOff.length) {
        this.#confirmPasswordsOff = true;
        return this.#o.onChange();
      }
      return this.setPasswords(!s.passwords);
    };
    return hOn("button", { type: "button", id: "password-switch-button" }, { click }, s.passwords ? "Turn off password sign-in" : "Allow password sign-in");
  }

  #removeControl(p: SigninProvider): VNode {
    if (this.#confirmRemove !== p.id) return hOn("button", { type: "button", class: "danger", id: `remove-${p.id}` }, { click: () => ((this.#confirmRemove = p.id), this.#o.onChange()) }, "Remove");
    return h(
      "div",
      { class: "confirm" },
      h("span", {}, `${p.label} is removed with its client secret. The ${p.linked === 1 ? "person" : `${p.linked} people`} who linked it can no longer sign in with it; anyone left with no way to sign in is invited again, and you make them a new invite code on the Team page.`),
      hOn("button", { type: "button", class: "danger", id: `remove-now-${p.id}` }, { click: () => this.remove(p) }, "Remove now"),
      hOn("button", { type: "button", id: `remove-cancel-${p.id}` }, { click: () => ((this.#confirmRemove = null), this.#o.onChange()) }, "Cancel"),
    );
  }

  // What only this person can give comes first: the two values the provider
  // hands out, and a value a preset leaves open (Microsoft's directory, any
  // other provider's address). What the kernel already knows for a provider is
  // sent as it is and never shown; the rest is folded, for a developer.
  #form(s: SigninSettings, editing: { preset: string } | { id: string }): VNode {
    const current = "id" in editing ? s.providers.find((p) => p.id === editing.id) : undefined;
    const preset: SigninPreset | undefined = s.presets.find((p) => p.id === ("preset" in editing ? editing.preset : editing.id));
    const named = preset && !preset.custom ? preset : undefined;
    const state = this.#status.get("form");
    const config: SigninConfig = current?.config ?? preset?.config ?? { kind: "oidc" };
    const keep = (k: string, fallback = "") => state?.keep?.[k] ?? fallback;
    // A free one, so the address shown is the one it will have.
    const free = ["sso", ...Array.from({ length: 98 }, (_, i) => `sso-${i + 2}`)].find((x) => !s.providers.some((p) => p.id === x)) ?? "sso";
    const shortName = keep("id", named?.id ?? free);
    const callback = current ? current.callbackUrl : (s.callbackPattern?.replace("{id}", shortName || free) ?? null);
    const trust = state?.keep ? state.keep.trustEmails === "yes" : (current?.trustEmails ?? preset?.trustEmails ?? false);
    const fields = s.fields.filter((f) => f.kinds.includes(config.kind));
    // A preset's address with a part only this business knows.
    const tenant = named?.config.issuer?.includes(TENANT) ? (config.issuer ?? "").replace(/^https:\/\/[^/]+\//, "").replace(/\/v2\.0$/, "").replace(TENANT, "") : null;
    // Everything a named provider's preset fills in is folded; another
    // provider's required addresses are asked for.
    const asked = named ? [] : fields.filter((f) => f.required);
    const folded = fields.filter((f) => !asked.includes(f) && !(tenant !== null && f.key === "issuer"));
    const name = current?.label ?? named?.label ?? "the provider";
    return h(
      "div",
      { class: "card", id: "signin-provider-form" },
      h("h2", {}, current ? `Change ${current.label}` : named ? `Sign in with ${named.label}` : "Another provider"),
      current ? null : h("h3", {}, `1. Set it up at ${name}`),
      preset?.note && !current ? h("p", { class: "muted", id: "preset-note" }, preset.note) : null,
      h("p", { id: "callback-address" }, "Address to paste there: ", callback ? h("code", {}, callback) : "none until this app has its own address"),
      current ? null : h("h3", {}, "2. Bring back what it gives you"),
      statusBox(state, "Could not save."),
      hOn(
        "form",
        { class: "form", id: "form-signin-provider" },
        { submit: (v) => this.save(v, config.kind, current, tenant !== null ? named : undefined) },
        tenant !== null ? field("signin-provider", "tenant", "Directory (tenant) ID", { type: "text", autocomplete: "off", required: true, value: keep("tenant", tenant) }, "On the overview page of your registration.") : null,
        asked.map((f) => this.#configField(f, keep(f.key, config[f.key] ?? ""))),
        field("signin-provider", "clientId", "Client ID", { type: "text", required: true, autocomplete: "off", value: keep("clientId", current?.clientId ?? "") }),
        field("signin-provider", "clientSecret", "Client secret", { type: "password", autocomplete: "off", required: !current }, current ? "Leave it empty to keep the one saved. Changing an address needs it again." : "Kept locked away and never shown again."),
        h(
          "details",
          { class: "field", id: "signin-more" },
          h("summary", {}, "Details for your developer"),
          field("signin-provider", "label", "Name on the button", { type: "text", autocomplete: "off", value: keep("label", current?.label ?? named?.label ?? "Single sign-on") }),
          current ? null : field("signin-provider", "id", "Short name", { type: "text", autocomplete: "off", value: shortName || free }, "Part of the address to paste at the provider. It cannot be changed later."),
          folded.map((f) => this.#configField(f, keep(f.key, config[f.key] ?? ""))),
          h(
            "div",
            { class: "field check" },
            h("input", { id: "f-signin-provider-trustEmails", name: "trustEmails", type: "checkbox", checked: trust }),
            h("label", { for: "f-signin-provider-trustEmails" }, "Trust this provider's confirmed emails"),
            h("small", { class: "muted" }, "On: someone you invited can sign in when the provider confirms their email. Off: they link the account first, from their invite or Profile."),
          ),
        ),
        h("button", { type: "submit", class: "primary" }, current ? "Save" : "Turn on"),
        " ",
        hOn("button", { type: "button", id: "signin-form-cancel" }, { click: () => ((this.#editing = null), this.#status.delete("form"), this.#o.onChange()) }, "Cancel"),
      ),
    );
  }

  #configField(f: SigninField, value: string): VNode {
    const id = `f-signin-provider-${f.key}`;
    if (f.options) {
      return h(
        "div",
        { class: "field" },
        h("label", { for: id }, f.label),
        h("select", { id, name: f.key }, f.options.map((o) => h("option", { value: o.value, selected: (value || f.options![0].value) === o.value }, o.label))),
        h("small", { class: "muted" }, f.help),
      );
    }
    return field("signin-provider", f.key, f.label, { type: "text", autocomplete: "off", required: !!f.required, value }, f.help);
  }

  async save(v: FormValues, kind: "oidc" | "oauth2", current?: SigninProvider, tenantOf?: SigninPreset): Promise<void> {
    const values: Record<string, string> = {};
    for (const [k, x] of Object.entries(v)) if (typeof x === "string" && k !== "clientSecret") values[k] = x.trim();
    const { label = "", id = "", clientId = "", tenant = "", ...rest } = values;
    if (tenantOf) rest.issuer = (tenantOf.config.issuer ?? "").replace(TENANT, tenant);
    const config: Record<string, string> = { kind };
    for (const [k, x] of Object.entries(rest)) if (x !== "") config[k] = x;
    const secret = str(v.clientSecret);
    const trustEmails = v.trustEmails === true;
    values.trustEmails = trustEmails ? "yes" : "no";
    try {
      if (current) await this.#o.client.updateSigninProvider(current.id, { label, clientId, trustEmails, config: config as SigninConfig, ...(secret ? { clientSecret: secret } : {}) });
      else await this.#o.client.addSigninProvider({ label, clientId, trustEmails, config: config as SigninConfig, clientSecret: secret, ...(id ? { id } : {}) });
      this.#editing = null;
      this.#status.delete("form");
      this.#status.set("settings", { kind: "ok", messages: [current ? `${label} is saved.` : `${label} is on. Its button is on the sign-in page.`] });
    } catch (err) {
      this.#status.set("form", { kind: "error", messages: errorMessages(err), keep: values });
    }
    this.#o.onChange();
  }

  async toggle(p: SigninProvider): Promise<void> {
    await this.#settingsCall(() => this.#o.client.updateSigninProvider(p.id, { enabled: !p.enabled }), p.enabled ? `${p.label} is turned off.` : `${p.label} is turned on.`);
  }

  async remove(p: SigninProvider): Promise<void> {
    this.#confirmRemove = null;
    this.#confirmPasswordsOff = false;
    await this.#settingsCall(() => this.#o.client.removeSigninProvider(p.id), `${p.label} is removed.`);
  }

  async setPasswords(on: boolean): Promise<void> {
    await this.#settingsCall(() => this.#o.client.setPasswordSignin(on), on ? "Password sign-in is allowed." : "Password sign-in is turned off.");
  }

  async #settingsCall(fn: () => Promise<unknown>, done: string): Promise<void> {
    try {
      await fn();
      this.#status.set("settings", { kind: "ok", messages: [done] });
    } catch (err) {
      this.#status.set("settings", { kind: "error", messages: errorMessages(err) });
    }
    this.#o.onChange();
  }
}
