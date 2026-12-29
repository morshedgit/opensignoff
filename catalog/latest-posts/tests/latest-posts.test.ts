// The catalog plugin latest-posts (docs/catalog.md, issue #436): the bundle
// validates, previews in the sandbox and installs from the catalog with
// sign-off; it reads RSS, Atom and JSON Feed from a feed on example.com
// (served by a local server through the test-only TEST_HTTP_ORIGINS map),
// keeps only plain-text titles and https links on the feed's own address,
// and reads only the website an Owner names. End to end: an automation
// email with {{#list.latest-posts.posts}} shows the feed's posts on its
// card and in the email, with the post links tracked. Sample data is made up.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { payloadDigest } from "../../../src/shell/digest.ts";
import { validateBundle } from "../../../contract/v0/validate.ts";
import { catalogTestKernel, type CatalogTestKernel } from "../../../scripts/catalog-kit.ts";
import { bundle as kitBundle } from "../../../scripts/kit.ts";

const RSS = `<?xml version="1.0"?>
<rss version="2.0" xmlns:media="http://search.example.com/mrss/"><channel><title>Example Studio</title>
<item><title>Spring &amp;amp; summer</title><link>https://example.com/blog/spring</link><media:thumbnail url="https://example.com/img/spring.jpg"/></item>
<item><title><![CDATA[<b>Bold</b> <script>alert(1)</script> news]]></title><link>/blog/bold</link><enclosure url="https://example.com/img/bold.png" type="image/png"/></item>
<item><title>Elsewhere</title><link>https://www.example.com/blog/other-host</link></item>
<item><title>Script link</title><link>javascript:alert(1)</link></item>
<item><title>Plain http</title><link>http://example.com/blog/http</link></item>
<item><title>Bad image</title><link>https://example.com/blog/img</link><media:content url="javascript:alert(1)" medium="image"/></item>
<item><title>  Hidden​‮   title  </title><link>https://example.com/blog/hidden</link></item>
</channel></rss>`;
const ATOM = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Example</title>
<entry><title>Atom one</title><link rel="alternate" href="https://example.com/a/1"/><link rel="enclosure" type="image/jpeg" href="/img/a1.jpg"/></entry>
<entry><title type="html">Atom &lt;em&gt;two&lt;/em&gt;</title><link href="https://example.com/a/2"/></entry>
</feed>`;
const JSONFEED = JSON.stringify({ version: "https://example.com/version/1.1", items: [{ title: "Json one", url: "https://example.com/j/1", image: "https://example.com/j/1.jpg" }, { title: "Json two", url: "https://example.com/j/2", banner_image: "https://elsewhere.example.com/b.jpg" }, { title: 7, url: "https://example.com/j/3" }] });
const MANY = `<rss><channel>${Array.from({ length: 15 }, (_, i) => `<item><title>Post ${i}</title><link>https://example.com/p/${i}</link></item>`).join("")}</channel></rss>`;

let t: CatalogTestKernel;
const saveFeed = (address: string, as = t.owner) => t.A.post("/plugins/latest-posts/credentials/_website", { address }, as);
const setFeed = async (address: string) => {
  const r = await saveFeed(address);
  assert.equal(r.status, 200, JSON.stringify(r.body));
};
let site: Server;
let installId = "";
let down = false;
// The site answers 200 with an HTML page instead of the feed.
let html = false;

before(async () => {
  site = createServer((req, res) => {
    if (down) return res.writeHead(503).end("down");
    if (html) return res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><html><body><h1>Maintenance</h1><a href='https://example.com/'>Home</a></body></html>");
    const body = ({ "/feed.xml": RSS, "/atom.xml": ATOM, "/feed.json": JSONFEED, "/many.xml": MANY } as Record<string, string>)[req.url ?? ""];
    if (!body) return res.writeHead(404).end("no");
    res.writeHead(200, { "content-type": req.url!.endsWith(".json") ? "application/feed+json" : "application/rss+xml" }).end(body);
  });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", () => r()));
  const origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  t = await catalogTestKernel("latest-posts", { vars: { TEST_HTTP_ORIGINS: JSON.stringify({ "example.com": origin, "www.example.com": origin }), PUBLIC_ORIGIN: "https://go.example.com", TEST_TIME_SCALE: "43200" } });
  installId = (await t.installFromCatalog()).approvalId;
});

after(async () => {
  await t?.stop();
  await new Promise<void>((r) => (site ? site.close(() => r()) : r()));
});

describe("latest-posts: the bundle", () => {
  test("validates against the contract and declares the list posts", () => {
    assert.deepEqual(validateBundle(t.bundle).errors, []);
    const m = JSON.parse(t.bundle["manifest.json"]);
    assert.deepEqual(m.lists, [{ name: "posts", title: "Latest posts", fields: [{ name: "title", type: "text" }, { name: "url", type: "url" }, { name: "image", type: "image" }], max: 10, action: "posts" }]);
  });

  test("previews in the sandbox, with nothing real touched", async () => {
    const p = await t.preview();
    assert.equal(p.plugin, "latest-posts");
    assert.deepEqual(p.ui.map((x) => x.id), ["posts"]);
  });

  test("its install card says its list can appear in other plugins' emails", async () => {
    const c = (await t.A.get(`/approvals/${installId}`, t.owner)).body.approval;
    assert.deepEqual(c.payload.providedLists, [{ list: "latest-posts.posts", title: "Latest posts", fields: [{ name: "title", type: "text" }, { name: "url", type: "url" }, { name: "image", type: "image" }] }]);
  });

  test("installed from the catalog, it follows the catalog", async () => {
    const r = await t.A.get("/catalog", t.owner);
    assert.equal(r.body.plugins.find((x: { name: string }) => x.name === "latest-posts").state, "catalog");
  });
});

describe("latest-posts: reading the feed", () => {
  test("before an Owner names the website it reads nothing, and says where to add it", async () => {
    assert.equal((await t.tryAct("posts", {}, t.owner)).status, 500);
    assert.match((await t.act("postsView", {}, t.owner)).html, /No blog connected yet/);
    const c = (await t.A.get("/plugins/latest-posts/credentials", t.owner)).body.credentials;
    assert.deepEqual(c.map((x: { name: string; kind: string; fields: string[]; address: string | null; connected: boolean }) => [x.name, x.kind, x.fields, x.address, x.connected]), [["_website", "website", ["address"], null, false]]);
  });

  test("the website: a public https address, set by an Owner; the plugin reads that one and no other", async () => {
    for (const address of ["http://example.com/feed.xml", `https://${"user"}:pw@example.com/feed.xml`, "javascript:alert(1)", "https://127.0.0.1/feed", "https://localhost/feed", "https://example.com:8443/feed", ""]) assert.equal((await saveFeed(address)).status, 400, address);
    assert.equal((await saveFeed("https://example.com/feed.xml", t.staff)).status, 403);
    await setFeed("example.com/feed.xml");
    const c = (await t.A.get("/plugins/latest-posts/credentials", t.owner)).body.credentials[0];
    assert.deepEqual([c.address, c.connected], ["https://example.com/feed.xml", true]);
    assert.equal((await t.act("posts", {}, t.owner)).items.length, 4);
    // A site it may not read, as any plugin: the name changes, the reach too.
    await setFeed("https://blog.example.com/feed.xml");
    assert.equal((await t.tryAct("posts", {}, t.owner)).status, 500);
    assert.equal((await t.act("feedStatus", {}, t.owner)).url, "https://blog.example.com/feed.xml");
  });

  test("RSS: titles as plain text, read once; links and images only https on the feed's own address", async () => {
    await setFeed("https://example.com/feed.xml");
    const r = await t.act("posts", {}, t.owner);
    assert.deepEqual(r.items, [
      { title: "Spring &amp; summer", url: "https://example.com/blog/spring", image: "https://example.com/img/spring.jpg" },
      { title: "Bold alert(1) news", url: "https://example.com/blog/bold", image: "https://example.com/img/bold.png" },
      { title: "Bad image", url: "https://example.com/blog/img", image: "" },
      { title: "Hidden title", url: "https://example.com/blog/hidden", image: "" },
    ]);
    assert.equal((await t.act("feedStatus", {}, t.owner)).error, null);
  });

  test("its page in the menu lists the posts as text, and says why when the feed can't be read", async () => {
    await setFeed("https://example.com/feed.xml");
    const shown = (await t.act("postsView", {}, t.owner)).html;
    assert.match(shown, /<b>Spring &amp;amp; summer<\/b>/);
    assert.match(shown, /https:\/\/example\.com\/blog\/spring/);
    assert.doesNotMatch(shown, /<script|javascript:|other-host/);
    html = true;
    try {
      assert.match((await t.act("postsView", {}, t.owner)).html, /kit-note bad.*Check the feed's address/);
    } finally {
      html = false;
    }
  });

  test("Atom and JSON Feed; at most 10 posts", async () => {
    await setFeed("https://example.com/atom.xml");
    assert.deepEqual((await t.act("posts", {}, t.owner)).items, [
      { title: "Atom one", url: "https://example.com/a/1", image: "https://example.com/img/a1.jpg" },
      { title: "Atom two", url: "https://example.com/a/2", image: "" },
    ]);
    await setFeed("https://example.com/feed.json");
    assert.deepEqual((await t.act("posts", {}, t.owner)).items, [
      { title: "Json one", url: "https://example.com/j/1", image: "https://example.com/j/1.jpg" },
      { title: "Json two", url: "https://example.com/j/2", image: "" },
    ]);
    await setFeed("https://example.com/many.xml");
    assert.equal((await t.act("posts", {}, t.owner)).items.length, 10);
  });

  test("a 200 that is not a feed (an HTML page, JSON without items) fails the call, so the kernel keeps the posts it had", async () => {
    await setFeed("https://example.com/feed.xml");
    html = true;
    try {
      const r = await t.tryAct("posts", {}, t.owner);
      assert.equal(r.status, 500);
      assert.match(JSON.stringify(r.body), /does not answer with an RSS, Atom or JSON feed/);
    } finally {
      html = false;
    }
  });

  test("a feed that does not answer: the call fails and the page says why", async () => {
    down = true;
    try {
      assert.equal((await t.tryAct("posts", {}, t.owner)).status, 500);
      assert.match((await t.act("feedStatus", {}, t.owner)).error, /503/);
    } finally {
      down = false;
    }
  });
});

describe("latest-posts: in an automation email (end to end)", () => {
  test("the card shows the feed's posts; the email has them with tracked links", async () => {
    await setFeed("https://example.com/feed.xml");
    const install = async (b: Record<string, string>) => {
      const r = await t.k.post("/test/plugins/install", { bundle: b });
      assert.equal(r.status, 202, JSON.stringify(r.body));
      await t.k.post(`/test/approvals/${r.body.ticket.approvalId}/approve`, { userId: "owner-1" });
    };
    await install(kitBundle({ name: "news-f", scopes: ["gate.send", "forms.read", "crm.contacts.read"], flow: true }));
    await install(kitBundle({ name: "tagger-n", scopes: ["crm.contacts.write"] }));
    const call = async (plugin: string, binding: string, method: string, args: unknown[]) => {
      const r = await t.k.post(`/test/plugins/${plugin}/actions/call`, { input: { o: { binding, method, args } } });
      assert.equal(r.body.result.ok, true, JSON.stringify(r.body));
      return r.body.result.value;
    };
    const tpl = await call("news-f", "STORE", "save", [
      "news-f.template",
      { name: "News", data: { subject: "Our news", html: '<p>New on the blog:</p>{{#list.latest-posts.posts}}<p><a href="{{item.url}}">{{item.title}}</a></p>{{/list.latest-posts.posts}}', text: "New on the blog:\n{{#list.latest-posts.posts}}{{item.title}}: {{item.url}}\n{{/list.latest-posts.posts}}" } },
    ]);
    const flow = { steps: [{ id: "news", send: { template: tpl.id }, next: "done" }, { id: "done", end: true }], lists: { "latest-posts.posts": { count: 2 } } };
    const item = await call("news-f", "STORE", "save", ["news-f.tagflow", { name: "Blog news", data: { trigger: "news", flow } }]);
    const ticket = await call("news-f", "GATE", "ask", [{ item: item.id }]);
    const c = (await t.A.get(`/approvals/${ticket.approvalId}`, t.owner)).body.approval;
    assert.deepEqual(c.payload.listsPreview["latest-posts.posts"].items.map((x: { title: string }) => x.title), ["Spring &amp; summer", "Bold alert(1) news"]);
    const d = await t.A.post(`/approvals/${ticket.approvalId}/decision`, { decision: "approve", shownDigest: await payloadDigest(c.payload) }, t.owner);
    assert.equal(d.status, 200, JSON.stringify(d.body));
    await new Promise((r) => setTimeout(r, 1100));
    const email = "reader@example.com";
    const ct = await t.A.post("/contacts", { name: "Rae Reader", email }, t.owner);
    await t.k.post("/test/consent/seed", { contactId: ct.body.contact.id });
    await call("tagger-n", "CRM", "upsertContact", [{ email, tags: ["news"] }]);
    const mail = await t.until("the email", async () => {
      const log = (await t.k.get("/test/fake-core/log?plugin=news-f")).body.entries as { binding: string; args: any[] }[];
      return log.find((e) => e.binding === "OUTBOUND" && e.args[0].to === email)?.args[0] ?? null;
    }, 30_000);
    assert.ok(mail.html.includes(">Spring &#38;amp; summer</a>") && mail.html.includes(">Bold alert(1) news</a>") && !mail.html.includes("Bad image"), mail.html);
    assert.match(mail.html, /<a href="https:\/\/go\.example\.com\/_os\/c\/[^"]+">Spring/);
    assert.ok(mail.text.includes("Bold alert(1) news: "), mail.text);
    // The site then answers 200 with an HTML page: the next email still has
    // the posts kept from the last good read.
    html = true;
    try {
      await t.k.post("/test/list-cache/age", {});
      const next = "reader2@example.com";
      const c2 = await t.A.post("/contacts", { name: "Sam Reader", email: next }, t.owner);
      await t.k.post("/test/consent/seed", { contactId: c2.body.contact.id });
      await call("tagger-n", "CRM", "upsertContact", [{ email: next, tags: ["news"] }]);
      const kept = await t.until("the second email", async () => {
        const log = (await t.k.get("/test/fake-core/log?plugin=news-f")).body.entries as { binding: string; args: any[] }[];
        return log.find((e) => e.binding === "OUTBOUND" && e.args[0].to === next)?.args[0] ?? null;
      }, 30_000);
      assert.ok(kept.html.includes(">Bold alert(1) news</a>"), kept.html);
    } finally {
      html = false;
    }
  });
});
