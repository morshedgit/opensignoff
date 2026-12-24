// Issue #29: the first-run flow in the shell, against the real kernel in
// Wrangler's local runtime, with no console and no curl. A fresh workspace
// (no users), the production switches (no test routes, no fake core):
//
//   sign-in screen -> setup with the setup token -> invite a second user ->
//   that user accepts in their own browser -> MCP token created, shown once,
//   used by a real MCP client -> revoked -> sign out -> sign in again.
//
// No browser: each "browser" is the shell's renderer (src/shell/routes.ts)
// with the real httpClient and a one-cookie jar, and the test calls the
// handlers the DOM applier would call (src/shell/dom.ts).
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { httpClient } from "../src/shell/client.ts";
import { parseHash, Shell } from "../src/shell/routes.ts";
import { findAll, textContent, type VElement, type VNode } from "../src/shell/vdom.ts";
import { startKernel, TEST_SECRETS, type Started } from "./harness.ts";

const FORMAT = { locale: "en-US", timeZone: "UTC" };
const OWNER = { name: "Olu Owner", email: "owner@example.test", password: "owner-password-1" };
const STAFF = { name: "Ana Staff", email: "ana@example.test", password: "ana-password-12" };

let k: Started;

before(async () => {
  k = await startKernel({ spikeRoutes: false, fakeCore: false });
});

after(async () => {
  await k?.stop();
});

const byId = (n: VNode, id: string): VElement => {
  const [found] = findAll(n, (e) => e.attrs.id === id);
  assert.ok(found, `no element with id ${id} in: ${textContent(n).slice(0, 400)}`);
  return found;
};
const hasId = (n: VNode, id: string) => findAll(n, (e) => e.attrs.id === id).length > 0;
const byText = (n: VNode, tag: string, text: string): VElement => {
  const [found] = findAll(n, (e) => e.tag === tag && textContent(e) === text);
  assert.ok(found, `no <${tag}> "${text}"`);
  return found;
};
// Every attribute value and text in the tree, to check a secret is not in it.
function everything(n: VNode): string {
  if (n.kind === "text") return n.text;
  return Object.values(n.attrs).join(" ") + " " + n.children.map(everything).join(" ");
}

// A browser tab: the shell with its own cookie jar. The kernel's session
// cookie is HttpOnly, so this jar stands in for the browser's.
function tab() {
  let cookie = "";
  const navigated: string[] = [];
  let hash = "#/";
  // The kernel starts in before(), after the tabs are made: the base is a
  // placeholder that each request rewrites to the kernel's address.
  const client = httpClient("http://kernel.invalid/api", async (input, init) => {
    input = new URL(new URL(input).pathname + new URL(input).search, k.url).href;
    const headers = new Headers(init?.headers);
    if (cookie) headers.set("cookie", cookie);
    if ((init?.method ?? "GET") !== "GET") headers.set("origin", k.url.origin);
    const res = await fetch(input, { ...init, headers });
    const set = res.headers.get("set-cookie");
    if (set) cookie = /max-age=0/i.test(set) ? "" : set.split(";")[0];
    return res;
  });
  const shell = new Shell(client, () => {}, FORMAT, {
    origin: "https://workspace.example.test",
    navigate: (h) => {
      navigated.push(h);
      hash = h;
    },
  });
  return {
    shell,
    navigated,
    cookie: () => cookie,
    open: (h: string) => {
      hash = h;
      return shell.render(parseHash(h));
    },
    current: () => shell.render(parseHash(hash)),
  };
}

describe("first run through the shell, against the real kernel (issue #29)", () => {
  const owner = tab();
  const staff = tab();
  let staffInvite = "";
  let mcpToken = "";

  test("a new visitor sees the sign-in screen with links to setup and invites", async () => {
    const page = await owner.open("#/");
    assert.ok(hasId(page, "form-sign-in"));
    assert.ok(!hasId(page, "session"), "no session bar while signed out");
    assert.match(textContent(page), /Set up the workspace/);
    assert.match(textContent(page), /Join the workspace/);
    const password = findAll(page, (e) => e.tag === "input" && e.attrs.name === "password")[0];
    assert.equal(password.attrs.type, "password");
    assert.equal(password.attrs.autocomplete, "current-password");
  });

  test("setup: problems are caught before a request, a wrong token is refused, and no secret is put back in the form", async () => {
    let page = await owner.open("#/setup");
    await byId(page, "form-setup").on.submit!({ token: "x", name: OWNER.name, email: OWNER.email, password: "short", password2: "short" });
    page = await owner.current();
    assert.match(textContent(page), /at least 12 characters/);
    await byId(page, "form-setup").on.submit!({ token: "x", name: OWNER.name, email: OWNER.email, password: OWNER.password, password2: OWNER.password + "x" });
    page = await owner.current();
    assert.match(textContent(page), /two passwords are not the same/);

    await byId(page, "form-setup").on.submit!({ token: "wrong-token", name: OWNER.name, email: OWNER.email, password: OWNER.password, password2: OWNER.password });
    page = await owner.current();
    assert.match(textContent(page), /The setup token is not valid/);
    assert.equal(owner.cookie(), "");
    // Email and name are kept; the token and password are not.
    assert.equal(byId(page, "f-setup-email").attrs.value, OWNER.email);
    assert.equal(byId(page, "f-setup-name").attrs.value, OWNER.name);
    assert.doesNotMatch(everything(page), /wrong-token|owner-password-1/);
  });

  test("setup with the right token creates the Owner and signs them in", async () => {
    const page = await owner.open("#/setup");
    await byId(page, "form-setup").on.submit!({ token: TEST_SECRETS.SETUP_TOKEN, name: OWNER.name, email: OWNER.email, password: OWNER.password, password2: OWNER.password });
    assert.deepEqual(owner.navigated.at(-1), "#/");
    assert.match(owner.cookie(), /^__Host-os_session=/);
    const home = await owner.current();
    assert.match(textContent(byId(home, "session")), /Signed in as Olu Owner \(owner@example\.test\), Owner/);
    assert.match(textContent(home), /Waiting for a decision/);
    // Issue #454: Settings is a menu area; MCP tokens is one of its entries.
    assert.equal(findAll(byId(home, "nav-area-settings"), (e) => e.tag === "a")[0].attrs.href, "#/settings/business");
    assert.ok(findAll(byId(home, "nav-area-settings"), (e) => e.attrs.href === "#/tokens").length === 1);
    await owner.open("#/");
  });

  test("setup a second time is refused: the workspace already has an owner", async () => {
    const other = tab();
    const page = await other.open("#/setup");
    await byId(page, "form-setup").on.submit!({ token: TEST_SECRETS.SETUP_TOKEN, name: "Someone", email: "someone@example.test", password: "someone-password", password2: "someone-password" });
    assert.match(textContent(await other.current()), /already has an owner/);
    assert.equal(other.cookie(), "");
  });

  test("the Owner invites a Staff user; the code is shown once", async () => {
    let page = await owner.open("#/team");
    await byId(page, "form-invite-user").on.submit!({ name: STAFF.name, email: STAFF.email, role: "staff" });
    page = await owner.current();
    staffInvite = textContent(byId(page, "invite-code"));
    assert.ok(staffInvite.length >= 40);
    assert.match(textContent(byId(page, "shown-invite")), /https:\/\/workspace\.example\.test\/#\/invite/);
    assert.match(textContent(page), /Invited, has not set a password yet/);
    // Leaving the page drops it; coming back does not show it again.
    await owner.open("#/");
    page = await owner.open("#/team");
    assert.ok(!hasId(page, "shown-invite"));
    assert.ok(!everything(page).includes(staffInvite));
  });

  test("a new invite code replaces the old one", async () => {
    let page = await owner.open("#/team");
    const reinvite = findAll(page, (e) => (e.attrs.id ?? "").startsWith("reinvite-"))[0];
    assert.ok(reinvite, "an invited user has a New invite code button");
    await reinvite.on.submit!({});
    page = await owner.current();
    const fresh = textContent(byId(page, "invite-code"));
    assert.notEqual(fresh, staffInvite);
    // The old code no longer works.
    const old = await k.request("POST", "/api/invites/accept", { headers: { "content-type": "application/json", origin: k.url.origin }, body: { token: staffInvite, password: STAFF.password } });
    assert.equal(old.status, 403);
    staffInvite = fresh;
    await byId(page, "hide-invite").on.click!();
    assert.ok(!hasId(await owner.current(), "shown-invite"), "Done hides the code");
  });

  test("the invited user creates a password in their own browser and is signed in as Staff", async () => {
    let page = await staff.open("#/invite");
    await byId(page, "form-accept-invite").on.submit!({ token: "not-a-code", password: STAFF.password, password2: STAFF.password });
    page = await staff.current();
    assert.match(textContent(page), /not valid or has expired/);
    await byId(page, "form-accept-invite").on.submit!({ token: staffInvite, password: STAFF.password, password2: STAFF.password });
    assert.equal(staff.navigated.at(-1), "#/");
    const home = await staff.current();
    assert.match(textContent(byId(home, "session")), /Signed in as Ana Staff \(ana@example\.test\), Staff/);
    assert.equal(findAll(byId(home, "sidebar"), (e) => e.attrs.href === "#/team" || e.attrs.href === "#/tokens").length, 0, "no Owner links for Staff");
    assert.match(textContent(await staff.open("#/tokens")), /Only an Owner can open this page/);
    assert.match(textContent(await staff.open("#/team")), /Only an Owner can open this page/);
    assert.match(textContent(await owner.open("#/team")), /Ana Staff.*Staff.*Active/);
  });

  test("the Owner creates an MCP token, sees it once, and a real MCP client can use it", async () => {
    let page = await owner.open("#/tokens");
    assert.match(textContent(page), /No app is connected yet/);
    const select = byId(page, "f-new-token-userId");
    // Defaults to the signed-in Owner; the Staff user can be chosen too.
    assert.equal(findAll(select, (e) => e.tag === "option").length, 2);
    assert.match(textContent(findAll(select, (e) => e.tag === "option" && e.attrs.selected === "")[0]), /Olu Owner/);
    const ownerId = findAll(select, (e) => e.tag === "option" && e.attrs.selected === "")[0].attrs.value;
    await byId(page, "form-new-token").on.submit!({ userId: ownerId, label: "Claude" });
    page = await owner.current();
    mcpToken = textContent(byId(page, "new-token"));
    assert.match(mcpToken, /^osmcp_/);
    assert.match(textContent(byId(page, "shown-token")), /https:\/\/workspace\.example\.test\/mcp/);
    assert.match(textContent(byId(page, "tokens")), /Claude.*Olu Owner.*never used/);

    const client = new Client({ name: "opensignoff-first-run-test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", k.url), { requestInit: { headers: { authorization: `Bearer ${mcpToken}` } } }));
    try {
      assert.ok((await client.listTools()).tools.length > 0);
    } finally {
      await client.close().catch(() => {});
    }

    // Leave and come back: the token is not shown again, anywhere.
    await owner.open("#/approvals");
    page = await owner.open("#/tokens");
    assert.ok(!hasId(page, "shown-token"));
    assert.doesNotMatch(everything(page), /osmcp_/);
    assert.doesNotMatch(textContent(byId(page, "tokens")), /never used/, "last used is recorded");
  });

  test("revoking asks once more, then the token is refused at /mcp", async () => {
    let page = await owner.open("#/tokens");
    const revoke = findAll(page, (e) => (e.attrs.id ?? "").startsWith("revoke-") && !(e.attrs.id ?? "").startsWith("revoke-now-"))[0];
    const tokenId = revoke.attrs.id.slice("revoke-".length);
    await revoke.on.click!();
    page = await owner.current();
    await byId(page, `revoke-cancel-${tokenId}`).on.click!();
    page = await owner.current();
    assert.ok(!hasId(page, `revoke-now-${tokenId}`), "Cancel goes back");
    await byId(page, `revoke-${tokenId}`).on.click!();
    page = await owner.current();
    await byId(page, `revoke-now-${tokenId}`).on.click!();
    page = await owner.current();
    assert.match(textContent(page), /"Claude" is disconnected/);
    assert.match(textContent(byId(page, `token-${tokenId}`)), /disconnected/);
    const r = await k.request("POST", "/mcp", { headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${mcpToken}` }, body: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} } });
    assert.equal(r.status, 401);
  });

  test("sign out ends the session on the server; sign in works again", async () => {
    const old = owner.cookie();
    const home = await owner.open("#/");
    await byId(home, "sign-out").on.click!();
    assert.equal(owner.navigated.at(-1), "#/sign-in");
    assert.equal(owner.cookie(), "");
    assert.equal((await k.request("GET", "/api/me", { headers: { cookie: old } })).status, 401);
    let page = await owner.open("#/approvals");
    assert.ok(hasId(page, "form-sign-in"), "a protected page shows the sign-in form");
    assert.match(textContent(page), /Sign in to continue/);

    await byId(page, "form-sign-in").on.submit!({ email: OWNER.email, password: "not-the-password" });
    page = await owner.current();
    assert.match(textContent(page), /The email or password is not correct/);
    assert.equal(byId(page, "f-sign-in-email").attrs.value, OWNER.email);
    assert.doesNotMatch(everything(page), /not-the-password/);

    await byId(page, "form-sign-in").on.submit!({ email: OWNER.email, password: OWNER.password });
    page = await owner.current();
    assert.match(textContent(byId(page, "session")), /Olu Owner/);
    byText(page, "h1", "Approvals");
  });

  test("signing in on the sign-in page itself opens Home", async () => {
    let page = await owner.open("#/");
    await byId(page, "sign-out").on.click!();
    assert.equal(owner.navigated.at(-1), "#/sign-in");
    page = await owner.current();
    await byId(page, "form-sign-in").on.submit!({ email: OWNER.email, password: OWNER.password });
    assert.equal(owner.navigated.at(-1), "#/");
    page = await owner.current();
    assert.match(textContent(byId(page, "session")), /Olu Owner/);
    byText(page, "h1", "Home");
  });
});
