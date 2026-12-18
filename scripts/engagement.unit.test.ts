// Issue #309: the click token and the link rewriting (engagement.ts), in
// plain Node. The redirect, the events and the setting run in workerd in
// scripts/engagement.test.ts.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CLICK_PATH, CLICK_TTL_DAYS, MAX_TRACKED_LINKS, openImage, rewriteLinks, signClick, signOpen, trackable, trackedEmail, verifyClick, verifyOpen, withOpenImage } from "../worker/kernel/engagement.ts";
import { CONTROL_PREFIXES } from "../worker/kernel/public-routes.ts";

const KEY = { VAULT_KEY: Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1)).toString("base64") };
const OTHER = { VAULT_KEY: Buffer.from(Array.from({ length: 32 }, (_, i) => 100 + i)).toString("base64") };
const O = "https://example.com";
const SEND = "0f8fad5b-d9cb-469f-a165-70867728950e";
const NOW = Date.UTC(2026, 11, 14, 12);
const TODAY = Math.floor(NOW / 86_400_000);

describe("the click token", () => {
  test("it names the send and the link, and checks out until its last day", async () => {
    const t = await signClick(KEY, SEND, 3, TODAY + 1);
    assert.ok(t.length <= 60, t);
    assert.deepEqual(await verifyClick(KEY, t, NOW), { sendId: SEND, index: 3 });
    assert.deepEqual(await verifyClick(KEY, await signClick(KEY, SEND, 0, TODAY), NOW), { sendId: SEND, index: 0 }, "it works through its last day");
  });

  test("negative: an expired token is refused", async () => {
    assert.equal(await verifyClick(KEY, await signClick(KEY, SEND, 3, TODAY - 1), NOW), null);
    assert.equal(await verifyClick(KEY, await signClick(KEY, SEND, 3, TODAY), NOW + 86_400_000), null);
  });

  test("negative: a token signed with another key is refused", async () => {
    assert.equal(await verifyClick(KEY, await signClick(OTHER, SEND, 3, TODAY + 10), NOW), null);
  });

  test("negative: any edit is refused: another link, another send, a later last day, another signature, another spelling", async () => {
    const t = await signClick(KEY, SEND, 3, TODAY + 10);
    const [id, idx, day, sig] = t.split(".");
    const other = await signClick(KEY, "1f8fad5b-d9cb-469f-a165-70867728950e", 3, TODAY + 10);
    const flip = (s: string, i: number) => s.slice(0, i) + (s[i] === "A" ? "B" : "A") + s.slice(i + 1);
    for (const bad of [
      [id, "4", day, sig],
      [other.split(".")[0], idx, day, sig],
      [id, idx, String(TODAY + 9999), sig],
      [id, idx, day, flip(sig, 0)],
      [id, idx, day, flip(sig, 21)],
      [flip(id, 21), idx, day, sig],
      [id, `0${idx}`, day, sig],
      [id, idx, `0${day}`, sig],
      [id, idx, day],
      [id, idx, day, sig, "x"],
    ]) {
      assert.equal(await verifyClick(KEY, bad.join("."), NOW), null, bad.join("."));
    }
    assert.equal(await verifyClick(KEY, `${t}x`, NOW), null);
    assert.equal(await verifyClick(KEY, "", NOW), null);
    assert.equal(await verifyClick(KEY, "x".repeat(500), NOW), null);
  });
});

describe("the open token and image (issue #335)", () => {
  test("it names the send and checks out until its last day; any edit, another key or a click token is refused", async () => {
    const t = await signOpen(KEY, SEND, TODAY + 1);
    assert.equal(await verifyOpen(KEY, t, NOW), SEND);
    assert.equal(await verifyOpen(KEY, await signOpen(KEY, SEND, TODAY - 1), NOW), null, "expired");
    assert.equal(await verifyOpen(OTHER, t, NOW), null, "another key");
    const [id, day, sig] = t.split(".");
    const flip = (s: string) => (s[0] === "A" ? "B" : "A") + s.slice(1);
    for (const bad of [[id, String(TODAY + 99), sig], [id, day, flip(sig)], [flip(id), day, sig], [id, `0${day}`, sig], [id, day]]) assert.equal(await verifyOpen(KEY, bad.join("."), NOW), null, bad.join("."));
    assert.equal(await verifyOpen(KEY, await signClick(KEY, SEND, 0, TODAY + 1), NOW), null, "a click token is not an open token");
    assert.equal(await verifyClick(KEY, `${id}.0.${day}.${sig}`, NOW), null, "nor the other way round");
  });

  test("trackedEmail: the HTML part gets the image, the text part never does, and an email without HTML gets none", async () => {
    const env = { ...KEY, PUBLIC_ORIGIN: O } as unknown as Parameters<typeof trackedEmail>[0];
    const o = { sendId: SEND, purpose: "marketing" as const, transactional: false, clicks: false, opens: true, text: `See ${O}/x`, now: NOW };
    const r = await trackedEmail(env, { ...o, html: "<p>Hi</p>" });
    const token = /\/_os\/o\/([^"]+)"/.exec(r.html)![1];
    assert.equal(await verifyOpen(KEY, token, NOW), SEND);
    assert.equal(r.text, o.text);
    assert.deepEqual(await trackedEmail(env, { ...o, html: "" }), { html: "", text: o.text });
    assert.deepEqual(await trackedEmail(env, { ...o, html: "<p>Hi</p>", opens: false }), { html: "<p>Hi</p>", text: o.text });
    assert.deepEqual(await trackedEmail(env, { ...o, html: "<p>Hi</p>", purpose: "transactional" }), { html: "<p>Hi</p>", text: o.text });
    // Issue #336: with the Owner's transactional setting on, it is tracked too.
    const t = await trackedEmail(env, { ...o, html: "<p>Hi</p>", purpose: "transactional", transactional: true });
    assert.equal(await verifyOpen(KEY, /\/_os\/o\/([^"]+)"/.exec(t.html)![1], NOW), SEND);
  });

  test("the image goes just before </body>, or at the end; its address is a control route, never a tracked link", async () => {
    const img = openImage((p) => `${O}${p}`, "tok");
    assert.equal(img, `<img src="${O}/_os/o/tok" width="1" height="1" alt="" style="display:block;width:1px;height:1px;border:0;margin:0;padding:0">`);
    assert.equal(withOpenImage("<html><body><p>Hi</p></BODY></html>", img), `<html><body><p>Hi</p>${img}</BODY></html>`);
    assert.equal(withOpenImage("<p>Hi</p>", img), `<p>Hi</p>${img}`);
    // Text that grows when lowercased ("İ" becomes two code units) does not move the cut.
    assert.equal(withOpenImage("İİİ<p>x</p></body></body>", img), `İİİ<p>x</p></body>${img}</body>`);
    assert.equal(trackable(`${O}/_os/o/tok`, O), null);
  });
});

describe("rewriting an email's links", () => {
  const rewrite = (html: string, text = "") => rewriteLinks(KEY, { sendId: SEND, origin: O, link: (p) => `${O}${p}`, html, text, now: NOW });

  test("each http(s) <a href> goes through the redirect, which names the link that was sent", async () => {
    const r = await rewrite(`<p><a href="https://shop.example.com/sale?a=1&amp;b=2">Sale</a> <a class="x" href='http://example.org/'>Org</a></p>`);
    assert.deepEqual(r.links, [
      { index: 0, url: "https://shop.example.com/sale?a=1&b=2" },
      { index: 1, url: "http://example.org/" },
    ]);
    const hrefs = [...r.html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
    assert.equal(hrefs.length, 2);
    for (const [i, h] of hrefs.entries()) {
      assert.ok(h.startsWith(`${O}${CLICK_PATH}`), h);
      assert.deepEqual(await verifyClick(KEY, h.slice(`${O}${CLICK_PATH}`.length), NOW), { sendId: SEND, index: i });
    }
    assert.match(r.html, /<a class="x" href="https:\/\/example\.com\/_os\/c\/[^"]+">Org<\/a>/);
  });

  test("the token works for the tracked-link window", async () => {
    const r = await rewrite(`<a href="https://shop.example.com/">x</a>`);
    const token = /\/_os\/c\/([^"]+)/.exec(r.html)![1];
    assert.ok(await verifyClick(KEY, token, NOW + (CLICK_TTL_DAYS - 1) * 86_400_000));
    assert.equal(await verifyClick(KEY, token, NOW + (CLICK_TTL_DAYS + 1) * 86_400_000), null);
  });

  test("negative: unsubscribe links, the kernel's own paths and anything not http(s) are left as written", async () => {
    const left = [
      `<a href="https://example.com/_os/u/v1.email.c-1.sig">Unsubscribe</a>`,
      `<a href="https://news.example.org/unsubscribe?id=1">Stop</a>`,
      `<a href="https://news.example.org/list?action=UnSubscribe">Stop</a>`,
      `<a href="https://news.example.org/%75nsubscribe">Stop</a>`,
      `<a href="https://example.com/_os/c/abc">Already</a>`,
      `<a href="https://example.com/_os/f/holidays">Form</a>`,
      `<a href="https://example.com/_os/p/generic">Provider</a>`,
      `<a href="https://example.com/_os/%75/v1.email.c-1.sig">Encoded</a>`,
      `<a href="https://example.com/_os/c%2Fabc">Encoded slash</a>`,
      `<a href="mailto:hello@example.com">Mail</a>`,
      `<a href="tel:+15550100">Call</a>`,
      `<a href="#top">Top</a>`,
      `<a href="/relative">Rel</a>`,
      `<a href="javascript:alert(1)">JS</a>`,
      `<a name="x">No href</a>`,
      `<img src="https://shop.example.com/hero.png">`,
      `<div style="background:url(https://shop.example.com/bg.png)">x</div>`,
    ];
    for (const html of left) {
      const r = await rewrite(html);
      assert.equal(r.html, html);
      assert.deepEqual(r.links, []);
    }
    assert.equal(trackable("https://example.com/_os/u/x", O), null);
    assert.equal(trackable("https://other.example/_os/u/x", O), "https://other.example/_os/u/x", "another site's path is only a path");
  });

  test("a file the workspace serves is content, so its link is tracked with its version and query intact (issue #335)", async () => {
    const file = `${O}/_os/m/0f8fad5b-d9cb-469f-a165-70867728950e/v3/Menu-2026.pdf`;
    const r = await rewrite(`<a href="${file}?os_s=${SEND}">PDF</a> <a href="${file}">Again</a>`, `The menu: ${file}?os_s=${SEND}.`);
    assert.deepEqual(r.links, [
      { index: 0, url: `${file}?os_s=${SEND}` },
      { index: 1, url: file },
    ]);
    assert.ok(!r.html.includes("/_os/m/") && !r.text.includes("/_os/m/"), r.html + r.text);
    const short = /https:\/\/example\.com\/_os\/c\/[^"]+/.exec(r.html)![0];
    assert.equal(r.text, `The menu: ${short}.`, "the same link has one redirect in both parts");
    for (const p of ["/_os/m/x", "/_os/app/", "/_os", "/_os/", "/_os/unknown/x"]) assert.equal(trackable(`${O}${p}`, O), `${O}${p}`, `${p} is not a control route`);
    assert.deepEqual([...CONTROL_PREFIXES].sort(), ["/_os/c/", "/_os/f/", "/_os/h/", "/_os/o/", "/_os/p/", "/_os/s/", "/_os/u/"], "the control routes come from the public router's table");
  });

  test("the text part gets the short redirect address in place of each link; the same link has one index in both parts", async () => {
    const r = await rewrite(`<a href="https://shop.example.com/sale">Sale</a>`, "See https://shop.example.com/sale. Or https://example.org/info, and stop: https://example.com/_os/u/v1.email.c.s");
    assert.deepEqual(r.links, [
      { index: 0, url: "https://shop.example.com/sale" },
      { index: 1, url: "https://example.org/info" },
    ]);
    const shorts = [...r.text.matchAll(/https:\/\/example\.com\/_os\/c\/[A-Za-z0-9_-]{22}\.\d+\.\d+\.[A-Za-z0-9_-]{22}/g)].map((m) => m[0]);
    assert.equal(shorts.length, 2);
    assert.ok(r.text.startsWith(`See ${shorts[0]}. Or ${shorts[1]}, and stop: https://example.com/_os/u/v1.email.c.s`), r.text);
    assert.ok(r.html.includes(shorts[0]), "the HTML and the text share the link's redirect");
  });

  test(`at most ${MAX_TRACKED_LINKS} links are tracked; the rest are left as written`, async () => {
    const html = Array.from({ length: MAX_TRACKED_LINKS + 5 }, (_, i) => `<a href="https://shop.example.com/p/${i}">${i}</a>`).join("");
    const r = await rewrite(html);
    assert.equal(r.links.length, MAX_TRACKED_LINKS);
    assert.ok(r.html.includes(`<a href="https://shop.example.com/p/${MAX_TRACKED_LINKS}">`));
  });
});
