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
import { credentialPlaceholder, credentialWire, type Bundle } from "../../contract/v0/validate.ts";
import { CONTRACT_DIGEST, CONTRACT_HEADER } from "../../contract/digest.ts";
import * as crm from "./crm.ts";
import { contactFieldsView, contactFieldsViews, wrapFieldView } from "./contact-fields.ts";
import { plugins, type KernelEnv } from "./env.ts";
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
  reissueInvite,
  sessionCookie,
  sessionUser,
  setupOwner,
  type Role,
  type User,
} from "./identity.ts";
import { installedPlugins, keptPluginData } from "./registry.ts";
import { deletePluginEventsSecret, pluginEventsStatus, setPluginEventsSecret } from "./provider-events.ts";
import { channelSettings, ChannelSettingsError, setChannelChoice } from "./providers.ts";
import { deleteKeptData, requestUninstall } from "./uninstall.ts";
import { schemaRefusal } from "./schema.ts";
import { CAMPAIGN_SCOPE, approvalQueue, type ApprovalState, decidableApprovals, decideApproval, mayDecide, mayRead, requestedApprovals, shellLookups, toShell, type Decision } from "./approvals.ts";
import { draftPreview, getBusinessIdentity, listDraftPreviews, livePages, PageInputError, PREVIEW_LINK_TTL_MS, previewResponse, PUBLISH_SCOPE, setBusinessIdentity, signImageLink, unpublishPage, UUID, verifyImageLink, type PageAsset, type PreparedPage } from "./pages.ts";
import { checkPage } from "./page-sanitizer.ts";
import { ApprovalInputError, getAsset, putAsset } from "./assets.ts";
import { listNotifications, markRead } from "./notify.ts";
import { checkRule, countRule, deleteSegment, describe as describeSegment, getSegment, installedFields, listSegments, marketingSummary, MAX_PAGE, memberIds, SAMPLE_SIZE, saveSegment, SegmentInputError, segmentView, SegmentTooBroad, type FieldInfo } from "./segments.ts";
import { consentFor, ConsentInputError, ConsentRefused, consentSettings, noAddressFor, recordByUser, setConsentSettings, standingStop, type Channel } from "./consent.ts";
import { addContactByUser, saveContactByUser } from "./contact-save.ts";
import { deleteProviderSecret, isProvider, listSuppressions, PROVIDER_PATH, providerStatus, removeSuppression, rotateProviderSecret, suppressedText, suppressionsFor } from "./suppression.ts";
import { publicOrigin } from "./public-site.ts";
import { PhoneSettingsError, phoneSettings, setPhoneSettings } from "./phone.ts";
import { limitChanges, SendingInputError, sendingSettings, sentToday, setSendingSettings } from "./send-limits.ts";
import { isLogCursor, LOG_ATTENTION_KINDS, readPluginLog } from "./events.ts";
import { checkSecret, deleteSecret, listSecrets, putSecret, VaultInputError } from "./vault.ts";
import { createMcpToken, listMcpTokens, revokeMcpToken } from "./mcp-tokens.ts";
import { EmailSettingsError, getEmailSender, setEmailSender } from "./email-channel.ts";
import { resolveChannel } from "./outbound.ts";
import { deleteContact, DeletionError, listDeletions } from "./deletion.ts";
import { changeAutomationState, listAutomations, requestAutomation } from "./automations.ts";
import { CampaignInputError, campaignRecipients, createCampaign, getCampaign, listCampaigns, RECIPIENTS_PAGE, sendCampaign, stopCampaign } from "./campaigns.ts";
import { allKinds, kindView, listThingViews, readThing, removeThing, requestPagePublish, saveThing, ThingError, type StoreActor } from "./things.ts";
import { emailDocument, emailFrame } from "./email-html.ts";

import { checkAddress, DncInputError, listRemovals, removeAddress } from "./do-not-contact.ts";

type Vars = { user: User; body: Record<string, unknown> };
type C = Context<{ Bindings: KernelEnv; Variables: Vars }>;

export type Access = "public" | readonly Role[];
export const ANY_ROLE: readonly Role[] = ["owner", "marketer", "staff"];
export const OWNER: readonly Role[] = ["owner"];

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
export function csrfProblem(req: Request): Response | null {
  if (!STATE_CHANGING.has(req.method)) return null;
  const type = (req.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") return apiError(415, "request.content_type", "Send this request as application/json.");
  const origin = req.headers.get("origin");
  if (origin === null || origin !== new URL(req.url).origin) return apiError(403, "csrf.origin", "This request did not come from this site.");
  return null;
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
  const refused = csrfProblem(c.req.raw) ?? contractProblem(c.req.raw);
  if (refused) {
    refused.headers.set(CONTRACT_HEADER, CONTRACT_DIGEST);
    return refused;
  }
  await next();
  c.res.headers.set("cache-control", "no-store");
  c.res.headers.set(CONTRACT_HEADER, CONTRACT_DIGEST);
});

function route(method: Method, path: string, access: Access, handler: (c: C) => Promise<Response> | Response): void {
  API_ROUTES.push({ method, path, access });
  const wrapped = async (c: C) => {
    if (access !== "public") {
      const token = cookieToken(c.req.header("cookie"));
      const user = token ? await sessionUser(c.env, token) : null;
      if (!user) return apiError(401, "auth.required", "Sign in first.");
      if (!access.includes(user.role)) return apiError(403, "auth.forbidden", "Your role does not allow this.");
      c.set("user", user);
    }
    if (method !== "GET") {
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
// Plugins (docs/shell.md section 4)
// ---------------------------------------------------------------------------

const PLUGIN_NAME = /^[a-z][a-z0-9-]{1,39}$/;

async function installedBundle(c: C, name: string) {
  if (!PLUGIN_NAME.test(name)) return null;
  return plugins(c.env, name).installed();
}

route("GET", "/plugins", ANY_ROLE, async (c) => {
  const list = await installedPlugins(c.env);
  return c.json({ plugins: list.map((p) => ({ name: p.name, displayName: p.displayName, version: p.version })) });
});

route("GET", "/plugins/:name/ui", ANY_ROLE, async (c) => {
  const inst = await installedBundle(c, c.req.param("name")!);
  if (!inst) return apiError(404, "plugin.unknown", "This plugin is not installed.");
  const manifest = JSON.parse(inst.bundle["manifest.json"]) as { displayName?: string };
  return c.json({ name: inst.name, displayName: manifest.displayName ?? inst.name, version: inst.version, ui: JSON.parse(inst.bundle["ui.json"]) });
});

route("POST", "/plugins/:name/actions/:action", ANY_ROLE, async (c) => {
  const name = c.req.param("name")!;
  if (!PLUGIN_NAME.test(name)) return apiError(404, "plugin.unknown", "This plugin is not installed.");
  const body = c.get("body");
  const input = body.input === undefined ? {} : body.input;
  const user = c.get("user");
  let r;
  try {
    // The actor comes from the session, never from the request body.
    r = await plugins(c.env, name).callAction(c.req.param("action")!, input, { origin: "ui", actor: { userId: user.id, role: user.role } });
  } catch (err) {
    return apiError(500, "action.failed", `The action failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (r.ok) return c.json({ result: r.result ?? null });
  if (r.status === 409) return apiError(404, "plugin.unknown", "This plugin is not installed.");
  if (r.status === 404) return apiError(404, "action.unknown", r.error);
  if (r.status === 403) return apiError(403, "action.forbidden", "Your role may not run this action. Ask an Owner.");
  if (r.status === 400) {
    const issues = ((r.errors ?? []) as { path: string; message: string }[]).map((e) => ({ path: e.path, message: e.message }));
    return apiError(400, "input.invalid", r.error, issues);
  }
  return apiError(r.status, "action.refused", r.error);
});

// A plugin's View component (docs/store.md section 7): its source action
// run as the signed-in user, its { html } answered under a CSP that lets
// the view run its own inline script and nothing else: no same-origin
// access, no network, no navigation.
const VIEW_MAX_BYTES = 200 * 1024;
route("GET", "/plugins/:name/views/:id", ANY_ROLE, async (c) => {
  const inst = await installedBundle(c, c.req.param("name")!);
  if (!inst) return apiError(404, "plugin.unknown", "This plugin is not installed.");
  const ui = JSON.parse(inst.bundle["ui.json"]) as { pages: { components: { type: string; id: string; source?: string }[] }[] };
  const view = ui.pages.flatMap((p) => p.components).find((x) => x.type === "View" && x.id === c.req.param("id"));
  if (!view?.source) return apiError(404, "view.unknown", "This plugin has no such view.");
  const user = c.get("user");
  const r = await plugins(c.env, inst.name).callAction(view.source, {}, { origin: "ui", actor: { userId: user.id, role: user.role } });
  const html = r.ok ? (r.result as { html?: unknown } | null)?.html : undefined;
  // The page sanitizer's safe list: no script, no style, no form, no image.
  // Checked against a stand-in origin, so a relative link goes nowhere.
  const checked = typeof html === "string" && new TextEncoder().encode(html).length <= VIEW_MAX_BYTES ? await checkPage({ html }, { publicOrigin: "https://view.invalid", path: "/" }) : null;
  const body = checked?.ok && !checked.assets.length && !checked.forms.length && !checked.css ? checked.fragment : "<p>This view could not be shown.</p>";
  return new Response(`<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>${body}</body></html>`, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; frame-ancestors 'self'; sandbox",
      "cache-control": "no-store",
    },
  });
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

type DeclaredCredential = { name: string; description: string; hosts: string[]; header?: string; scheme?: string };
async function declaredCredentials(c: C, name: string): Promise<DeclaredCredential[] | null> {
  const inst = await installedBundle(c, name);
  if (!inst) return null;
  const manifest = JSON.parse((inst.bundle as Bundle)["manifest.json"]) as { http?: { credentials?: DeclaredCredential[] } };
  return manifest.http?.credentials ?? [];
}

route("GET", "/plugins/:name/credentials", OWNER, async (c) => {
  const name = c.req.param("name")!;
  const declared = await declaredCredentials(c, name);
  if (!declared) return apiError(404, "plugin.unknown", "This plugin is not installed.");
  const connected = new Map((await listSecrets(c.env, name)).map((s) => [s.name, s]));
  return c.json({
    credentials: declared.map((d) => ({
      name: d.name,
      description: d.description,
      hosts: d.hosts,
      // How the gateway sends the key (issue #14), with a placeholder for it.
      sentAs: `${credentialWire(d).header}: ${credentialPlaceholder(d)}`,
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
  if (!declared.some((d) => d.name === credential)) return apiError(404, "credential.unknown", "The plugin's manifest does not declare this key.");
  const secret = c.get("body").secret;
  if (typeof secret !== "string" || secret === "" || secret.length > 8192) return apiError(400, "input.invalid", "secret must be 1 to 8192 characters.");
  // Issue #52: a key with a control or hidden character could never be sent.
  // The message is fixed text and never quotes the key.
  try {
    checkSecret(secret);
  } catch (err) {
    if (err instanceof VaultInputError) return apiError(400, "secret.invalid", err.message);
    throw err;
  }
  try {
    await putSecret(c.env, name, credential, secret, { userId: c.get("user").id });
  } catch (err) {
    if (err instanceof VaultInputError) return apiError(400, "secret.invalid", err.message);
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
// Business graph: the workspace team reads it, and adds or corrects a
// contact (issue #218). Everything else is written by plugins.
// ---------------------------------------------------------------------------

route("GET", "/contacts", ANY_ROLE, async (c) => {
  const text = c.req.query("text");
  const limitText = c.req.query("limit");
  const limit = limitText === undefined ? undefined : Number(limitText);
  try {
    const contacts = await crm.findContacts(c.env, { ...(text !== undefined ? { text } : {}), ...(limit !== undefined ? { limit } : {}) });
    const ids = contacts.map((x) => x.id);
    // Plugin-declared details (issue #168), wrapped as plugin text.
    const fields = await contactFieldsViews(c.env, ids);
    // Issue #221: where a marketing message may go for each contact now, by
    // the send path's own checks, for the whole list at once. Added here and
    // not in crm.findContacts, which plugins and the MCP tool also call.
    const marketing = await marketingSummary(c.env, ids);
    return c.json({ contacts: contacts.map((x) => ({ ...x, fields: (fields.get(x.id) ?? []).map(wrapFieldView), marketing: marketing.get(x.id) ?? { channels: [], withdrawn: false } })) });
  } catch (err) {
    if (err instanceof crm.CrmInputError) return apiError(400, "input.invalid", err.message);
    throw err;
  }
});

route("GET", "/contacts/:id", ANY_ROLE, async (c) => {
  const id = c.req.param("id")!;
  const contact = await crm.getContact(c.env, id);
  if (!contact) return apiError(404, "contact.unknown", "No such contact.");
  const [history, deals] = await Promise.all([crm.getHistory(c.env, id, { limit: 100 }), crm.findDeals(c.env, { contactId: id, limit: 100 })]);
  const fields = (await contactFieldsView(c.env, id)).map(wrapFieldView);
  return c.json({ contact: { ...contact, fields }, history, deals });
});

// A person adds or corrects a contact in the app (issue #218): name, email
// and phone. The write is the one the MCP save_contact tool makes
// (contact-save.ts), so its rules hold here too: the phone is kept in full
// international form, and a change is noted on the timeline with who made
// it. Any role, as for save_contact: every role already reads contacts, and
// a plugin's action can save one for whoever that action allows. One rule
// depends on the role: the email or phone of a contact who asked to stop on
// that channel is changed by an Owner only. A Marketer or Staff is refused
// (409 contact.stop-kept, which says who can), and a number of theirs that
// is the stored one written another way leaves the stored number as it is
// (`phoneKept` in the answer).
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
    const [messages, address] = err.channel === "sms" ? ["text messages", "phone number"] : ["email", "email address"];
    // Only a Marketer or Staff gets here: an Owner's save has no guard.
    return apiError(409, "contact.stop-kept", `This contact asked to stop getting marketing ${messages}, and that is kept with the contact. Only an Owner can change their ${address}. Nothing was saved.`);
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
    const { contact, changed, phoneKept } = await saveContactByUser(c.env, input, { userId: user.id, role: user.role, via: "app" }, { id: c.req.param("id")! });
    // `phoneKept`: the number a Marketer or Staff sent is the stored one
    // written another way, and the stored one was left as it is for the
    // contact's stop.
    return c.json({ contact, changed, ...(phoneKept ? { phoneKept: true } : {}) });
  } catch (err) {
    return contactSaveError(err);
  }
});

// ---------------------------------------------------------------------------
// Segments (issue #158, contract 0.4, docs/kernel.md section 24): saved
// filters over contacts. Anyone signed in may list, count and page through
// them (contacts are open to every role here); an Owner or a Marketer saves
// and deletes them. Names and rules are text people and plugins wrote, so
// they go out wrapped.
// ---------------------------------------------------------------------------

const SEGMENT_EDITORS: readonly Role[] = ["owner", "marketer"];

function segmentError(err: unknown): Response {
  if (err instanceof SegmentInputError) return apiError(400, "segment.invalid", err.problems.join(" "), err.problems.map((message) => ({ path: "rule", message })));
  if (err instanceof SegmentTooBroad) return apiError(422, "segment.too-broad", err.message);
  throw err;
}

const fieldView = (f: FieldInfo) => ({
  key: f.key,
  plugin: f.plugin,
  displayName: { kind: "untrusted_text" as const, text: f.displayName, source: "plugin" as const },
  title: { kind: "untrusted_text" as const, text: f.title, source: "plugin" as const },
  type: f.type,
  ...(f.options ? { options: f.options.map((o) => ({ kind: "untrusted_text" as const, text: o, source: "plugin" as const })) } : {}),
});

route("GET", "/segments", ANY_ROLE, async (c) => {
  const fields = await installedFields(c.env);
  const list = await listSegments(c.env);
  const views = await Promise.all(list.map(async (s) => segmentView(s, await describeSegment(c.env, s.rule, fields))));
  return c.json({ segments: views, fields: [...fields.values()].map(fieldView) });
});

route("POST", "/segments", SEGMENT_EDITORS, async (c) => {
  const body = c.get("body");
  try {
    const s = await saveSegment(c.env, body, { kind: "user", userId: c.get("user").id });
    if (!s) return apiError(404, "segment.unknown", "No such segment.");
    return c.json({ segment: segmentView(s, await describeSegment(c.env, s.rule)) }, body.id === undefined ? 201 : 200);
  } catch (err) {
    return segmentError(err);
  }
});

route("POST", "/segments/:id/delete", SEGMENT_EDITORS, async (c) =>
  (await deleteSegment(c.env, c.req.param("id")!, { kind: "user" })) ? c.json({ ok: true }) : apiError(404, "segment.unknown", "No such segment."),
);

// Counts a saved segment ({ segmentId }) or a rule not saved yet ({ rule },
// the builder's preview). With `channel`, also how many may get a marketing
// message there now and why the others may not. `sample`: the first few
// contacts in it.
route("POST", "/segments/count", ANY_ROLE, async (c) => {
  const body = c.get("body");
  const channel = body.channel;
  if (channel !== undefined && channel !== "email" && channel !== "sms") return apiError(400, "input.invalid", "channel must be email or sms.");
  let rule: unknown = body.rule;
  if (body.segmentId !== undefined) {
    const s = await getSegment(c.env, body.segmentId);
    if (!s) return apiError(404, "segment.unknown", "No such segment.");
    rule = s.rule;
  }
  try {
    const checked = await checkRule(c.env, rule);
    const count = await countRule(c.env, checked, channel ? { channel } : {});
    const page = await memberIds(c.env, checked, { limit: SAMPLE_SIZE });
    const sample = (await crm.getContacts(c.env, page.ids)).map((x) => ({ id: x.id, name: x.name }));
    return c.json({ ...count, description: await describeSegment(c.env, checked), sample });
  } catch (err) {
    return segmentError(err);
  }
});

route("GET", "/segments/:id/members", ANY_ROLE, async (c) => {
  const s = await getSegment(c.env, c.req.param("id")!);
  if (!s) return apiError(404, "segment.unknown", "No such segment.");
  const limitText = c.req.query("limit");
  const limit = limitText === undefined ? 50 : Number(limitText);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE) return apiError(400, "input.invalid", `limit must be a whole number from 1 to ${MAX_PAGE}.`);
  const after = c.req.query("after");
  try {
    const page = await memberIds(c.env, s.rule, { limit, ...(after ? { after } : {}) });
    return c.json({ contacts: await crm.getContacts(c.env, page.ids), next: page.next });
  } catch (err) {
    return segmentError(err);
  }
});

// ---------------------------------------------------------------------------
// Approvals (docs/shell.md section 4)
// ---------------------------------------------------------------------------

const STATES = ["pending", "approved", "rejected", "changes_requested", "expired", "withdrawn"] as const;
const DECISIONS: Record<string, Decision> = { approve: "approved", reject: "rejected", request_changes: "changes_requested" };

// `view=decide` (the default): the tickets this user may decide. The inbox's
// Waiting and All tabs and the plugin page's ApprovalCard use it.
// `view=requested` (issue #52): the tickets this user asked for or whose send
// their plugin action queued, read only, whether or not they may decide them.
// The inbox never offers a decision in this view, and the decision route
// below still checks mayDecide, so reading a ticket never lets anyone decide it.
route("GET", "/approvals", ANY_ROLE, async (c) => {
  const state = c.req.query("state") ?? "pending";
  if (state !== "all" && !STATES.includes(state as (typeof STATES)[number])) return apiError(400, "input.invalid", "state must be pending, approved, rejected, changes_requested, expired, withdrawn or all.");
  const view = c.req.query("view") ?? "decide";
  if (view !== "decide" && view !== "requested") return apiError(400, "input.invalid", "view must be decide or requested.");
  const plugin = c.req.query("plugin");
  const user = c.get("user");
  const filter = { ...(state !== "all" ? { state: state as ApprovalState } : {}), ...(plugin ? { plugin } : {}) };
  const rows = view === "requested" ? await requestedApprovals(c.env, user, filter) : await decidableApprovals(c.env, user, filter);
  // Issue #93: a page sign-off is listed as a summary (no page, no D1 query),
  // and the plugins and people are looked up once for the whole list.
  const lookups = shellLookups();
  const out = [];
  for (const a of rows) out.push((await toShell(c.env, a, user, { summary: true, lookups })).approval);
  return c.json({ approvals: out });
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

// Plugin-supplied files on the shell's origin: never sniffed, never run.
route("GET", "/assets/:id", ANY_ROLE, async (c) => {
  const asset = await getAsset(c.env, c.req.param("id")!);
  if (!asset) return apiError(404, "asset.unknown", "No such file.");
  return new Response(asset.bytes, {
    headers: {
      "content-type": asset.contentType,
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "cache-control": "private, no-store",
    },
  });
});

route("POST", "/assets", ["owner", "marketer"], async (c) => {
  try {
    return c.json(await putAsset(c.env, c.get("body"), { userId: c.get("user").id }), 201);
  } catch (err) {
    if (err instanceof ApprovalInputError) return apiError(400, "input.invalid", err.message);
    throw err;
  }
});

// ---------------------------------------------------------------------------
// Public pages (issue #76, docs/public.md sections 6 and 9a). Visitors reach
// live pages through the PublicSite entrypoint (#77), never through /api.
// ---------------------------------------------------------------------------

const OWNER_MARKETER: readonly Role[] = ["owner", "marketer"];

route("GET", "/pages", ANY_ROLE, async (c) => {
  const pages = await livePages(c.env);
  const origin = c.env.PUBLIC_ORIGIN?.trim() || null;
  return c.json({
    publicOrigin: origin,
    pages: pages.map((p) => ({
      path: p.path,
      url: origin ? `${origin.replace(/\/$/, "")}${p.path}` : null,
      plugin: p.plugin,
      title: p.title,
      publishedAt: p.publishedAt,
      approvalId: p.approvalId,
      approvedBy: p.approvedBy,
      forms: p.forms,
    })),
  });
});

// The unexpired draft previews (PAGES.check) the caller may open: an Owner
// sees all, a Marketer only their own. Read-only; no document is sent.
route("GET", "/pages/previews", OWNER_MARKETER, async (c) => {
  const user = c.get("user");
  return c.json({ previews: await listDraftPreviews(c.env, { id: user.id, role: user.role }) });
});

// Immediate, with no sign-off: it takes something down from the public.
route("POST", "/pages/unpublish", OWNER_MARKETER, async (c) => {
  const path = c.get("body").path;
  if (typeof path !== "string") return apiError(400, "input.invalid", "path must be the path of a live page, such as /holidays.");
  const done = await unpublishPage(c.env, path, { userId: c.get("user").id });
  return done ? c.json({ ok: true, path: done.path, plugin: done.plugin }) : apiError(404, "page.unknown", "No page is live at this path.");
});

// The business name and address shown under every consent form. Owners edit
// them; a page with a consent form cannot be published until they exist.
// ---------------------------------------------------------------------------
// Automations (issue #167, docs/kernel.md section 23): an Owner or a
// Marketer asks to turn one on (a kernel.automation ticket that another of
// them, or an Owner, approves), and pauses, resumes or stops it.
// ---------------------------------------------------------------------------

route("GET", "/plugins/:name/automations", OWNER_MARKETER, async (c) => {
  const name = c.req.param("name")!;
  const list = PLUGIN_NAME.test(name) ? await listAutomations(c.env, name) : null;
  if (!list) return apiError(404, "plugin.unknown", "This plugin is not installed.");
  return c.json({ automations: list });
});

route("POST", "/plugins/:name/automations/:automation/request", OWNER_MARKETER, async (c) => {
  const name = c.req.param("name")!;
  if (!PLUGIN_NAME.test(name)) return apiError(404, "plugin.unknown", "This plugin is not installed.");
  const body = c.get("body");
  for (const k of Object.keys(body)) if (k !== "dailyCap" && k !== "endsAt") return apiError(400, "input.invalid", `Unknown field ${k}.`);
  const r = await requestAutomation(c.env, name, c.req.param("automation")!, body, { userId: c.get("user").id, via: "shell" });
  if (r.ok) return c.json({ ticket: r.ticket }, 202);
  if (r.status === 404) return apiError(404, "automation.unknown", r.error);
  if (r.status === 400) return apiError(400, "input.invalid", r.error);
  return apiError(409, "automation.waiting", r.error);
});

route("POST", "/automations/:id/:change", OWNER_MARKETER, async (c) => {
  const change = c.req.param("change");
  if (change !== "pause" && change !== "resume" && change !== "stop") return apiError(404, "route.unknown", "No such route.");
  const r = await changeAutomationState(c.env, c.req.param("id")!, change, { userId: c.get("user").id });
  if (r.ok) return c.json({ state: r.state });
  return r.status === 404 ? apiError(404, "automation.unknown", r.error) : apiError(409, "automation.state", r.error);
});

// ---------------------------------------------------------------------------
// Campaigns (issue #160, docs/kernel.md section 26): one message to a saved
// segment with one sign-off. An Owner or a Marketer makes one (a
// kernel.campaign ticket that an Owner or a Marketer approves),
// follows it and stops it. Names, messages and recipients' names are text
// people wrote, so they go out wrapped.
// ---------------------------------------------------------------------------

route("GET", "/campaigns", OWNER_MARKETER, async (c) => c.json({ campaigns: await listCampaigns(c.env) }));

route("POST", "/campaigns", OWNER_MARKETER, async (c) => {
  try {
    return c.json(await createCampaign(c.env, c.get("body"), { userId: c.get("user").id, via: "shell" }), 202);
  } catch (err) {
    if (err instanceof CampaignInputError) return apiError(err.status, err.code, err.message);
    throw err;
  }
});

route("GET", "/campaigns/:id", OWNER_MARKETER, async (c) => {
  const campaign = await getCampaign(c.env, c.req.param("id")!);
  return campaign ? c.json({ campaign }) : apiError(404, "campaign.unknown", "No such campaign.");
});

route("GET", "/campaigns/:id/recipients", OWNER_MARKETER, async (c) => {
  const limitText = c.req.query("limit");
  const limit = limitText === undefined ? 50 : Number(limitText);
  if (!Number.isInteger(limit) || limit < 1 || limit > RECIPIENTS_PAGE) return apiError(400, "input.invalid", `limit must be a whole number from 1 to ${RECIPIENTS_PAGE}.`);
  const after = c.req.query("after");
  const page = await campaignRecipients(c.env, c.req.param("id")!, { limit, ...(after ? { after } : {}) });
  return page ? c.json(page) : apiError(404, "campaign.unknown", "No such campaign.");
});

route("POST", "/campaigns/:id/stop", OWNER_MARKETER, async (c) => {
  const r = await stopCampaign(c.env, c.req.param("id")!, { userId: c.get("user").id });
  if (r.ok) return c.json({ campaign: await getCampaign(c.env, c.req.param("id")!) });
  return r.status === 404 ? apiError(404, "campaign.unknown", r.error) : apiError(409, "campaign.state", r.error);
});

// ---------------------------------------------------------------------------
// The store (docs/store.md): every kind gets the same routes.
// ---------------------------------------------------------------------------

const userActor = (u: { id: string; role: Role }): StoreActor => ({ kind: "user", userId: u.id, role: u.role });
function thingError(err: unknown): Response {
  if (err instanceof ThingError) return apiError(err.status, err.code, err.message, err.problems.map((message) => ({ path: "", message })) as Issue[]);
  throw err;
}

route("GET", "/kinds", ANY_ROLE, async (c) => c.json({ kinds: (await allKinds(c.env)).map(kindView) }));

route("GET", "/store/:kind", ANY_ROLE, async (c) => {
  const limit = Number(c.req.query("limit") ?? 50);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return apiError(400, "input.invalid", "limit must be a whole number from 1 to 100.");
  try {
    return c.json(await listThingViews(c.env, c.req.param("kind")!, { limit, ...(c.req.query("text") ? { text: c.req.query("text") } : {}), ...(c.req.query("after") ? { after: c.req.query("after") } : {}) }));
  } catch (err) {
    return thingError(err);
  }
});

route("GET", "/store/:kind/:id", ANY_ROLE, async (c) => {
  try {
    return c.json(await readThing(c.env, c.req.param("kind")!, c.req.param("id")!));
  } catch (err) {
    return thingError(err);
  }
});

route("POST", "/store/:kind", OWNER_MARKETER, async (c) => {
  const body = c.get("body");
  try {
    const t = await saveThing(c.env, c.req.param("kind")!, { name: body.name, data: body.data }, userActor(c.get("user")));
    return c.json(await readThing(c.env, t.kind, t.id), 201);
  } catch (err) {
    return thingError(err);
  }
});

route("POST", "/store/:kind/:id", OWNER_MARKETER, async (c) => {
  const body = c.get("body");
  try {
    const t = await saveThing(c.env, c.req.param("kind")!, { id: c.req.param("id")!, name: body.name, data: body.data, revision: body.revision }, userActor(c.get("user")));
    return c.json(await readThing(c.env, t.kind, t.id));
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

// The asks: a campaign thing to the gate (one sign-off for its list), a
// page thing to the gate (one sign-off to publish it).
route("POST", "/store/campaign/:id/send", OWNER_MARKETER, async (c) => {
  try {
    return c.json(await sendCampaign(c.env, c.req.param("id")!, { userId: c.get("user").id, via: "shell" }), 202);
  } catch (err) {
    if (err instanceof CampaignInputError) return apiError(err.status, err.code, err.message);
    throw err;
  }
});

route("POST", "/store/page/:id/publish", OWNER_MARKETER, async (c) => {
  const r = await requestPagePublish(c.env, c.req.param("id")!, { userId: c.get("user").id, via: "shell" });
  return r.ok ? c.json(r, 202) : apiError(r.status, r.code, r.problems.join(" "), r.problems.map((message) => ({ path: "", message })) as Issue[]);
});

// The HTML version of a campaign email as one of its sample recipients
// gets it, for the approval card's frame: no script, no network but its
// own signed image links, no same-origin (docs/store.md section 6). `/bare`:
// the same with every style removed, as a mail app that drops styles shows it.
async function campaignEmail(c: C, bare: boolean): Promise<Response> {
  const a = await approvalQueue(c.env).get(c.req.param("id")!);
  const n = Number(c.req.param("n"));
  if (!a || a.scope !== CAMPAIGN_SCOPE || !mayRead(c.get("user"), a) || !Number.isInteger(n)) return apiError(404, "approval.unknown", "No such approval.");
  const payload = (await toShell(c.env, a, c.get("user"))).approval.payload as { samples?: { message: { html?: string; bareHtml?: string } | null }[]; business?: { name: string; address: string } | null };
  const message = payload.samples?.[n]?.message;
  const html = bare ? message?.bareHtml : message?.html;
  if (html === undefined || !payload.business) return apiError(404, "email.unknown", "This campaign has no HTML version.");
  const base = `/api/approvals/${a.approvalId}/email-images/`;
  const exp = Date.now() + PREVIEW_LINK_TTL_MS;
  const frame = await emailFrame(emailDocument(html, { business: payload.business, marketing: true, unsubscribeUrl: "standin" }, bare), new URL(c.req.url).origin + base, async (assetId) => `${base}${assetId}?t=${await signImageLink(c.env, "e", a.approvalId, assetId, exp)}`);
  return new Response(frame.body, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "x-content-type-options": "nosniff",
      "content-security-policy": frame.csp,
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
    },
  });
}

route("GET", "/approvals/:id/email/:n", ANY_ROLE, (c) => campaignEmail(c, false));
route("GET", "/approvals/:id/email/:n/bare", ANY_ROLE, (c) => campaignEmail(c, true));

// The images of that frame: no session cookie (a sandboxed frame sends
// none), so the signed link is the permission, for one ticket and one
// image, 15 minutes. Only an image the campaign froze is served.
route("GET", "/approvals/:id/email-images/:assetId", "public", async (c) => {
  const id = c.req.param("id")!;
  if (!UUID.test(id) || !(await verifyImageLink(c.env, "e", id, c.req.param("assetId")!, c.req.query("t")))) return badLink();
  const a = await approvalQueue(c.env).get(id);
  return previewImage(c, a && a.scope === CAMPAIGN_SCOPE ? ((a.request as { images?: PageAsset[] }).images ?? []) : null);
});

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
// resolveChannel, as the campaign card's channelConnected): "plugin:<name>"
// for the provider plugin an Owner picked, "cloudflare-email", "test-email"
// on a test deploy, or null when no email can be sent.
const emailCarrier = async (env: KernelEnv): Promise<string | null> => {
  const r = await resolveChannel(env, "email");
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

// Consent (issue #157). The Owner's expiry periods for implied consent, and
// per contact: the consent each channel relies on now, and the kernel-only
// writes (express consent a person gave the team directly, or a withdrawal).
route("GET", "/settings/consent", ANY_ROLE, async (c) => c.json({ settings: await consentSettings(c.env) }));

route("POST", "/settings/consent", OWNER, async (c) => {
  try {
    return c.json({ settings: await setConsentSettings(c.env, c.get("body"), c.get("user").id) });
  } catch (err) {
    if (err instanceof ConsentInputError) return apiError(400, "input.invalid", err.message);
    throw err;
  }
});

// The default country calling code (issue #183): the country a phone number
// written without + or 00 belongs to. Anyone may read it; an Owner sets it.
// Without one, such a number is not an SMS address (docs/kernel.md section 17).
route("GET", "/settings/phone", ANY_ROLE, async (c) => c.json({ settings: await phoneSettings(c.env) }));

route("POST", "/settings/phone", OWNER, async (c) => {
  try {
    return c.json({ settings: await setPhoneSettings(c.env, c.get("body"), c.get("user").id) });
  } catch (err) {
    if (err instanceof PhoneSettingsError) return apiError(400, "input.invalid", err.message);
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

// `consent` is the decision a send relies on. `stops` (issue #218, for the
// contact's page) is what else the page shows per channel: the stop on
// record, with how it was made and who recorded it; the suppression list's
// entries for the contact's address there, in the kernel's words; and
// `noAddress`, why the contact has no address on the channel that "agreed"
// could be recorded for (consent.ts noAddressFor), or null when it has one.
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
  const stopsOn = async (channel: Channel) => {
    const address = channel === "email" ? contact.email : contact.phone;
    const [withdrawal, entries, noAddress] = await Promise.all([standingStop(c.env, id, channel), address ? suppressionsFor(c.env, channel, address) : [], noAddressFor(c.env, channel, address)]);
    return { withdrawal, suppressions: entries.map((e) => ({ ...(owner ? { id: e.id } : {}), reason: e.reason, text: suppressedText(e.reason, channel), since: e.since })), noAddress };
  };
  const [email, sms, emailStops, smsStops] = await Promise.all([consentFor(c.env, id, "email"), consentFor(c.env, id, "sms"), stopsOn("email"), stopsOn("sms")]);
  return c.json({ consent: { marketing: { email, sms } }, stops: { email: emailStops, sms: smsStops } });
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
  const list = await listSuppressions(c.env, address === undefined ? {} : { address });
  // Each with the kernel's sentence for its reason (issue #218), the one a
  // contact's page shows too.
  return c.json({ suppressions: list.map((s) => ({ ...s, text: suppressedText(s.reason, s.channel) })) });
});

route("DELETE", "/suppressions/:id", OWNER, async (c) => {
  const done = await removeSuppression(c.env, c.req.param("id")!, c.get("user").id);
  return done ? c.json({ ok: true }) : apiError(404, "suppression.unknown", "No such entry on the suppression list.");
});

const providerEndpoint = (env: Parameters<typeof publicOrigin>[0], p: string) => {
  const o = publicOrigin(env);
  return o ? `${o}${PROVIDER_PATH}${p}` : null;
};
// Issue #155: installed provider plugins that describe delivery callbacks.
const callbackPlugins = async (env: Parameters<typeof installedPlugins>[0]) => (await installedPlugins(env)).filter((p) => p.manifest.provider?.events).map((p) => p.name);
const UNKNOWN_PROVIDER = "No such provider: generic, or an installed provider plugin that describes delivery callbacks.";

route("GET", "/settings/provider-events", OWNER, async (c) =>
  c.json({ providers: [...(await providerStatus(c.env)), ...(await pluginEventsStatus(c.env, await callbackPlugins(c.env)))].map((p) => ({ ...p, endpoint: providerEndpoint(c.env, p.provider) })) }),
);

// Creates or replaces the secret. It is in this answer only; the vault
// keeps it encrypted and no route shows it again. For a provider plugin
// (issue #155) the Owner may paste the secret the provider made instead
// (`{ secret }`); the answer then does not repeat it.
route("POST", "/settings/provider-events/:name/secret", OWNER, async (c) => {
  const p = c.req.param("name")!;
  if (isProvider(p)) return c.json({ provider: p, secret: await rotateProviderSecret(c.env, p, c.get("user").id), endpoint: providerEndpoint(c.env, p) });
  if (!(await callbackPlugins(c.env)).includes(p)) return apiError(404, "provider.unknown", UNKNOWN_PROVIDER);
  const body = (c.get("body") ?? {}) as Record<string, unknown>;
  for (const k of Object.keys(body)) if (k !== "secret") return apiError(400, "input.invalid", `unknown field ${k}`);
  try {
    const made = await setPluginEventsSecret(c.env, p, body.secret, c.get("user").id);
    return c.json({ provider: p, ...(made !== null ? { secret: made } : {}), endpoint: providerEndpoint(c.env, p) });
  } catch (err) {
    if (err instanceof VaultInputError) return apiError(400, "input.invalid", err.message);
    throw err;
  }
});

route("DELETE", "/settings/provider-events/:name/secret", OWNER, async (c) => {
  const p = c.req.param("name")!;
  if (isProvider(p)) return c.json({ ok: await deleteProviderSecret(c.env, p) });
  if (!(await callbackPlugins(c.env)).includes(p)) return apiError(404, "provider.unknown", UNKNOWN_PROVIDER);
  return c.json({ ok: await deletePluginEventsSecret(c.env, p) });
});

// Issue #155: which provider carries each channel. Anyone may read it; an
// Owner picks (`{ channel, plugin, sender? }`, plugin null for the kernel's
// default). Only an installed provider plugin for that channel can be picked.
// A provider's host and what it sends come from manifest.json, which only
// an Owner reads (issue #61), so other roles get the names only.
route("GET", "/settings/channels", ANY_ROLE, async (c) => {
  const channels = await channelSettings(c.env, await installedPlugins(c.env));
  if (c.get("user").role === "owner") return c.json({ channels });
  return c.json({ channels: channels.map((ch) => ({ ...ch, providers: ch.providers.map((p) => ({ plugin: p.plugin, displayName: p.displayName })) })) });
});

route("POST", "/settings/channels", OWNER, async (c) => {
  try {
    await setChannelChoice(c.env, (c.get("body") ?? {}) as Record<string, unknown>, { userId: c.get("user").id });
    return c.json({ channels: await channelSettings(c.env, await installedPlugins(c.env)) });
  } catch (err) {
    if (err instanceof ChannelSettingsError) return apiError(400, "input.invalid", err.message);
    throw err;
  }
});

// The sign-in preview of a page waiting for sign-off: the stored document,
// with only its image URLs changed to capability links (below), under the
// preview CSP. Whoever may read the ticket may see it.
route("GET", "/pages/preview/:ticketId", ANY_ROLE, async (c) => {
  const a = await approvalQueue(c.env).get(c.req.param("ticketId")!);
  if (!a || a.scope !== PUBLISH_SCOPE || !mayRead(c.get("user"), a)) return apiError(404, "preview.unknown", "No such page preview.");
  const page = (a.request as { page: PreparedPage }).page;
  return previewResponse(c.env, { kind: "t", id: a.approvalId, document: page.document, pageUrl: page.url, appOrigin: new URL(c.req.url).origin });
});

// A one-hour draft preview (PAGES.check): the person who ran the action, or an Owner.
route("GET", "/pages/preview/p/:previewId", ANY_ROLE, async (c) => {
  const user = c.get("user");
  const p = await draftPreview(c.env, c.req.param("previewId")!);
  if (!p || (p.createdBy !== user.id && user.role !== "owner")) return apiError(404, "preview.unknown", "No such page preview, or it has expired.");
  return previewResponse(c.env, { kind: "p", id: p.id, document: p.document, pageUrl: p.url, appOrigin: new URL(c.req.url).origin });
});

// Preview images. A sandboxed preview has an opaque origin and may not send
// the session cookie with its image requests, so these need none: the link
// itself is the permission, signed for one preview and one asset, valid 15
// minutes. Only an asset the previewed page uses is served.
async function previewImage(c: C, assets: PageAsset[] | null): Promise<Response> {
  const assetId = c.req.param("assetId")!;
  if (!assets || !assets.some((x) => x.assetId === assetId)) return apiError(404, "asset.unknown", "No such image on this preview.");
  const asset = await getAsset(c.env, assetId);
  if (!asset) return apiError(404, "asset.unknown", "No such image on this preview.");
  return new Response(asset.bytes, {
    headers: {
      "content-type": asset.contentType,
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "cache-control": "private, no-store",
    },
  });
}

const badLink = () => apiError(403, "preview.link", "This image link is not valid for this preview, or it has expired. Reload the preview.");

route("GET", "/pages/preview/:ticketId/a/:assetId", "public", async (c) => {
  const id = c.req.param("ticketId")!;
  if (!UUID.test(id) || !(await verifyImageLink(c.env, "t", id, c.req.param("assetId")!, c.req.query("t")))) return badLink();
  const a = await approvalQueue(c.env).get(id);
  return previewImage(c, a && a.scope === PUBLISH_SCOPE ? (a.request as { page: PreparedPage }).page.assets : null);
});

route("GET", "/pages/preview/p/:previewId/a/:assetId", "public", async (c) => {
  const id = c.req.param("previewId")!;
  if (!UUID.test(id) || !(await verifyImageLink(c.env, "p", id, c.req.param("assetId")!, c.req.query("t")))) return badLink();
  return previewImage(c, (await draftPreview(c.env, id))?.assets ?? null);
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
  const ok = await revokeMcpToken(c.env, c.req.param("id")!);
  return ok ? c.json({ ok: true }) : apiError(404, "token.unknown", "No active token with this id.");
});

api.all("*", () => apiError(404, "route.unknown", "No such route."));

api.onError((err) => {
  console.error(err);
  return apiError(500, "internal", "Something went wrong.");
});

export default api;
