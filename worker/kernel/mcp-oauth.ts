// OAuth sign-in for MCP clients (issue #406, docs/mcp.md section 2). Some
// MCP clients take only OAuth for a remote server, not a pasted token. The
// kernel is then an OAuth 2.1 authorization server for its own /mcp, on the
// app host only, built on @cloudflare/workers-oauth-provider:
//
//   - discovery: the protected resource metadata
//     (/.well-known/oauth-protected-resource/mcp) and the authorization
//     server metadata (/.well-known/oauth-authorization-server); /mcp's 401
//     names the first (mcp.ts);
//   - dynamic client registration (/oauth/register), the token endpoint
//     (/oauth/token: codes, refresh, revocation), PKCE with S256 only;
//   - the authorize endpoint (/oauth/authorize): the library checks the
//     request, the kernel keeps what the consent page shows for ten minutes
//     and hands the browser to the shell (#/authorize/<handle>). The shell
//     signs the person in with their normal session and asks Allow or Deny
//     through /api/oauth/consent (api.ts), the session's user and nobody
//     else.
//
// A grant acts as exactly one workspace user with that user's role, as an
// MCP token does: on Allow a row is made in mcp_tokens (createMcpGrant) and
// the grant's props carry only its id. Every request to /mcp and every
// refresh checks that row and its user again (tokenRowUser), so revoking it,
// disabling the user, or anything else that revokes a user's tokens ends the
// grant. A grant never may approve: the approve switch stays a token's.
//
// The library keeps its state (clients, codes, grants, tokens, the consent
// handles) in the OAUTH_KV namespace, which the committed config always
// binds: without it the deploy went wrong, so every route here answers 503
// and the log names OAUTH_KV, once per isolate (/mcp still takes MCP
// tokens). The two routes anyone can call that write to KV, registration and
// authorize, pass a rate limit per client address first (OAUTH_GATE); without
// that binding they answer 503 and write nothing (issue #409).
//
// Revoking a row (or deleting it, as a restore does) ends the grant at once
// by the row check; the library's own copy of the grant in KV is deleted by
// endOAuthGrant where a request is at hand, and for every other path (a user
// disabled, sign-in recovery, a restore) by sweepOAuthGrants on the cron.
import { AuthorizationError, authorizationErrorRedirect, CimdFetchError, OAuthAuthorizationServer, OAuthError, OAuthResourceServer } from "@cloudflare/workers-oauth-provider";
import { appOrigin, bareHost, sha256, type KernelEnv } from "./env.ts";
import type { Role, User } from "./identity.ts";
import { createMcpGrant, revokeMcpToken, tokenRowUser, type McpPrincipal, type McpToken } from "./mcp-tokens.ts";
import { database, schemaRefusal } from "./schema.ts";

// The one scope: everything the user's role allows over MCP.
export const MCP_SCOPE = "mcp";
export const ACCESS_TOKEN_SECONDS = 3600;
export const REFRESH_TOKEN_SECONDS = 30 * 24 * 3600;
// How long a consent page may wait for Allow or Deny (the library's handle
// lives ten minutes too).
const CONSENT_SECONDS = 600;

export const AUTHORIZE_PATH = "/oauth/authorize";
export const TOKEN_PATH = "/oauth/token";
export const REGISTER_PATH = "/oauth/register";
export const AS_METADATA_PATH = "/.well-known/oauth-authorization-server";
export const RESOURCE_METADATA_PATH = "/.well-known/oauth-protected-resource/mcp";
const RESOURCE_METADATA_ROOT = "/.well-known/oauth-protected-resource";

type Props = { grantId: string };
type Servers = { as: OAuthAuthorizationServer<KernelEnv>; rs: OAuthResourceServer<KernelEnv, Props>; issuer: string; resource: string };

// The issuer and the resource are fixed when a server is built, and they
// are the app host's origin (with the port in local runs), so one is built
// per origin.
const built = new Map<string, Servers>();

function serversAt(origin: string): Servers {
  const found = built.get(origin);
  if (found) return found;
  const issuer = origin;
  const resource = `${origin}/mcp`;
  const as = new OAuthAuthorizationServer<KernelEnv>({
    issuer,
    resources: [resource],
    authorizeEndpoint: AUTHORIZE_PATH,
    tokenEndpoint: TOKEN_PATH,
    clientRegistrationEndpoint: REGISTER_PATH,
    scopesSupported: [MCP_SCOPE],
    accessTokenTTL: ACCESS_TOKEN_SECONDS,
    refreshTokenTTL: REFRESH_TOKEN_SECONDS,
    // Code exchange and every refresh: the grant's row and its user must
    // still be good. invalid_grant also makes the library delete the grant.
    tokenExchangeCallback: async ({ props, env }) => {
      if (!(await grantPrincipal(env, props))) throw new OAuthError("invalid_grant", { description: "This sign-in was revoked." });
    },
  });
  const rs = new OAuthResourceServer<KernelEnv, Props>({
    resourceMetadata: { resource, authorization_servers: [issuer], bearer_methods_supported: ["header"], resource_name: "opensignoff" },
    requiredScopes: [MCP_SCOPE],
    validateToken: (env) => (r, token) => as.validateToken<Props>(r, token, env),
    // Only its metadata is served through it; /mcp is mcp.ts's.
    handler: { fetch: () => new Response(null, { status: 404 }) },
  });
  const s = { as, rs, issuer, resource };
  built.set(origin, s);
  return s;
}

// The app host's canonical origin: https, whatever scheme the request came
// in on (the library refuses an http issuer, which would be a 500), except
// for a loopback host in local runs, where the request's own origin keeps
// its port.
function oauthOrigin(env: KernelEnv, request: Request): string | null {
  const h = bareHost(env.APP_HOST);
  if (!h) return null;
  return h === "localhost" || h === "127.0.0.1" ? appOrigin(env, request) : `https://${h}`;
}

// The servers for this request's app host, or null when OAuth cannot run
// (no OAUTH_KV, which is logged, or no APP_HOST).
let loggedNoKv = false;
function serversFor(env: KernelEnv, request: Request): Servers | null {
  if (!env.OAUTH_KV) {
    if (loggedNoKv) return null;
    loggedNoKv = true;
    console.error("oauth: the KV binding OAUTH_KV is missing, so OAuth sign-in for MCP clients cannot work; deploy again with npm run deploy (docs/deploy.md section 5)");
    return null;
  }
  const origin = oauthOrigin(env, request);
  return origin ? serversAt(origin) : null;
}

export function oauthOn(env: KernelEnv, request: Request): boolean {
  return serversFor(env, request) !== null;
}

// The challenge /mcp answers a request without a usable token with
// (RFC 6750, RFC 9728 section 5.1). The same answer whatever was sent, as
// before OAuth (issue #214).
export function mcpChallenge(env: KernelEnv, request: Request): string {
  const s = serversFor(env, request);
  const parts = ['Bearer realm="opensignoff"', 'error="invalid_token"'];
  if (s) parts.push(`resource_metadata="${s.issuer}${RESOURCE_METADATA_PATH}"`, `scope="${MCP_SCOPE}"`);
  return parts.join(", ");
}

async function grantPrincipal(env: KernelEnv, props: unknown): Promise<McpPrincipal | null> {
  const grantId = (props as Partial<Props> | null)?.grantId;
  return typeof grantId === "string" ? tokenRowUser(env, { grantId }) : null;
}

// The principal behind an OAuth access token for /mcp: the token is this
// server's, for this resource, not expired, and its grant's row and user
// pass the same check as an MCP token. Null otherwise.
export async function oauthTokenUser(env: KernelEnv, request: Request, token: string): Promise<McpPrincipal | null> {
  const s = serversFor(env, request);
  if (!s || token.length > 1000) return null;
  const v = await s.as.validateToken<Props>(s.resource, token, env);
  return v ? grantPrincipal(env, v.props) : null;
}

const PLAIN = { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" };
const page = (status: number, text: string) => new Response(`${text}\n`, { status, headers: PLAIN });
const notFound = () => page(404, "Not found.");

// The authorization server's routes on the app host (host-dispatch.ts):
// the two metadata documents, registration, the token endpoint and the
// authorize endpoint. The library answers browsers from any origin (CORS);
// those headers are taken off, as the Worker sends none anywhere (mcp.ts):
// the clients this is for call from their servers.
export async function serveOAuth(env: KernelEnv, request: Request, ctx: ExecutionContext): Promise<Response> {
  const s = serversFor(env, request);
  if (!s) return page(503, "OAuth sign-in is not available on this workspace right now.");
  // A database newer than this code: a plain 503, nothing written (issue #131).
  const ahead = await schemaRefusal(env);
  if (ahead) return ahead;
  const res = await route(env, request, ctx, s);
  const out = new Response(res.body, res);
  for (const name of [...out.headers.keys()]) if (name.startsWith("access-control-")) out.headers.delete(name);
  return out;
}

// Per client address and route, before anything is written (issue #406):
// OAUTH_GATE allows 30 a minute (wrangler.jsonc ratelimits); authorize
// counts 1, a registration 3, so 30 and 10 a minute. Null when the request
// may go on.
let loggedNoGate = false;
async function gate(env: KernelEnv, request: Request, path: string): Promise<Response | null> {
  const weight = path === REGISTER_PATH && request.method === "POST" ? 3 : path === AUTHORIZE_PATH && request.method === "GET" ? 1 : 0;
  if (!weight) return null;
  // Fail closed: without the limiter nothing is written to KV unlimited.
  if (!env.OAUTH_GATE) {
    if (!loggedNoGate) {
      loggedNoGate = true;
      console.error("oauth: the rate limiting binding OAUTH_GATE is missing, so registration and authorize are refused; deploy again with npm run deploy (docs/deploy.md section 5)");
    }
    return page(503, "OAuth sign-in is not available on this workspace right now.");
  }
  const key = `${path}|${request.headers.get("cf-connecting-ip") ?? "none"}`;
  let ok = true;
  for (let i = 0; i < weight; i++) ok = (await env.OAUTH_GATE.limit({ key })).success && ok;
  if (ok) return null;
  return new Response("Too many requests. Try again in a minute.\n", { status: 429, headers: { ...PLAIN, "retry-after": "60" } });
}

async function route(env: KernelEnv, request: Request, ctx: ExecutionContext, s: Servers): Promise<Response> {
  const url = new URL(request.url);
  const limited = await gate(env, request, url.pathname);
  if (limited) return limited;
  if (url.pathname === AUTHORIZE_PATH) return authorize(env, request, s);
  if (url.pathname === RESOURCE_METADATA_PATH) return s.rs.fetch(request, env, ctx);
  // Some clients look for the document at the root first.
  if (url.pathname === RESOURCE_METADATA_ROOT) return s.rs.fetch(new Request(new URL(RESOURCE_METADATA_PATH, url), request), env, ctx);
  if (url.pathname === AS_METADATA_PATH || url.pathname === TOKEN_PATH || url.pathname === REGISTER_PATH) return s.as.fetch(request, env, ctx);
  return notFound();
}

// What the consent page shows, kept by the handle's hash.
export type ConsentFacts = { clientId: string; clientName: string; clientDomain: string | null; redirectHost: string; redirectIsLoopback: boolean };
const factsKey = async (handle: string) => `os-consent:${await sha256(handle)}`;

async function authorize(env: KernelEnv, request: Request, s: Servers): Promise<Response> {
  if (request.method !== "GET") return page(405, "Method not allowed.");
  const oauth = s.as.getOAuthApi(env);
  try {
    const authRequest = await oauth.parseAuthRequest(request);
    // PKCE with S256, for every client (MCP authorization, OAuth 2.1).
    if (!authRequest.codeChallenge || authRequest.codeChallengeMethod !== "S256") {
      return Response.redirect(authorizationErrorRedirect(authRequest, "invalid_request", "PKCE with code_challenge_method S256 is required."), 302);
    }
    const d = await oauth.describeConsent(authRequest);
    const consent = await oauth.beginConsent(authRequest);
    const facts: ConsentFacts = { clientId: d.clientId, clientName: d.clientName, clientDomain: d.clientDomain ?? null, redirectHost: d.redirectHost, redirectIsLoopback: d.redirectIsLoopback };
    await env.OAUTH_KV!.put(await factsKey(consent.handle), JSON.stringify(facts), { expirationTtl: CONSENT_SECONDS });
    const headers = consent.headers;
    headers.set("location", `${s.issuer}/#/authorize/${encodeURIComponent(consent.handle)}`);
    headers.set("referrer-policy", "no-referrer");
    return new Response(null, { status: 302, headers });
  } catch (err) {
    if (err instanceof AuthorizationError && err.redirectTo) return Response.redirect(err.redirectTo, 302);
    if (err instanceof AuthorizationError) return page(400, `This sign-in request cannot be used: ${err.description}`);
    if (err instanceof CimdFetchError) return page(400, "This app could not be verified.");
    throw err;
  }
}

// What the shell's consent page shows: the client, where access goes, and
// the signed-in user with their role. Null when the handle is unknown or
// expired.
export async function consentFacts(env: KernelEnv, handle: string, user: User): Promise<(ConsentFacts & { user: { name: string; email: string; role: Role } }) | null> {
  if (!env.OAUTH_KV || handle.length > 200) return null;
  const facts = await env.OAUTH_KV.get<ConsentFacts>(await factsKey(handle), "json");
  return facts ? { ...facts, user: { name: user.name, email: user.email, role: user.role } } : null;
}

export class ConsentError extends Error {}

// Allow or Deny on the consent page, as the session's user. Returns where
// the browser goes next (the client's redirect URI with a code, or with
// access_denied) and the cookies to set. Throws ConsentError when the page
// expired, was used, or was opened in another browser.
export async function decideConsent(env: KernelEnv, request: Request, user: User, handle: string, allow: boolean): Promise<{ redirectTo: string; headers: Headers }> {
  const s = serversFor(env, request);
  if (!s || handle.length > 200) throw new ConsentError("OAuth sign-in is not available here.");
  const oauth = s.as.getOAuthApi(env);
  const key = await factsKey(handle);
  const facts = await env.OAUTH_KV!.get<ConsentFacts>(key, "json");
  if (!facts) throw new ConsentError("This sign-in request expired or was already used. Start again from your AI app.");
  try {
    if (!allow) {
      const denied = await oauth.denyConsent(request, handle);
      await env.OAUTH_KV!.delete(key);
      denied.headers.delete("location");
      return { redirectTo: denied.redirectTo, headers: denied.headers };
    }
    const approved = await oauth.approveConsent(request, handle, { scope: [MCP_SCOPE] });
    await env.OAUTH_KV!.delete(key);
    const row = await createMcpGrant(env, user.id, approved.request.clientId, facts.clientName);
    if (!row) throw new ConsentError("Your account cannot sign in an AI app.");
    try {
      const { redirectTo } = await oauth.completeAuthorization({
        request: approved.request,
        userId: user.id,
        metadata: { grantId: row.id },
        scope: [MCP_SCOPE],
        props: { grantId: row.id } satisfies Props,
      });
      return { redirectTo, headers: approved.headers };
    } catch (err) {
      // No grant behind the row: it is not listed as signed in.
      await revokeMcpToken(env, row.id);
      throw err;
    }
  } catch (err) {
    if (err instanceof AuthorizationError) throw new ConsentError("This sign-in request expired, was already used, or was opened in another browser. Start again from your AI app.");
    throw err;
  }
}

// After a grant's row was revoked: delete the library's grant and its
// tokens too. Best effort; the row alone already refuses the grant at /mcp
// and at refresh.
export async function endOAuthGrant(env: KernelEnv, request: Request, row: McpToken): Promise<void> {
  const s = serversFor(env, request);
  if (!s || row.clientId === null) return;
  const oauth = s.as.getOAuthApi(env);
  try {
    let cursor: string | undefined;
    do {
      const page = await oauth.listUserGrants(row.userId, cursor ? { cursor } : {});
      for (const g of page.items) if ((g.metadata as Partial<Props> | null)?.grantId === row.id) await oauth.revokeGrant(g.id, row.userId);
      cursor = page.cursor;
    } while (cursor);
  } catch (err) {
    console.error(`oauth: could not delete the grant of row ${row.id}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// The library's grants whose row is revoked, gone or never made (issue
// #409): a user disabled, an Owner's sign-in recovered, a restore. Such a
// grant is already refused by the row check; this deletes it and its tokens
// from KV. Every ten minutes on the cron; returns how many it ended, at most
// SWEEP_MAX_REVOKES a run (the rest next run), so one run stays well under
// the per-invocation KV and D1 limits.
//
// The library has no public list-all (1.5.0), so this scans its internal key
// `grant:<userId>:<grantId>` (split on the last colon, as the library does;
// grant ids never contain one). A new library version may change that: the
// sweep then finds nothing and ends nothing, and the row check still holds.
//
// The keys are scanned first and the live rows read after, so a grant made
// meanwhile (its row exists before its key) is never taken for dead. A sweep
// that races a restore can end grants the restore brings back: it fails safe,
// the person signs in again.
const SWEEP_MAX_REVOKES = 40;
const SWEEP_READ_BATCH = 100; // KV's bulk get takes at most 100 keys
export async function sweepOAuthGrants(env: KernelEnv): Promise<number> {
  const h = bareHost(env.APP_HOST);
  if (!env.OAUTH_KV || !h) return 0;
  const oauth = serversAt(`https://${h}`).as.getOAuthApi(env);
  const keys: { name: string; userId: string }[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.OAUTH_KV.list({ prefix: "grant:", ...(cursor ? { cursor } : {}) });
    for (const k of page.keys) {
      const rest = k.name.slice("grant:".length);
      const at = rest.lastIndexOf(":");
      if (at > 0 && at < rest.length - 1) keys.push({ name: k.name, userId: rest.slice(0, at) });
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  if (keys.length === 0) return 0;
  const db = await database(env);
  const live = new Set((await db.prepare("SELECT id FROM mcp_tokens WHERE client_id IS NOT NULL AND revoked_at IS NULL").all<{ id: string }>()).results.map((r) => r.id));
  let ended = 0;
  // Values are read in bulk (up to 100 keys per KV operation, issue #490) and
  // only as far as the revoke cap needs, so a run costs about one list page
  // per 1,000 keys, one read per 100 keys looked at, and a few operations per
  // revoke.
  for (let i = 0; i < keys.length && ended < SWEEP_MAX_REVOKES; i += SWEEP_READ_BATCH) {
    const batch = keys.slice(i, i + SWEEP_READ_BATCH);
    const grants = await env.OAUTH_KV.get<{ id?: string; metadata?: Partial<Props> | null }>(batch.map((k) => k.name), "json");
    for (const k of batch) {
      if (ended >= SWEEP_MAX_REVOKES) break;
      const grant = grants.get(k.name);
      if (!grant || typeof grant.id !== "string") continue;
      const rowId = grant.metadata?.grantId;
      if (typeof rowId === "string" && live.has(rowId)) continue;
      await oauth.revokeGrant(grant.id, k.userId);
      ended++;
    }
  }
  return ended;
}
