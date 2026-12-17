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

// Whether a vault value is an OAuth 2.0 client's record. The gateway never
// sends one as a plain key.
export function isOAuth2Value(value: string): boolean {
  if (!value.startsWith("{")) return false;
  try {
    return JSON.parse(value)?.kind === "oauth2";
  } catch {
    return false;
  }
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

async function refresh(env: KernelEnv, credential: string, decl: OAuth2Decl, s: Stored): Promise<{ accessToken: string; expiresIn: number; refreshToken?: string }> {
  const fail = (why: string) => new Error(`credential ${credential} could not get an access token: ${why}`);
  const url = new URL(decl.tokenUrl);
  if (url.protocol !== "https:" || url.port !== "" || url.username !== "" || url.password !== "") throw fail("its token address is not a plain https address");
  const form = new URLSearchParams({ grant_type: "refresh_token", refresh_token: s.refreshToken });
  const headers = new Headers({ "content-type": "application/x-www-form-urlencoded", accept: "application/json" });
  if (decl.clientAuth === "basic") {
    // RFC 6749 section 2.3.1: each part form-encoded, then base64.
    const enc = (v: string) => encodeURIComponent(v).replace(/%20/g, "+");
    headers.set("authorization", `Basic ${btoa(`${enc(s.clientId)}:${enc(s.clientSecret)}`)}`);
  } else {
    form.set("client_id", s.clientId);
    form.set("client_secret", s.clientSecret);
  }
  let target = url.toString();
  const local = testOrigin(env, normalizeHost(url.hostname));
  if (local !== null) {
    target = `${local}${url.pathname}${url.search}`;
    headers.set("x-test-original-host", normalizeHost(url.hostname));
  }
  let res: Response;
  try {
    res = await fetch(target, { method: "POST", headers, body: form.toString(), redirect: "manual", signal: AbortSignal.timeout(gatewayTimeoutMs(env)) });
  } catch {
    throw fail("its token address could not be reached");
  }
  const text = (await res.text()).slice(0, MAX_ANSWER);
  let body: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object") body = parsed;
  } catch {}
  if (res.status !== 200) {
    const code = typeof body.error === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(body.error) ? body.error : null;
    const again = code === "invalid_grant" ? ". The refresh token was revoked or has expired: connect the credential again" : "";
    throw fail(`the token address answered ${res.status}${code ? ` (${code})` : ""}${again}`);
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
