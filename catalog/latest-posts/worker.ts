// Latest Posts: the newest posts of the business's own website feed as the
// list "posts" (manifest lists, issue #436), for automation emails:
// {{#list.latest-posts.posts}} ... {{item.title}} {{item.url}} {{item.image}}
// ... {{/list.latest-posts.posts}}.
//
// - The feed is an https address on one of the plugin's allowed hosts
//   (manifest http.allowedHosts, which an Owner consents to at install),
//   set on its Feed page. The kernel's gateway refuses any other host and
//   follows no redirect.
// - It reads RSS (item: title, link, media:thumbnail, media:content or an
//   image enclosure), Atom (entry: title, link rel alternate, a link rel
//   enclosure of an image type) and JSON Feed (items: title, url, image or
//   banner_image), in the feed's order (feeds list the newest first).
// - Every value is the website's, so untrusted: a title is plain text (its
//   markup and hidden characters out, at most 200 characters); a link or an
//   image is resolved against the feed and kept only when it is https on
//   the feed's own address (no other host, no user name or password). A
//   post without such a link is left out; an image that fails is empty. The
//   kernel checks the list again and escapes every value it puts in an email.
import type { Plugin, PluginContext, JsonObject } from "@opensignoff/contract/v0";

type Scopes = "http.read";
type Ctx = PluginContext<Scopes>;
type Post = { title: string; url: string; image: string };

const MAX = 10;
// At most 2 MiB of feed, its first 100 items, 20,000 characters of each.
const BODY_MAX = 2 * 1048576;
const ITEMS_READ = 100;
const ITEM_CHARS = 20_000;
const TITLE_MAX = 200;
const URL_MAX = 2000;
const HIDDEN = /[\p{Cc}\p{Cf}\u{2028}\u{2029}\u{FE00}-\u{FE0F}\u{E0100}-\u{E01EF}]/gu;
const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

// XML text once: a CDATA section as it is, else its character references
// read. Never twice, so "&amp;lt;" is the text "&lt;".
function xmlText(raw: string): string {
  const cdata = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/.exec(raw);
  if (cdata) return cdata[1];
  return raw.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,6});/gi, (m, ref: string) => {
    if (ref[0] !== "#") return NAMED[ref.toLowerCase()] ?? m;
    const n = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : Number(ref.slice(1));
    return n > 0 && n < 0x110000 && !(n >= 0xd800 && n < 0xe000) ? String.fromCodePoint(n) : "";
  });
}

function cleanTitle(raw: string): string {
  const t = raw.replace(/<[^>]*>/g, " ").replace(HIDDEN, " ").replace(/\s+/g, " ").trim();
  const chars = Array.from(t);
  return chars.length > TITLE_MAX ? `${chars.slice(0, TITLE_MAX - 1).join("").trimEnd()}…` : t;
}

// A link or an image: https on the feed's own address. Its href, or null.
function sameOriginHttps(raw: string, feed: URL): string | null {
  const v = raw.trim();
  if (!v || v.length > URL_MAX || /[\p{Cc}\p{Cf}]/u.test(v)) return null;
  let u: URL;
  try {
    u = new URL(v, feed);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.origin !== feed.origin || u.username || u.password) return null;
  return u.href.length <= URL_MAX ? u.href : null;
}

function cleanPost(raw: { title?: unknown; url?: unknown; image?: unknown }, feed: URL): Post | null {
  const title = typeof raw.title === "string" ? cleanTitle(raw.title) : "";
  const url = typeof raw.url === "string" ? sameOriginHttps(raw.url, feed) : null;
  if (!title || !url) return null;
  const image = typeof raw.image === "string" ? (sameOriginHttps(raw.image, feed) ?? "") : "";
  return { title, url, image };
}

const attr = (tag: string, name: string): string | null => {
  const m = new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, "i").exec(tag);
  return m ? xmlText(m[2] ?? m[3] ?? "") : null;
};
const element = (xml: string, name: string): string | null => {
  const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i").exec(xml);
  return m ? m[1] : null;
};
const tags = (xml: string, name: string): string[] => [...xml.matchAll(new RegExp(`<${name}\\b[^>]*>`, "gi"))].map((m) => m[0]);
const isImageType = (t: string) => (attr(t, "type") ?? "").toLowerCase().startsWith("image/");

// One RSS item or Atom entry.
function xmlPost(x: string): { title: string; url: string; image: string } {
  const title = xmlText(element(x, "title") ?? "");
  let url = "";
  const rss = element(x, "link");
  if (rss !== null && rss.trim()) url = xmlText(rss).trim();
  else {
    const alt = tags(x, "link").find((t) => {
      const rel = attr(t, "rel");
      return rel === null || rel === "alternate";
    });
    url = alt ? (attr(alt, "href") ?? "") : "";
  }
  const media = tags(x, "media:content").filter((t) => attr(t, "medium") === "image" || isImageType(t) || (attr(t, "medium") === null && attr(t, "type") === null));
  const image =
    [...tags(x, "media:thumbnail"), ...media].map((t) => attr(t, "url")).find((u) => !!u) ??
    tags(x, "enclosure").filter(isImageType).map((t) => attr(t, "url")).find((u) => !!u) ??
    tags(x, "link").filter((t) => attr(t, "rel") === "enclosure" && isImageType(t)).map((t) => attr(t, "href")).find((u) => !!u) ??
    "";
  return { title, url, image };
}

// The posts of a feed, at most MAX, each checked.
// The posts of a feed, at most MAX, each checked. Throws when the body is
// not a feed (an HTML page answering 200, a JSON document without items),
// so the call fails and the kernel keeps the posts it had.
function parseFeed(body: string, feed: URL): Post[] {
  if (body.length > BODY_MAX) throw new Error(`the feed is over ${BODY_MAX / 1048576} MiB`);
  const raw: { title?: unknown; url?: unknown; image?: unknown }[] = [];
  const trimmed = body.trimStart();
  if (trimmed.startsWith("{")) {
    let doc: unknown;
    try {
      doc = JSON.parse(trimmed);
    } catch {
      throw new Error("the feed is not valid JSON");
    }
    const items = doc && typeof doc === "object" ? (doc as { items?: unknown }).items : undefined;
    if (!Array.isArray(items)) throw new Error("the feed is JSON without items, so not a JSON Feed");
    for (const it of items.slice(0, ITEMS_READ)) {
      if (!it || typeof it !== "object") continue;
      const i = it as Record<string, unknown>;
      raw.push({ title: i.title, url: i.url ?? i.external_url, image: typeof i.image === "string" ? i.image : i.banner_image });
    }
  } else {
    // An RSS, RDF or Atom document: its root element is one of those.
    const root = /^(?:<\?xml[^>]*\?>\s*)?(?:<!--[\s\S]*?-->\s*|<!DOCTYPE[^>]*>\s*|<\?[^>]*\?>\s*)*<(rss|feed|rdf:RDF)\b/i.exec(trimmed);
    if (!root) throw new Error("the address does not answer with an RSS, Atom or JSON feed");
    let n = 0;
    for (const m of body.matchAll(/<(item|entry)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
      raw.push(xmlPost(m[2].slice(0, ITEM_CHARS)));
      if (++n >= ITEMS_READ) break;
    }
  }
  const out: Post[] = [];
  for (const r of raw) {
    const p = cleanPost(r, feed);
    if (p) out.push(p);
    if (out.length === MAX) break;
  }
  return out;
}

function feedOf(ctx: Ctx): string | null {
  const row = ctx.sql.exec<{ url: string }>("SELECT url FROM feed WHERE id = 1").toArray()[0];
  return row ? (row.url as string) : null;
}

// One read of the feed through the kernel's gateway. Throws with the reason.
async function readPosts(ctx: Ctx): Promise<Post[]> {
  const url = feedOf(ctx);
  if (!url) throw new Error("No feed is set yet: set your website's feed on the Feed page.");
  const at = new Date().toISOString();
  try {
    const res = await ctx.env.HTTP.get({ url, headers: { accept: "application/feed+json, application/json, application/atom+xml, application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.1" } });
    if (res.status !== 200) throw new Error(`the feed answered ${res.status}`);
    const posts = parseFeed(res.body.text, new URL(url));
    ctx.sql.exec("UPDATE feed SET read_at = ?, read_error = NULL WHERE id = 1", at);
    return posts;
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    ctx.sql.exec("UPDATE feed SET read_at = ?, read_error = ? WHERE id = 1", at, why.slice(0, 300));
    throw new Error(`The feed could not be read: ${why}`);
  }
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const emptyView = (title: string, body: string) => ({ html: `<div class="kit-page"><div class="kit-empty"><h2>${esc(title)}</h2><p>${esc(body)}</p></div></div>` });

export default {
  actions: {
    // The list provider (manifest lists "posts"): the kernel calls it with
    // {} when an automation email with the list goes.
    async posts(_input: Record<string, never>, ctx: Ctx): Promise<JsonObject> {
      return { items: await readPosts(ctx) };
    },
    async previewPosts(_input: Record<string, never>, ctx: Ctx): Promise<JsonObject> {
      if (!feedOf(ctx)) return { rows: [] };
      return { rows: await readPosts(ctx) };
    },
    async postsView(_input: Record<string, never>, ctx: Ctx): Promise<JsonObject> {
      if (!feedOf(ctx)) return emptyView("No blog connected yet", "Add your blog's feed under Plugins, Latest Posts. Its newest posts show here, and an automation can send them.");
      try {
        const posts = await readPosts(ctx);
        if (!posts.length) return emptyView("No posts yet", "Your blog's feed is connected, and it has no posts.");
        return { html: `<div class="kit-page"><p class="kit-quiet">The newest posts on your website. An automation can send them.</p><ul class="kit-list">${posts.map((p) => `<li><b>${esc(p.title)}</b><span class="kit-quiet kit-code">${esc(p.url)}</span></li>`).join("")}</ul></div>` };
      } catch (err) {
        return { html: `<div class="kit-page"><p class="kit-note bad">${esc(err instanceof Error ? err.message : String(err))}</p><p class="kit-quiet">Check the feed's address under Plugins, Latest Posts.</p></div>` };
      }
    },
    async feedStatus(_input: Record<string, never>, ctx: Ctx): Promise<JsonObject> {
      const row = ctx.sql.exec<{ url: string; read_at: string | null; read_error: string | null }>("SELECT url, read_at, read_error FROM feed WHERE id = 1").toArray()[0];
      return row ? { url: row.url as string, readAt: (row.read_at as string | null) ?? null, error: (row.read_error as string | null) ?? null } : { url: null, readAt: null, error: null };
    },
    async setFeed(input: { url: string }, ctx: Ctx): Promise<JsonObject> {
      const raw = input.url.trim();
      let u: URL;
      try {
        u = new URL(raw);
      } catch {
        throw new Error("Give the feed's full https address, such as https://example.com/feed.xml.");
      }
      if (u.protocol !== "https:" || u.username || u.password) throw new Error("The feed must be an https address without a user name or password.");
      ctx.sql.exec("INSERT INTO feed (id, url, updated_at) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET url = excluded.url, updated_at = excluded.updated_at, read_at = NULL, read_error = NULL", u.href, new Date().toISOString());
      return { ok: true, url: u.href, message: `The feed is ${u.href}. Automation emails that show its posts read it when each email goes.` };
    },
  },
} satisfies Plugin<Scopes>;
