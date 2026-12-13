// Issue #270 (docs/contract.md section 2, docs/shell.md section 3f): a
// plugin's icon, against the real kernel. A bundle with icon.svg installs
// through sign-off; the plugin list names the kernel address of its icon,
// which serves it as an image that runs and loads nothing; a plugin without
// one has none; an SVG with a script or an external reference is refused
// when the install is asked for; an upgrade waiting for sign-off shows on the
// list, and its card's icon comes from the ticket's own bundle.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Bundle } from "../contract/v0/validate.ts";
import { startKernel, type Started } from "./harness.ts";
import { api, type Session } from "./kit.ts";

let k: Started;
let A: ReturnType<typeof api>;
let owner: Session;
let staff: Session;

const SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><rect width="48" height="48" rx="10" fill="#2a6"/><circle cx="24" cy="24" r="12" fill="#fff"/></svg>`;
const SVG2 = SVG.replace("#2a6", "#36c");

function bundle(name: string, version = "1.0.0", extra: Record<string, string> = {}): Bundle {
  return {
    "manifest.json": JSON.stringify({ contractVersion: "0.7", name, displayName: `Plugin ${name}`, version, description: "A plugin.", author: { name: "morshedgit" }, scopes: ["store.read"], actions: [] }),
    "ui.json": JSON.stringify({ contractVersion: "0.7", pages: [] }),
    "worker.ts": "export default { actions: {} };",
    ...extra,
  };
}

async function install(b: Bundle) {
  const res = await k.post("/test/plugins/install", { bundle: b });
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const ok = await k.post(`/test/approvals/${res.body.ticket.approvalId}/approve`, { userId: owner.user.id });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
}

before(async () => {
  k = await startKernel();
  A = api(k);
  owner = await A.setup();
  staff = await A.addUser(owner, "staff", "staff@example.test");
  await install(bundle("iconic", "1.0.0", { "icon.svg": SVG }));
  await install(bundle("plain"));
});

after(async () => {
  await k?.stop();
});

describe("plugin icons (issue #270)", () => {
  test("the plugin list names each icon's kernel address, or none", async () => {
    const r = await A.get("/plugins", owner);
    assert.equal(r.status, 200);
    const by = Object.fromEntries(r.body.plugins.map((p: { name: string }) => [p.name, p]));
    assert.deepEqual(by.iconic, { name: "iconic", displayName: "Plugin iconic", version: "1.0.0", icon: "/api/plugins/iconic/icon?v=1.0.0", updateWaiting: false, failing: false });
    assert.equal(by.plain.icon, null);
    // Other roles get the icon, never the badges' facts or the scopes.
    const s = (await A.get("/plugins", staff)).body.plugins.find((p: { name: string }) => p.name === "iconic");
    assert.deepEqual(s, { name: "iconic", displayName: "Plugin iconic", version: "1.0.0", icon: "/api/plugins/iconic/icon?v=1.0.0" });
    const ui = await A.get("/plugins/iconic/ui", staff);
    assert.equal(ui.body.icon, "/api/plugins/iconic/icon?v=1.0.0");
    assert.equal(ui.body.scopes, undefined);
    assert.deepEqual((await A.get("/plugins/iconic/ui", owner)).body.scopes, ["store.read"]);
  });

  test("the icon is served as an image that runs nothing, never sniffed", async () => {
    const r = await A.get("/plugins/iconic/icon?v=1.0.0", staff);
    assert.equal(r.status, 200);
    assert.equal(r.body, SVG);
    assert.equal(r.headers.get("content-type"), "image/svg+xml");
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    assert.equal(r.headers.get("content-security-policy"), "default-src 'none'; sandbox");
    assert.equal((await A.get("/plugins/plain/icon", staff)).status, 404);
    assert.equal((await A.get("/plugins/iconic/icon", null)).status, 401, "signed in only");
  });

  test("an SVG with a script or an external reference is refused when the install is asked for", async () => {
    for (const svg of [`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`, `<svg xmlns="http://www.w3.org/2000/svg"><image href="https://example.com/x.png"/></svg>`]) {
      const res = await k.post("/test/plugins/install", { bundle: bundle("bad-icon", "1.0.0", { "icon.svg": svg }) });
      assert.equal(res.status, 422, JSON.stringify(res.body));
      assert.ok(res.body.errors.some((e: { code: string }) => e.code === "icon.unsafe"), JSON.stringify(res.body));
    }
  });

  test("an upgrade waiting for sign-off shows on the list, and its card's icon is the new bundle's", async () => {
    const res = await k.post("/test/plugins/iconic/upgrade", { bundle: bundle("iconic", "1.1.0", { "icon.svg": SVG2 }) });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    const id = res.body.ticket.approvalId;
    const list = await A.get("/plugins", owner);
    assert.equal(list.body.plugins.find((p: { name: string }) => p.name === "iconic").updateWaiting, true);
    assert.equal(list.body.plugins.find((p: { name: string }) => p.name === "plain").updateWaiting, false);
    const icon = await A.get(`/approvals/${id}/icon`, owner);
    assert.equal(icon.status, 200);
    assert.equal(icon.body, SVG2, "the ticket's bundle, not the installed one");
    assert.equal(icon.headers.get("content-security-policy"), "default-src 'none'; sandbox");
    assert.equal((await A.get(`/approvals/${id}/icon`, staff)).status, 404, "only those who may read the ticket");
    const ok = await k.post(`/test/approvals/${id}/approve`, { userId: owner.user.id });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const after = await A.get("/plugins", owner);
    const iconic = after.body.plugins.find((p: { name: string }) => p.name === "iconic");
    assert.equal(iconic.icon, "/api/plugins/iconic/icon?v=1.1.0", "a new address for the new version");
    assert.equal(iconic.updateWaiting, false);
    assert.equal((await A.get("/plugins/iconic/icon?v=1.1.0", owner)).body, SVG2);
  });

  test("a PNG icon is served as its bytes", async () => {
    const png = new Uint8Array(33);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
    new DataView(png.buffer).setUint32(16, 256);
    new DataView(png.buffer).setUint32(20, 256);
    await install(bundle("pngicon", "1.0.0", { "icon.png": Buffer.from(png).toString("base64") }));
    const res = await fetch(`${k.url.origin}/api/plugins/pngicon/icon`, { headers: { cookie: owner.cookie } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/png");
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), png);
  });
});
