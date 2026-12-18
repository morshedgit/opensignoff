// OAuth 2.0 credentials (issue #352, added since contract 0.7). A manifest
// credential with `oauth2: { tokenUrl, clientAuth? }` is connected by the
// Owner as a client id, client secret and refresh token. The gateway gets a
// short-lived access token from tokenUrl (the refresh_token grant, RFC 6749
// section 6) when none is stored, when the stored one is about to expire, or
// once when a request with it is answered 401, and sends the access token in
// the credential's header. The vault keeps all of it in one row, encrypted;
// the plugin never sees any of it. Generic: nothing here knows a provider.
import type { OAuth2Decl } from "../../contract/v0/validate.ts";
import { gatewayTimeoutMs, normalizeHost, testOrigin } from "./gateway.ts";
import type { KernelEnv } from "./env.ts";
import { checkSecret, readSecretRow, replaceValue, VaultInputError } from "./vault.ts";

export type OAuth2Connect = { clientId: string; clientSecret: string; refreshToken: string };
type Stored = OAuth2Connect & { kind: "oauth2"; accessToken?: string; expiresAt?: number; refreshAt?: number };

// A stored access token is used until this long before it expires (half its
// lifetime for one that lives under two minutes).
const EARLY_MS = 60_000;
// Assumed lifetime when the token endpoint gives no expires_in.
const DEFAULT_LIFETIME_S = 3600;
// The most of a token endpoint's answer that is read.
const MAX_ANSWER = 64 * 1024;

// The vault value for the three parts the Owner connects. Each is checked as
// a secret (1 to 8192 characters, no hidden characters). Throws
// VaultInputError with fixed text.
export function oauth2Value(input: Partial<Record<keyof OAuth2Connect, unknown>>): string {
  for (const [k, label] of [["clientId", "The client id"], ["clientSecret", "The client secret"], ["refreshToken", "The refresh token"]] as const) {
    const v = input[k];
    if (typeof v !== "string" || v === "") throw new VaultInputError(`${label} is required.`);
    try {
      checkSecret(v);
    } catch (err) {
      if (err instanceof VaultInputError) throw new VaultInputError(`${label}: ${err.message}`);
      throw err;
    }
  }
  const s: Stored = { kind: "oauth2", clientId: input.clientId as string, clientSecret: input.clientSecret as string, refreshToken: input.refreshToken as string };
  return JSON.stringify(s);
}

function parseStored(credential: string, value: string): Stored {
  let s: Stored | null = null;
  try {
    s = JSON.parse(value);
  } catch {}
  if (!s || s.kind !== "oauth2" || typeof s.clientId !== "string" || typeof s.clientSecret !== "string" || typeof s.refreshToken !== "string") {
    throw new Error(`credential ${credential} is not connected as an OAuth 2.0 client: connect it again with its client id, client secret and refresh token`);
  }
  return s;
}

// An access token for the credential. `stale`: the token a request was just
// refused with (401); a stored token other than it is newer and is used, else
// a new one is fetched. Errors are fixed text plus the endpoint's status and
// its OAuth error code: never the answer's body, never a secret.
export async function oauth2AccessToken(env: KernelEnv, plugin: string, credential: string, decl: OAuth2Decl, o: { stale?: string; now?: number } = {}): Promise<string> {
  const row = await readSecretRow(env, plugin, credential);
  if (!row) throw new Error(`credential ${credential} is not connected yet`);
  const s = parseStored(credential, row.value);
  const now = o.now ?? Date.now();
  if (s.accessToken && s.expiresAt !== undefined && s.refreshAt !== undefined) {
    if (o.stale === undefined ? s.refreshAt > now : s.accessToken !== o.stale && s.expiresAt > now) return s.accessToken;
  }
  const fresh = await refresh(env, credential, decl, s);
  const life = fresh.expiresIn * 1000;
  const next: Stored = { ...s, accessToken: fresh.accessToken, expiresAt: now + life, refreshAt: now + life - Math.min(EARLY_MS, life / 2), ...(fresh.refreshToken ? { refreshToken: fresh.refreshToken } : {}) };
  // Kept only if nothing changed the row meanwhile (an Owner connecting it
  // again, or another request's refresh whose rotated refresh token must not
  // be overwritten with the older one). The token got here is used either way.
  await replaceValue(env, plugin, credential, row.ciphertext, JSON.stringify(next));
  return fresh.accessToken;
}

// A failed call to an OAuth address. `why` is fixed text plus a status and
// an OAuth error code: never the answer's body, never a secret.
export class OAuthCallError extends Error {
  readonly code: string | null;
  constructor(why: string, code: string | null = null) {
    super(why);
    this.code = code;
  }
}

// Plain https only: no port, no user or password in the address.
export function plainHttps(address: string): URL | null {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return null;
  }
  return url.protocol === "https:" && url.port === "" && url.username === "" && url.password === "" ? url : null;
}

// Every outside OAuth call the kernel makes goes through here: a plugin's
// refresh grant (below) and a sign-in provider's discovery, keys, token and
// user addresses (signin.ts, issue #375). Plain https, no redirects followed,
// the gateway's time limit, at most 64 KiB of the answer read, and the
// test-only rerouting of example hosts to local stand-ins (gateway.ts
// testOrigin). A fixed User-Agent goes with every call: some providers
// refuse a call without one. The answer's JSON, or {} when it is not JSON.
// The answer's text, read only up to `max` bytes: the rest is never read
// into memory (the stream is cancelled). An answer cut short does not parse
// as JSON, so it counts as no answer.
async function cappedText(res: Response, max: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > max) {
        parts.push(value.subarray(0, max - size));
        size = max;
        await reader.cancel();
        break;
      }
      parts.push(value);
      size += value.byteLength;
    }
  } catch {
    // A broken stream: what was read is all there is.
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    all.set(p, at);
    at += p.byteLength;
  }
  return new TextDecoder().decode(all);
}

export async function oauthCall(env: KernelEnv, address: string, init: { method: "GET" | "POST"; headers?: Headers; body?: string }, what = "its address"): Promise<{ status: number; body: Record<string, unknown> | unknown[] }> {
  const url = plainHttps(address);
  if (!url) throw new OAuthCallError(`${what} is not a plain https address`);
  const headers = new Headers(init.headers);
  headers.set("user-agent", "opensignoff");
  if (!headers.has("accept")) headers.set("accept", "application/json");
  let target = url.toString();
  const local = testOrigin(env, normalizeHost(url.hostname));
  if (local !== null) {
    target = `${local}${url.pathname}${url.search}`;
    headers.set("x-test-original-host", normalizeHost(url.hostname));
  }
  let res: Response;
  try {
    res = await fetch(target, { method: init.method, headers, body: init.body, redirect: "manual", signal: AbortSignal.timeout(gatewayTimeoutMs(env)) });
  } catch {
    throw new OAuthCallError(`${what} could not be reached`);
  }
  const text = await cappedText(res, MAX_ANSWER);
  let body: Record<string, unknown> | unknown[] = {};
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object") body = parsed;
  } catch {}
  return { status: res.status, body };
}

// A token endpoint's grant (RFC 6749): the form with the client's id and
// secret in the body, or in HTTP Basic (section 2.3.1). The answer's JSON on
// 200; OAuthCallError with the status and the OAuth error code otherwise.
export async function tokenRequest(
  env: KernelEnv,
  tokenUrl: string,
  client: { clientId: string; clientSecret: string; clientAuth?: "body" | "basic" },
  params: Record<string, string>,
): Promise<Record<string, unknown>> {
  const form = new URLSearchParams(params);
  const headers = new Headers({ "content-type": "application/x-www-form-urlencoded", accept: "application/json" });
  if (client.clientAuth === "basic") {
    // RFC 6749 section 2.3.1: each part form-encoded, then base64.
    const enc = (v: string) => encodeURIComponent(v).replace(/%20/g, "+");
    headers.set("authorization", `Basic ${btoa(`${enc(client.clientId)}:${enc(client.clientSecret)}`)}`);
  } else {
    form.set("client_id", client.clientId);
    form.set("client_secret", client.clientSecret);
  }
  const res = await oauthCall(env, tokenUrl, { method: "POST", headers, body: form.toString() }, "its token address");
  const body = Array.isArray(res.body) ? {} : res.body;
  if (res.status !== 200) {
    const code = typeof body.error === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(body.error) ? body.error : null;
    throw new OAuthCallError(`the token address answered ${res.status}${code ? ` (${code})` : ""}`, code);
  }
  return body;
}

async function refresh(env: KernelEnv, credential: string, decl: OAuth2Decl, s: Stored): Promise<{ accessToken: string; expiresIn: number; refreshToken?: string }> {
  const fail = (why: string) => new Error(`credential ${credential} could not get an access token: ${why}`);
  let body: Record<string, unknown>;
  try {
    body = await tokenRequest(env, decl.tokenUrl, { ...s, clientAuth: decl.clientAuth }, { grant_type: "refresh_token", refresh_token: s.refreshToken });
  } catch (err) {
    if (!(err instanceof OAuthCallError)) throw err;
    const again = err.code === "invalid_grant" ? `. The refresh token was revoked or has expired. Connect the key ${credential} again on the plugin's page: About this plugin, Keys it uses.` : "";
    throw fail(`${err.message}${again}`);
  }
  const token = body.access_token;
  if (typeof token !== "string" || token === "") throw fail("the token address gave no access token");
  try {
    checkSecret(token);
  } catch {
    throw fail("the access token it gave cannot be sent in a header");
  }
  if (body.token_type !== undefined && (typeof body.token_type !== "string" || body.token_type.toLowerCase() !== "bearer")) throw fail("the token address gave a token that is not a bearer token");
  const expiresIn = typeof body.expires_in === "number" && Number.isFinite(body.expires_in) && body.expires_in > 0 ? body.expires_in : DEFAULT_LIFETIME_S;
  let rotated: string | undefined;
  if (typeof body.refresh_token === "string" && body.refresh_token !== "") {
    try {
      checkSecret(body.refresh_token);
      rotated = body.refresh_token;
    } catch {}
  }
  return { accessToken: token, expiresIn, ...(rotated ? { refreshToken: rotated } : {}) };
}
