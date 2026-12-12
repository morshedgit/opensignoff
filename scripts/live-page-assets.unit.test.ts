// Issue #97: migration 0012 fills live_page_assets from the pages already
// live, and the public router's image lookup is a search by key. On
// node:sqlite (scripts/fake-d1.ts); scripts/public-site.test.ts checks the
// same plan on real D1 and the table through publish, replace and unpublish.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { KERNEL_MIGRATIONS, migrate } from "../worker/kernel/schema.ts";
import { EMAIL_IMAGE_SQL, LIVE_IMAGE_SQL } from "../worker/kernel/public-site.ts";
import { fakeD1 } from "./fake-d1.ts";

const BEFORE_0012 = KERNEL_MIGRATIONS.slice(0, KERNEL_MIGRATIONS.findIndex((m) => m.name === "0012_live_page_assets"));

function addVersion(db: ReturnType<typeof fakeD1>, id: string, path: string, assets: { assetId: string; sha256: string }[], live: boolean) {
  db.raw
    .prepare(
      "INSERT INTO page_versions (id, path, plugin, title, fragment, css, document, style_hash, assets, forms, links, approval_id, approved_by, published_at) VALUES (?, ?, 'p', 't', '', '', '', 'h', ?, '[]', '[]', ?, 'u', '2026-12-01T00:00:00.000Z')",
    )
    .run(id, path, JSON.stringify(assets), `ap-${id}`);
  if (live) db.raw.prepare("INSERT INTO pages (path, plugin, version_id, published_at) VALUES (?, 'p', ?, '2026-12-01T00:00:00.000Z') ON CONFLICT (path) DO UPDATE SET version_id = excluded.version_id").run(path, id);
}

describe("live_page_assets (#97)", () => {
  test("the migration fills the table from the pages live before it, and only those", async () => {
    const db = fakeD1();
    assert.ok(BEFORE_0012.length > 0, "0012 is in the list");
    await migrate(db as any, BEFORE_0012);
    assert.equal(db.raw.prepare("SELECT name FROM sqlite_master WHERE name = 'live_page_assets'").get(), undefined, "no table before 0012");
    addVersion(db, "v-old", "/a", [{ assetId: "img-old", sha256: "s-old" }], true);
    addVersion(db, "v-a", "/a", [{ assetId: "img-1", sha256: "s1" }, { assetId: "img-2", sha256: "s2" }, { assetId: "img-1", sha256: "s1" }], true);
    addVersion(db, "v-b", "/b", [{ assetId: "img-2", sha256: "s2" }], true);
    addVersion(db, "v-none", "/c", [], true);
    addVersion(db, "v-gone", "/d", [{ assetId: "img-gone", sha256: "s-gone" }], false);
    await migrate(db as any);
    const rows = db.raw.prepare("SELECT asset_id, path, sha256 FROM live_page_assets ORDER BY path, asset_id").all();
    assert.deepEqual(
      rows.map((r) => ({ ...r })),
      [
        { asset_id: "img-1", path: "/a", sha256: "s1" },
        { asset_id: "img-2", path: "/a", sha256: "s2" },
        { asset_id: "img-2", path: "/b", sha256: "s2" },
      ],
    );
    // Run again: recorded, nothing changes.
    await migrate(db as any);
    assert.equal((db.raw.prepare("SELECT count(*) AS n FROM live_page_assets").get() as { n: number }).n, 3);
  });

  test("the image lookup searches live_page_assets, pages and assets by key, with no SCAN", async () => {
    const db = fakeD1();
    await migrate(db as any);
    const plan = db.raw.prepare(`EXPLAIN QUERY PLAN ${LIVE_IMAGE_SQL}`).all("x") as { detail: string }[];
    assert.equal(plan.length, 3, JSON.stringify(plan));
    for (const step of plan) {
      assert.doesNotMatch(step.detail, /\bSCAN\b/, JSON.stringify(plan));
      assert.match(step.detail, /^SEARCH \w+ USING (COVERING )?(INDEX \w+|PRIMARY KEY) \((asset_id|path|id)=\?\)$/, JSON.stringify(plan));
    }
  });

  test("a row whose path has no live page serves nothing (a row left behind during a deploy)", async () => {
    const db = fakeD1();
    await migrate(db as any);
    db.raw.prepare("INSERT INTO assets (id, content_type, bytes, size, created_by, created_at) VALUES ('img', 'image/png', x'00', 1, 'u', 'now')").run();
    db.raw.prepare("INSERT INTO live_page_assets (asset_id, path, sha256) VALUES ('img', '/gone', 's')").run();
    assert.equal(db.raw.prepare(LIVE_IMAGE_SQL).get("img"), undefined);
    addVersion(db, "v", "/gone", [{ assetId: "img", sha256: "s" }], true);
    assert.equal((db.raw.prepare(LIVE_IMAGE_SQL).get("img") as { sha256: string }).sha256, "s");
  });

  // Issue #234: an image of an approved email campaign, by key too.
  test("the email image lookup searches email_assets and assets by key, with no SCAN", async () => {
    const db = fakeD1();
    await migrate(db as any);
    const plan = db.raw.prepare(`EXPLAIN QUERY PLAN ${EMAIL_IMAGE_SQL}`).all("x") as { detail: string }[];
    assert.equal(plan.length, 2, JSON.stringify(plan));
    for (const step of plan) assert.match(step.detail, /^SEARCH \w+ USING (COVERING )?(INDEX \w+|PRIMARY KEY) \((asset_id|id)=\?\)$/, JSON.stringify(plan));
  });
});
