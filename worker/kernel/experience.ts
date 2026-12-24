// Experience frames (issue #296, docs/kernel.md section 28): a plugin's own
// script on a core screen, as a view mode of Media, Contacts or a kind's
// list, or as a panel on a file, a contact or a thing.
//
// The frame is the one place plugin code runs in the person's browser, so
// every part of it is the kernel's:
//   - the document: the kernel's bootstrap and the plugin's code, both
//     inline and both named by their SHA-256 in the CSP, so nothing else runs;
//   - the CSP: `sandbox allow-scripts` (an opaque origin even when the
//     address is opened on its own, so the session cookie and the app's
//     storage are out of reach), no network at all (`connect-src 'none'` and
//     `default-src 'none'`), images only from data:, blob: and the kernel's
//     own signed file addresses, no forms, no nested frames, no workers;
//   - the channel: `window.opensignoff`, which posts each call to the app;
//     the app forwards it to POST .../call, where the supervisor checks it
//     against the allow-list below, the plugin's scopes and the person's
//     role, limits how many calls a person makes, and the route writes it to
//     the plugin log.
// The app draws the "From the plugin" strip outside the frame and falls back
// to its own screen when the frame fails (src/shell/experience.ts).
import { bindingsFor, effectiveScopes, EXPERIENCE_SCRIPT_BREAK, SCOPES, type ExperienceDecl, type Manifest } from "../../contract/v0/validate.ts";
import type { ExperienceOp } from "../../contract/v0/types.ts";
import type { Role } from "./identity.ts";

const ANY: readonly Role[] = ["owner", "marketer", "staff"];

// The reads a frame may make: the read methods of the plugin's own stubs.
// Each also names the roles that may make it, the same as the app's own
// routes for that data (every role reads contacts, files and the store).
export const EXPERIENCE_OPS: Record<ExperienceOp, { binding: string; method: string; roles: readonly Role[] }> = {
  "MEDIA.list": { binding: "MEDIA", method: "list", roles: ANY },
  "MEDIA.get": { binding: "MEDIA", method: "get", roles: ANY },
  "MEDIA.getFileFields": { binding: "MEDIA", method: "getFileFields", roles: ANY },
  "CRM.getContact": { binding: "CRM", method: "getContact", roles: ANY },
  "CRM.findContacts": { binding: "CRM", method: "findContacts", roles: ANY },
  "CRM.searchContacts": { binding: "CRM", method: "searchContacts", roles: ANY },
  "CRM.getContactFields": { binding: "CRM", method: "getContactFields", roles: ANY },
  "CRM.getHistory": { binding: "CRM", method: "getHistory", roles: ANY },
  "STORE.list": { binding: "STORE", method: "list", roles: ANY },
  "STORE.get": { binding: "STORE", method: "get", roles: ANY },
  "GATE.status": { binding: "GATE", method: "status", roles: ANY },
};
export const isExperienceOp = (op: unknown): op is ExperienceOp => typeof op === "string" && Object.hasOwn(EXPERIENCE_OPS, op);

// Issue #297: the writes an editor may make through the channel, besides an
// image's bytes (their own route) and a merge (a core dialog, then a core
// route). Each names the mount it belongs to and the scope it needs.
export const EXPERIENCE_WRITES = { "CRM.updateContact": { mount: "contact.editor", scope: "crm.contacts.write" } } as const;
export type ExperienceWrite = keyof typeof EXPERIENCE_WRITES;
const isExperienceWrite = (op: unknown): op is ExperienceWrite => typeof op === "string" && Object.hasOwn(EXPERIENCE_WRITES, op);

// One call from a frame: a read, one of the plugin's own actions, or an
// editor's write to the item it was opened on (`target`, which the app
// sets, never the frame).
export type ChannelCall =
  | { kind: "read"; op: ExperienceOp; args: unknown[] }
  | { kind: "action"; name: string; input: Record<string, unknown> }
  | { kind: "write"; op: ExperienceWrite; target: string; input: Record<string, unknown> };
export const MAX_CHANNEL_ARGS = 4;
export const MAX_CHANNEL_BODY = 16 * 1024;

// What the request body asked for, or why it is not a call.
export function parseChannelCall(body: Record<string, unknown>): ChannelCall | string {
  if (JSON.stringify(body).length > MAX_CHANNEL_BODY) return `A call is at most ${MAX_CHANNEL_BODY} bytes.`;
  if (body.action !== undefined) {
    if (typeof body.action !== "string" || !/^[a-z][a-zA-Z0-9]{0,47}$/.test(body.action)) return "action must be the name of one of the plugin's actions.";
    const input = body.input ?? {};
    if (!input || typeof input !== "object" || Array.isArray(input)) return "input must be an object.";
    return { kind: "action", name: body.action, input: input as Record<string, unknown> };
  }
  if (body.write !== undefined) {
    if (!isExperienceWrite(body.write)) return `write must be one of ${Object.keys(EXPERIENCE_WRITES).join(", ")}.`;
    if (typeof body.target !== "string" || !/^[A-Za-z0-9-]{1,64}$/.test(body.target)) return "target must be the id of the item the editor was opened on.";
    const input = body.input ?? {};
    if (!input || typeof input !== "object" || Array.isArray(input)) return "input must be an object.";
    return { kind: "write", op: body.write, target: body.target, input: input as Record<string, unknown> };
  }
  if (!isExperienceOp(body.op)) return `op must be one of ${Object.keys(EXPERIENCE_OPS).join(", ")}.`;
  const args = body.args ?? [];
  if (!Array.isArray(args) || args.length > MAX_CHANNEL_ARGS) return `args must be a list of at most ${MAX_CHANNEL_ARGS} values.`;
  return { kind: "read", op: body.op, args };
}

// Why this call may not run, in the order the kernel checks: the
// experience exists, the call is on its allow-list, the plugin holds the
// scope, and the person's role may make it. Null when it may. An action's
// own roles are checked again by callAction, as for every action.
export type ChannelRefusal = { status: 403 | 404; code: string; message: string };
export function channelRefusal(m: Manifest, experience: string, call: ChannelCall, role: Role): ChannelRefusal | null {
  const e = (m.experiences ?? []).find((x) => x.id === experience);
  if (!e) return { status: 404, code: "experience.unknown", message: `Plugin ${m.name} has no experience ${experience}.` };
  if (call.kind === "action") {
    if (!(e.actions ?? []).includes(call.name)) return { status: 403, code: "experience.action", message: `The experience ${experience} may not run the action ${call.name}: the manifest does not list it for this experience.` };
    const def = m.actions.find((a) => a.name === call.name);
    if (def?.roles !== undefined && !def.roles.includes(role)) return { status: 403, code: "action.forbidden", message: "Your role may not run this action. Ask an Owner." };
    return null;
  }
  if (call.kind === "write") {
    const w = EXPERIENCE_WRITES[call.op];
    if (e.mount !== w.mount) return { status: 403, code: "experience.write", message: `The experience ${experience} is not an editor that may use ${call.op} (it is ${e.mount}).` };
    if (!effectiveScopes(m.scopes).includes(w.scope)) return { status: 403, code: "experience.scope", message: `Plugin ${m.name} does not hold ${w.scope}, which ${call.op} needs.` };
    // Every role changes a contact's details in the app, so every role may
    // here; the save itself keeps a stopped contact's address (contact-save.ts).
    return null;
  }
  const op = EXPERIENCE_OPS[call.op];
  if (!readOnlyBindings(m.scopes)[op.binding]?.includes(op.method)) return { status: 403, code: "experience.scope", message: `Plugin ${m.name} does not hold a permission that allows ${call.op}.` };
  if (!op.roles.includes(role)) return { status: 403, code: "experience.role", message: `Your role may not use ${call.op}.` };
  return null;
}

// The stubs a frame's reads and a card's view get. The supervisor mints
// exactly these, so the allow-list above and the stubs agree: the stubs of
// the read scopes (never the network), plus the read half of some scopes
// that also write. Never a write, a send or an emit, whatever else the
// plugin holds.
const READ_SCOPES = new Set(SCOPES.filter((s) => s.effect === "read" && s.binding !== "HTTP").map((s) => s.name));
const READ_HALVES: Record<string, readonly (readonly [binding: string, method: string])[]> = {
  // GATE.triggers (issue #344): the trigger catalogue, read-only.
  // GATE.checkPlaceholders (issue #463): a check that reads nothing else.
  // GATE.sendStatus (issue #412): how one of its own sends stands.
  "gate.send": [
    ["GATE", "status"],
    ["GATE", "triggers"],
    ["GATE", "checkPlaceholders"],
    ["GATE", "sendStatus"],
  ],
  "crm.fields.write": [["CRM", "getContactFields"]],
  "media.fields": [["MEDIA", "getFileFields"]],
  "gate.share": [["GATE", "status"]],
};
export function readOnlyBindings(scopes: readonly string[]): Record<string, string[]> {
  const held = effectiveScopes(scopes);
  const out = bindingsFor(held.filter((s) => READ_SCOPES.has(s)));
  for (const s of held) {
    for (const half of READ_HALVES[s] ?? []) out[half[0]] = [...new Set([...(out[half[0]] ?? []), half[1]])].sort();
  }
  return out;
}

// Issue #297: who may save a new version of a file from an editor: the
// upload's roles. Checked on the server with the mount and the scope.
export const FILE_WRITE_ROLES: readonly Role[] = ["owner", "marketer"];
export function fileSaveRefusal(m: Manifest, experience: string, role: Role): ChannelRefusal | null {
  const e = (m.experiences ?? []).find((x) => x.id === experience);
  if (!e) return { status: 404, code: "experience.unknown", message: `Plugin ${m.name} has no experience ${experience}.` };
  if (e.mount !== "file.editor") return { status: 403, code: "experience.write", message: `The experience ${experience} is not a file editor (it is ${e.mount}), so it cannot save files.` };
  if (!effectiveScopes(m.scopes).includes("media.write")) return { status: 403, code: "experience.scope", message: `Plugin ${m.name} does not hold media.write, so it cannot save files.` };
  if (!FILE_WRITE_ROLES.includes(role)) return { status: 403, code: "experience.role", message: "Only an Owner or a Marketer saves a new version of a file." };
  return null;
}

// How many calls one person's frames of one plugin may make: a frame that
// loops is cut off and the rest of the app keeps working. Counted by the
// plugin's supervisor, in memory.
export const CHANNEL_LIMIT = { calls: 120, windowMs: 60_000 };
export class CallWindow {
  readonly #hits = new Map<string, number[]>();
  readonly limit: number;
  readonly windowMs: number;
  constructor(limit = CHANNEL_LIMIT.calls, windowMs = CHANNEL_LIMIT.windowMs) {
    this.limit = limit;
    this.windowMs = windowMs;
  }
  // True and counted when `key` has room; false when it is over the limit.
  admit(key: string, now = Date.now()): boolean {
    const since = now - this.windowMs;
    const kept = (this.#hits.get(key) ?? []).filter((t) => t > since);
    if (kept.length >= this.limit) {
      this.#hits.set(key, kept);
      return false;
    }
    kept.push(now);
    this.#hits.set(key, kept);
    if (this.#hits.size > 1000) for (const [k, v] of this.#hits) if (!v.some((t) => t > since)) this.#hits.delete(k);
    return true;
  }
}

// The kernel's part of every frame, run before the plugin's code: removes
// WebRTC (it can reach the network around a CSP), then offers
// `window.opensignoff` and says hello to the app. The app answers with a
// token for this frame and where it is; every later message carries the
// token. A throw, a rejected promise nobody caught, or `fail()` reports a
// crash, held until the app has connected. Fixed text: its hash is in the
// CSP.
export const EXPERIENCE_BOOTSTRAP = `(function () {
  "use strict";
  var w = window;
  ["RTCPeerConnection", "webkitRTCPeerConnection", "RTCDataChannel", "RTCRtpSender", "RTCRtpReceiver", "RTCRtpTransceiver", "RTCIceTransport", "RTCDtlsTransport", "RTCSctpTransport", "RTCSessionDescription", "RTCIceCandidate"].forEach(function (k) {
    try { delete w[k]; } catch (e) {}
    try { Object.defineProperty(w, k, { value: undefined, writable: false, configurable: false }); } catch (e) {}
  });
  // A CSP blocks a request, not the name lookup a hint or a refresh starts:
  // links that ask the browser to reach an address early, and every
  // <meta http-equiv>, are taken out as they appear, and the setters that
  // would make one are refused. location itself cannot be frozen (browsers
  // make it unforgeable); the app's frame-src and its second-load check
  // stop the navigation.
  var BAD_REL = /(^|\\s)(preconnect|prefetch|preload|modulepreload|dns-prefetch|prerender)(\\s|$)/i;
  function bad(n) {
    if (!n || n.nodeType !== 1) return false;
    if (n.tagName === "LINK") return BAD_REL.test(n.getAttribute("rel") || "");
    return n.tagName === "META" && n.hasAttribute("http-equiv");
  }
  function scrub(n) {
    if (!n || n.nodeType !== 1) return;
    if (bad(n)) { n.remove(); return; }
    if (n.querySelectorAll) { var list = n.querySelectorAll("link, meta[http-equiv]"); for (var i = 0; i < list.length; i++) if (bad(list[i])) list[i].remove(); }
  }
  new MutationObserver(function (records) {
    records.forEach(function (r) { if (r.type === "attributes") scrub(r.target); else r.addedNodes.forEach(scrub); });
  }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ["rel", "http-equiv"] });
  var setAttr = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name, value) {
    var n = String(name).toLowerCase();
    if ((this.tagName === "LINK" && n === "rel" && BAD_REL.test(String(value))) || (this.tagName === "META" && n === "http-equiv")) return;
    return setAttr.call(this, name, value);
  };
  try { Object.defineProperty(HTMLLinkElement.prototype, "rel", { get: function () { return this.getAttribute("rel") || ""; }, set: function (v) { this.setAttribute("rel", v); }, configurable: false }); } catch (e) {}
  try { Object.defineProperty(HTMLLinkElement.prototype, "relList", { get: function () { return { add: function () {}, remove: function () {}, toggle: function () { return false; }, contains: function () { return false; }, value: "" }; }, configurable: false }); } catch (e) {}
  try { Object.defineProperty(HTMLMetaElement.prototype, "httpEquiv", { get: function () { return ""; }, set: function () {}, configurable: false }); } catch (e) {}
  try { Object.defineProperty(w, "open", { value: function () { return null; }, writable: false, configurable: false }); } catch (e) {}
  var parent = w.parent, token = null, context = null, seq = 0, waits = {}, readyQ = [], held = null;
  function post(m) { parent.postMessage(m, "*"); }
  function send(m) { m.token = token; post(m); }
  function fail(message) {
    var text = String(message == null ? "" : message).slice(0, 500);
    if (token === null) { if (held === null) held = text; } else send({ type: "fail", message: text });
  }
  w.addEventListener("message", function (e) {
    if (e.source !== parent) return;
    var m = e.data;
    if (!m || typeof m !== "object") return;
    if (m.type === "init") {
      if (token !== null || typeof m.token !== "string") return;
      token = m.token;
      context = Object.freeze(m.context && typeof m.context === "object" ? m.context : {});
      if (held !== null) { send({ type: "fail", message: held }); return; }
      readyQ.splice(0).forEach(function (r) { r(context); });
      return;
    }
    if (token === null || m.token !== token) return;
    if (m.type === "ping") { send({ type: "pong" }); return; }
    if (m.type === "result" && typeof m.seq === "number" && waits[m.seq]) {
      var cb = waits[m.seq];
      delete waits[m.seq];
      if (m.ok) cb[0](m.value); else cb[1](new Error(String(m.error || "The call was refused.")));
    }
  });
  w.addEventListener("error", function (e) { fail(e && e.message ? e.message : "The script failed."); });
  w.addEventListener("unhandledrejection", function (e) { var r = e && e.reason; fail(r && r.message ? r.message : String(r)); });
  function request(m) {
    return new Promise(function (resolve, reject) {
      if (token === null) { reject(new Error("Wait for opensignoff.ready() first.")); return; }
      m.seq = ++seq;
      waits[m.seq] = [resolve, reject];
      send(m);
    });
  }
  var api = Object.freeze({
    ready: function () { return new Promise(function (r) { if (context) r(context); else readyQ.push(r); }); },
    call: function (op, args) { return request({ type: "call", op: String(op), args: Array.isArray(args) ? args : [] }); },
    action: function (name, input) { return request({ type: "action", name: String(name), input: input && typeof input === "object" ? input : {} }); },
    saveFile: function (data, contentType) {
      return Promise.resolve(data && typeof data.arrayBuffer === "function" ? data.arrayBuffer() : data).then(function (bytes) {
        return request({ type: "save", bytes: bytes, contentType: contentType == null ? String((data && data.type) || "") : String(contentType) });
      });
    },
    readFile: function () {
      return request({ type: "file" }).then(function (r) { return new Blob([r.bytes], { type: String(r.contentType || "") }); });
    },
    updateContact: function (patch) { return request({ type: "update", input: patch && typeof patch === "object" ? patch : {} }); },
    mergeContacts: function (other) { return request({ type: "merge", other: String(other) }); },
    open: function (target) { if (token !== null) send({ type: "open", target: target }); },
    resize: function (height) { if (token !== null) send({ type: "resize", height: Number(height) }); },
    fail: function (message) { fail(message); }
  });
  Object.defineProperty(w, "opensignoff", { value: api, writable: false, configurable: false, enumerable: true });
  post({ type: "hello" });
})();`;

export async function scriptHash(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  let bin = "";
  for (const b of digest) bin += String.fromCharCode(b);
  return `'sha256-${btoa(bin)}'`;
}

// The frame's CSP. `origin` is the kernel's own origin (the address the
// frame was asked at): signed file addresses are the only images from the
// network, and only under /api/files/.
export function experienceCsp(origin: string, hashes: readonly string[]): string {
  return [
    "sandbox allow-scripts",
    "default-src 'none'",
    `script-src ${hashes.join(" ")}`,
    "style-src 'unsafe-inline'",
    `img-src data: blob: ${origin}/api/files/`,
    "font-src data:",
    "media-src data: blob:",
    "connect-src 'none'",
    "frame-src 'none'",
    "child-src 'none'",
    "worker-src 'none'",
    "object-src 'none'",
    "manifest-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "frame-ancestors 'self'",
  ].join("; ");
}

// Features the frame never gets, whatever its code asks for.
export const EXPERIENCE_PERMISSIONS = "camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), hid=(), bluetooth=(), display-capture=(), publickey-credentials-get=(), clipboard-read=(), clipboard-write=(), picture-in-picture=(), fullscreen=(), autoplay=(), web-share=(), screen-wake-lock=(), idle-detection=(), storage-access=(), local-fonts=(), window-management=(), publickey-credentials-create=(), otp-credentials=()";

// The whole frame: the theme's variables, the bootstrap, then the plugin's
// code. Null when the code could end its <script> element (the validator
// refuses such a bundle; this is the kernel's own check).
export async function experienceResponse(o: { origin: string; code: string; style: string; root: string }): Promise<Response | null> {
  if (EXPERIENCE_SCRIPT_BREAK.test(o.code)) return null;
  // The HTML parser turns CRLF and a lone CR into LF before the browser
  // hashes a script, so the code is hashed and served with LF only.
  const code = o.code.replace(/\r\n?/g, "\n");
  const hashes = [await scriptHash(EXPERIENCE_BOOTSTRAP), await scriptHash(code)];
  const html = `<!DOCTYPE html>${o.root}<head><meta charset="utf-8"><meta name="referrer" content="no-referrer">${o.style}<script>${EXPERIENCE_BOOTSTRAP}</script></head><body><script>${code}</script></body></html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "x-content-type-options": "nosniff",
      "content-security-policy": experienceCsp(o.origin, hashes),
      "permissions-policy": EXPERIENCE_PERMISSIONS,
      // The browser looks up no address ahead of time for this document.
      "x-dns-prefetch-control": "off",
      "cross-origin-resource-policy": "same-origin",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
}

// Why a frame was given up, as the app reports it.
export const FAILURE_REASONS = { timeout: "did not start in time", crash: "stopped with an error", unresponsive: "stopped answering", navigated: "tried to leave its frame" } as const;
export type FailureReason = keyof typeof FAILURE_REASONS;

// Mounts in plain words, for the install card and the log.
export const MOUNT_WORDS: Record<ExperienceDecl["mount"], string> = {
  "media.view": "a view of Media",
  "contacts.view": "a view of Contacts",
  "kind.view": "a view of a list",
  "file.panel": "a panel on each file",
  "contact.panel": "a panel on each contact",
  "thing.panel": "a panel on each item",
  "file.editor": "an editor for files (Open with)",
  "contact.editor": "an editor for contacts (Open with)",
  page: "a page of its own in the menu",
};
