// The catalog plugin media-library (docs/catalog.md): the bundle validates,
// it previews in the sandbox, installs from the catalog with sign-off, and its
// actions do what they say through the kernel API. A listed host is served by
// a local server through the test-only TEST_HTTP_ORIGINS map. Sample data is
// made up.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { validateBundle } from "../../../contract/v0/validate.ts";
import { catalogTestKernel, type CatalogTestKernel } from "../../../scripts/catalog-kit.ts";

const PNG = Buffer.from("89504e470d0a1a0a0000000d494844520000000100000001", "hex");

let t: CatalogTestKernel;
let host: Server;

before(async () => {
  host = createServer((req, res) => {
    if (req.url === "/photo-1.png") return res.writeHead(200, { "content-type": "image/png" }).end(PNG);
    res.writeHead(404).end("no");
  });
  await new Promise<void>((r) => host.listen(0, "127.0.0.1", () => r()));
  const origin = `http://127.0.0.1:${(host.address() as AddressInfo).port}`;
  t = await catalogTestKernel("media-library", { vars: { TEST_HTTP_ORIGINS: JSON.stringify({ "images.unsplash.com": origin, "files.example.com": origin }) } });
  await t.installFromCatalog();
});

after(async () => {
  await t?.stop();
  await new Promise<void>((r) => (host ? host.close(() => r()) : r()));
});

describe("media-library: the bundle", () => {
  test("validates against the contract", () => {
    assert.deepEqual(validateBundle(t.bundle).errors, []);
  });

  test("previews in the sandbox, with nothing real touched", async () => {
    const p = await t.preview();
    assert.equal(p.plugin, "media-library");
    assert.deepEqual(p.ui.map((x) => x.id), ["import"]);
  });

  test("installed from the catalog, it follows the catalog", async () => {
    const r = await t.A.get("/catalog", t.owner);
    const e = r.body.plugins.find((x: { name: string }) => x.name === "media-library");
    assert.equal(e.state, "catalog");
  });
});

describe("media-library: its actions", () => {
  test("mediaStats and recentImports answer on an empty workspace", async () => {
    assert.deepEqual(await t.act("mediaStats", {}), { files: 0, images: 0, imported: 0 });
    assert.deepEqual(await t.act("recentImports", {}), { rows: [] });
  });

  test("importFile copies a file from a listed host into Media and records it", async () => {
    const r = await t.act("importFile", { url: "https://images.unsplash.com/photo-1.png", name: "sample.png" }, t.owner);
    assert.match(r.message, /^Copied .+ \(1 KB\) into Media\./);
    assert.equal(typeof r.id, "string");
    assert.deepEqual(await t.act("mediaStats", {}), { files: 1, images: 1, imported: 1 });
    const recent = await t.act("recentImports", {});
    assert.equal(recent.rows.length, 1);
    assert.equal(recent.rows[0].source, "images.unsplash.com");
  });

  test("a non-https address and a host not listed are refused", async () => {
    const plain = await t.tryAct("importFile", { url: "http://images.unsplash.com/photo-1.png" }, t.owner);
    assert.equal(plain.status, 500, JSON.stringify(plain.body));
    assert.match(JSON.stringify(plain.body), /Use a direct https address/);
    const unlisted = await t.tryAct("importFile", { url: "https://files.example.com/photo-1.png" }, t.owner);
    assert.equal(unlisted.status, 500, JSON.stringify(unlisted.body));
    assert.equal((await t.act("mediaStats", {})).imported, 1);
  });

  test("Staff may not import", async () => {
    const r = await t.tryAct("importFile", { url: "https://images.unsplash.com/photo-1.png" });
    assert.equal(r.status, 403);
  });
});
