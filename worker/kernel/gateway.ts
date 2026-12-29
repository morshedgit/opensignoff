// The core HTTP gateway behind the HTTP stub (contract section 4, "Network").
// Plugins have no network of their own (globalOutbound: null). This code runs
// in the kernel, checks the host against the plugin's http.allowedHosts, adds
// a connected credential the plugin never sees, and does not follow redirects
// (a redirect could point at a host outside the allowlist).
import { credentialHeaderForbidden, credentialPlaceholder, credentialWire, type Manifest } from "../../contract/v0/validate.ts";
import { testMode, type KernelEnv } from "./env.ts";
import { oauth2AccessToken } from "./oauth.ts";
import { amzDate, canonicalPath, canonicalQuery, parseSigV4Credential, sha256Hex, signV4, type SigV4Credential } from "./sigv4.ts";
import { isRecordValue, readSecret, VaultSealError } from "./vault.ts";

export type HttpConfig = NonNullable<Manifest["http"]>;

export type GatewayRequest = {
  url: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  headers?: Record<string, string>;
  body?: string;
  credential?: string;
};

export type GatewayResponse = {
  status: number;
  headers: Record<string, string>;
  body: { kind: "untrusted_text"; text: string; source: "http" };
  // Issue #442: set when the answer was over the limit and only its first
  // `bodyLimit` bytes are in `body` (gatewayFetch with `over: "cut"`).
  bodyCut?: true;
  bodyLimit?: number;
};

// Headers the plugin may not set: auth is the gateway's job, and the test
// header must not be forgeable.
const DROPPED_HEADERS = new Set(["authorization", "proxy-authorization", "cookie", "host", "x-test-original-host"]);

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,256}$/;

export const normalizeHost = (host: string) => host.toLowerCase().replace(/\.$/, "");

// "*.x.test" covers a.x.test and a.b.x.test, not x.test or evilx.test.
export function hostAllowed(host: string, patterns: readonly string[]): boolean {
  const h = normalizeHost(host);
  return patterns.some((p) => {
    const pattern = normalizeHost(p);
    if (pattern.startsWith("*.")) return h.endsWith(pattern.slice(1)) && h.length > pattern.length - 1;
    return h === pattern;
  });
}

// The request as it will be sent: the URL as the WHATWG parser normalizes it
// (tabs and newlines removed, ".." resolved), only the headers that are sent,
// lower-cased, with string values. A credential appears as a named
// placeholder in its header (`authorization: Bearer <credential NAME>` by
// default, issue #14); the secret replaces it only when sending.
// An http.write ticket stores exactly this, so the approver sees what runs.
export type PreparedRequest = {
  url: string;
  method: GatewayRequest["method"];
  headers: Record<string, string>;
  body?: string;
  credential?: string;
};

// Checks a request and returns it normalized, without sending it. Used by
// HTTP.get before sending, by HTTP.send before creating a ticket (so a request
// that can never be sent does not reach the queue), and again at perform time.
// Normalizing a prepared request gives the same request back.
export function prepareRequest(plugin: string, http: HttpConfig | null, req: GatewayRequest): PreparedRequest & { host: string } {
  if (!http) throw new Error(`plugin ${plugin} declares no http hosts`);
  if (typeof req?.url !== "string") throw new Error("url must be a string");
  let url: URL;
  try {
    url = new URL(req.url);
  } catch {
    throw new Error(`invalid url: ${req.url}`);
  }
  if (url.protocol !== "https:") throw new Error("only https URLs are allowed");
  if (url.port !== "") throw new Error("only the default https port is allowed");
  if (url.username !== "" || url.password !== "") throw new Error("URLs with user info are not allowed");
  url.hash = "";
  const host = normalizeHost(url.hostname);
  if (!hostAllowed(host, http.allowedHosts)) throw new Error(`host ${host} is not in the plugin's allowed hosts`);
  let cred: NonNullable<HttpConfig["credentials"]>[number] | undefined;
  if (req.credential !== undefined) {
    cred = (http.credentials ?? []).find((c) => c.name === req.credential);
    if (!cred) throw new Error(`credential ${req.credential} is not declared in the manifest`);
    if (!hostAllowed(host, cred.hosts)) throw new Error(`credential ${req.credential} may not be sent to ${host}`);
    // The validator refuses these at install; checked again so a stored
    // manifest that slipped past it still cannot send a key there.
    const { header, scheme } = credentialWire(cred);
    if (!HEADER_NAME.test(header) || credentialHeaderForbidden(header)) throw new Error(`credential ${req.credential} cannot be sent in the ${header} header`);
    if (scheme !== "" && !HEADER_NAME.test(scheme)) throw new Error(`credential ${req.credential} has an invalid scheme`);
  }
  if (req.headers !== undefined && (typeof req.headers !== "object" || req.headers === null || Array.isArray(req.headers))) throw new Error("headers must be an object");
  if (req.body !== undefined && typeof req.body !== "string") throw new Error("body must be a string");
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers ?? {})) {
    if (typeof v !== "string") throw new Error(`header ${k} must be a string`);
    // A header name is an HTTP token; a value has no control characters
    // (line breaks, NUL, DEL, tabs). Refused before any ticket exists, so the
    // approver never sees a header that draws fake lines.
    if (!HEADER_NAME.test(k)) throw new Error(`header name ${JSON.stringify(k)} is not allowed`);
    if (/[\u0000-\u001f\u007f]/.test(v)) throw new Error(`header ${k} has a control character`);
    if (!DROPPED_HEADERS.has(k.toLowerCase())) headers.set(k, v);
  }
  // Set after the plugin's headers, so it replaces any value the plugin gave
  // that header.
  if (cred) headers.set(credentialWire(cred).header, credentialPlaceholder(cred));
  const out: Record<string, string> = {};
  headers.forEach((v, k) => (out[k] = v));
  return {
    url: url.toString(),
    method: req.method,
    headers: out,
    ...(req.body !== undefined ? { body: req.body } : {}),
    ...(req.credential !== undefined ? { credential: req.credential } : {}),
    host,
  };
}

// The address an Owner gives for manifest http.website, normalized: https,
// the default port, a public host name, no user name, password or fragment.
// "example.com/feed" is taken as https. Throws in plain words.
const PUBLIC_HOST = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;
export function websiteAddress(raw: unknown): string {
  const text = typeof raw === "string" ? raw.trim() : "";
  const bad = new Error("Give the full address of a public website, such as https://example.com/feed.xml.");
  if (!text || text.length > 500 || /[\s\p{Cc}\p{Cf}]/u.test(text)) throw bad;
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`);
  } catch {
    throw bad;
  }
  if (u.protocol !== "https:" || u.port || u.username || u.password || !PUBLIC_HOST.test(normalizeHost(u.hostname))) throw bad;
  u.hash = "";
  return u.href;
}

// Kept like the plugin's keys (vault.ts), so an uninstall removes it, under a
// name no manifest key can have.
export const WEBSITE = "_website";
export async function ownWebsite(env: KernelEnv, plugin: string, http: HttpConfig | null): Promise<string | null> {
  if (!http?.website) return null;
  try {
    return await readSecret(env, plugin, WEBSITE);
  } catch (err) {
    // Sealed under another VAULT_KEY: as if not set, so an Owner gives it
    // again and the plugin's other websites still answer.
    if (err instanceof VaultSealError) return null;
    throw err;
  }
}

// Test-only: route a hostname to a local server. Applied after every check
// above, so the allowlist decision is made on the plugin's own URL. Ignored
// unless SPIKE_ROUTES is "1".
export function testOrigin(env: Pick<KernelEnv, "SPIKE_ROUTES" | "TEST_HTTP_ORIGINS">, host: string): string | null {
  if (!testMode(env) || !env.TEST_HTTP_ORIGINS) return null;
  const map = JSON.parse(env.TEST_HTTP_ORIGINS) as Record<string, string>;
  return Object.hasOwn(map, host) ? map[host] : null;
}

// How long one gateway request may take, reading the body included (issue
// #48). `admit` checks a call's time limit once, when a stub method starts, so
// a request started just before the limit would otherwise run on with no
// bound. Working assumption (owner-unconfirmed): a fixed 30 seconds, a tenth
// of the 5-minute call limit. A request started at the deadline can still run
// up to this long past it.
export const GATEWAY_TIMEOUT_MS = 30_000;
// Tests lower it (never raise it) with the test-only TEST_GATEWAY_TIMEOUT_MS,
// honoured only when SPIKE_ROUTES is "1".
export function gatewayTimeoutMs(env: { SPIKE_ROUTES?: string; TEST_GATEWAY_TIMEOUT_MS?: string }): number {
  if (testMode(env) && env.TEST_GATEWAY_TIMEOUT_MS) {
    const ms = Number(env.TEST_GATEWAY_TIMEOUT_MS);
    if (Number.isFinite(ms) && ms > 0) return Math.min(ms, GATEWAY_TIMEOUT_MS);
  }
  return GATEWAY_TIMEOUT_MS;
}

// Puts the secret in its header. A secret with CR or LF, or any value the
// runtime refuses, fails with fixed text: the runtime's own error can echo the
// value, so it is never passed on (issue #174).
export function setCredentialHeader(headers: Headers, credential: string, header: string, scheme: string | undefined, secret: string): void {
  if (/[\r\n]/.test(secret)) throw new Error(`credential ${credential} holds a line break and cannot be sent in a header`);
  try {
    headers.set(header, scheme ? `${scheme} ${secret}` : secret);
  } catch {
    throw new Error(`credential ${credential} cannot be sent in the ${header} header`);
  }
}

// Issue #442: the most of a text answer the gateway reads for HTTP.get and
// HTTP.send, in bytes. 8 MiB: above what any plugin here reads (the
// latest-posts feed, at most 2 MiB of characters, is at most 6 MiB of
// UTF-8), and small against a Worker's 128 MB while the bytes, the decoded
// text and its copy to the plugin are held at once. An approved send keeps
// the answer in its result, stored as JSON in a Durable Object row of at
// most 2 MB, where escaping can make a character six, so it keeps the first
// SEND_ANSWER_MAX_BYTES (256 KiB, at most 1.5 MiB as JSON). HTTP.transfer
// reads at most TRANSFER_MAX_BYTES.
export const GATEWAY_ANSWER_MAX_BYTES = 8 * 1024 * 1024;
export const SEND_ANSWER_MAX_BYTES = 256 * 1024;

// An answer over the limit: not read past it, the stream cancelled.
export class AnswerTooLarge extends Error {
  readonly host: string;
  readonly max: number;
  constructor(host: string, max: number) {
    super(`${host} answered with more than ${sizeText(max)}, which is more than the gateway reads`);
    this.name = "AnswerTooLarge";
    this.host = host;
    this.max = max;
  }
}
export const sizeText = (n: number): string => (n >= 1024 * 1024 ? `${n / 1024 / 1024} MiB` : n >= 1024 ? `${n / 1024} KiB` : `${n} bytes`);

// The answer's bytes, read only up to `max`: the stream is cancelled at the
// first byte past it (`over`, with the bytes read up to `max`). Unless
// `keepStart`, an over-limit Content-Length is refused before reading, with
// no bytes. A broken or timed-out stream throws, as res.text() would.
export async function readAtMost(res: Response, max: number, keepStart = false): Promise<{ bytes: Uint8Array; over: boolean }> {
  const length = Number(res.headers.get("content-length"));
  if (!keepStart && res.headers.has("content-length") && Number.isFinite(length) && length > max) {
    await res.body?.cancel().catch(() => {});
    return { bytes: new Uint8Array(), over: true };
  }
  if (!res.body) return { bytes: new Uint8Array(), over: false };
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  let over = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.byteLength > max) {
      parts.push(value.subarray(0, max - size));
      size = max;
      over = true;
      await reader.cancel().catch(() => {});
      break;
    }
    parts.push(value);
    size += value.byteLength;
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    bytes.set(p, at);
    at += p.byteLength;
  }
  return { bytes, over };
}

// The whole answer as text, or AnswerTooLarge past `max` bytes.
async function answerText(res: Response, url: string, max: number): Promise<string> {
  const { bytes, over } = await readAtMost(res, max);
  if (over) throw new AnswerTooLarge(new URL(url).host, max);
  return new TextDecoder().decode(bytes);
}

// Sends a request. It is prepared (checked and normalized) first; when
// `expected` is given (a stored http.write request), the prepared request must
// equal it, so what is sent is exactly what was approved. The answer is read
// up to `maxBytes`; past it the call fails with AnswerTooLarge, or with
// `over: "cut"` (an approved send, which has already happened) the first
// `maxBytes` are kept and the answer is marked bodyCut.
export type AnswerLimit = { maxBytes?: number; over?: "throw" | "cut" };
export async function gatewayFetch(env: KernelEnv, plugin: string, http: HttpConfig | null, req: GatewayRequest, expected?: PreparedRequest, timeoutMs: number = gatewayTimeoutMs(env), limit: AnswerLimit = {}): Promise<GatewayResponse> {
  const { res, url } = await gatewayResponse(env, plugin, http, req, expected, timeoutMs);
  const max = limit.maxBytes ?? GATEWAY_ANSWER_MAX_BYTES;
  const out: Record<string, string> = {};
  res.headers.forEach((v, k) => {
    if (k !== "set-cookie") out[k] = v;
  });
  if (limit.over !== "cut") return { status: res.status, headers: out, body: { kind: "untrusted_text", text: await answerText(res, url, max), source: "http" } };
  const { bytes, over } = await readAtMost(res, max, true);
  // A character split at the cut decodes as U+FFFD.
  const text = new TextDecoder().decode(bytes);
  return { status: res.status, headers: out, body: { kind: "untrusted_text", text, source: "http" }, ...(over ? { bodyCut: true as const, bodyLimit: max } : {}) };
}

// The checks and the send, with the answer as it came: gatewayFetch reads it
// as text, MEDIA.import (media.ts) as a file. `url` is the prepared URL.
// Issue #351: a backup destination's transfer. The same checks, a body of
// bytes or text (the encrypted backup, or the destination's own JSON), and
// the answer as text or bytes. Only HTTP.transfer calls it, inside a backup
// call of an approved destination (stubs.ts).
export const TRANSFER_MAX_BYTES = 32 * 1024 * 1024;
export type TransferRequest = Omit<GatewayRequest, "body"> & { body?: string | Uint8Array | ArrayBuffer; response?: "text" | "bytes" };
export async function gatewayTransfer(env: KernelEnv, plugin: string, http: HttpConfig | null, req: TransferRequest): Promise<{ status: number; headers: Record<string, string>; body?: GatewayResponse["body"]; bytes?: Uint8Array }> {
  if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(req?.method)) throw new Error("method must be GET, POST, PUT, PATCH or DELETE");
  const raw = req.body;
  let body: string | Uint8Array | undefined;
  if (raw === undefined || typeof raw === "string") body = raw;
  else if (raw instanceof Uint8Array) body = raw;
  else if (raw instanceof ArrayBuffer) body = new Uint8Array(raw);
  else throw new Error("body must be text or bytes");
  const size = typeof body === "string" ? body.length * 3 : (body?.length ?? 0);
  if (size > TRANSFER_MAX_BYTES) throw new Error(`a transfer body is at most ${TRANSFER_MAX_BYTES / 1024 / 1024} MiB`);
  const { res, url } = await gatewayResponse(env, plugin, http, { url: req.url, method: req.method, headers: req.headers, credential: req.credential }, undefined, gatewayTimeoutMs(env), body);
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => {
    if (k !== "set-cookie") headers[k] = v;
  });
  if (req.response === "bytes") {
    const { bytes, over } = await readAtMost(res, TRANSFER_MAX_BYTES);
    if (over) throw new Error(`a transfer answer is at most ${TRANSFER_MAX_BYTES / 1024 / 1024} MiB`);
    return { status: res.status, headers, bytes };
  }
  return { status: res.status, headers, body: { kind: "untrusted_text", text: await answerText(res, url, TRANSFER_MAX_BYTES), source: "http" } };
}

// Issue #353: a credential of kind s3-sigv4. The vault holds the access key
// id, the secret, the region and the service as one JSON value; the plugin
// never sees any of it, nor the signing key or the signature. The gateway
// hashes the exact body it sends (a real SHA-256, never UNSIGNED-PAYLOAD),
// sets x-amz-date and, for S3, x-amz-content-sha256 (replacing any value the
// plugin gave), and signs host and every x-amz-* header. The path and query
// are sent in their canonical form, so what is signed is what is sent.
async function signRequest(
  name: string,
  secret: string,
  r: { method: string; host: string; path: string; query: string; headers: Headers; body: string | Uint8Array | undefined },
): Promise<{ path: string; query: string }> {
  let credential: SigV4Credential;
  try {
    credential = parseSigV4Credential(JSON.parse(secret));
  } catch {
    throw new Error(`credential ${name} is not a connected access key, secret, region and service; connect it again`);
  }
  const bytes = r.body === undefined ? new Uint8Array() : typeof r.body === "string" ? new TextEncoder().encode(r.body) : r.body;
  const payloadHash = await sha256Hex(bytes);
  r.headers.delete("authorization");
  r.headers.delete("x-amz-date");
  r.headers.delete("x-amz-content-sha256");
  r.headers.set("x-amz-date", amzDate(Date.now()));
  if (credential.service === "s3") r.headers.set("x-amz-content-sha256", payloadHash);
  const signedHeaders: [string, string][] = [["host", r.host]];
  r.headers.forEach((v, k) => {
    if (k.startsWith("x-amz-")) signedHeaders.push([k, v]);
  });
  const path = canonicalPath(r.path, credential.service);
  const query = canonicalQuery(r.query);
  const s = await signV4({ method: r.method, path: credential.service === "s3" ? path : r.path, query, headers: signedHeaders, payloadHash, amzDate: r.headers.get("x-amz-date")!, credential });
  r.headers.set("authorization", s.authorization);
  return { path: credential.service === "s3" ? path : r.path, query };
}


export async function gatewayResponse(env: KernelEnv, plugin: string, http: HttpConfig | null, req: GatewayRequest, expected?: PreparedRequest, timeoutMs: number = gatewayTimeoutMs(env), rawBody?: string | Uint8Array): Promise<{ res: Response; url: string }> {
  const { host, ...prepared } = prepareRequest(plugin, http, req);
  if (expected !== undefined && JSON.stringify(prepared) !== JSON.stringify(expected)) throw new Error("the request no longer matches the approved request");
  const headers = new Headers(prepared.headers);
  const url = new URL(prepared.url);
  let path = url.pathname;
  let search = url.search;
  const cred = prepared.credential !== undefined ? http!.credentials!.find((c) => c.name === prepared.credential)! : undefined;
  let token: string | undefined;
  if (cred) {
    // The credential's header and scheme (contract 0.3, issue #14); by
    // default `Authorization: Bearer <secret>` (owner decision 2026-12-02).
    const { header, scheme } = credentialWire(cred);
    if (cred.oauth2) {
      // Issue #352: an OAuth 2.0 credential sends a short-lived access token
      // the kernel gets with the stored refresh token (oauth.ts).
      token = await oauth2AccessToken(env, plugin, cred.name, cred.oauth2);
      setCredentialHeader(headers, cred.name, header, scheme, token);
    } else {
      const secret = await readSecret(env, plugin, cred.name);
      if (secret === null) throw new Error(`credential ${cred.name} is not connected yet`);
      if (cred.kind === "s3-sigv4") {
        // Issue #353: signed with AWS Signature Version 4.
        const signed = await signRequest(cred.name, secret, { method: prepared.method, host, path, query: url.search.slice(1), headers, body: rawBody ?? prepared.body });
        path = signed.path;
        search = signed.query ? `?${signed.query}` : "";
      } else {
        // A key of another kind (an OAuth 2.0 client, an access key for
        // signing, or any later kind), and the manifest (an upgrade, a
        // rollback) no longer says so: its record holds secrets that are
        // never sent as a key.
        if (isRecordValue(secret)) throw new Error(`credential ${cred.name} is connected as a key of another kind than this version of the plugin declares: connect it again`);
        setCredentialHeader(headers, cred.name, header, scheme, secret);
      }
    }
  }
  let target = path === url.pathname && search === url.search ? prepared.url : `${url.origin}${path}${search}`;
  const local = testOrigin(env, host);
  if (local !== null) {
    target = `${local}${path}${search}`;
    headers.set("x-test-original-host", host);
  }
  const body = rawBody ?? prepared.body;
  let res = await fetch(target, { method: prepared.method, headers, body, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
  if (res.status === 401 && cred?.oauth2 && token !== undefined) {
    // Refused: the token was revoked or expired early. One new token, one
    // more try; its answer is returned whatever it is.
    await res.body?.cancel();
    const { header, scheme } = credentialWire(cred);
    setCredentialHeader(headers, cred.name, header, scheme, await oauth2AccessToken(env, plugin, cred.name, cred.oauth2, { stale: token }));
    res = await fetch(target, { method: prepared.method, headers, body, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
  }
  return { res, url: prepared.url };
}
