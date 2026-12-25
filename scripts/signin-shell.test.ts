// Issue #375: the app's sign-in provider screens (src/shell/signin-view.ts
// and the sign-in and invite pages in account.ts), drawn from what the
// kernel lists, with a hand-built client in place of the kernel.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { KernelApiError, type KernelClient, type SigninSettings, type WorkspaceUser } from "../src/shell/client.ts";
import { parseHash, Shell } from "../src/shell/routes.ts";
import { SigninViews } from "../src/shell/signin-view.ts";
import { findAll, textContent, type VElement, type VNode } from "../src/shell/vdom.ts";

const byId = (page: VNode, id: string): VElement | undefined => findAll(page, (e) => e.attrs.id === id)[0];
const owner: WorkspaceUser = { id: "u1", email: "owner@example.com", name: "Owner", role: "owner", createdAt: "2026-12-01T00:00:00Z", active: true, disabled: false };

function signedOut(over: Partial<Record<keyof KernelClient, unknown>> = {}) {
  const calls: unknown[][] = [];
  const client = {
    me: async () => {
      throw new KernelApiError(401, "auth.required", "Sign in first.");
    },
    signinOptions: async () => ({ passwords: true, providers: [{ id: "github", label: "GitHub" }, { id: "google", label: "Google" }] }),
    startSignin: async (...a: unknown[]) => (calls.push(["startSignin", ...a]), { url: "https://id.example.com/authorize?x=1" }),
    ...over,
  } as unknown as KernelClient;
  const left: string[] = [];
  const shell = new Shell(client, () => {}, undefined, { leave: (url) => void left.push(url) });
  return { shell, calls, left };
}

describe("sign-in providers in the app", () => {
  test("the sign-in page has a button per enabled provider, which opens the provider", async () => {
    const { shell, calls, left } = signedOut();
    const page = await shell.render(parseHash("#/sign-in"));
    assert.ok(byId(page, "form-sign-in"));
    const button = byId(page, "signin-with-github")!;
    assert.equal(textContent(button), "Sign in with GitHub");
    assert.ok(byId(page, "signin-with-google"));
    await button.on.click!();
    assert.deepEqual(calls, [["startSignin", "github", undefined]]);
    assert.deepEqual(left, ["https://id.example.com/authorize?x=1"]);
  });

  test("issue #409: on the consent page the provider buttons ask to come back to it; on the sign-in page they do not", async () => {
    const { shell, calls } = signedOut();
    const handle = "h".repeat(24);
    const page = await shell.render(parseHash(`#/authorize/${handle}`));
    await byId(page, "signin-with-github")!.on.click!();
    assert.deepEqual(calls, [["startSignin", "github", undefined, `authorize/${handle}`]]);
  });

  test("a refused provider sign-in comes back with one plain message; passwords off hides the form", async () => {
    const { shell } = signedOut({ signinOptions: async () => ({ passwords: false, providers: [{ id: "github", label: "GitHub" }] }) });
    const page = await shell.render(parseHash("#/sign-in/refused"));
    assert.match(textContent(byId(page, "signin-problem")!), /did not work/);
    assert.equal(byId(page, "form-sign-in"), undefined);
    assert.ok(byId(page, "passwords-off"));
    assert.deepEqual(parseHash("#/sign-in/anything-else"), { kind: "not-found", hash: "#/sign-in/anything-else" });
  });

  test("without an answer about providers the password form is shown alone", async () => {
    const { shell } = signedOut({ signinOptions: async () => Promise.reject(new Error("offline")) });
    const page = await shell.render(parseHash("#/sign-in"));
    assert.ok(byId(page, "form-sign-in"));
    assert.equal(byId(page, "signin-providers"), undefined);
  });

  test("an invite can be accepted with a provider: the code goes with it, no password needed", async () => {
    const { shell, calls, left } = signedOut();
    const page = await shell.render(parseHash("#/invite"));
    const form = byId(page, "form-accept-invite")!;
    assert.ok(byId(page, "invite-with-google"));
    await form.on.submit!({ token: " the-code ", provider: "google" }, {});
    assert.deepEqual(calls, [["startSignin", "google", "the-code"]]);
    assert.equal(left.length, 1);
  });

  test("a second provider of one's own starts with a free short name, in its address too", async () => {
    const used = { id: "sso", label: "Work", config: { kind: "oidc", issuer: "https://id.example.com" }, clientId: "c", trustEmails: false, enabled: true, secretSet: true, linked: 0, callbackUrl: "https://app.example.com/api/signin/sso/callback" };
    const settings = { passwords: true, providers: [used], presets: [{ id: "custom", label: "Custom", custom: true, trustEmails: false, note: "", config: { kind: "oidc" } }], fields: [], available: true, callbackPattern: "https://app.example.com/api/signin/{id}/callback", strandedIfOff: [] } as unknown as SigninSettings;
    const view = new SigninViews({ client: { signinSettings: async () => settings } as unknown as KernelClient, onChange: () => {}, leave: () => {}, onSignedIn: () => {} });
    await byId(await view.settings(owner), "preset-custom")!.on.click!();
    const page = await view.settings(owner);
    assert.equal(byId(page, "f-signin-provider-id")!.attrs.value, "sso-2");
    assert.ok(textContent(byId(page, "callback-address")!).includes("/signin/sso-2/callback"));
  });

  test("Settings, Sign-in: one form from the kernel's fields; the secret is sent once and never shown", async () => {
    const settings: SigninSettings = {
      passwords: true,
      providers: [{ id: "google", label: "Google", config: { kind: "oidc", issuer: "https://accounts.google.com" }, clientId: "cid", trustEmails: true, enabled: true, secretSet: true, linked: 2, callbackUrl: "https://app.example.com/api/signin/google/callback" }],
      presets: [
        { id: "github", label: "GitHub", trustEmails: true, note: "Make an OAuth app.", config: { kind: "oauth2", authorizeUrl: "https://a.example.com/auth", tokenUrl: "https://a.example.com/token", userUrl: "https://a.example.com/user", subjectField: "id" } },
      ],
      fields: [
        { key: "issuer", kinds: ["oidc"], label: "Issuer address", help: "", required: true },
        { key: "authorizeUrl", kinds: ["oauth2"], label: "Sign-in page address", help: "", required: true },
        { key: "tokenUrl", kinds: ["oauth2"], label: "Token address", help: "", required: true },
        { key: "userUrl", kinds: ["oauth2"], label: "Account details address", help: "", required: true },
        { key: "subjectField", kinds: ["oauth2"], label: "Account id field", help: "", required: true },
      ],
      available: true,
      callbackPattern: "https://app.example.com/api/signin/{id}/callback",
      strandedIfOff: [{ id: "u2", name: "Sam", email: "sam@example.com", role: "staff" }],
    };
    const added: unknown[] = [];
    const client = {
      signinSettings: async () => settings,
      addSigninProvider: async (input: unknown) => (added.push(input), settings.providers[0]),
    } as unknown as KernelClient;
    let n = 0;
    const view = new SigninViews({ client, onChange: () => void n++, leave: () => {}, onSignedIn: () => {} });
    let page = await view.settings(owner);
    assert.match(textContent(byId(page, "provider-google")!), /Google.*On.*2/);
    assert.equal(byId(page, "signin-unavailable"), undefined);
    await byId(page, "preset-github")!.on.click!();
    page = await view.settings(owner);
    const form = byId(page, "form-signin-provider")!;
    assert.equal(textContent(byId(page, "callback-address")!).includes("https://app.example.com/api/signin/github/callback"), true);
    // The two values the provider gives are asked for; what the preset fills
    // in is there, folded, and sent with them.
    const shown = findAll(form, (e) => e.tag === "input").map((e) => e.attrs.name).filter((n) => !findAll(byId(form, "signin-more")!, (e) => e.attrs.name === n).length);
    assert.deepEqual(shown, ["clientId", "clientSecret"]);
    assert.equal(byId(form, "signin-more")!.attrs.open, undefined);
    assert.ok(byId(form, "f-signin-provider-authorizeUrl"));
    assert.equal(byId(form, "f-signin-provider-issuer"), undefined);
    assert.equal(byId(form, "f-signin-provider-tokenUrl")!.attrs.value, "https://a.example.com/token");
    assert.equal(byId(form, "f-signin-provider-clientSecret")!.attrs.type, "password");
    // Trusting the confirmed emails starts as the preset says.
    assert.equal(byId(form, "f-signin-provider-trustEmails")!.attrs.checked, "");
    await form.on.submit!(
      { label: "GitHub", id: "github", authorizeUrl: "https://a.example.com/auth", tokenUrl: "https://a.example.com/token", userUrl: "https://a.example.com/user", subjectField: "id", clientId: "gh", clientSecret: "s3cret", trustEmails: true },
      {},
    );
    assert.deepEqual(added, [
      { label: "GitHub", clientId: "gh", id: "github", trustEmails: true, clientSecret: "s3cret", config: { kind: "oauth2", authorizeUrl: "https://a.example.com/auth", tokenUrl: "https://a.example.com/token", userUrl: "https://a.example.com/user", subjectField: "id" } },
    ]);
    page = await view.settings(owner);
    assert.ok(!textContent(page).includes("s3cret"));
    assert.match(textContent(page), /GitHub is on/);
    // Without an app host: said plainly, and no callback address.
    const none = new SigninViews({ client: { signinSettings: async () => ({ ...settings, available: false, callbackPattern: null, providers: [{ ...settings.providers[0], callbackUrl: null }] }) } as unknown as KernelClient, onChange: () => {}, leave: () => {}, onSignedIn: () => {} });
    const bare = await none.settings(owner);
    assert.match(textContent(byId(bare, "signin-unavailable")!), /no app host/);
    // Not an Owner: nothing to see.
    assert.match(textContent(await view.settings({ ...owner, role: "marketer" })), /Only an Owner/);
  });

  test("turning password sign-in off first names the people it would leave with no way in", async () => {
    let passwords = true;
    const calls: boolean[] = [];
    const strandedIfOff = [{ id: "u2", name: "Sam", email: "sam@example.com", role: "staff" }];
    const client = {
      signinSettings: async () => ({ passwords, providers: [], presets: [], fields: [], available: true, callbackPattern: "https://app.example.com/api/signin/{id}/callback", strandedIfOff }),
      setPasswordSignin: async (on: boolean) => (calls.push(on), (passwords = on), { passwords: on }),
    } as unknown as KernelClient;
    const view = new SigninViews({ client, onChange: () => {}, leave: () => {}, onSignedIn: () => {} });
    let page = await view.settings(owner);
    await byId(page, "password-switch-button")!.on.click!();
    assert.deepEqual(calls, [], "nothing changes before the confirmation");
    page = await view.settings(owner);
    assert.match(textContent(byId(page, "passwords-off-people")!), /Sam \(sam@example\.com\), staff/);
    assert.match(textContent(byId(page, "passwords-off-confirm")!), /invited again/);
    await byId(page, "passwords-off-cancel")!.on.click!();
    page = await view.settings(owner);
    assert.equal(byId(page, "passwords-off-confirm"), undefined);
    await byId(page, "password-switch-button")!.on.click!();
    page = await view.settings(owner);
    await byId(page, "passwords-off-now")!.on.click!();
    assert.deepEqual(calls, [false]);
    page = await view.settings(owner);
    assert.match(textContent(page), /Password sign-in is turned off\./);
  });

  test("the #/recover screen: the setup token sets a new password and signs in, or opens a provider to link", async () => {
    const calls: unknown[] = [];
    const signedIn: string[] = [];
    let answer: unknown = { user: owner };
    const client = {
      signinOptions: async () => ({ passwords: false, providers: [{ id: "google", label: "Google" }] }),
      recoverSignin: async (input: unknown) => (calls.push(input), answer),
    } as unknown as KernelClient;
    const left: string[] = [];
    const view = new SigninViews({ client, onChange: () => {}, leave: (u) => void left.push(u), onSignedIn: (u, to) => void signedIn.push(`${u.email} ${to}`) });
    let page = await view.recover();
    const form = byId(page, "form-recover")!;
    assert.ok(byId(page, "f-recover-password"));
    // Missing parts are named, and nothing is sent.
    await form.on.submit!({ token: "", email: "", password: "" }, {});
    page = await view.recover();
    assert.match(textContent(page), /Enter the setup token\..*Enter the Owner's email\..*Enter a new password, or choose a provider to link\./);
    assert.deepEqual(calls, []);
    await byId(page, "form-recover")!.on.submit!({ token: " tok ", email: "owner@example.com", password: "a new password 22" }, {});
    assert.deepEqual(calls, [{ token: "tok", email: "owner@example.com", password: "a new password 22" }]);
    assert.deepEqual(signedIn, ["owner@example.com #/"]);
    answer = { url: "https://id.example.com/authorize?r=1" };
    page = await view.recover();
    await byId(page, "form-recover")!.on.submit!({ token: "tok", email: "owner@example.com", provider: "google", password: "" }, {});
    assert.deepEqual(calls.at(-1), { token: "tok", email: "owner@example.com", provider: "google" });
    assert.deepEqual(left, ["https://id.example.com/authorize?r=1"]);
  });

  test("Profile lists the linked providers, links another and shows the kernel's refusal to remove the last way in", async () => {
    const calls: unknown[][] = [];
    const client = {
      mySignin: async () => ({ hasPassword: true, passwords: true, logins: [{ providerId: "google", label: "Google", email: "me@example.com", linkedAt: "2026-12-10T10:00:00Z" }], providers: [{ id: "google", label: "Google" }, { id: "github", label: "GitHub" }] }),
      listMcpGrants: async () => [],
      linkProvider: async (id: string) => (calls.push(["link", id]), { url: "https://git.example.com/authorize" }),
      unlinkProvider: async (id: string) => {
        calls.push(["unlink", id]);
        throw new KernelApiError(409, "signin.last_way", "This is your only way to sign in, so it cannot be removed. Link another provider first.");
      },
    } as unknown as KernelClient;
    const left: string[] = [];
    const view = new SigninViews({ client, onChange: () => {}, leave: (u) => void left.push(u), onSignedIn: () => {} });
    let page = await view.profile(owner, "linked");
    assert.match(textContent(byId(page, "profile-note")!), /linked/);
    assert.ok(byId(page, "login-google"));
    assert.equal(byId(page, "link-google"), undefined, "already linked");
    await byId(page, "link-github")!.on.click!();
    assert.deepEqual(left, ["https://git.example.com/authorize"]);
    await byId(page, "unlink-google")!.on.click!();
    page = await view.profile(owner);
    assert.match(textContent(page), /only way to sign in/);
    assert.deepEqual(calls, [["link", "github"], ["unlink", "google"]]);
  });
});

// Issue #406: OAuth sign-in for MCP clients, the shell's part.
describe("an AI app signing in with OAuth", () => {
  const staff: WorkspaceUser = { ...owner, id: "u3", name: "Sam", email: "sam@example.com", role: "staff" };
  const handle = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde";
  const info = { clientId: "c1", clientName: "Some <b>AI</b>", clientDomain: null, redirectHost: "app.example.net", redirectIsLoopback: false, user: { name: "Sam", email: "sam@example.com", role: "staff" } };

  test("#/authorize/<handle> is a route; anything else after it is not", () => {
    assert.deepEqual(parseHash(`#/authorize/${handle}`), { kind: "authorize", handle });
    assert.equal(parseHash("#/authorize/x").kind, "not-found");
    assert.equal(parseHash(`#/authorize/${handle}/more`).kind, "not-found");
  });

  test("the consent page shows the app, where access goes, and who with which role; Allow goes back to the app", async () => {
    const calls: unknown[][] = [];
    const left: string[] = [];
    const client = {
      oauthConsent: async (h: string) => (calls.push(["facts", h]), info),
      decideOAuthConsent: async (h: string, d: string) => (calls.push(["decide", h, d]), { redirectTo: "https://app.example.net/cb?code=x&state=s" }),
    } as unknown as KernelClient;
    const view = new SigninViews({ client, onChange: () => {}, leave: (u) => void left.push(u), onSignedIn: () => {} });
    const page = await view.authorize(staff, handle);
    assert.equal(textContent(byId(page, "authorize-client")!), "Some <b>AI</b>", "the name is text, never markup");
    assert.equal(textContent(byId(page, "authorize-host")!), "app.example.net");
    assert.equal(textContent(byId(page, "authorize-user")!), "Sam (sam@example.com)");
    assert.match(textContent(page), /Staff/);
    assert.match(textContent(page), /can never approve/);
    await byId(page, "authorize-allow")!.on.click!();
    assert.deepEqual(calls, [["facts", handle], ["decide", handle, "allow"]]);
    assert.deepEqual(left, ["https://app.example.net/cb?code=x&state=s"]);
  });

  test("Deny goes back too; an expired page says so and offers nothing", async () => {
    const left: string[] = [];
    const client = {
      oauthConsent: async () => ({ ...info, redirectIsLoopback: true }),
      decideOAuthConsent: async (_h: string, d: string) => ({ redirectTo: `https://app.example.net/cb?error=access_denied&d=${d}` }),
    } as unknown as KernelClient;
    const view = new SigninViews({ client, onChange: () => {}, leave: (u) => void left.push(u), onSignedIn: () => {} });
    const page = await view.authorize(staff, handle);
    assert.match(textContent(page), /app on your own computer/);
    await byId(page, "authorize-deny")!.on.click!();
    assert.deepEqual(left, ["https://app.example.net/cb?error=access_denied&d=deny"]);
    const gone = new SigninViews({
      client: { oauthConsent: async () => Promise.reject(new KernelApiError(404, "consent.unknown", "This sign-in request expired or was already used. Start again from your AI app.")) } as unknown as KernelClient,
      onChange: () => {},
      leave: () => {},
      onSignedIn: () => {},
    });
    const p2 = await gone.authorize(staff, handle);
    assert.match(textContent(p2), /expired/);
    assert.equal(byId(p2, "authorize-allow"), undefined);
  });

  test("signed out, the consent page shows the sign-in form, and after a password sign-in it is the consent page again", async () => {
    let signedIn = false;
    const client = {
      me: async () => {
        if (!signedIn) throw new KernelApiError(401, "auth.required", "Sign in first.");
        return staff;
      },
      signinOptions: async () => ({ passwords: true, providers: [] }),
      login: async () => ((signedIn = true), staff),
      oauthConsent: async () => info,
      getBusinessIdentity: async () => null,
      listKinds: async () => [],
      getAppearance: async () => null,
      listPlugins: async () => [],
      approvalCounts: async () => ({ pending: 0 }),
      activitySummary: async () => ({ running: 0, notices: [] }),
    } as unknown as KernelClient;
    const went: string[] = [];
    const shell = new Shell(client, () => {}, undefined, { leave: () => {}, navigate: (hash: string) => void went.push(hash) });
    const route = parseHash(`#/authorize/${handle}`);
    let page = await shell.render(route);
    assert.ok(byId(page, "form-sign-in"), "the sign-in form in place of the page");
    assert.equal(byId(page, "authorize-allow"), undefined);
    await byId(page, "form-sign-in")!.on.submit!({ email: "sam@example.com", password: "a long password 1" }, {});
    assert.deepEqual(went, [], "the address stays where it is");
    page = await shell.render(route);
    assert.ok(byId(page, "authorize-allow"), "back on the consent page");
  });

  test("Profile lists the AI apps signed in as you, and Revoke signs one out", async () => {
    const calls: string[] = [];
    let grants = [{ id: "g1", userId: "u3", label: "ChatGPT", createdBy: "u3", createdAt: "2026-12-18T10:00:00Z", lastUsedAt: null, revokedAt: null, mayApprove: false, clientId: "c1" }];
    const client = {
      mySignin: async () => ({ hasPassword: true, passwords: true, logins: [], providers: [] }),
      listMcpGrants: async () => grants,
      revokeMcpGrant: async (id: string) => (calls.push(id), (grants = [])),
    } as unknown as KernelClient;
    const view = new SigninViews({ client, onChange: () => {}, leave: () => {}, onSignedIn: () => {} });
    let page = await view.profile(staff);
    assert.match(textContent(byId(page, "grant-g1")!), /ChatGPT/);
    await byId(page, "revoke-grant-g1")!.on.click!();
    assert.deepEqual(calls, ["g1"]);
    page = await view.profile(staff);
    assert.equal(byId(page, "grant-g1"), undefined);
    assert.match(textContent(page), /ChatGPT is signed out/);
  });
});
