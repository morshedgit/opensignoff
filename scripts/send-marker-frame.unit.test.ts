// Issue #380: a form framed on the main site takes the os_s send marker from
// its parent page, only from an origin the kernel names (SITE_ORIGINS) and
// only in a send id's shape. The kernel gives the form the origins and an
// empty _os_s field (forms.ts withTokens); the Forms plugin's page script
// fills it (catalog/forms/worker.ts); the post reads it (forms.ts sendMarker).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import { sendMarker, withTokens } from "../worker/kernel/forms.ts";
import { TEST_SECRETS } from "./harness.ts";

const SEND = "0b6f1f53-3b0e-4a1c-9d6e-5f0f2f6d7a11";
const DOC = `<html><body><form method="post" action="/_os/f/forms/news"><input name="email"></form></body></html>`;
const env = (SITE_ORIGINS?: string) => ({ VAULT_KEY: TEST_SECRETS.VAULT_KEY, SITE_ORIGINS });

test("the served form names the main-site origins and carries an empty _os_s field", async () => {
  const html = await withTokens(env("https://example.com,https://www.example.com,http://bad.test"), "/forms/news", DOC);
  assert.match(html, /<form method="post" action="\/_os\/f\/forms\/news" data-os-sites="https:\/\/example\.com https:\/\/www\.example\.com"><input type="hidden" name="_os_t"/);
  assert.match(html, /<input type="hidden" name="_os_s" value="">/);
  assert.doesNotMatch(await withTokens(env(), "/forms/news", DOC), /data-os-sites/);
});

test("the post takes a marker only in a send id's shape", () => {
  assert.equal(sendMarker(SEND), SEND);
  for (const bad of ["", null, undefined, "x", `${SEND}x`, `"><script>`, "0b6f1f53-3b0e-4a1c-9d6e-5f0f2f6d7a1", `${SEND}&a=1`]) assert.equal(sendMarker(bad), null);
});

// The page script run against a small stand-in for the page and its parent.
function framedPage(sites: string | null) {
  const src = readFileSync(new URL("../catalog/forms/worker.ts", import.meta.url), "utf8");
  const script = /const SCRIPT = `([\s\S]*?)`;/.exec(src)![1];
  const field = { value: "" };
  const handlers: ((e: unknown) => void)[] = [];
  const parent = { postMessage() {} };
  const form = {
    getAttribute: (n: string) => (n === "data-os-sites" ? sites : null),
    querySelector: (s: string) => (s === 'input[name="_os_s"]' ? field : null),
    querySelectorAll: () => [],
    addEventListener() {},
  };
  const doc = {
    documentElement: { setAttribute() {}, scrollHeight: 10 },
    body: {},
    querySelector: (s: string) => (s.startsWith("form[") ? form : null),
  };
  const win: Record<string, unknown> = { URLSearchParams, document: doc, location: { pathname: "/forms/news", search: "" }, parent, addEventListener: (_n: string, f: (e: unknown) => void) => handlers.push(f) };
  win.window = win;
  vm.runInNewContext(script, win);
  const send = (data: unknown, origin: string, source: unknown = parent) => handlers.forEach((h) => h({ data, origin, source }));
  return { field, send, parent };
}

test("the framed form takes the marker from a main-site origin only", () => {
  const sites = "https://example.com https://www.example.com";
  const ok = framedPage(sites);
  ok.send({ osFormSend: SEND }, "https://www.example.com");
  assert.equal(ok.field.value, SEND);

  for (const [data, origin, why] of [
    [{ osFormSend: SEND }, "https://evil.test", "another site"],
    [{ osFormSend: SEND }, "https://example.com.evil.test", "a suffix of a main-site host"],
    [{ osFormSend: SEND }, "https://shop.example.com", "a sibling host not listed"],
    [{ osFormSend: SEND }, "http://example.com", "another scheme"],
    [{ osFormSend: "<b>x</b>" }, "https://example.com", "a value of the wrong shape"],
    [{ osFormSend: 5 }, "https://example.com", "a value of the wrong type"],
  ] as const) {
    const p = framedPage(sites);
    p.send(data, origin);
    assert.equal(p.field.value, "", why);
  }
  const notParent = framedPage(sites);
  notParent.send({ osFormSend: SEND }, "https://example.com", {});
  assert.equal(notParent.field.value, "", "a message from a window that is not the parent");
  const none = framedPage(null);
  none.send({ osFormSend: SEND }, "https://example.com");
  assert.equal(none.field.value, "", "no main-site origin is set");
});

test("the embed snippet passes the marker to the frame, aimed at the public host's origin", () => {
  const src = readFileSync(new URL("../catalog/forms/worker.ts", import.meta.url), "utf8");
  assert.match(src, /osFormSend:new URLSearchParams\(location\.search\)\.get\("os_s"\)\|\|""/);
  assert.match(src, /postMessage\(m\(\),O\)/);
});
