// The kernel HTTP API under /api: what the admin shell calls (docs/shell.md
// section 4) plus sign-in, users and the vault (docs/kernel.md).
//
// Every route is declared through `route()` with its access rule, so a route
// cannot exist without one:
//   - "public": no session (setup, login, accepting an invite);
//   - a list of roles: a session whose user holds one of them.
// Anything else under /api answers 404 route.unknown.
//
// CSRF: every request that is not GET or HEAD must have
// `content-type: application/json` (415 otherwise) and an Origin header equal
// to the origin it was sent to (403 otherwise). A form on another site cannot
// send JSON, and a script on another site cannot forge Origin. The session
// cookie is also SameSite=Strict. The shell sends no CSRF token, so the
// kernel does not require one.
import { Hono, type Context } from "hono";
import type { ContactInput } from "../../contract/v0/types.ts";
import { credentialPlaceholder, credentialWire, effectiveScopes, experienceKind, uiComponents, type Bundle, type OAuth2Decl } from "../../contract/v0/validate.ts";
import { experienceResponse, FAILURE_REASONS, MOUNT_WORDS, parseChannelCall, type FailureReason } from "./experience.ts";
import { CONTRACT_DIGEST, CONTRACT_HEADER } from "../../contract/digest.ts";
import manifestSchema from "../../contract/v0/manifest.schema.json" with { type: "json" };
import { validateSchema, type JsonSchema } from "../../contract/v0/jsonschema.ts";
import { MODE_ATTR, themeProblems, type ThemeDecl } from "../../contract/v0/theme.ts";
import { type Appearance, AppearanceError, appKitCss, appStylesheet, chooseAppearance, frameStyle, isPlain, kitCss, kitSample, kindWithLayout, layoutParts, publicScreens, readAppearance, SLOTS, themeSample, type Slot, withoutLook } from "./appearance.ts";
import * as crm from "./crm.ts";
import { contactFieldsView, contactFieldsViews, wrapFieldView } from "./contact-fields.ts";
import { appOrigin, errorMessage, plugins, publicUrl, testMode, type KernelEnv, type Refusal } from "./env.ts";
import type { CallTiming, PluginPage } from "./supervisor.ts";
import {
  acceptInvite,
  checkLogin,
  clearedCookie,
  cookieToken,
  createSession,
  disableUser,
  enableUser,
  endSession,
  inviteUser,
  listUsers,
  normalizeEmail,
  reissueInvite,
  sessionCookie,
  sessionUser,
  setupOwner,
  type Refused,
  type Role,
  type User,
} from "./identity.ts";
import { installedPlugins, keptPluginData, registryEntry } from "./registry.ts";
import { contactFilters, contactListConditions, SearchInputError } from "./contact-search.ts";
import { declaredFileFields, fileFieldConditions, fileFieldsView, fileFilters, setFileFields } from "./file-fields.ts";
import { mountActions } from "./mounts.ts";
import { deleteKeptData, requestUninstall } from "./uninstall.ts";
import { catalogEntries, catalogSource, requestFromCatalog } from "./catalog.ts";
import { usedByOf, worksWith } from "./uses.ts";
import { schemaRefusal } from "./schema.ts";
import { COUNT_HEADER, countingEnv, type Counts } from "./query-count.ts";
import { approvalCounts, approvalQueue, approvalSummaries, type ApprovalState, decideApproval, listLimit, mayDecide, mayRead, shellSummaries, toShell, type Decision } from "./approvals.ts";
import { getBusinessIdentity, livePages, PageInputError, PUBLISH_SCOPE, setBusinessIdentity, unpublishPage } from "./pages.ts";
import { isItemScope, SEND_SCOPE, withdrawItemApproval, type ItemTicket } from "./sends.ts";
import { fileHeaders, fileUrlSignatureValid, fileVersion, getFile, listFiles, MediaInputError, mediaSettings, mediaUsage, openFile, RASTER_TYPES, saveVersion, setMediaSettings, signViewImages, statedLength, uploadRequest } from "./media.ts";
import { mergeContacts, MergeInputError } from "./contact-merge.ts";
import { deleteUnusedFile, fileUses, logoHolder, sweepVersions, useLatest } from "./media-use.ts";
import { sanitizeCard, type CardNode } from "./card-sanitizer.ts";
import { listNotifications, markRead } from "./team.ts";
import { activitySummary, getActivity, listActivity } from "./activity.ts";
import { consentFor, ConsentInputError, ConsentRefused, noAddressFor, recordByUser, standingStop } from "./consent.ts";
import { addContactByUser, saveContactByUser } from "./contact-save.ts";
import { deleteProviderSecret, isProvider, listSuppressionRemovals, listSuppressions, PROVIDER_PATH, providerStatus, removeSuppression, rotateProviderSecret, suppressedText, suppressionsFor } from "./suppression.ts";
import { publicOrigin } from "./public-site.ts";
import { limitChanges, SendingInputError, sendingSettings, sentToday, setSendingSettings } from "./send-limits.ts";
import { failingPlugins, isLogCursor, LOG_ATTENTION_KINDS, pluginLog, readPluginLog } from "./events.ts";
import { bundleIcon, iconBytes } from "../../contract/v0/icon.ts";
import { withLists } from "../../contract/v0/flow.ts";
import { footerHtml } from "../../contract/v0/footer.ts";
import { oauth2Value } from "./oauth.ts";
import {
  addProvider,
  callbackUrl,
  providersAvailable,
  clearedFlowCookie,
  CONFIG_FIELDS,
  enabledProviders,
  finishFlow,
  flowCookieValue,
  listProviders,
  myLogins,
  PRESETS,
  recover,
  removeProvider,
  setPasswords,
  SigninInputError,
  signinSettings,
  strandedIfPasswordsOff,
  startFlow,
  unlink,
  updateProvider,
} from "./signin.ts";
import { parseSigV4Credential } from "./sigv4.ts";
import { checkSecret, deleteSecret, isRecordValue, listSecrets, storeValue, VaultInputError } from "./vault.ts";
import { ownWebsite, WEBSITE, websiteAddress } from "./gateway.ts";
import { createKey, INBOUND_PATH, InboundInputError, listKeys, publicSetting, revokeKey, setPublic } from "./inbound.ts";
import { createMcpToken, listMcpGrants, listMcpTokens, revokeMcpToken, setMcpTokenMayApprove, setMcpTokenMayBuild } from "./mcp-tokens.ts";
import { ConsentError, consentFacts, decideConsent, endOAuthGrant } from "./mcp-oauth.ts";
import { EmailSettingsError, getEmailSender, setEmailSender } from "./email-channel.ts";
import { DECLARED_TEXT, listSenders, requestSender, SenderInputError, sendersFor } from "./senders.ts";
import { resolveChannel } from "./outbound.ts";
import { deleteContact, DeletionError, listDeletions } from "./deletion.ts";
import { allKinds, kindNamed, kindView, listThingViews, readThing, removeThing, saveThing, ThingError, type StoreActor } from "./things.ts";

import { checkAddress, DncInputError, listRemovals, removeAddress } from "./do-not-contact.ts";
import { BackupInputError, backupOverview, backupsAtDestination, createKey as createBackupKey, removeVaultKey, requestDestination, runView, setSettings, startBackup, startDryRun, startRestore, stepBackups, stopRun } from "./backups.ts";

type Vars = { user: User; body: Record<string, unknown> };
type C = Context<{ Bindings: KernelEnv; Variables: Vars }>;

export type Access = "public" | readonly Role[];
export const ANY_ROLE: readonly Role[] = ["owner", "marketer", "staff"];
export const OWNER: readonly Role[] = ["owner"];
const OWNER_MARKETER: readonly Role[] = ["owner", "marketer"];

type Method = "GET" | "POST" | "DELETE";
export type RouteInfo = { method: Method; path: string; access: Access };
// The full route table, exported so a test can walk every route.
export const API_ROUTES: RouteInfo[] = [];

export type Issue = { path: string; message: string };
export function apiError(status: number, code: string, message: string, issues?: Issue[]): Response {
  return Response.json({ error: { code, message, ...(issues ? { issues } : {}) } }, { status, headers: { "cache-control": "no-store" } });
}

const STATE_CHANGING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

// CSRF check. Exported for tests of the rule itself.
// One exception to the JSON rule (issue #262): an upload, POST /api/files,
// may also send the file itself as application/octet-stream. A form on
// another site cannot send that type, and a script on another site that
// sets it must pass a CORS preflight the kernel never answers; the Origin
// check below still applies.
export const RAW_UPLOAD_PATH = "/api/files";
// Issue #297: an editor's save is the same: the new version's bytes, to
// POST /api/plugins/<name>/experiences/<id>/files/<fileId>.
export const RAW_SAVE_PATH = /^\/api\/plugins\/[a-z][a-z0-9-]{1,39}\/experiences\/[a-z][a-zA-Z0-9]{0,47}\/files\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function csrfProblem(req: Request): Response | null {
  if (!STATE_CHANGING.has(req.method)) return null;
  const type = (req.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  const path = new URL(req.url).pathname;
  const raw = req.method === "POST" && type === "application/octet-stream" && (path === RAW_UPLOAD_PATH || RAW_SAVE_PATH.test(path));
  if (type !== "application/json" && !raw) return apiError(415, "request.content_type", "Send this request as application/json.");
  const origin = req.headers.get("origin");
  if (origin === null || origin !== new URL(req.url).origin) return apiError(403, "csrf.origin", "This request did not come from this site.");
  return null;
}

// Issue #374: no request from another site, of any method. The public host
// (and the main site) is same-site with the app host, so a browser sends
// the SameSite=Strict session cookie with a request a page there makes,
// GETs included. A browser says where a request came from in
// Sec-Fetch-Site: same-origin and none (typed, a bookmark) pass, and so does
// a request without the header (not a browser, or an old one; state-changing
// requests still need the Origin check above). The one exception is a
// signed file address (?exp=, ?sig=, issue #278): a sealed frame's image,
// judged by its signature alone and sent with no cookie. And a sign-in
// provider sending the browser back (issue #375): a top-level GET
// navigation from the provider's site to the callback, which reads only the
// sealed flow cookie it set and the provider's answer, and only redirects.
const SIGNED_FILE = /^\/api\/files\/[^/]+$/;
const SIGNIN_CALLBACK = /^\/api\/signin\/[^/]+\/callback$/;
export function fetchSiteProblem(req: Request): Response | null {
  const site = req.headers.get("sec-fetch-site");
  if (site !== "same-site" && site !== "cross-site") return null;
  const url = new URL(req.url);
  if (req.method === "GET" && SIGNED_FILE.test(url.pathname) && (url.searchParams.has("sig") || url.searchParams.has("exp"))) return null;
  if (req.method === "GET" && SIGNIN_CALLBACK.test(url.pathname) && req.headers.get("sec-fetch-mode") === "navigate") return null;
  return apiError(403, "csrf.site", "This request did not come from this site.");
}

export const api = new Hono<{ Bindings: KernelEnv; Variables: Vars }>();

// Contract digest (docs/deploy.md section 1). Every answer carries the
// digest of the contract/v0 this Worker was built from, so the shell can
// refuse to offer Approve when it was built from another one. A
// state-changing request that names a different digest is refused, so a
// stale shell cannot decide either. Callers that send no digest (curl, tests)
// are not affected.
export function contractProblem(req: Request): Response | null {
  if (!STATE_CHANGING.has(req.method)) return null;
  const sent = req.headers.get(CONTRACT_HEADER);
  if (sent === null || sent === CONTRACT_DIGEST) return null;
  return apiError(409, "contract.mismatch", "This page was built for a different version of the plugin contract than the server runs. Reload the page.");
}

api.use("*", async (c, next) => {
  // A database newer than this code: a plain 503, nothing written (issue #131).
  const ahead = await schemaRefusal(c.env);
  if (ahead) return ahead;
  const refused = fetchSiteProblem(c.req.raw) ?? csrfProblem(c.req.raw) ?? contractProblem(c.req.raw);
  if (refused) {
    refused.headers.set(CONTRACT_HEADER, CONTRACT_DIGEST);
    return refused;
  }
  // Test-only (issue #331): count what this request asks of D1 and of the
  // Durable Objects (query-count.ts).
  const counts: Counts | null = testMode(c.env) && c.req.header(COUNT_HEADER) === "1" ? { d1: 0, objects: 0 } : null;
  if (counts) c.env = countingEnv(c.env, counts);
  await next();
  if (counts) {
    c.res.headers.set("x-test-d1", String(counts.d1));
    c.res.headers.set("x-test-objects", String(counts.objects));
  }
  // Only the theme's stylesheet may be kept a minute (the same for everyone).
  if (!c.res.headers.get("cache-control")?.startsWith("public")) c.res.headers.set("cache-control", "no-store");
  c.res.headers.set(CONTRACT_HEADER, CONTRACT_DIGEST);
});

// `raw`: the handler reads the body itself (the upload route only).
// `signed`: runs before the session check and may answer without one (a
// signed file URL, issue #278); null goes on to the session check.
function route(method: Method, path: string, access: Access, handler: (c: C) => Promise<Response> | Response, raw = false, signed?: (c: C) => Promise<Response | null>): void {
  API_ROUTES.push({ method, path, access });
  const wrapped = async (c: C) => {
    const early = signed ? await signed(c) : null;
    if (early) return early;
    if (access !== "public") {
      const token = cookieToken(c.req.header("cookie"));
      const user = token ? await sessionUser(c.env, token) : null;
      if (!user) return apiError(401, "auth.required", "Sign in first.");
      if (!access.includes(user.role)) return apiError(403, "auth.forbidden", "Your role does not allow this.");
      c.set("user", user);
    }
    if (method !== "GET" && !raw) {
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return apiError(400, "request.json", "The request body is not valid JSON.");
      }
      if (typeof body !== "object" || body === null || Array.isArray(body)) return apiError(400, "request.json", "The request body must be a JSON object.");
      c.set("body", body as Record<string, unknown>);
    }
    return handler(c);
  };
  if (method === "GET") api.get(path, wrapped);
  else if (method === "POST") api.post(path, wrapped);
  else api.delete(path, wrapped);
}

const withSession = async (c: C, user: User, status: 200 | 201 = 200) => {
  const session = await createSession(c.env, user.id);
  // Null: the user was disabled after the check that let them in.
  if (!session) return apiError(401, "auth.failed", "The email or password is not correct.");
  const { token, expiresAt } = session;
  return new Response(JSON.stringify({ user, expiresAt }), { status, headers: { "content-type": "application/json", "set-cookie": sessionCookie(token) } });
};

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------

route("POST", "/setup", "public", async (c) => {
  const r = await setupOwner(c.env, c.get("body"));
  return r.ok ? withSession(c, r.user, 201) : apiError(r.status, r.code, r.message);
});

// cf-connecting-ip is set by Cloudflare's edge to the client's address; a
// client cannot choose it there. Without it (local runtime) only the
// per-email limit applies.
route("POST", "/login", "public", async (c) => {
  const r = await checkLogin(c.env, c.get("body"), { ip: c.req.header("cf-connecting-ip") ?? null });
  if (r.ok) return withSession(c, r.user);
  const res = apiError(r.status, r.code, r.message);
  if (r.retryAfter !== undefined) res.headers.set("retry-after", String(r.retryAfter));
  return res;
});

route("POST", "/invites/accept", "public", async (c) => {
  const r = await acceptInvite(c.env, c.get("body"));
  return r.ok ? withSession(c, r.user) : apiError(r.status, r.code, r.message);
});

route("POST", "/logout", ANY_ROLE, async (c) => {
  const token = cookieToken(c.req.header("cookie"));
  if (token) await endSession(c.env, token);
  return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json", "set-cookie": clearedCookie() } });
});

route("GET", "/me", ANY_ROLE, (c) => c.json({ user: c.get("user") }));

route("GET", "/users", OWNER, async (c) => c.json({ users: await listUsers(c.env) }));

// The invite token is returned once, here. The Owner passes it to the user.
route("POST", "/users", OWNER, async (c) => {
  const r = await inviteUser(c.env, c.get("body"));
  return r.ok ? c.json({ user: r.user, inviteToken: r.inviteToken, expiresAt: r.expiresAt }, 201) : apiError(r.status, r.code, r.message);
});

// A new invite token for a user who never set a password (an expired invite
// would otherwise lock the email out, since emails are unique).
route("POST", "/users/:id/invite", OWNER, async (c) => {
  const r = await reissueInvite(c.env, c.req.param("id")!);
  return r.ok ? c.json({ user: r.user, inviteToken: r.inviteToken, expiresAt: r.expiresAt }) : apiError(r.status, r.code, r.message);
});

// Disables a user: they cannot sign in, every session of theirs ends and
// every MCP token of theirs is revoked. Not yourself, and not the last
// active Owner (identity.ts disableUser).
route("POST", "/users/:id/disable", OWNER, async (c) => {
  const r = await disableUser(c.env, c.get("user"), c.req.param("id")!);
  return r.ok ? c.json({ user: r.user, sessionsEnded: r.sessionsEnded, tokensRevoked: r.tokensRevoked }) : apiError(r.status, r.code, r.message);
});

// Enables a disabled user. Their old sessions and MCP tokens stay ended.
route("POST", "/users/:id/enable", OWNER, async (c) => {
  const r = await enableUser(c.env, c.req.param("id")!);
  return r.ok ? c.json({ user: r.user }) : apiError(r.status, r.code, r.message);
});

// ---------------------------------------------------------------------------
// Sign-in providers (issue #375, signin.ts, docs/kernel.md section 37)
// ---------------------------------------------------------------------------

const signinError = (err: unknown) => {
  if (err instanceof SigninInputError) return apiError(err.status, err.code, err.message);
  throw err;
};
const refusedAnswer = (r: Refused) => {
  const res = apiError(r.status, r.code, r.message);
  if (r.retryAfter !== undefined) res.headers.set("retry-after", String(r.retryAfter));
  return res;
};
const startAnswer = (r: { ok: true; url: string; cookie: string }) =>
  new Response(JSON.stringify({ url: r.url }), { headers: { "content-type": "application/json", "set-cookie": r.cookie } });

// The look a page is drawn with: the active one, or none under /?plain.
async function lookFor(c: { env: KernelEnv; req: { header(name: string): string | undefined } }): Promise<Appearance> {
  const a = await readAppearance(c.env);
  return isPlain(c.req.header("cookie")) ? withoutLook(a) : a;
}

// What the sign-in page shows: whether passwords are allowed and a button
// per enabled provider (id and label only).
route("GET", "/signin/providers", "public", async (c) => {
  // How the active layout arranges the pages before sign-in, when it does.
  const screens = publicScreens(await lookFor(c));
  return c.json({ ...(await signinSettings(c.env)), providers: await enabledProviders(c.env), ...(screens ? { screens } : {}) });
});

// Starts a sign-in, or accepting an invite (`purpose: "invite"` with the
// invite code), through a provider: the answer is the provider's address to
// open, and the flow's cookie.
route("POST", "/signin/:id/start", "public", async (c) => {
  const body = c.get("body");
  const purpose = body.purpose === "invite" ? "invite" : "signin";
  const r = await startFlow(c.env, { providerId: c.req.param("id")!, purpose, from: c.req.raw, ip: c.req.header("cf-connecting-ip") ?? null, inviteToken: body.inviteToken, next: body.next });
  return r.ok ? startAnswer(r) : refusedAnswer(r);
});

// The provider sends the browser back here. Always a redirect to the app,
// with one fixed word for how it ended and nothing from the provider.
route("GET", "/signin/:id/callback", "public", async (c) => {
  const end = await finishFlow(c.env, {
    providerId: c.req.param("id")!,
    params: new URL(c.req.url).searchParams,
    cookie: flowCookieValue(c.req.header("cookie")),
    ip: c.req.header("cf-connecting-ip") ?? null,
  });
  const headers = new Headers({ "cache-control": "no-store" });
  headers.append("set-cookie", clearedFlowCookie());
  const go = (to: string) => {
    headers.set("location", `/${isPlain(c.req.header("cookie")) ? "?plain" : ""}#/${to}`);
    return new Response(null, { status: 303, headers });
  };
  const toProfile = end.purpose === "link";
  if (!end.ok) {
    if (end.reason === "limited") return go(toProfile ? "profile/limited" : "sign-in/limited");
    if (end.reason === "taken") return go(toProfile ? "profile/taken" : "sign-in/taken");
    return go(toProfile ? "profile/not-linked" : "sign-in/refused");
  }
  if (toProfile) return go("profile/linked");
  const session = await createSession(c.env, end.user.id);
  if (!session) return go("sign-in/refused");
  headers.append("set-cookie", sessionCookie(session.token));
  return go(end.next ?? "");
});

// SETUP_TOKEN recovery of an Owner's sign-in: a new password (a session
// now), or a provider to link (its address to open).
route("POST", "/signin/recover", "public", async (c) => {
  const r = await recover(c.env, c.get("body"), { ip: c.req.header("cf-connecting-ip") ?? null, request: c.req.raw });
  if (!r.ok) {
    const res = apiError(r.status, r.code, r.message);
    if (r.retryAfter !== undefined) res.headers.set("retry-after", String(r.retryAfter));
    return res;
  }
  return "url" in r ? startAnswer(r) : withSession(c, r.user);
});

// Profile: the person's own links.
route("GET", "/me/signin", ANY_ROLE, async (c) => c.json(await myLogins(c.env, c.get("user"))));
route("POST", "/me/signin/:id/link", ANY_ROLE, async (c) => {
  const r = await startFlow(c.env, { providerId: c.req.param("id")!, purpose: "link", from: c.req.raw, ip: c.req.header("cf-connecting-ip") ?? null, userId: c.get("user").id });
  return r.ok ? startAnswer(r) : refusedAnswer(r);
});
route("DELETE", "/me/signin/:id", ANY_ROLE, async (c) => {
  try {
    await unlink(c.env, c.get("user"), c.req.param("id")!);
    return c.json({ ok: true });
  } catch (err) {
    return signinError(err);
  }
});

// Settings, Sign-in (Owner): the providers, the presets and the form's
// fields as data, and the password switch. Never a client secret.
route("GET", "/settings/signin", OWNER, async (c) =>
  c.json({
    ...(await signinSettings(c.env)),
    // Without an app host (APP_HOST) no provider can be used: Settings says
    // so, and the sign-in page and Profile list none.
    available: providersAvailable(c.env),
    providers: (await listProviders(c.env)).map((p) => ({ ...p, callbackUrl: callbackUrl(c.env, p.id, c.req.raw) })),
    presets: PRESETS,
    fields: CONFIG_FIELDS,
    callbackPattern: callbackUrl(c.env, "{id}", c.req.raw),
    // Who would have no way in with password sign-in off: shown before it is.
    strandedIfOff: await strandedIfPasswordsOff(c.env),
  }),
);
route("POST", "/settings/signin/passwords", OWNER, async (c) => {
  if (typeof c.get("body").on !== "boolean") return apiError(400, "input.invalid", "on must be true or false.");
  try {
    return c.json(await setPasswords(c.env, c.get("user"), c.get("body").on as boolean));
  } catch (err) {
    return signinError(err);
  }
});
route("POST", "/settings/signin/providers", OWNER, async (c) => {
  try {
    const p = await addProvider(c.env, c.get("user"), c.get("body"));
    return c.json({ provider: { ...p, callbackUrl: callbackUrl(c.env, p.id, c.req.raw) } }, 201);
  } catch (err) {
    return signinError(err);
  }
});
route("POST", "/settings/signin/providers/:id", OWNER, async (c) => {
  try {
    const p = await updateProvider(c.env, c.get("user"), c.req.param("id")!, c.get("body"));
    return c.json({ provider: { ...p, callbackUrl: callbackUrl(c.env, p.id, c.req.raw) } });
  } catch (err) {
    return signinError(err);
  }
});
route("DELETE", "/settings/signin/providers/:id", OWNER, async (c) => {
  try {
    return c.json(await removeProvider(c.env, c.req.param("id")!));
  } catch (err) {
    return signinError(err);
  }
});

// ---------------------------------------------------------------------------
// Plugins (docs/shell.md section 4)
// ---------------------------------------------------------------------------

const PLUGIN_NAME = /^[a-z][a-z0-9-]{1,39}$/;

async function installedBundle(c: C, name: string) {
  if (!PLUGIN_NAME.test(name)) return null;
  return plugins(c.env, name).installed();
}

// Issue #270: where the app loads a plugin's icon, or null when it has none.
// The version keeps a browser from showing an old icon after an upgrade.
const iconUrl = (p: { name: string; version: string; icon: string | null }) => (p.icon ? `/api/plugins/${p.name}/icon?v=${encodeURIComponent(p.version)}` : null);

// The plugins, with each one's icon (issue #270). For an Owner only, the
// Plugins grid's badges: an upgrade waiting for sign-off, and a recent
// failure in its log (the log and upgrades are an Owner's).
route("GET", "/plugins", ANY_ROLE, async (c) => {
  const owner = c.get("user").role === "owner";
  const [list, upgrades, failing] = await Promise.all([installedPlugins(c.env), owner ? approvalQueue(c.env).pendingPlugins("kernel.upgrade") : ([] as string[]), owner ? failingPlugins(c.env) : new Set<string>()]);
  return c.json({
    plugins: list.map((p) => ({ name: p.name, displayName: p.displayName, version: p.version, icon: iconUrl(p), ...(owner ? { updateWaiting: upgrades.includes(p.name), failing: failing.has(p.name) } : {}) })),
  });
});

// The supervisor's cached page facts (issue #266): no bundle is sent.
async function pluginPage(name: string, env: KernelEnv): Promise<PluginPage | null> {
  return PLUGIN_NAME.test(name) ? plugins(env, name).page() : null;
}

route("GET", "/plugins/:name/ui", ANY_ROLE, async (c) => {
  const page = await pluginPage(c.req.param("name")!, c.env);
  if (!page) return apiError(404, "plugin.unknown", "This plugin is not installed.");
  // Issue #349: the plugins it works with and the installed plugins that use
  // it, from the installed manifests.
  const list = await installedPlugins(c.env);
  const self = list.find((p) => p.name === page.name);
  return c.json({
    name: page.name,
    displayName: page.displayName,
    description: (self?.manifest as { description?: string } | undefined)?.description ?? "",
    version: page.version,
    // The manifest's scopes are an Owner's to see, as over MCP.
    ...(c.get("user").role === "owner" ? { scopes: page.scopes } : {}),
    icon: iconUrl({ name: page.name, version: page.version, icon: page.icon }),
    ui: page.ui,
    worksWith: self ? await worksWith(c.env, self.manifest) : [],
    usedBy: usedByOf(page.name, list),
  });
});

// An icon is served as an image of its own type, never sniffed, and if
// opened on its own it runs nothing and loads nothing (issue #270).
function iconResponse(bundle: Record<string, string>, cache: string): Response {
  const icon = bundleIcon(bundle);
  if (!icon) return apiError(404, "icon.none", "This plugin has no icon.");
  return new Response(iconBytes(icon), {
    headers: { "content-type": icon.contentType, "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox", "cache-control": cache },
  });
}

route("GET", "/plugins/:name/icon", ANY_ROLE, async (c) => {
  const inst = await installedBundle(c, c.req.param("name")!);
  if (!inst) return apiError(404, "plugin.unknown", "This plugin is not installed.");
  return iconResponse(inst.bundle, "private, max-age=86400");
});

// The icon of the bundle an install or upgrade sign-off would install: the
// card shows it (issue #270). The ticket's bundle never changes.
route("GET", "/approvals/:id/icon", ANY_ROLE, async (c) => {
  const a = await approvalQueue(c.env).get(c.req.param("id")!);
  const bundle = (a?.request as { bundle?: Record<string, string> } | undefined)?.bundle;
  if (!a || (a.scope !== "kernel.install" && a.scope !== "kernel.upgrade") || !mayRead(c.get("user"), a) || !bundle) return apiError(404, "approval.unknown", "No such approval.");
  return iconResponse(bundle, "private, max-age=86400");
});

// Server timing (issue #266): where one plugin call's time went, as a
// Server-Timing header (the supervisor logs each call's line). `kernel` is
// the whole call as the kernel route saw it, `rpc` the part outside the
// supervisor (reaching its Durable Object and back).
function callTimings(start: number, t: CallTiming): { name: string; ms: number }[] {
  const kernel = Date.now() - start;
  return [
    { name: "kernel", ms: kernel },
    { name: "rpc", ms: Math.max(0, kernel - t.supervisor) },
    { name: "supervisor", ms: t.supervisor },
    { name: "read", ms: t.read },
    { name: "stubs", ms: t.stubs },
    { name: "facet", ms: t.facet },
    { name: "handler", ms: t.handler },
    ...(t.compile !== undefined ? [{ name: "compile", ms: t.compile }] : []),
  ];
}
function serverTiming(parts: { name: string; ms: number }[], cold: boolean): string {
  return [...parts.map((p) => `${p.name};dur=${p.ms}`), ...(cold ? ["cold"] : [])].join(", ");
}

route("POST", "/plugins/:name/actions/:action", ANY_ROLE, async (c) => {
  const start = Date.now();
  const name = c.req.param("name")!;
  if (!PLUGIN_NAME.test(name)) return apiError(404, "plugin.unknown", "This plugin is not installed.");
  const body = c.get("body");
  const input = body.input === undefined ? {} : body.input;
  const user = c.get("user");
  let r;
  try {
    // The actor comes from the session, never from the request body.
    r = await plugins(c.env, name).callAction(c.req.param("action")!, input, { origin: "ui", actor: { userId: user.id, role: user.role } }, null, null, false, true);
  } catch (err) {
    return apiError(500, "action.failed", `The action failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (r.ok) {
    const parts = callTimings(start, r.timing);
    return c.json({ result: r.result ?? null }, 200, { "server-timing": serverTiming(parts, r.timing.cold) });
  }
  const e = actionRefusal(r);
  return apiError(e.status, e.code, e.message, e.issues);
});

// How the app is told an action was refused.
function actionRefusal(r: Refusal | { ok: false; status: 500; error: string }): { status: number; code: string; message: string; issues?: Issue[] } {
  if (r.status === 409) return { status: 404, code: "plugin.unknown", message: "This plugin is not installed." };
  if (r.status === 404) return { status: 404, code: "action.unknown", message: r.error };
  if (r.status === 403) return { status: 403, code: "action.forbidden", message: "Your role may not run this action. Ask an Owner." };
  if (r.status === 500) return { status: 500, code: "action.failed", message: `The action failed: ${r.error}` };
  if (r.status === 400) {
    const issues = (((r as Refusal).errors ?? []) as { path: string; message: string }[]).map((e) => ({ path: e.path, message: e.message }));
    return { status: 400, code: "input.invalid", message: r.error, issues };
  }
  return { status: r.status, code: "action.refused", message: r.error };
}

// A page's queries in one request (issue #266): `{ sources }`, the names of
// query actions, answered `{ results: { <source>: { result } | { error } } }`.
// The supervisor runs them side by side, each with `{}` as input and the
// same checks as POST .../actions/:action; a command is refused for its item.
// Issue #289: `{ input: { id } }` runs them with a thing's id instead (a
// kind's related records). The answer then adds `contacts`: the rows'
// `contactId` values that are contacts, so the app links only real ones.
const MAX_QUERIES = 20;
const MAX_CONTACT_LINKS = 500;
route("POST", "/plugins/:name/queries", ANY_ROLE, async (c) => {
  const start = Date.now();
  const name = c.req.param("name")!;
  if (!PLUGIN_NAME.test(name)) return apiError(404, "plugin.unknown", "This plugin is not installed.");
  const body = c.get("body");
  const sources = body.sources;
  if (!Array.isArray(sources) || sources.length === 0 || sources.length > MAX_QUERIES || !sources.every((s) => typeof s === "string" && s.length <= 100)) {
    return apiError(400, "input.invalid", `Send sources: a list of 1 to ${MAX_QUERIES} query action names.`);
  }
  const input = body.input;
  const withId = input !== undefined;
  if (withId && !(input && typeof input === "object" && !Array.isArray(input) && Object.keys(input).length === 1 && typeof (input as { id?: unknown }).id === "string" && (input as { id: string }).id.length >= 1 && (input as { id: string }).id.length <= 100)) {
    return apiError(400, "input.invalid", "input may only be { id }: the id of a thing, 1 to 100 characters.");
  }
  const unique = [...new Set(sources as string[])];
  const user = c.get("user");
  let r;
  try {
    r = await plugins(c.env, name).callQueries(unique, { origin: "ui", actor: { userId: user.id, role: user.role } }, withId ? { id: (input as { id: string }).id } : {});
  } catch (err) {
    return apiError(500, "action.failed", `The queries failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!r.ok) {
    const e = actionRefusal(r);
    return apiError(e.status, e.code, e.message, e.issues);
  }
  const results: Record<string, unknown> = {};
  const cold = r.results.some((x) => x.ok && x.timing.cold);
  unique.forEach((source, i) => {
    const x = r.results[i];
    if (x.ok) {
      results[source] = { result: x.result ?? null };
    } else {
      const e = actionRefusal(x);
      results[source] = { error: { code: e.code, message: e.message, ...(e.issues ? { issues: e.issues } : {}) } };
    }
  });
  const kernel = Date.now() - start;
  const parts = [
    { name: "kernel", ms: kernel },
    { name: "rpc", ms: Math.max(0, kernel - r.supervisor) },
    { name: "supervisor", ms: r.supervisor },
    { name: "facet", ms: Math.max(0, ...r.results.map((x) => (x.ok ? x.timing.facet : 0))) },
  ];
  if (!withId) return c.json({ results }, 200, { "server-timing": serverTiming(parts, cold) });
  // The plugin's rows name contacts by id; only the ones that exist link.
  // Nothing about them goes back to the plugin or into the rows.
  const asked = new Set<string>();
  for (const x of r.results) {
    const rows = x.ok && x.result && typeof x.result === "object" ? (x.result as { rows?: unknown }).rows : undefined;
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      const id = row && typeof row === "object" ? (row as { contactId?: unknown }).contactId : undefined;
      if (typeof id === "string" && id.length <= 100 && asked.size < MAX_CONTACT_LINKS) asked.add(id);
    }
  }
  const contacts = (await crm.getContacts(c.env, [...asked])).map((x) => x.id);
  return c.json({ results, contacts }, 200, { "server-timing": serverTiming(parts, cold) });
});

// A document for one of the app's sandboxed frames. The CSP runs no script,
// gives no same-origin access and sends no form; images, styles and fonts
// load from any address. Used for an email's own HTML (a flow's frozen
// email), which is shown as it will go out.
export const SEALED_FRAME_CSP = "sandbox; default-src 'none'; img-src * data:; style-src * data: 'unsafe-inline'; font-src * data:; form-action 'none'; base-uri 'none'; frame-ancestors 'self'";
// Issue #428 (F-09): a plugin's View (on its page, below a thing's editor, a
// kind's slot, an approval's samples) is HTML the plugin writes from what it
// may read, at the moment it is shown. Anything it loads leaves the app: an
// image address could carry contact data to a host no card names. So it
// loads images and fonts only from the workspace's files on the app's own
// origin (`/api/files/`, signed for a View, issue #278), the public file
// route an email or page links (`<public origin>/_os/m/`, which serves only
// what an approval made public, so an address there reaches only this
// Worker) and `data:`, and styles only inline or as `data:`.
export const viewFrameCsp = (origin: string, pub: string | null): string => {
  const files = `${origin}/api/files/${pub ? ` ${pub}/_os/m/` : ""} data:`;
  return `sandbox; default-src 'none'; img-src ${files}; style-src 'unsafe-inline' data:; font-src ${files}; form-action 'none'; base-uri 'none'; frame-ancestors 'self'`;
};
// The theme sample (GET /api/theme/sample): the kernel's own HTML from a
// validated theme, with the theme's fonts from the one font host the app
// allows (host-dispatch.ts).
const THEME_SAMPLE_CSP = "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com data:; form-action 'none'; base-uri 'none'; frame-ancestors 'self'";
function sealedFrame(document: string, csp: string): Response {
  return new Response(document, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "x-content-type-options": "nosniff",
      "content-security-policy": csp,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
}

// A plugin's View component (docs/store.md section 7): its source action
// run as the signed-in user with `input`, its { html } shown as the plugin
// wrote it in a sealed frame.
const VIEW_MAX_BYTES = 200 * 1024;
async function viewFrame(c: C, pluginName: string, viewId: string, input: Record<string, unknown>, readOnly = false, approval = false): Promise<Response> {
  const inst = await pluginPage(pluginName, c.env);
  if (!inst) return apiError(404, "plugin.unknown", "This plugin is not installed.");
  // A View may sit in a Section (issue #260) or in the components list (issue #467).
  const view = uiComponents(inst.ui).find((x) => x.type === "View" && x.id === viewId) as { source?: string } | undefined;
  if (!view?.source) return apiError(404, "view.unknown", "This plugin has no such view.");
  // A View in the components list is only ever a kind's or an approval's
  // (issue #467), so it runs read-only wherever it is drawn, as a slot does.
  const listed = Array.isArray((inst.ui as { components?: unknown }).components) && (inst.ui as { components: unknown[] }).components.includes(view);
  const user = c.get("user");
  const r = await plugins(c.env, inst.name).callAction(view.source, input, { origin: "ui", actor: { userId: user.id, role: user.role } }, null, null, readOnly || listed);
  const html = r.ok ? (r.result as { html?: unknown } | null)?.html : undefined;
  // Issue #278: the frame sends no cookie, so each image's previewUrl is
  // signed for a short time, only for a plugin that holds media.read.
  const body =
    typeof html === "string" && new TextEncoder().encode(html).length <= VIEW_MAX_BYTES
      ? inst.scopes.includes("media.read")
        ? await signViewImages(c.env, html)
        : html
      : "<p>This view could not be shown.</p>";
  // Issue #259: the active theme's --os-* variables (the app's own values
  // when none is active), so a View that uses them follows the theme.
  const look = await lookFor(c);
  const theme = look.theme?.theme ?? null;
  const kit = approval ? undefined : await kitCss(c.env, look);
  // Light or dark as the person chose in this browser (issue #280): the app
  // adds ?mode= to the frame's address; only the three known words count.
  const mode = c.req.query("mode");
  const root = mode === "light" || mode === "dark" || mode === "system" ? `<html ${MODE_ATTR}="${mode}">` : "<html>";
  return sealedFrame(`<!DOCTYPE html>${root}<head><meta charset="utf-8">${frameStyle(theme, kit)}</head><body>${body}</body></html>`, viewFrameCsp(appOrigin(c.env, c.req.raw) ?? new URL(c.req.url).origin, publicOrigin(c.env)));
}

// A View that is one of the plugin's display slots (a kind's list.empty or
// detail.view, issue #301), or in the components list (issue #467), runs
// read-only, as a card does, wherever it is shown: drawing it changes nothing.
route("GET", "/plugins/:name/views/:id", ANY_ROLE, async (c) => {
  const name = c.req.param("name")!;
  const id = c.req.param("id")!;
  const slot = (await allKinds(c.env)).some((k) => k.owner === name && (k.list?.empty === id || k.detail?.view === id));
  return viewFrame(c, name, id, {}, slot);
});

// ---------------------------------------------------------------------------
// Experience frames (issue #296, docs/kernel.md section 28): the plugin's
// own script on a core screen, in a frame the kernel seals (experience.ts).
// ---------------------------------------------------------------------------

// Every installed plugin's experiences, for the app's switchers and tabs.
// Titles and names are plugin text.
route("GET", "/experiences", ANY_ROLE, async (c) => {
  const list = await installedPlugins(c.env);
  return c.json({
    experiences: list.flatMap((p) =>
      (p.manifest.experiences ?? []).map((e) => ({ plugin: p.name, displayName: p.displayName, id: e.id, title: e.title, mount: e.mount, ...(e.menu ? { menu: e.menu } : {}), ...(e.kind ? { kind: experienceKind(p.name, e.kind) } : {}) })),
    ),
  });
});

// The frame's document. No plugin code runs on the server to make it: it is
// the bundle's experiences/<id>.js as approved, under the frame's CSP.
const EXPERIENCE_ID = /^[a-z][a-zA-Z0-9]{0,47}$/;
route("GET", "/plugins/:name/experiences/:id/frame", ANY_ROLE, async (c) => {
  const name = c.req.param("name")!;
  const id = c.req.param("id")!;
  const x = PLUGIN_NAME.test(name) && EXPERIENCE_ID.test(id) ? await plugins(c.env, name).experience(id) : null;
  if (!x) return apiError(404, "experience.unknown", "This plugin has no such experience.");
  const look = await lookFor(c);
  const theme = look.theme?.theme ?? null;
  const kit = await kitCss(c.env, look);
  const mode = c.req.query("mode");
  const root = mode === "light" || mode === "dark" || mode === "system" ? `<html ${MODE_ATTR}="${mode}">` : "<html>";
  const res = await experienceResponse({ origin: appOrigin(c.env, c.req.raw) ?? new URL(c.req.url).origin, code: x.code, style: frameStyle(theme, kit), root });
  return res ?? apiError(409, "experience.script-break", "This experience's code cannot be shown.");
});

// One call from a frame, forwarded by the app: { op, args } for a read or
// { action, input } for one of the plugin's actions. The supervisor checks
// it (scopes, role, the experience's allow-list, the call budget); each
// call is written to the plugin log, refused or not.
route("POST", "/plugins/:name/experiences/:id/call", ANY_ROLE, async (c) => {
  const name = c.req.param("name")!;
  const id = c.req.param("id")!;
  if (!PLUGIN_NAME.test(name) || !EXPERIENCE_ID.test(id)) return apiError(404, "experience.unknown", "This plugin has no such experience.");
  const call = parseChannelCall(c.get("body"));
  if (typeof call === "string") return apiError(400, "input.invalid", call);
  const user = c.get("user");
  let r;
  try {
    r = await plugins(c.env, name).experienceCall(id, call, { userId: user.id, role: user.role });
  } catch (err) {
    r = { ok: false as const, status: 500, code: "experience.failed", error: errorMessage(err) };
  }
  const what = call.kind === "action" ? `the action ${call.name}` : call.op;
  // A plugin that is not installed has no log to write to; a call over the
  // budget is not logged one by one (a frame in a loop would flood it).
  if (r.ok || (r.code !== "plugin.unknown" && r.code !== "experience.rate")) {
    await pluginLog(c.env, name, r.ok ? "experience.call" : "experience.refused", `The experience ${id} called ${what} for a ${user.role}${r.ok ? "." : `, refused: ${r.error}`}`, { experience: id, call: call.kind === "action" ? { action: call.name } : { op: call.op }, userId: user.id, ok: r.ok }).catch(() => {});
  }
  if (!r.ok) return apiError(r.status, r.code, r.error);
  // A file's preview address, signed for a short time, so an <img> in the
  // frame (which sends no cookie) can load it (issue #278).
  const result = call.kind === "read" && call.op.startsWith("MEDIA.") && r.result !== undefined ? JSON.parse(await signViewImages(c.env, JSON.stringify(r.result))) : (r.result ?? null);
  return c.json({ result });
});

// Issue #297: an editor saves a new version of the file it was opened on.
// The body is the bytes (application/octet-stream), checked like an upload
// (the type from the bytes, the size limits) and of the same sort as the
// current version (a raster image stays one). Checked first, in the
// plugin's supervisor: the experience is a file editor, the plugin holds
// media.write, the person is an Owner or a Marketer, and the frame's call
// budget. Every save and refusal is written to the plugin's log. Old
// versions nothing pins are then removed (media-use.ts sweepVersions).
route(
  "POST",
  "/plugins/:name/experiences/:id/files/:fileId",
  ANY_ROLE,
  async (c) => {
    const name = c.req.param("name")!;
    const id = c.req.param("id")!;
    const fileId = c.req.param("fileId")!;
    if (!PLUGIN_NAME.test(name) || !EXPERIENCE_ID.test(id)) return apiError(404, "experience.unknown", "This plugin has no such experience.");
    if ((c.req.header("content-type") ?? "").split(";")[0].trim().toLowerCase() !== "application/octet-stream") return apiError(415, "request.content_type", "Send the new version itself as application/octet-stream.");
    const user = c.get("user");
    const log = (ok: boolean, text: string) =>
      pluginLog(c.env, name, ok ? "experience.call" : "experience.refused", `The experience ${id} ${text} for a ${user.role}.`, { experience: id, call: { write: "MEDIA.saveFile", fileId }, userId: user.id, ok }).catch(() => {});
    const refused = await plugins(c.env, name).experienceSaveRefusal(id, { userId: user.id, role: user.role });
    if (refused) {
      await c.req.raw.body?.cancel().catch(() => {});
      if (refused.code !== "plugin.unknown" && refused.code !== "experience.rate") await log(false, `saved file ${fileId}, refused: ${refused.error}`);
      return apiError(refused.status, refused.code, refused.error);
    }
    const logo = await logoHolder(c.env, fileId);
    if (logo) {
      await c.req.raw.body?.cancel().catch(() => {});
      const why = `the theme of plugin ${logo} uses it as its logo, which changes only with a new sign-off of the theme`;
      await log(false, `saved file ${fileId}, refused: ${why}`);
      return apiError(409, "file.in_use", `This file cannot get a new version: ${why}.`);
    }
    try {
      const file = await saveVersion(c.env, fileId, c.req.raw.body, statedLength(c.req.raw.headers), { declaredType: c.req.header("x-file-type"), plugin: name, addedBy: user.id });
      await sweepVersions(c.env, fileId).catch(() => 0);
      await log(true, `saved version ${file.version} of file ${fileId}`);
      return c.json({ file: (await getFile(c.env, fileId)) ?? file });
    } catch (err) {
      if (err instanceof MediaInputError) await log(false, `saved file ${fileId}, refused: ${err.message}`);
      return mediaError(err);
    }
  },
  true,
);

// The app gave up on a frame and showed its own screen: why, in the
// plugin's log. The message is the plugin's text (its error), kept short.
route("POST", "/plugins/:name/experiences/:id/failed", ANY_ROLE, async (c) => {
  const name = c.req.param("name")!;
  const id = c.req.param("id")!;
  const x = PLUGIN_NAME.test(name) && EXPERIENCE_ID.test(id) ? await plugins(c.env, name).experience(id) : null;
  if (!x) return apiError(404, "experience.unknown", "This plugin has no such experience.");
  const body = c.get("body");
  const reason = typeof body.reason === "string" && Object.hasOwn(FAILURE_REASONS, body.reason) ? (body.reason as FailureReason) : null;
  if (!reason) return apiError(400, "input.invalid", `reason must be one of ${Object.keys(FAILURE_REASONS).join(", ")}.`);
  const message = typeof body.message === "string" ? body.message.slice(0, 500) : "";
  const user = c.get("user");
  if (!(await plugins(c.env, name).experienceFailureAdmit(user.id, id))) return c.json({ logged: false });
  await pluginLog(c.env, name, "experience.failed", `The experience ${id} (${MOUNT_WORDS[x.decl.mount]}) ${FAILURE_REASONS[reason]}, so the app showed its own screen.`, { experience: id, reason, ...(message ? { message } : {}), userId: user.id });
  return c.json({ logged: true });
});

// ---------------------------------------------------------------------------
// Appearance (issue #259, docs/kernel.md section 26): the active theme and
// layout, the Owner's choice of them, the app's stylesheet and a theme's
// sample for the install card.
// ---------------------------------------------------------------------------

// Public: the sign-in page follows the theme too. Only design values.
route("GET", "/theme.css", "public", async (c) => {
  const a = await readAppearance(c.env);
  const css = appStylesheet(a.theme?.theme ?? null, await appKitCss(c.env, a));
  return new Response(css, { headers: { "content-type": "text/css; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "public, max-age=60" } });
});

route("GET", "/appearance", ANY_ROLE, async (c) => {
  const a = await readAppearance(c.env);
  return c.json({
    theme: a.theme ? { plugin: a.theme.plugin, displayName: a.theme.displayName, key: `${a.theme.plugin}@${a.theme.version}`, ...(a.theme.theme.logo ? { logo: a.theme.theme.logo } : {}), ...(a.theme.theme.mode ? { mode: a.theme.theme.mode } : {}) } : null,
    layout: a.layout ? { plugin: a.layout.plugin, displayName: a.layout.displayName, ...a.layout.layout } : null,
    kit: a.kit,
    components: await layoutParts(c.env, a),
    themes: a.themes,
    layouts: a.layouts,
    kits: a.kits,
  });
});

route("POST", "/appearance", OWNER, async (c) => {
  const body = c.get("body");
  const slot = body.slot;
  const plugin = body.plugin;
  if (!SLOTS.includes(slot as Slot) || (plugin !== null && (typeof plugin !== "string" || !PLUGIN_NAME.test(plugin)))) return apiError(400, "input.invalid", 'Send { slot: "theme" | "layout" | "kit", plugin: <an installed plugin> | null }.');
  try {
    await chooseAppearance(c.env, slot as Slot, plugin as string | null, c.get("user").id);
  } catch (err) {
    if (err instanceof AppearanceError) return apiError(404, "plugin.unknown", err.message);
    throw err;
  }
  return c.json({ ok: true });
});

// A theme's sample for a sealed frame: its palette and a piece of the app
// in light and dark, written by the kernel from values the validator
// passed. `t` is the theme as base64url JSON (the install card sends the
// one in the bundle it shows).
route("GET", "/kit/sample", ANY_ROLE, async (c) => sealedFrame(await kitSample(c.env, await lookFor(c)), THEME_SAMPLE_CSP));

route("GET", "/theme/sample", ANY_ROLE, (c) => {
  let theme: ThemeDecl | null = null;
  try {
    const bin = atob((c.req.query("t") ?? "").replace(/-/g, "+").replace(/_/g, "/"));
    const raw = JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (ch) => ch.charCodeAt(0)))) as unknown;
    const root = manifestSchema as unknown as JsonSchema & { properties: { theme: JsonSchema } };
    const errors = validateSchema(root.properties.theme, raw, root);
    if (errors.length === 0 && themeProblems(raw as ThemeDecl).length === 0) theme = raw as ThemeDecl;
  } catch {
    theme = null;
  }
  if (!theme) return sealedFrame("<!DOCTYPE html><html><head><meta charset=\"utf-8\"></head><body><p>This theme cannot be shown.</p></body></html>", THEME_SAMPLE_CSP);
  return sealedFrame(themeSample(theme), THEME_SAMPLE_CSP);
});

// What the kernel did about a plugin, in plain English (for example an
// event chain it cut).
route("GET", "/plugins/:name/log", OWNER, async (c) => {
  const name = c.req.param("name")!;
  if (!PLUGIN_NAME.test(name)) return apiError(404, "plugin.unknown", "This plugin is not installed.");
  const before = c.req.query("before");
  if (before !== undefined && !isLogCursor(before)) return apiError(400, "input.invalid", "before must be the next value of a previous page.");
  // `attention=1`: only stopped event chains and failed workflows.
  return c.json(await readPluginLog(c.env, name, { before, kinds: c.req.query("attention") === "1" ? LOG_ATTENTION_KINDS : undefined }));
});

// ---------------------------------------------------------------------------
// Vault: the Owner connects the keys a plugin's manifest declares. The
// secret goes in and never comes back out of the API.
// ---------------------------------------------------------------------------

type DeclaredCredential = { name: string; description: string; hosts: string[]; header?: string; scheme?: string; oauth2?: OAuth2Decl; example?: string; kind?: "s3-sigv4" | "website" };
async function declaredCredentials(c: C, name: string): Promise<DeclaredCredential[] | null> {
  const inst = await installedBundle(c, name);
  if (!inst) return null;
  const manifest = JSON.parse((inst.bundle as Bundle)["manifest.json"]) as { http?: { credentials?: DeclaredCredential[]; website?: { label: string; example?: string } } };
  const own = manifest.http?.website;
  return [...(manifest.http?.credentials ?? []), ...(own ? [{ name: WEBSITE, description: own.label, hosts: [], kind: "website" as const, ...(own.example ? { example: own.example } : {}) }] : [])];
}

// The kinds of key an Owner connects, each with the fields it takes and the
// vault value made from them (issue #352). A plain key is one secret; any
// other kind is kept as one JSON record, which the gateway never sends as a
// plain key (isRecordValue). A new kind adds an entry here and labels for its
// fields in the shell (plugin-view.ts, FIELD_LABELS).
type CredentialKind = { fields: readonly string[]; value: (body: Record<string, unknown>) => string };
const CREDENTIAL_KINDS: Record<string, CredentialKind> = {
  secret: {
    fields: ["secret"],
    value: (body) => {
      checkSecret(body.secret);
      if (isRecordValue(body.secret)) throw new VaultInputError("A key cannot be a JSON object. Paste the key itself.");
      return body.secret;
    },
  },
  oauth2: { fields: ["clientId", "clientSecret", "refreshToken"], value: (body) => oauth2Value(body) },
  // The one website of the business's own a plugin may read (manifest
  // http.website). An address, not a secret: it is shown again.
  website: {
    fields: ["address"],
    value: (body) => {
      try {
        return websiteAddress(body.address);
      } catch (err) {
        throw new VaultInputError(err instanceof Error ? err.message : "The address is not valid.");
      }
    },
  },
  // Issue #353: an access key the gateway signs with (AWS Signature Version
  // 4). region defaults to auto (Cloudflare R2), service to s3.
  "s3-sigv4": {
    fields: ["accessKeyId", "secretAccessKey", "region", "service"],
    value: (body) => {
      try {
        return JSON.stringify(parseSigV4Credential(body));
      } catch (err) {
        throw new VaultInputError(err instanceof Error ? err.message : "The key is not valid.");
      }
    },
  },
};
const kindOf = (d: DeclaredCredential): string => (d.kind ? d.kind : d.oauth2 ? "oauth2" : "secret");

route("GET", "/plugins/:name/credentials", OWNER, async (c) => {
  const name = c.req.param("name")!;
  const declared = await declaredCredentials(c, name);
  if (!declared) return apiError(404, "plugin.unknown", "This plugin is not installed.");
  const connected = new Map((await listSecrets(c.env, name)).map((s) => [s.name, s]));
  const site = declared.find((d) => d.name === WEBSITE);
  const address = site ? await ownWebsite(c.env, name, { allowedHosts: [], website: { label: site.description } }) : null;
  if (address === null) connected.delete(WEBSITE);
  return c.json({
    credentials: declared.map((d) => ({
      name: d.name,
      description: d.description,
      hosts: d.hosts,
      // How the gateway sends the key (issue #14), with a placeholder for it.
      sentAs: d.kind === "website" ? "" : `${credentialWire({ ...d, kind: d.kind }).header}: ${credentialPlaceholder({ ...d, kind: d.kind })}`,
      // Issue #352: what the Owner connects: the kind and its fields.
      kind: kindOf(d),
      fields: CREDENTIAL_KINDS[kindOf(d)].fields,
      ...(d.oauth2 ? { oauth2: { tokenUrl: d.oauth2.tokenUrl } } : {}),
      ...(d.kind === "website" ? { example: d.example, address } : {}),
      connected: connected.has(d.name),
      ...(connected.has(d.name) ? { updatedAt: connected.get(d.name)!.updatedAt, updatedBy: connected.get(d.name)!.updatedBy } : {}),
    })),
  });
});

route("POST", "/plugins/:name/credentials/:credential", OWNER, async (c) => {
  const name = c.req.param("name")!;
  const credential = c.req.param("credential")!;
  const declared = await declaredCredentials(c, name);
  if (!declared) return apiError(404, "plugin.unknown", "This plugin is not installed.");
  const decl = declared.find((d) => d.name === credential);
  if (!decl) return apiError(404, "credential.unknown", "The plugin's manifest does not declare this key.");
  const body = c.get("body") as Record<string, unknown>;
  const kind = CREDENTIAL_KINDS[kindOf(decl)];
  const extra = Object.keys(body).filter((k) => !kind.fields.includes(k));
  if (extra.length) return apiError(400, "input.invalid", `This key takes ${kind.fields.join(", ")}, not ${extra.join(", ")}.`);
  if (kindOf(decl) === "secret" && (typeof body.secret !== "string" || body.secret === "" || body.secret.length > 8192)) return apiError(400, "input.invalid", "secret must be 1 to 8192 characters.");
  // Issue #52: a key with a control or hidden character could never be sent.
  // The message is fixed text and never quotes the key.
  let value: string;
  try {
    value = kind.value(body);
  } catch (err) {
    if (err instanceof VaultInputError) return apiError(400, "secret.invalid", err.message);
    throw err;
  }
  try {
    await storeValue(c.env, name, credential, value, { userId: c.get("user").id });
  } catch (err) {
    return apiError(503, "vault.unavailable", err instanceof Error ? err.message : String(err));
  }
  return c.json({ ok: true });
});

route("DELETE", "/plugins/:name/credentials/:credential", OWNER, async (c) => {
  const name = c.req.param("name")!;
  if (!PLUGIN_NAME.test(name)) return apiError(404, "plugin.unknown", "This plugin is not installed.");
  const removed = await deleteSecret(c.env, name, c.req.param("credential")!);
  return removed ? c.json({ ok: true }) : apiError(404, "credential.unknown", "No key is connected under this name.");
});

// ---------------------------------------------------------------------------
// Calls from outside (issue #341, inbound.ts): an Owner creates and revokes a
// plugin's keys and turns calls without a key on or off. A key is shown once,
// in the answer that creates it, and never again.
// ---------------------------------------------------------------------------

async function inboundOf(c: C, name: string): Promise<{ action: string; public: boolean } | null | undefined> {
  const inst = await installedBundle(c, name);
  if (!inst) return undefined;
  const m = JSON.parse((inst.bundle as Bundle)["manifest.json"]) as { inbound?: { action: string; public?: boolean }; scopes?: string[] };
  return m.inbound && effectiveScopes(m.scopes ?? []).includes("inbound.receive") ?{ action: m.inbound.action, public: m.inbound.public === true } : null;
}
const NOT_INBOUND = "This plugin does not take calls from outside: its manifest declares no inbound action with the permission inbound.receive.";

route("GET", "/plugins/:name/inbound", OWNER, async (c) => {
  const name = c.req.param("name")!;
  const decl = await inboundOf(c, name);
  if (decl === undefined) return apiError(404, "plugin.unknown", "This plugin is not installed.");
  return c.json({
    declared: decl,
    endpoint: decl ? publicUrl(c.env, `${INBOUND_PATH}${name}`) : null,
    keys: await listKeys(c.env, name),
    public: await publicSetting(c.env, name),
  });
});

route("POST", "/plugins/:name/inbound/keys", OWNER, async (c) => {
  const name = c.req.param("name")!;
  const decl = await inboundOf(c, name);
  if (decl === undefined) return apiError(404, "plugin.unknown", "This plugin is not installed.");
  if (decl === null) return apiError(409, "inbound.undeclared", NOT_INBOUND);
  try {
    const made = await createKey(c.env, name, c.get("body").label, { userId: c.get("user").id });
    return c.json(made, 201);
  } catch (err) {
    if (err instanceof InboundInputError) return apiError(400, "input.invalid", err.message);
    if (err instanceof VaultInputError) return apiError(400, "input.invalid", err.message);
    return apiError(503, "vault.unavailable", "The key could not be kept: the vault is not available.");
  }
});

route("DELETE", "/plugins/:name/inbound/keys/:id", OWNER, async (c) => {
  const name = c.req.param("name")!;
  if (!PLUGIN_NAME.test(name)) return apiError(404, "plugin.unknown", "This plugin is not installed.");
  const removed = await revokeKey(c.env, name, c.req.param("id")!);
  return removed ? c.json({ ok: true }) : apiError(404, "key.unknown", "No such key for this plugin, or it was already revoked.");
});

route("POST", "/plugins/:name/inbound/public", OWNER, async (c) => {
  const name = c.req.param("name")!;
  const decl = await inboundOf(c, name);
  if (decl === undefined) return apiError(404, "plugin.unknown", "This plugin is not installed.");
  if (decl === null) return apiError(409, "inbound.undeclared", NOT_INBOUND);
  const { enabled, origins } = c.get("body");
  if (typeof enabled !== "boolean") return apiError(400, "input.invalid", "enabled must be true or false.");
  if (enabled && !decl.public) return apiError(409, "inbound.not-public", "This plugin's manifest does not allow calls without a key (inbound.public), so they cannot be turned on.");
  try {
    return c.json({ public: await setPublic(c.env, name, enabled, origins ?? [], { userId: c.get("user").id }) });
  } catch (err) {
    if (err instanceof InboundInputError) return apiError(400, "input.invalid", err.message);
    throw err;
  }
});

// ---------------------------------------------------------------------------
// Uninstall (issue #166): an Owner asks, an Owner approves the ticket.
// ---------------------------------------------------------------------------

route("POST", "/plugins/:name/uninstall", OWNER, async (c) => {
  const name = c.req.param("name")!;
  if (!PLUGIN_NAME.test(name)) return apiError(404, "plugin.unknown", "This plugin is not installed.");
  const r = await requestUninstall(c.env, name, { deleteData: c.get("body").deleteData });
  if (r.ok) return c.json({ ticket: r.ticket }, 202);
  if (r.status === 404) return apiError(404, "plugin.unknown", "This plugin is not installed.");
  if (r.status === 400) return apiError(400, "input.invalid", r.error);
  return apiError(409, "uninstall.waiting", r.error);
});

// The databases uninstalled plugins left behind, and when each is deleted.
route("GET", "/kept-data", OWNER, async (c) => c.json({ kept: await keptPluginData(c.env) }));

// Deletes a kept database now. No sign-off: nothing is published, sent,
// spent or installed, and only an Owner can do it.
route("POST", "/kept-data/:name/delete", OWNER, async (c) => {
  const name = c.req.param("name")!;
  if (!PLUGIN_NAME.test(name)) return apiError(404, "kept-data.unknown", "No data of an uninstalled plugin is kept under this name.");
  const deleted = await deleteKeptData(c.env, name, { userId: c.get("user").id });
  return deleted ? c.json({ ok: true }) : apiError(404, "kept-data.unknown", "No data of an uninstalled plugin is kept under this name.");
});

// ---------------------------------------------------------------------------
// The plugin catalog (issue #343, docs/catalog.md): every role sees it; only
// an Owner asks for an install or upgrade from it, which waits for sign-off.
// ---------------------------------------------------------------------------

route("GET", "/catalog", ANY_ROLE, async (c) => {
  const owner = c.get("user").role === "owner";
  const entries = await catalogEntries(c.env);
  // What may be asked for is an Owner's business, as installs are.
  return c.json({ plugins: entries.map((e) => (owner ? e : { ...e, offer: null, blocked: null, waitingId: null })) });
});

route("GET", "/catalog/:name/icon", ANY_ROLE, async (c) => {
  const source = catalogSource(c.req.param("name")!);
  if (!source) return apiError(404, "catalog.unknown", "The catalog has no plugin by this name.");
  return iconResponse(source.bundle, "private, max-age=86400");
});

route("POST", "/catalog/:name/request", OWNER, async (c) => {
  const name = c.req.param("name")!;
  if (!PLUGIN_NAME.test(name)) return apiError(404, "catalog.unknown", "The catalog has no plugin by this name.");
  const r = await requestFromCatalog(c.env, name, { keptData: c.get("body").keptData });
  if (r.ok) return c.json({ ticket: r.ticket, mode: r.mode }, 202);
  if (r.status === 404) return apiError(404, "catalog.unknown", r.error);
  if (r.status === 400) return apiError(400, "input.invalid", r.error);
  return apiError(r.status === 422 ? 422 : 409, r.status === 422 ? "bundle.invalid" : "catalog.conflict", r.error, r.errors?.map((e) => ({ path: `${e.file}${e.path}`, message: e.message })));
});

// ---------------------------------------------------------------------------
// Business graph: the workspace team reads it, and adds or corrects a
// contact (issue #218). Everything else is written by plugins.
// ---------------------------------------------------------------------------

// Issue #295: ?tag= and ?f.<plugin>.<field>=<value> (a choice contact
// field) filter the list.
route("GET", "/contacts", ANY_ROLE, async (c) => {
  const text = c.req.query("text");
  const tag = c.req.query("tag");
  const limitText = c.req.query("limit");
  const limit = limitText === undefined ? undefined : Number(limitText);
  try {
    const extra = await contactListConditions(c.env, { ...(tag ? { tag } : {}), fields: fieldFilters(c.req.query()) });
    const contacts = await crm.findContacts(c.env, { ...(text !== undefined ? { text } : {}), ...(limit !== undefined ? { limit } : {}) }, extra);
    const ids = contacts.map((x) => x.id);
    // Plugin-declared details (issue #168), wrapped as plugin text.
    const fields = await contactFieldsViews(c.env, ids);
    return c.json({ contacts: contacts.map((x) => ({ ...x, fields: (fields.get(x.id) ?? []).map(wrapFieldView) })) });
  } catch (err) {
    if (err instanceof crm.CrmInputError || err instanceof SearchInputError) return apiError(400, "input.invalid", err.message);
    throw err;
  }
});

// Issue #295: what plugins add to the app's own screens, for the app. Media:
// the filters (choice and tags file fields) and the actions on a file;
// Contacts: the filters (tags, choice contact fields) and the actions on a
// contact. Each action with its title, the roles that may run it and its
// input fields; the kernel checks the roles and the input when it runs.
// Plugin text (names, titles, options, tags) is shown by the app as text.
route("GET", "/mounts/media", ANY_ROLE, async (c) => {
  const installed = await installedPlugins(c.env);
  return c.json({ filters: await fileFilters(c.env, installed), actions: mountActions(installed, "media") });
});
route("GET", "/mounts/contacts", ANY_ROLE, async (c) => {
  const installed = await installedPlugins(c.env);
  return c.json({ filters: await contactFilters(c.env), actions: mountActions(installed, "contacts") });
});

// ?f.<plugin>.<field>=<value> query parameters, by "<plugin>.<field>".
function fieldFilters(q: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(q).flatMap(([k, v]) => (k.startsWith("f.") && v !== "" ? [[k.slice(2), v]] : [])));
}

route("GET", "/contacts/:id", ANY_ROLE, async (c) => {
  const id = c.req.param("id")!;
  const contact = await crm.getContact(c.env, id);
  if (!contact) return apiError(404, "contact.unknown", "No such contact.");
  const history = await crm.getHistory(c.env, id, { limit: 100 });
  const fields = (await contactFieldsView(c.env, id)).map(wrapFieldView);
  return c.json({ contact: { ...contact, fields }, history });
});

// A person adds or corrects a contact in the app (issue #218): name, email
// and phone. The write is the one the MCP save_contact tool makes
// (contact-save.ts), so its rules hold here too: a change is noted on the
// timeline with who made it. Any role, as for save_contact: every role
// already reads contacts, and a plugin's action can save one for whoever
// that action allows. One rule depends on the role: the email of a contact
// who asked to stop is changed by an Owner only. A Marketer or Staff is
// refused (409 contact.stop-kept, which says who can).
//
// POST /contacts adds a contact (201) and never changes one: when the email
// or the phone finds a contact, nothing is written, and the answer (200) is
// that contact with `created` false and `matched`, what found it. A contact
// is changed by POST /contacts/:id, which changes that one contact and
// refuses an address another contact has. A field left out keeps what is
// stored.
const CONTACT_FIELDS = ["name", "email", "phone"];
function contactInput(body: Record<string, unknown>): ContactInput | Response {
  const unknown = Object.keys(body).find((k) => !CONTACT_FIELDS.includes(k));
  if (unknown !== undefined) return apiError(400, "input.invalid", `unknown field ${unknown}`);
  // A name that is empty or only spaces is a box left empty: these routes
  // keep the stored name and never blank it, as the public form's write
  // does (crm.ts publicFormContact). An empty email or phone is refused by
  // the write itself.
  const { name, ...rest } = body;
  return (typeof name === "string" && name.trim() === "" ? rest : body) as ContactInput;
}
function contactSaveError(err: unknown): Response {
  if (err instanceof crm.AddressKept) {
    // Only a Marketer or Staff gets here: an Owner's save has no guard.
    return apiError(409, "contact.stop-kept", "This contact asked to stop getting marketing email, and that is kept with the contact. Only an Owner can change their email address. Nothing was saved.");
  }
  if (err instanceof crm.ContactUnknown) return apiError(404, "contact.unknown", "No such contact.");
  if (err instanceof crm.CrmInputError) return apiError(400, "input.invalid", err.message);
  throw err;
}

route("POST", "/contacts", ANY_ROLE, async (c) => {
  const input = contactInput(c.get("body"));
  if (input instanceof Response) return input;
  try {
    const user = c.get("user");
    const { contact, created, matched } = await addContactByUser(c.env, input, { userId: user.id, role: user.role, via: "app" });
    return c.json({ contact, created, matched }, created ? 201 : 200);
  } catch (err) {
    return contactSaveError(err);
  }
});

route("POST", "/contacts/:id", ANY_ROLE, async (c) => {
  const input = contactInput(c.get("body"));
  if (input instanceof Response) return input;
  try {
    const user = c.get("user");
    const { contact, changed } = await saveContactByUser(c.env, input, { userId: user.id, role: user.role, via: "app" }, { id: c.req.param("id")! });
    return c.json({ contact, changed });
  } catch (err) {
    return contactSaveError(err);
  }
});

// ---------------------------------------------------------------------------
// Approvals (docs/shell.md section 4)
// ---------------------------------------------------------------------------

const STATES = ["pending", "approved", "rejected", "changes_requested", "expired", "withdrawn"] as const;
const DECISIONS: Record<string, Decision> = { approve: "approved", reject: "rejected", request_changes: "changes_requested" };

// `view=decide` (the default): the tickets this user may decide. The inbox's
// Waiting and All tabs, Home and the plugin page's ApprovalCard use it.
// `view=requested` (issue #52): the tickets this user asked for or whose send
// their plugin action queued, read only, whether or not they may decide them.
// The inbox never offers a decision in this view, and the decision route
// below still checks mayDecide, so reading a ticket never lets anyone decide it.
const VIEWS = ["decide", "requested"] as const;
const viewOf = (c: C): "decide" | "requested" | Response => {
  const view = c.req.query("view") ?? "decide";
  return (VIEWS as readonly string[]).includes(view) ? (view as "decide" | "requested") : apiError(400, "input.invalid", "view must be decide or requested.");
};
// A page's place: the last ticket of the page before, "<createdAt>_<id>".
const CURSOR = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z)_([A-Za-z0-9-]{1,100})$/;
const PAGE_DEFAULT = 50;

// Issue #331: one page of summaries, newest first. Each is what the ticket
// is (its line), who asked and when, and its state; never its payload. The
// card loads the full ticket (GET /approvals/:id) when it is opened. The
// cost does not grow with the tickets: one call to the queue, the plugins
// once and the people in one query. `next` is the cursor of the next page,
// null on the last.
route("GET", "/approvals", ANY_ROLE, async (c) => {
  const state = c.req.query("state") ?? "pending";
  if (state !== "all" && !STATES.includes(state as (typeof STATES)[number])) return apiError(400, "input.invalid", "state must be pending, approved, rejected, changes_requested, expired, withdrawn or all.");
  const view = viewOf(c);
  if (view instanceof Response) return view;
  const limitText = c.req.query("limit");
  const max = listLimit(c.env);
  const limit = limitText === undefined ? Math.min(PAGE_DEFAULT, max) : Number(limitText);
  if (!Number.isInteger(limit) || limit < 1 || limit > max) return apiError(400, "input.invalid", `limit must be a whole number from 1 to ${max}.`);
  const cursor = c.req.query("cursor");
  const at = cursor === undefined ? null : CURSOR.exec(cursor);
  if (cursor !== undefined && !at) return apiError(400, "input.invalid", "cursor must be the next value of the page before.");
  const plugin = c.req.query("plugin");
  const user = c.get("user");
  const filter = { ...(state !== "all" ? { state: state as ApprovalState } : {}), ...(plugin ? { plugin } : {}), ...(at ? { before: { createdAt: at[1], id: at[2] } } : {}) };
  // One more than the page, to know whether another follows.
  const rows = await approvalSummaries(c.env, user, view, { ...filter, limit: limit + 1 });
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return c.json({ approvals: await shellSummaries(c.env, page, user), next: rows.length > limit && last ? `${last.createdAt}_${last.approvalId}` : null });
});

// Issue #331: how many tickets of a view wait and how many ended each way,
// and the waiting ones by kind (a card's payload.kind). Builds nothing: the
// menu's badge and Home read it on every page.
route("GET", "/approvals/counts", ANY_ROLE, async (c) => {
  const view = viewOf(c);
  if (view instanceof Response) return view;
  const plugin = c.req.query("plugin");
  return c.json(await approvalCounts(c.env, c.get("user"), view, plugin ? { plugin } : {}));
});

// One ticket in full, for whoever may read it (issue #93): the inbox loads a
// page sign-off's document, diff, links, forms and images only when the
// approver opens its card, and sends the digest of this payload with the
// decision. A ticket this user may not read is reported as unknown.
route("GET", "/approvals/:id", ANY_ROLE, async (c) => {
  const user = c.get("user");
  const a = await approvalQueue(c.env).get(c.req.param("id")!);
  if (!a || !mayRead(user, a)) return apiError(404, "approval.unknown", "No such approval.");
  return c.json({ approval: (await toShell(c.env, a, user)).approval });
});

route("POST", "/approvals/:id/decision", ANY_ROLE, async (c) => {
  const user = c.get("user");
  const body = c.get("body");
  const decision = typeof body.decision === "string" && Object.hasOwn(DECISIONS, body.decision) ? DECISIONS[body.decision] : null;
  if (!decision) return apiError(400, "input.invalid", "decision must be approve, reject or request_changes.");
  if (body.comment !== undefined && (typeof body.comment !== "string" || body.comment.length > 2000)) return apiError(400, "input.invalid", "comment must be text of at most 2000 characters.");
  const comment = typeof body.comment === "string" && body.comment.trim() !== "" ? body.comment : undefined;
  if (decision === "changes_requested" && !comment) return apiError(400, "comment.required", "Say what should change.");
  if (body.shownDigest !== undefined && typeof body.shownDigest !== "string") return apiError(400, "input.invalid", "shownDigest must be a string.");
  if (decision === "approved" && body.shownDigest === undefined) return apiError(400, "digest.required", "Approve needs the digest of what was shown.");

  const queue = approvalQueue(c.env);
  const a = await queue.get(c.req.param("id")!);
  // A ticket this user may not decide is reported as unknown, so its
  // existence is not revealed.
  if (!a || !mayDecide(user, a)) return apiError(404, "approval.unknown", "No such approval.");
  if (a.state !== "pending") return apiError(409, "approval.decided", "This approval was already decided.");
  if (body.shownDigest !== undefined && body.shownDigest !== (await toShell(c.env, a)).digest) {
    return apiError(409, "approval.changed", "This approval changed after it was shown. Reload and review it again.");
  }
  const r = await decideApproval(c.env, a.approvalId, decision, { userId: user.id }, comment);
  if (r.status === 409 || !r.approval) return apiError(409, "approval.decided", "This approval was already decided or has expired.");
  return c.json({ approval: (await toShell(c.env, r.approval, user)).approval });
});

// An Owner or a Marketer withdraws an active send approval: nothing more is
// sent under it, queued emails included. Immediate, with no sign-off: it
// stops something.
route("POST", "/approvals/:id/withdraw", ["owner", "marketer"], async (c) => {
  const user = c.get("user");
  const a = await approvalQueue(c.env).get(c.req.param("id")!);
  if (!a || !isItemScope(a.scope) || !mayRead(user, a)) return apiError(404, "approval.unknown", "No such approval.");
  if (!(await withdrawItemApproval(c.env, a.approvalId, user.id))) return apiError(409, "approval.not_active", "This approval is not active, so there is nothing to withdraw.");
  return c.json({ approval: (await toShell(c.env, a, user)).approval });
});

// The samples View an approvable kind names, for the card's sealed frame:
// the plugin's own rendering of the item, with { id }.
route("GET", "/approvals/:id/samples", ANY_ROLE, async (c) => {
  const a = await approvalQueue(c.env).get(c.req.param("id")!);
  const req = a?.request as ItemTicket | undefined;
  if (!a || a.scope !== SEND_SCOPE || !mayRead(c.get("user"), a) || !req?.samples) return apiError(404, "approval.unknown", "No such approval.");
  // Read-only stubs: it cannot send, ask, emit, write to the store or the
  // contacts, or reach the network. It can still write its own plugin
  // database through ctx.sql. No design kit: its rules are another plugin's,
  // and could hide part of what is signed off.
  return viewFrame(c, a.plugin, req.samples, { id: req.item.id }, true, true);
});

// Issue #307: one email of a flow, its HTML exactly as the ticket froze it
// (placeholders shown as written; the footer's filled, issue #477), for the
// card's sealed frame: no script,
// no same origin, as a publish ticket's document.
async function flowEmailFrame(c: C): Promise<Response> {
  const a = await approvalQueue(c.env).get(c.req.param("id")!);
  const req = a?.request as ItemTicket | undefined;
  if (!a || a.scope !== SEND_SCOPE || !mayRead(c.get("user"), a) || !req?.flow) return apiError(404, "approval.unknown", "No such approval.");
  const s = req.flow.flow.steps.find((x) => x.id === c.req.param("step"));
  if (!s || !("send" in s)) return apiError(404, "approval.unknown", "This flow has no email at that step.");
  // Issue #436: the list sections filled with the items each list gave at
  // the ask; the other placeholders stay as written.
  const preview = Object.fromEntries(Object.entries(req.listsPreview ?? {}).map(([k, v]) => [k, v.items]));
  // Issue #477: with the footer as it goes out (the business the ticket
  // froze, the personal link as its stand-in), so the signer sees where the
  // email places it and what the kernel adds.
  return new Response(footerHtml(withLists(s.send.html, preview, true), { business: req.business, marketing: req.purpose === "marketing", link: "standin" }), {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "x-content-type-options": "nosniff",
      // The app's sealed frame (frame-ancestors 'self'), with media as a
      // publish ticket's document allows.
      "content-security-policy": `${SEALED_FRAME_CSP}; media-src * data:`,
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
    },
  });
}
route("GET", "/approvals/:id/flow/:step", ANY_ROLE, flowEmailFrame);

// The workspace's files (issue #262, media.ts). Served on the shell's
// origin never sniffed and never run: a raster image in place, anything
// else as a download.
const mediaError = (err: unknown): Response => {
  if (err instanceof MediaInputError) return apiError(err.status, err.code, err.message);
  throw err;
};

// Issue #278: a View's sealed frame sends no cookie, so the kernel signs the
// previewUrls in a View's html (signViewImages). A request with ?exp= or
// ?sig= is judged by its signature alone: a bad or expired one is 403, even
// with a session. A good one serves a raster image inline without a
// session; for any other type it goes on to the session check as before.
const signedFile = async (c: C): Promise<Response | null> => {
  const exp = c.req.query("exp");
  const sig = c.req.query("sig");
  if (exp === undefined && sig === undefined) return null;
  const id = c.req.param("id")!;
  if (!(await fileUrlSignatureValid(c.env, id, exp ?? "", sig ?? ""))) return apiError(403, "file.signature", "This file link is not valid or has expired.");
  const f = await getFile(c.env, id);
  // Issue #374: a signed address never goes on to the session check, so a
  // page on another host of this site (which fetchSiteProblem lets through
  // for signed addresses only) can never get a file served with the cookie.
  if (!f || !RASTER_TYPES.includes(f.contentType)) return apiError(404, "file.unknown", "No such file.");
  // No CORS header: a frame shows the image but
  // cannot read its pixels. An editor gets the bytes from the app over the
  // channel instead (opensignoff.readFile, issue #297).
  return serveFile(c, id);
};
async function serveFile(c: C, id: string, version?: number): Promise<Response> {
  try {
    const f = await openFile(c.env, id, version);
    if (!f) {
      // Issue #351: restored from a backup that left its contents out.
      const file = await getFile(c.env, id);
      const v = file ? await fileVersion(c.env, id, version ?? file.version) : null;
      if (v && (v as { missing_since?: string | null }).missing_since) return apiError(404, "file.missing", "This file's contents were not in the backup it was restored from. Upload it again.");
      return apiError(404, "file.unknown", "No such file.");
    }
    return new Response(f.body, { headers: { ...fileHeaders(f.file), "cache-control": "private, no-store" } });
  } catch (err) {
    return mediaError(err);
  }
}

// `?v=<n>`: one kept version (issue #297), as an approval card shows it.
route(
  "GET",
  "/files/:id",
  ANY_ROLE,
  (c) => {
    const v = c.req.query("v");
    if (v !== undefined && !/^[1-9]\d{0,8}$/.test(v)) return apiError(400, "input.invalid", "v must be a version number.");
    return serveFile(c, c.req.param("id")!, v === undefined ? undefined : Number(v));
  },
  false,
  signedFile,
);

// Issue #288: with where it is used (media-use.ts), for the Media screen.
// Issue #295: `fields`, each installed plugin's file fields with the
// values this file holds.
route("GET", "/files/:id/info", ANY_ROLE, async (c) => {
  const f = await getFile(c.env, c.req.param("id")!);
  return f ? c.json({ file: f, uses: await fileUses(c.env, f.id), fields: await fileFieldsView(c.env, f.id) }) : apiError(404, "file.unknown", "No such file.");
});

// Issue #295: a person saves one plugin's fields on a file, with the
// upload's roles. The values are checked as the plugin's own write is; null
// clears a field.
route("POST", "/files/:id/fields", OWNER_MARKETER, async (c) => {
  const body = c.get("body");
  const entry = typeof body.plugin === "string" ? await registryEntry(c.env, body.plugin) : null;
  if (!entry || declaredFileFields(entry.manifest).length === 0) return apiError(400, "input.invalid", "plugin must name an installed plugin that keeps file fields.");
  try {
    await setFileFields(c.env, entry.manifest, c.req.param("id")!, body.values, c.get("user").id);
    return c.json({ fields: await fileFieldsView(c.env, c.req.param("id")!) });
  } catch (err) {
    return mediaError(err);
  }
});

// Issue #288: the workspace's files for the Media screen and an image
// field's picker, as MEDIA.list gives them to a plugin with media.read:
// newest first, ?text= (the name), ?type= (image, pdf, text or one content
// type), ?after= (the last id of the page before), ?limit= (1 to 100).
// Issue #295: in the app, ?text= also matches plugins' file fields, and
// ?f.<plugin>.<field>=<value> keeps the files whose choice field holds the
// value or whose tags field holds the tag.
route("GET", "/files", ANY_ROLE, async (c) => {
  const q = c.req.query();
  const limit = q.limit === undefined ? undefined : Number(q.limit);
  try {
    const fields = await fileFieldConditions(c.env, { ...(q.text ? { text: q.text } : {}), filters: fieldFilters(q) });
    return c.json(await listFiles(c.env, { ...(q.text ? { text: q.text } : {}), ...(q.type ? { type: q.type } : {}), ...(q.after ? { after: q.after } : {}), ...(limit !== undefined ? { limit } : {}) }, fields));
  } catch (err) {
    return mediaError(err);
  }
});

// Issue #288: the same roles as an upload. Refused (409 file.in_use) while a
// live page or an active email approval uses the file.
route("POST", "/files/:id/delete", OWNER_MARKETER, async (c) => {
  try {
    await deleteUnusedFile(c.env, c.req.param("id")!);
    return c.json({ ok: true });
  } catch (err) {
    return mediaError(err);
  }
});

// Issue #297, "Use the new version in N places": each live page and each
// approved item that uses an older version is asked for again at the
// current one. Nothing changes until each is signed off.
route("POST", "/files/:id/use-latest", OWNER_MARKETER, async (c) => {
  try {
    return c.json(await useLatest(c.env, c.req.param("id")!, c.get("user").id));
  } catch (err) {
    return mediaError(err);
  }
});

// The body is the file (application/octet-stream), with ?name= and an
// optional x-file-type header; the kernel finds the type in the bytes.
route(
  "POST",
  "/files",
  ["owner", "marketer"],
  async (c) => {
    if ((c.req.header("content-type") ?? "").split(";")[0].trim().toLowerCase() !== "application/octet-stream") return apiError(415, "request.content_type", "Send the file itself as application/octet-stream, with its name in ?name=.");
    try {
      return c.json({ file: await uploadRequest(c.env, c.req.raw, c.get("user").id) }, 201);
    } catch (err) {
      return mediaError(err);
    }
  },
  true,
);

route("GET", "/settings/files", ANY_ROLE, async (c) => c.json({ settings: await mediaSettings(c.env), usage: await mediaUsage(c.env) }));

route("POST", "/settings/files", OWNER, async (c) => {
  try {
    return c.json({ settings: await setMediaSettings(c.env, c.get("body"), c.get("user").id), usage: await mediaUsage(c.env) });
  } catch (err) {
    return mediaError(err);
  }
});

// ---------------------------------------------------------------------------
// Public pages (issue #76, docs/public.md sections 6 and 9a). Visitors reach
// live pages on the public host (#374), never through /api.
// ---------------------------------------------------------------------------


route("GET", "/pages", ANY_ROLE, async (c) => {
  const pages = await livePages(c.env);
  return c.json({
    publicOrigin: publicOrigin(c.env),
    pages: pages.map((p) => ({
      path: p.path,
      url: publicUrl(c.env, p.path),
      plugin: p.plugin,
      title: p.title,
      publishedAt: p.publishedAt,
      approvalId: p.approvalId,
      form: p.form,
    })),
  });
});

// Immediate, with no sign-off: it takes something down from the public.

route("POST", "/pages/unpublish", OWNER_MARKETER, async (c) => {
  const path = c.get("body").path;
  if (typeof path !== "string") return apiError(400, "input.invalid", "path must be the path of a live page, such as /holidays.");
  const done = await unpublishPage(c.env, path, null, c.get("user").id);
  return done ? c.json({ ok: true, path }) : apiError(404, "page.unknown", "No page is live at this path.");
});

// ---------------------------------------------------------------------------
// The store (docs/store.md): every kind gets the same routes.
// ---------------------------------------------------------------------------

const userActor = (u: { id: string; role: Role }): StoreActor => ({ kind: "user", userId: u.id, role: u.role });
function thingError(err: unknown): Response {
  if (err instanceof ThingError) return apiError(err.status, err.code, err.message, err.problems.map((message) => ({ path: "", message })) as Issue[]);
  throw err;
}

route("GET", "/kinds", ANY_ROLE, async (c) => {
  // Issue #259: the active layout may show a kind's list as a board or cards.
  const [kinds, a] = await Promise.all([allKinds(c.env), lookFor(c)]);
  return c.json({ kinds: kinds.map((k) => kindWithLayout(kindView({ ...k, build: cardsBuild(k, a) }), a.layout?.layout ?? null)) });
});

// What a kind's kept cards are from: the plugin's install and the design kit in
// use, so the app asks again when either changes.
const cardsBuild = (k: { build: string }, a: Appearance) => (a.kit ? `${k.build} ${a.kit.plugin}@${a.kit.version}` : k.build);

// A kind's cards (list.card, issue #301, docs/store.md section 10): the
// plugin's card action run once for up to 50 things with { ids }, as the
// signed-in person and read-only (it cannot send, ask, emit or write to the
// store), and each card it returns checked by the kernel's card sanitizer.
// The answer is built from the ids asked for, never from the plugin's keys:
// `cards` holds each card that passed ({ nodes, css }: the kernel's own
// tree of the markup, which the app builds without parsing HTML, and the
// CSS apart), `refused` why the others are not shown; the app draws its
// own text card for every id without a card, and for all of them when the
// call fails (`error`). `build` is the plugin install the cards are from,
// which the app keeps them by with each thing's revision.
export const CARD_IDS_MAX = 50;
const THING_ID = /^[A-Za-z0-9_-]{1,100}$/;
route("POST", "/kinds/:kind/cards", ANY_ROLE, async (c) => {
  let kind;
  try {
    kind = await kindNamed(c.env, c.req.param("kind")!);
  } catch (err) {
    return thingError(err);
  }
  if (!kind.list?.card) return apiError(404, "card.none", `${kind.name} draws no cards.`);
  const ids = c.get("body").ids;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > CARD_IDS_MAX || !ids.every((id) => typeof id === "string" && THING_ID.test(id)) || new Set(ids).size !== ids.length) {
    return apiError(400, "input.invalid", `Send ids: 1 to ${CARD_IDS_MAX} different thing ids.`);
  }
  const look = await lookFor(c);
  const build = cardsBuild(kind, look);
  const user = c.get("user");
  let r;
  try {
    r = await plugins(c.env, kind.owner).callAction(kind.list.card, { ids }, { origin: "ui", actor: { userId: user.id, role: user.role } }, null, null, true);
  } catch (err) {
    return c.json({ build, cards: {}, refused: {}, error: `The cards could not be drawn: ${err instanceof Error ? err.message : String(err)}` });
  }
  if (!r.ok) return c.json({ build, cards: {}, refused: {}, error: actionRefusal(r).message });
  const given = r.result && typeof r.result === "object" ? (r.result as { cards?: unknown }).cards : undefined;
  const byId = given && typeof given === "object" && !Array.isArray(given) ? (given as Record<string, unknown>) : {};
  const cards: Record<string, { nodes: CardNode[]; css: string }> = {};
  const refused: Record<string, string> = {};
  for (const id of ids as string[]) {
    const card = Object.hasOwn(byId, id) ? byId[id] : undefined;
    if (card === undefined || card === null) continue;
    const checked = sanitizeCard(card && typeof card === "object" ? (card as { html?: unknown }).html : undefined);
    if (checked.ok) cards[id] = { nodes: checked.nodes, css: checked.css };
    else refused[id] = checked.problems.slice(0, 3).map((p) => `${p.where}: ${p.message}`).join(" ");
  }
  return c.json({ build, kit: await kitCss(c.env, look), cards, refused });
});

route("GET", "/store/:kind", ANY_ROLE, async (c) => {
  const limit = Number(c.req.query("limit") ?? 50);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return apiError(400, "input.invalid", "limit must be a whole number from 1 to 100.");
  try {
    return c.json(await listThingViews(c.env, c.req.param("kind")!, { limit, ...(c.req.query("text") ? { text: c.req.query("text") } : {}), ...(c.req.query("after") ? { after: c.req.query("after") } : {}) }));
  } catch (err) {
    return thingError(err);
  }
});

// Issue #447: the item's approval keeps its ticket id only for a user who may
// read that ticket; the badge would otherwise link to a 404.
async function withReadableTicket<T extends { approval?: { approvalId?: string } | null }>(env: KernelEnv, user: { id: string; role: Role }, r: T): Promise<T> {
  const id = r.approval?.approvalId;
  if (!id) return r;
  const a = await approvalQueue(env).get(id);
  if (a && mayRead(user, a)) return r;
  const { approvalId: _id, ...state } = r.approval!;
  return { ...r, approval: state };
}

route("GET", "/store/:kind/:id", ANY_ROLE, async (c) => {
  try {
    return c.json(await withReadableTicket(c.env, c.get("user"), await readThing(c.env, c.req.param("kind")!, c.req.param("id")!, { withApproval: true })));
  } catch (err) {
    return thingError(err);
  }
});

route("POST", "/store/:kind", OWNER_MARKETER, async (c) => {
  const body = c.get("body");
  try {
    const t = await saveThing(c.env, c.req.param("kind")!, { name: body.name, data: body.data }, userActor(c.get("user")));
    return c.json(await withReadableTicket(c.env, c.get("user"), await readThing(c.env, t.kind, t.id, { withApproval: true })), 201);
  } catch (err) {
    return thingError(err);
  }
});

route("POST", "/store/:kind/:id", OWNER_MARKETER, async (c) => {
  const body = c.get("body");
  try {
    const t = await saveThing(c.env, c.req.param("kind")!, { id: c.req.param("id")!, name: body.name, data: body.data, revision: body.revision }, userActor(c.get("user")));
    return c.json(await withReadableTicket(c.env, c.get("user"), await readThing(c.env, t.kind, t.id, { withApproval: true })));
  } catch (err) {
    return thingError(err);
  }
});

// The kind's main View for one thing (detail.view, issue #301), for a
// sealed frame on its screen (docs/store.md section 8): the View's source
// action run for this thing with { id }, as the signed-in user, read-only.
route("GET", "/store/:kind/:id/view", ANY_ROLE, async (c) => {
  try {
    const kind = await kindNamed(c.env, c.req.param("kind")!);
    if (!kind.detail?.view) return apiError(404, "view.unknown", `${kind.name} names no detail.view.`);
    const t = await readThing(c.env, kind.name, c.req.param("id")!);
    return await viewFrame(c, kind.owner, kind.detail.view, { id: t.thing.id }, true);
  } catch (err) {
    return thingError(err);
  }
});

route("POST", "/store/:kind/:id/delete", OWNER_MARKETER, async (c) => {
  try {
    await removeThing(c.env, c.req.param("kind")!, c.req.param("id")!, userActor(c.get("user")));
    return c.json({ ok: true });
  } catch (err) {
    return thingError(err);
  }
});

// What a publish ticket asks to publish, for the approval card's frame:
// the document exactly as approved (the digest covers it), under a CSP that
// runs no script and gives it no same-origin. Images, styles and fonts load
// from any address, as they will for the reader. `/bare`: the same document
// with every style refused, as a mail app that drops styles shows it.
async function contentFrame(c: C, bare: boolean): Promise<Response> {
  const a = await approvalQueue(c.env).get(c.req.param("id")!);
  if (!a || a.scope !== PUBLISH_SCOPE || !mayRead(c.get("user"), a)) return apiError(404, "approval.unknown", "No such approval.");
  const payload = (await toShell(c.env, a, c.get("user"))).approval.payload as { document?: unknown };
  if (typeof payload.document !== "string") return apiError(404, "approval.unknown", "This approval has no document.");
  const styles = bare ? "style-src 'none'; font-src 'none'" : "style-src * data: 'unsafe-inline'; font-src * data:";
  return new Response(payload.document, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "x-content-type-options": "nosniff",
      "content-security-policy": `sandbox; default-src 'none'; img-src * data:; media-src * data:; ${styles}; form-action 'none'; base-uri 'none'`,
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
    },
  });
}

route("GET", "/approvals/:id/content", ANY_ROLE, (c) => contentFrame(c, false));
route("GET", "/approvals/:id/content/bare", ANY_ROLE, (c) => contentFrame(c, true));

// The business name and address shown under every marketing email.
route("GET", "/settings/business", ANY_ROLE, async (c) => c.json({ identity: await getBusinessIdentity(c.env) }));

route("POST", "/settings/business", OWNER, async (c) => {
  try {
    return c.json({ identity: await setBusinessIdentity(c.env, c.get("body"), { userId: c.get("user").id }) });
  } catch (err) {
    if (err instanceof PageInputError) return apiError(400, "input.invalid", err.message);
    throw err;
  }
});

// The sender of every email (issue #156): from address, optional name and
// reply-to. Owners set it; `connected` says whether the deploy has the
// Cloudflare Email Service binding at all. `carrier` (issue #214) is what
// would carry an email now, by the send path's own choice (outbound.ts
// resolveChannel): "cloudflare-email", "test-email" on a test deploy, or
// null when no email can be sent.
const emailCarrier = async (env: KernelEnv): Promise<string | null> => {
  const r = await resolveChannel(env);
  return r.ok ? r.channel.name : null;
};

route("GET", "/settings/email", ANY_ROLE, async (c) => c.json({ sender: await getEmailSender(c.env), connected: c.env.EMAIL !== undefined, carrier: await emailCarrier(c.env) }));

route("POST", "/settings/email", OWNER, async (c) => {
  try {
    return c.json({ sender: await setEmailSender(c.env, c.get("body"), { userId: c.get("user").id }), connected: c.env.EMAIL !== undefined, carrier: await emailCarrier(c.env) });
  } catch (err) {
    if (err instanceof EmailSettingsError) return apiError(400, "input.invalid", err.message);
    throw err;
  }
});

// Sender identities (issue #258, docs/kernel.md section 23). Everyone reads
// the ones they may use (an item's sender field offers them); an Owner reads
// all, with whom each is limited to. Adding one is a kernel.sender ticket an
// Owner approves.
route("GET", "/senders", ANY_ROLE, async (c) => {
  const user = c.get("user");
  const senders = user.role === "owner" ? await listSenders(c.env) : await sendersFor(c.env, user.id);
  return c.json({ senders, checkedText: DECLARED_TEXT });
});

route("POST", "/senders", OWNER_MARKETER, async (c) => {
  try {
    return c.json({ ticket: await requestSender(c.env, c.get("body"), c.get("user").id) }, 202);
  } catch (err) {
    if (err instanceof SenderInputError) return apiError(400, "input.invalid", err.message);
    throw err;
  }
});

// Sending limits (issue #164): anyone may read them and today's count; an
// Owner changes them and sees every change (raising a limit is logged).
route("GET", "/settings/sending", ANY_ROLE, async (c) => {
  const owner = c.get("user").role === "owner";
  return c.json({ settings: await sendingSettings(c.env), sentToday: await sentToday(c.env), ...(owner ? { changes: await limitChanges(c.env) } : {}) });
});

route("POST", "/settings/sending", OWNER, async (c) => {
  try {
    const { settings } = await setSendingSettings(c.env, c.get("body"), c.get("user").id);
    return c.json({ settings, sentToday: await sentToday(c.env), changes: await limitChanges(c.env) });
  } catch (err) {
    if (err instanceof SendingInputError) return apiError(400, "input.invalid", err.message);
    throw err;
  }
});

// Issue #351: backups (backups.ts, docs/kernel.md section 34). Owner only.
async function backupCall(c: C, fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof BackupInputError) return apiError(err.status as 400, err.code, err.message);
    throw err;
  }
}
// A run that was started takes its first step at once; the cron goes on.
const stepSoon = (c: C) => (c.executionCtx as unknown as ExecutionContext).waitUntil(stepBackups(c.env).catch((err) => console.error(`backup step failed: ${errorMessage(err)}`)));

route("GET", "/backups", OWNER, async (c) => c.json(await backupOverview(c.env)));
route("POST", "/backups/key", OWNER, (c) => backupCall(c, async () => c.json(await createBackupKey(c.env, c.get("user").id, c.get("body").replace === true))));
route("POST", "/backups/settings", OWNER, (c) =>
  backupCall(c, async () => {
    await setSettings(c.env, c.get("body"), c.get("user").id);
    return c.json(await backupOverview(c.env));
  }),
);
route("POST", "/backups/destination", OWNER, (c) => backupCall(c, async () => c.json(await requestDestination(c.env, c.get("body"), c.get("user").id))));
route("POST", "/backups/run", OWNER, (c) =>
  backupCall(c, async () => {
    const id = await startBackup(c.env, { trigger: "manual", userId: c.get("user").id, selfCheck: c.get("body").selfCheck === true });
    stepSoon(c);
    return c.json({ runId: id });
  }),
);
route("GET", "/backups/available", OWNER, (c) => backupCall(c, async () => c.json({ backups: await backupsAtDestination(c.env) })));
route("POST", "/backups/dry-run", OWNER, (c) =>
  backupCall(c, async () => {
    const id = await startDryRun(c.env, c.get("body"), c.get("user").id);
    stepSoon(c);
    return c.json({ runId: id });
  }),
);
route("POST", "/backups/restore", OWNER, (c) =>
  backupCall(c, async () => {
    // Issue #400: `over: true` restores over this workspace: the run started
    // is its safety backup, and the restore follows it.
    const started = await startRestore(c.env, c.get("body"), c.get("user").id);
    stepSoon(c);
    return c.json(started);
  }),
);
route("GET", "/backups/runs/:id", OWNER, async (c) => {
  const r = await runView(c.env, c.req.param("id")!);
  return r ? c.json({ run: r }) : apiError(404, "backup.run_unknown", "No such backup run.");
});
// Issue #425: an Owner removes a vault key taken over from a backup, after
// a warning (the first ask without `confirm: true` answers 409 with it).
route("POST", "/backups/vault-keys/remove", OWNER, (c) => backupCall(c, async () => c.json(await removeVaultKey(c.env, c.get("body"), c.get("user").id))));
// An Owner stops a run that is stuck or not wanted: it ends as failed, its
// key wiped, as when a step fails.
route("POST", "/backups/runs/:id/stop", OWNER, (c) =>
  backupCall(c, async () => {
    await stopRun(c.env, c.req.param("id")!, c.get("user").id);
    return c.json({ run: await runView(c.env, c.req.param("id")!) });
  }),
);

// `consent` is the decision a send relies on. `stops` (issue #218, for the
// contact's page) is what else the page shows: the stop on record, with how
// it was made and who recorded it; the suppression list's entries for the
// contact's email address, in the kernel's words; and `noAddress`, why the
// contact has no address that "agreed" could be recorded for (consent.ts
// noAddressFor), or null when it has one.
//
// Every role reads all of it. Any role can also give a contact an address
// (the routes above), so for an address the reader knows this answers
// whether it is on the suppression list or the do-not-contact list, and
// why. That is accepted: it is a test of one known address, never the list.
// The suppression list itself stays with the Owner (GET /suppressions), and
// so does an entry's id, which only its removal needs; the do-not-contact
// list holds fingerprints and is never listed.
route("GET", "/contacts/:id/consent", ANY_ROLE, async (c) => {
  const id = c.req.param("id")!;
  const contact = await crm.getContact(c.env, id);
  if (!contact) return apiError(404, "contact.unknown", "No such contact.");
  const owner = c.get("user").role === "owner";
  const channel = "email";
  const address = contact.email;
  const [email, withdrawal, entries] = await Promise.all([consentFor(c.env, id, channel), standingStop(c.env, id, channel), address ? suppressionsFor(c.env, channel, address) : []]);
  const stops = { withdrawal, suppressions: entries.map((e) => ({ ...(owner ? { id: e.id } : {}), reason: e.reason, text: suppressedText(e.reason, channel), since: e.since })), noAddress: noAddressFor(channel, address) };
  return c.json({ consent: { marketing: { email } }, stops: { email: stops } });
});

// Any role records a withdrawal (a person at the front desk hears "stop");
// express consent needs an Owner or a Marketer, after a withdrawal an Owner
// (recordByUser, PR #175 review), and an address on the channel that the
// kernel can send to (issue #218), as through an MCP client.
route("POST", "/contacts/:id/consent", ANY_ROLE, async (c) => {
  const id = c.req.param("id")!;
  try {
    return c.json(await recordByUser(c.env, id, c.get("body"), c.get("user")));
  } catch (err) {
    if (err instanceof ConsentRefused) return apiError(403, "consent.refused", err.message);
    if (err instanceof ConsentInputError) return apiError(err.message.includes("does not exist") ? 404 : 400, err.message.includes("does not exist") ? "contact.unknown" : "input.invalid", err.message);
    throw err;
  }
});

// Contact deletion on request (issue #163, deletion.ts): Owner only, and
// final. The shell asks for a confirm step first. The answer lists the
// plugins expected to confirm; their answers arrive with the event and show
// in GET /api/contact-deletions. No MCP tool can do this.
route("POST", "/contacts/:id/delete", OWNER, async (c) => {
  try {
    const deletion = await deleteContact(c.env, c.req.param("id")!, { userId: c.get("user").id });
    if (!deletion) return apiError(404, "contact.unknown", "No such contact.");
    return c.json({ deletion });
  } catch (err) {
    if (err instanceof DeletionError) return apiError(400, "input.invalid", err.message);
    throw err;
  }
});

// Issue #297: merging another contact into this one, a core operation the
// person confirms in the app's own dialog. A contact editor only asks for
// it; `plugin` and `experience` then name it, and it must still be an
// installed contact editor of a plugin holding crm.contacts.write. An Owner
// or a Marketer; written to the plugin's log when a plugin asked.
route("POST", "/contacts/:id/merge", OWNER_MARKETER, async (c) => {
  const body = c.get("body");
  for (const k of Object.keys(body)) if (!["other", "plugin", "experience"].includes(k)) return apiError(400, "input.invalid", `unknown field ${k}`);
  const user = c.get("user");
  const plugin = body.plugin;
  const experience = body.experience;
  if (plugin !== undefined || experience !== undefined) {
    if (typeof plugin !== "string" || typeof experience !== "string" || !PLUGIN_NAME.test(plugin) || !EXPERIENCE_ID.test(experience)) return apiError(400, "input.invalid", "plugin and experience name the contact editor that asked, both or neither.");
    const x = await plugins(c.env, plugin).experience(experience);
    const m = x ? await plugins(c.env, plugin).manifest() : null;
    if (!x || !m || x.decl.mount !== "contact.editor" || !effectiveScopes(m.scopes).includes("crm.contacts.write")) {
      if (m) await pluginLog(c.env, plugin, "experience.refused", `The experience ${experience} asked for a contact merge for a ${user.role}, refused: it is not a contact editor of a plugin holding crm.contacts.write.`, { experience, call: { write: "merge" }, userId: user.id, ok: false }).catch(() => {});
      return apiError(403, "experience.write", "That plugin has no contact editor that may ask for a merge.");
    }
  }
  try {
    const r = await mergeContacts(c.env, c.req.param("id")!, body.other, { userId: user.id, ...(typeof plugin === "string" ? { plugin, experience: experience as string } : {}) });
    if (typeof plugin === "string") await pluginLog(c.env, plugin, "experience.call", `The experience ${experience} asked for a contact merge, which a ${user.role} confirmed.`, { experience, call: { write: "merge" }, userId: user.id, ok: true }).catch(() => {});
    return c.json(r);
  } catch (err) {
    if (err instanceof MergeInputError) return apiError(err.status, err.status === 404 ? "contact.unknown" : "input.invalid", err.message);
    throw err;
  }
});

route("GET", "/contact-deletions", OWNER, async (c) => c.json({ deletions: await listDeletions(c.env) }));

// The do-not-contact list (issue #189): Owner only, no MCP tool. The list
// holds fingerprints, so the Owner types an address; the answers never list
// addresses. A removal gives no consent and is recorded (who, when).
const addressOf = (body: unknown) => (typeof body === "object" && body !== null ? (body as { address?: unknown }).address : undefined);
route("POST", "/do-not-contact/check", OWNER, async (c) => {
  try {
    return c.json({ entries: await checkAddress(c.env, addressOf(c.get("body"))) });
  } catch (err) {
    if (err instanceof DncInputError) return apiError(400, "input.invalid", err.message);
    throw err;
  }
});
route("POST", "/do-not-contact/remove", OWNER, async (c) => {
  try {
    const removed = await removeAddress(c.env, addressOf(c.get("body")), { userId: c.get("user").id });
    if (removed.length === 0) return apiError(404, "do-not-contact.unknown", "That address is not on the do-not-contact list.");
    return c.json({ removed });
  } catch (err) {
    if (err instanceof DncInputError) return apiError(400, "input.invalid", err.message);
    throw err;
  }
});
route("GET", "/do-not-contact/removals", OWNER, async (c) => c.json({ removals: await listRemovals(c.env) }));
// Issue #162: the suppression list (Owner only: it holds addresses) and the
// secret that signs provider events.
route("GET", "/suppressions", OWNER, async (c) => {
  const address = c.req.query("address");
  if (address !== undefined && address.length > 320) return apiError(400, "input.invalid", "address must be at most 320 characters.");
  if (address !== undefined && normalizeEmail(address) === null) return apiError(400, "input.invalid", "address must be a valid email address.");
  const list = await listSuppressions(c.env, address === undefined ? {} : { address });
  // Each with the kernel's sentence for its reason (issue #218), the one a
  // contact's page shows too.
  return c.json({ suppressions: list.map((s) => ({ ...s, text: suppressedText(s.reason, s.channel) })) });
});

route("GET", "/suppressions/removals", OWNER, async (c) => c.json({ removals: await listSuppressionRemovals(c.env) }));

route("DELETE", "/suppressions/:id", OWNER, async (c) => {
  const done = await removeSuppression(c.env, c.req.param("id")!, c.get("user").id);
  return done ? c.json({ ok: true }) : apiError(404, "suppression.unknown", "No such entry on the suppression list.");
});

const providerEndpoint = (env: Parameters<typeof publicUrl>[0], p: string) => publicUrl(env, `${PROVIDER_PATH}${p}`);
const UNKNOWN_PROVIDER = "No such provider. The kernel takes signed events in its own format, as generic.";

route("GET", "/settings/provider-events", OWNER, async (c) =>
  c.json({ providers: (await providerStatus(c.env)).map((p) => ({ ...p, endpoint: providerEndpoint(c.env, p.provider) })) }),
);

// Creates or replaces the secret. It is in this answer only; the vault
// keeps it encrypted and no route shows it again.
route("POST", "/settings/provider-events/:name/secret", OWNER, async (c) => {
  const p = c.req.param("name")!;
  if (!isProvider(p)) return apiError(404, "provider.unknown", UNKNOWN_PROVIDER);
  return c.json({ provider: p, secret: await rotateProviderSecret(c.env, p, c.get("user").id), endpoint: providerEndpoint(c.env, p) });
});

route("DELETE", "/settings/provider-events/:name/secret", OWNER, async (c) => {
  const p = c.req.param("name")!;
  if (!isProvider(p)) return apiError(404, "provider.unknown", UNKNOWN_PROVIDER);
  return c.json({ ok: await deleteProviderSecret(c.env, p) });
});

// ---------------------------------------------------------------------------
// Activity (issue #261, docs/kernel.md section 24): work that runs on after a
// tap. Any role reads it; a waiting approval only for who may read the ticket.
// ---------------------------------------------------------------------------

// For the menu on every render: the running count and this user's unread
// notices about work that ended. D1 only.
route("GET", "/activity/summary", ANY_ROLE, async (c) => c.json(await activitySummary(c.env, c.get("user").id)));

route("GET", "/activity", ANY_ROLE, async (c) => {
  // ?item= once per store thing (the rows on screen, at most 100).
  const items = c.req.queries("item");
  return c.json(await listActivity(c.env, c.get("user"), items ? { items } : {}));
});

route("GET", "/activity/:id", ANY_ROLE, async (c) => {
  const entry = await getActivity(c.env, c.get("user"), c.req.param("id")!);
  return entry ? c.json({ activity: entry }) : apiError(404, "activity.unknown", "No such activity.");
});

// ---------------------------------------------------------------------------
// In-app notifications: each user sees only their own.
// ---------------------------------------------------------------------------

route("GET", "/notifications", ANY_ROLE, async (c) => c.json({ notifications: await listNotifications(c.env, c.get("user").id, c.req.query("unread") === "1") }));

route("POST", "/notifications/:id/read", ANY_ROLE, async (c) => {
  const ok = await markRead(c.env, c.get("user").id, c.req.param("id")!);
  return ok ? c.json({ ok: true }) : apiError(404, "notification.unknown", "No such notification.");
});

// ---------------------------------------------------------------------------
// MCP tokens (docs/mcp.md section 2). An Owner creates a token for a
// workspace user; it is returned once. The MCP endpoint (/mcp) accepts only
// these tokens, never the session cookie, and /api never accepts a token.
// ---------------------------------------------------------------------------

route("GET", "/mcp/tokens", OWNER, async (c) => c.json({ tokens: await listMcpTokens(c.env) }));

route("POST", "/mcp/tokens", OWNER, async (c) => {
  const r = await createMcpToken(c.env, c.get("body"), { userId: c.get("user").id });
  return r.ok ? c.json({ token: r.token, info: r.info }, 201) : apiError(r.status, r.code, r.message);
});

route("POST", "/mcp/tokens/:id/revoke", OWNER, async (c) => {
  const row = await revokeMcpToken(c.env, c.req.param("id")!);
  if (!row) return apiError(404, "token.unknown", "No active token with this id.");
  await endOAuthGrant(c.env, c.req.raw, row);
  return c.json({ ok: true });
});

// ---------------------------------------------------------------------------
// OAuth sign-in for MCP clients (issue #406, mcp-oauth.ts, docs/mcp.md
// section 2). Any role may let an AI app act as themselves, with their own
// role and never more. The consent page is the shell's (#/authorize/<handle>);
// the user is the session's, never the request's.
// ---------------------------------------------------------------------------

// What the consent page shows: the client, where access goes, and who is
// signed in with which role.
route("GET", "/oauth/consent/:handle", ANY_ROLE, async (c) => {
  const facts = await consentFacts(c.env, c.req.param("handle")!, c.get("user"));
  return facts ? c.json(facts) : apiError(404, "consent.unknown", "This sign-in request expired or was already used. Start again from your AI app.");
});

// Allow or Deny: { handle, decision: "allow" | "deny" }. Answers where the
// browser goes next (the AI app's own address).
route("POST", "/oauth/consent", ANY_ROLE, async (c) => {
  const { handle, decision } = c.get("body");
  if (typeof handle !== "string" || (decision !== "allow" && decision !== "deny")) return apiError(400, "input.invalid", 'handle and decision ("allow" or "deny") are required.');
  try {
    const r = await decideConsent(c.env, c.req.raw, c.get("user"), handle, decision === "allow");
    const headers = new Headers(r.headers);
    headers.set("content-type", "application/json");
    return new Response(JSON.stringify({ redirectTo: r.redirectTo }), { headers });
  } catch (err) {
    if (err instanceof ConsentError) return apiError(409, "consent.unusable", err.message);
    throw err;
  }
});

// Your own OAuth grants (the AI apps signed in as you). An Owner sees
// everyone's on the MCP tokens page (GET /mcp/tokens).
route("GET", "/mcp/grants", ANY_ROLE, async (c) => c.json({ grants: await listMcpGrants(c.env, c.get("user").id) }));

// Revoke one OAuth grant: your own, or anyone's for an Owner.
route("POST", "/mcp/grants/:id/revoke", ANY_ROLE, async (c) => {
  const me = c.get("user");
  const row = await revokeMcpToken(c.env, c.req.param("id")!, { grants: true, ...(me.role === "owner" ? {} : { userId: me.id }) });
  if (!row) return apiError(404, "grant.unknown", "No active sign-in with this id.");
  await endOAuthGrant(c.env, c.req.raw, row);
  return c.json({ ok: true });
});

// The approve switch: { mayApprove: boolean }. With it on, an AI client
// holding the token may decide approvals its user's role may decide.
route("POST", "/mcp/tokens/:id/approve-switch", OWNER, async (c) => {
  const r = await setMcpTokenMayApprove(c.env, c.req.param("id")!, c.get("body"));
  return r.ok ? c.json({ info: r.info }) : apiError(r.status, r.code, r.message);
});

// Daily work only, or building too: { mayBuild: boolean }.
route("POST", "/mcp/tokens/:id/build-switch", OWNER, async (c) => {
  const r = await setMcpTokenMayBuild(c.env, c.req.param("id")!, c.get("body"));
  return r.ok ? c.json({ info: r.info }) : apiError(r.status, r.code, r.message);
});

api.all("*", () => apiError(404, "route.unknown", "No such route."));

api.onError((err) => {
  console.error(err);
  return apiError(500, "internal", "Something went wrong.");
});

export default api;
