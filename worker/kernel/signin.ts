// Sign-in with outside providers (issue #375, docs/kernel.md section 37).
// Part of identity: only identity.ts, this file and the API routes that call
// it know that providers exist. Everything else sees a user and a session.
//
// A provider is data an Owner adds in Settings, never code:
//   - { kind: "oidc", issuer }: any OpenID Connect provider. Its addresses
//     and keys come from the issuer's discovery document; the ID token is
//     checked (signature against the issuer's keys, issuer, audience, expiry
//     and nonce).
//   - { kind: "oauth2", authorizeUrl, tokenUrl, userUrl, field names }: a
//     provider that is plain OAuth 2.0. The account's id and its confirmed
//     emails are read from the addresses and fields the Owner gives.
// GitHub, Google and Microsoft are presets of these (PRESETS), nothing more.
// The client secret is in the vault (vault.ts, owner "_kernel"); the client
// id is not secret and is kept with the provider.
//
// Still invite-only: a provider sign-in reaches only a person the Owner
// added. Matching is by a linked account's subject id first, then by a
// confirmed email of the account equal to the person's email. Anything else,
// and every check that fails, gets one plain refusal.
//
// The flow is the authorization code grant with PKCE (S256). `state`, the
// OpenID Connect `nonce`, the PKCE verifier, what the flow is for (sign in,
// link, accept an invite, recover an Owner), for whom and until when are
// sealed (AES-GCM, sealFlow) into a short-lived HttpOnly cookie (SameSite=Lax,
// so it comes back on the provider's redirect; the session cookie is Strict
// and does not). Nothing is stored before the provider answers; the callback
// writes the hash of the state to signin_used, so a replayed one is refused.
// The callback address is on the app host (callbackUrl, APP_HOST). The provider's tokens
// are used once and never stored.
import { database } from "./schema.ts";
import type { KernelEnv } from "./env.ts";
import { appUrl, sha256 } from "./env.ts";
import { b64, beginAttempt, getUser, limitByIp, listUsers, normalizeEmail, passwordProblem, randomToken, refuse, sameSecret, storePassword, unb64, type Refused, type User } from "./identity.ts";
import { OAuthCallError, oauthCall, plainHttps, tokenRequest } from "./oauth.ts";
import { recordKernelActivity } from "./kernel-activity.ts";
import { notifyUsers } from "./team.ts";
import { checkSecret, deleteSecret, listSecrets, putSecret, readSecret, VaultInputError } from "./vault.ts";

export type ProviderKind = "oidc" | "oauth2";
export type ProviderConfig = {
  kind: ProviderKind;
  // Separated by spaces. Empty: "openid email" for OpenID Connect, none for OAuth 2.0.
  scopes?: string;
  // How the client id and secret go to the token address: in the form (the
  // default) or as HTTP Basic.
  clientAuth?: "body" | "basic";
  // oidc
  issuer?: string;
  // oauth2
  authorizeUrl?: string;
  tokenUrl?: string;
  userUrl?: string;
  subjectField?: string;
  emailField?: string;
  emailVerifiedField?: string;
  emailsUrl?: string;
  emailsAddressField?: string;
  emailsVerifiedField?: string;
};
type ConfigKey = Exclude<keyof ProviderConfig, "kind">;

// The Settings form, as data: the shell draws one generic form from it.
export type ConfigField = { key: ConfigKey; kinds: ProviderKind[]; label: string; help: string; required?: boolean; options?: { value: string; label: string }[] };
export const CONFIG_FIELDS: readonly ConfigField[] = [
  {
    key: "issuer",
    kinds: ["oidc"],
    label: "Issuer address",
    help: "The provider's OpenID Connect issuer, for example https://accounts.example.com. Its settings are read from this address followed by /.well-known/openid-configuration.",
    required: true,
  },
  { key: "authorizeUrl", kinds: ["oauth2"], label: "Sign-in page address", help: "Where a person is sent to sign in with the provider (its authorization endpoint).", required: true },
  { key: "tokenUrl", kinds: ["oauth2"], label: "Token address", help: "Where the code from the sign-in is exchanged for a token (its token endpoint).", required: true },
  { key: "userUrl", kinds: ["oauth2"], label: "Account details address", help: "Answers with the signed-in account's details as JSON.", required: true },
  { key: "subjectField", kinds: ["oauth2"], label: "Account id field", help: "The field of the account details that never changes, for example id. Dots reach into nested fields.", required: true },
  { key: "emailField", kinds: ["oauth2"], label: "Email field", help: "Optional. The account details' email field." },
  {
    key: "emailVerifiedField",
    kinds: ["oauth2"],
    label: "Email confirmed field",
    help: "Optional. The field that is true when the provider has confirmed the email. Without it the email is never used to find a person; they link the account from their Profile instead.",
  },
  { key: "emailsUrl", kinds: ["oauth2"], label: "Email list address", help: "Optional. Answers with a list of the account's emails." },
  { key: "emailsAddressField", kinds: ["oauth2"], label: "Email field in the list", help: "Needed with the email list address, for example email." },
  { key: "emailsVerifiedField", kinds: ["oauth2"], label: "Confirmed field in the list", help: "Needed with the email list address: the field that is true for a confirmed email, for example verified." },
  { key: "scopes", kinds: ["oidc", "oauth2"], label: "Scopes", help: "Optional, separated by spaces. Left empty: openid email for OpenID Connect." },
  {
    key: "clientAuth",
    kinds: ["oidc", "oauth2"],
    label: "How the secret is sent",
    help: "Most providers take either. Change it only if the provider asks for one.",
    options: [
      { value: "body", label: "In the form (client_secret_post)" },
      { value: "basic", label: "As HTTP Basic (client_secret_basic)" },
    ],
  },
];

// Starting points for the Settings form. Data only: each is one of the two
// kinds above with its addresses filled in. `trustEmails`: where the setting
// "Trust this provider's confirmed emails" starts. `custom`: a blank starting
// point.
export type Preset = { id: string; label: string; config: ProviderConfig; trustEmails: boolean; custom?: boolean; note: string };
export const PRESETS: readonly Preset[] = [
  {
    id: "github",
    label: "GitHub",
    config: {
      kind: "oauth2",
      authorizeUrl: "https://github.com/login/oauth/authorize",
      tokenUrl: "https://github.com/login/oauth/access_token",
      scopes: "read:user user:email",
      userUrl: "https://api.github.com/user",
      subjectField: "id",
      emailsUrl: "https://api.github.com/user/emails",
      emailsAddressField: "email",
      emailsVerifiedField: "verified",
    },
    trustEmails: true,
    note: "In GitHub: Settings, Developer settings, OAuth Apps, New OAuth App. Paste the callback address below as the Authorization callback URL, then copy the client ID and a new client secret here.",
  },
  {
    id: "google",
    label: "Google",
    config: { kind: "oidc", issuer: "https://accounts.google.com" },
    trustEmails: true,
    note: "In Google Cloud: APIs and Services, Credentials, Create credentials, OAuth client ID, type Web application. Add the callback address below as an Authorized redirect URI, then copy the client ID and secret here.",
  },
  {
    id: "microsoft",
    label: "Microsoft",
    config: { kind: "oidc", issuer: "https://login.microsoftonline.com/TENANT-ID/v2.0" },
    trustEmails: false,
    note: "In Microsoft Entra: App registrations, New registration, platform Web. Add the callback address below as a Redirect URI and make a client secret. Replace TENANT-ID in the issuer with your Directory (tenant) ID. Microsoft does not say whether an email is confirmed, so its emails are not trusted: people accept their invite with Microsoft, or link it once from their Profile.",
  },
  { id: "oidc", label: "Another OpenID Connect provider", config: { kind: "oidc", issuer: "" }, trustEmails: false, custom: true, note: "Any provider that supports OpenID Connect discovery." },
  { id: "oauth2", label: "Another OAuth 2.0 provider", config: { kind: "oauth2" }, trustEmails: false, custom: true, note: "A provider without OpenID Connect: give its addresses and the fields of its answers." },
];

export class SigninInputError extends Error {
  readonly status: 400 | 404 | 409;
  readonly code: string;
  constructor(message: string, status: 400 | 404 | 409 = 400, code = "input.invalid") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const FIELD_PATH = /^[A-Za-z0-9_$-]{1,64}(?:\.[A-Za-z0-9_$-]{1,64}){0,7}$/;
const SCOPES = /^[\x21\x23-\x5B\x5D-\x7E]{1,200}(?: [\x21\x23-\x5B\x5D-\x7E]{1,200}){0,19}$/;
const ADDRESS_FIELDS: ConfigKey[] = ["issuer", "authorizeUrl", "tokenUrl", "userUrl", "emailsUrl"];
const PATH_FIELDS: ConfigKey[] = ["subjectField", "emailField", "emailVerifiedField", "emailsAddressField", "emailsVerifiedField"];

// The provider's settings, checked. Throws SigninInputError with plain text.
export function checkConfig(input: unknown): ProviderConfig {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new SigninInputError("The provider's settings are missing.");
  const raw = input as Record<string, unknown>;
  const kind = raw.kind;
  if (kind !== "oidc" && kind !== "oauth2") throw new SigninInputError("Choose OpenID Connect or OAuth 2.0.");
  const out: ProviderConfig = { kind };
  for (const f of CONFIG_FIELDS) {
    const v = raw[f.key];
    const given = typeof v === "string" ? v.trim() : v === undefined || v === null ? "" : null;
    if (given === null) throw new SigninInputError(`${f.label} must be text.`);
    if (!f.kinds.includes(kind)) continue;
    if (given === "") {
      if (f.required) throw new SigninInputError(`${f.label} is required.`);
      continue;
    }
    if (ADDRESS_FIELDS.includes(f.key) && !plainHttps(given)) throw new SigninInputError(`${f.label} must be an https address without a port.`);
    if (PATH_FIELDS.includes(f.key) && !FIELD_PATH.test(given)) throw new SigninInputError(`${f.label} must be a field name, with dots for nested fields.`);
    if (f.key === "scopes" && !SCOPES.test(given)) throw new SigninInputError("Scopes must be words separated by single spaces.");
    if (f.options && !f.options.some((o) => o.value === given)) throw new SigninInputError(`${f.label}: choose one of the options.`);
    (out as Record<string, string>)[f.key] = given;
  }
  if (out.emailsUrl && (!out.emailsAddressField || !out.emailsVerifiedField)) throw new SigninInputError("With an email list address, give the email field and the confirmed field in the list.");
  return out;
}

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------

type ProviderRow = { id: string; label: string; config: string; client_id: string; trust_emails: number; enabled: number; updated_at: string; updated_by: string };
// `trustEmails`: a confirmed email of an account that is linked to nobody
// finds the person with that email (who has no link to this provider). Off:
// only linked accounts sign in.
export type Provider = { id: string; label: string; config: ProviderConfig; clientId: string; trustEmails: boolean; enabled: boolean; updatedAt: string };
const toProvider = (r: ProviderRow): Provider => ({
  id: r.id,
  label: r.label,
  config: JSON.parse(r.config) as ProviderConfig,
  clientId: r.client_id,
  trustEmails: r.trust_emails === 1,
  enabled: r.enabled === 1,
  updatedAt: r.updated_at,
});

// The settings that say who an account is or where it is asked: changing
// one makes every link to the provider meaningless, so the links go and the
// secret is entered again.
const IDENTITY_KEYS: (keyof ProviderConfig)[] = ["kind", "issuer", "authorizeUrl", "tokenUrl", "userUrl", "subjectField", "emailField", "emailVerifiedField", "emailsUrl", "emailsAddressField", "emailsVerifiedField"];
const identityChanged = (a: ProviderConfig, b: ProviderConfig) => IDENTITY_KEYS.some((k) => (a[k] ?? "") !== (b[k] ?? ""));

const VAULT_OWNER = "_kernel";
const vaultName = (id: string) => `signin:${id}`;
const PROVIDER_ID = /^[a-z][a-z0-9-]{1,39}$/;

// The callback address a provider sends the person back to, on the app host
// (env.ts appUrl, APP_HOST), so it is the same whichever host the request
// came in on. `from`: the request being answered (its port, when it is on
// the app host: local dev and the tests). Null without a usable APP_HOST:
// then no provider can be used (providersAvailable).
export const callbackPath = (id: string) => `/api/signin/${id}/callback`;
export const callbackUrl = (env: Pick<KernelEnv, "APP_HOST">, id: string, from?: Request | URL | string) => appUrl(env, callbackPath(id), from);
export const providersAvailable = (env: Pick<KernelEnv, "APP_HOST">) => appUrl(env, "/") !== null;

async function providerRow(env: KernelEnv, id: string): Promise<ProviderRow | null> {
  if (!PROVIDER_ID.test(id)) return null;
  const db = await database(env);
  return db.prepare("SELECT * FROM signin_providers WHERE id = ?").bind(id).first<ProviderRow>();
}

// Every provider with whether its secret is set and how many people linked
// it. For an Owner; never the secret.
export async function listProviders(env: KernelEnv): Promise<(Provider & { secretSet: boolean; linked: number })[]> {
  const db = await database(env);
  const rows = (await db.prepare("SELECT p.*, (SELECT COUNT(*) FROM user_logins l WHERE l.provider_id = p.id) AS linked FROM signin_providers p ORDER BY p.label, p.id").all<ProviderRow & { linked: number }>()).results;
  const secrets = new Set((await listSecrets(env, VAULT_OWNER)).map((s) => s.name));
  return rows.map((r) => ({ ...toProvider(r), secretSet: secrets.has(vaultName(r.id)), linked: r.linked }));
}

// The providers a person can use: enabled, with a secret. Id and label only.
// None while there is no app host to come back to.
export async function enabledProviders(env: KernelEnv): Promise<{ id: string; label: string }[]> {
  if (!providersAvailable(env)) return [];
  return (await listProviders(env)).filter((p) => p.enabled && p.secretSet).map((p) => ({ id: p.id, label: p.label }));
}

function checkLabel(label: unknown): string {
  if (typeof label !== "string" || label.trim() === "" || label.trim().length > 60) throw new SigninInputError("A name of 1 to 60 characters is required.");
  if (/[\p{Cc}\p{Cf}]/u.test(label)) throw new SigninInputError("The name has a hidden character.");
  return label.trim();
}
function checkClientId(v: unknown): string {
  if (typeof v !== "string" || v.trim() === "") throw new SigninInputError("The client ID is required.");
  try {
    checkSecret(v.trim());
  } catch (err) {
    if (err instanceof VaultInputError) throw new SigninInputError(`The client ID: ${err.message}`);
    throw err;
  }
  return v.trim();
}
function checkClientSecret(v: unknown): string {
  try {
    checkSecret(v);
  } catch (err) {
    if (err instanceof VaultInputError) throw new SigninInputError(`The client secret: ${err.message}`);
    throw err;
  }
  return v;
}

// The SQL for "this person still has a way to sign in" without the provider
// bound as the next `?`: a password while password sign-in is allowed, or a
// link to another enabled provider. `passwords: "off"` asks as if password
// sign-in were off.
const PASSWORDS_ON = "COALESCE((SELECT passwords FROM signin_settings WHERE id = 1), 1) = 1";
const wayIn = (u: string, passwords: "current" | "off" = "current") =>
  `(${passwords === "current" ? `(${PASSWORDS_ON} AND ${u}.pw_hash IS NOT NULL) OR ` : ""}EXISTS (SELECT 1 FROM user_logins l JOIN signin_providers p ON p.id = l.provider_id WHERE l.user_id = ${u}.id AND p.enabled = 1 AND l.provider_id <> ?))`;
// Some active Owner would have no way in (the provider bound as the next `?`).
const OWNER_LEFT_OUT = (passwords: "current" | "off" = "current") =>
  `EXISTS (SELECT 1 FROM users u WHERE u.role = 'owner' AND u.joined_at IS NOT NULL AND u.disabled_at IS NULL AND NOT ${wayIn("u", passwords)})`;
const LOCKOUT = "This would leave an Owner with no way to sign in. Link another provider to every Owner first, or allow password sign-in.";

// A person who has joined and has no way in left, even one paused: no
// password while password sign-in is allowed, and no link to any provider (a
// link to a provider that is turned off still counts; it works again when the
// provider is turned on). The table is `users`.
const STRANDED = `users.joined_at IS NOT NULL AND NOT ((${PASSWORDS_ON} AND users.pw_hash IS NOT NULL) OR EXISTS (SELECT 1 FROM user_logins l WHERE l.user_id = users.id))`;

// Run after anything that can take a way in away (removing a provider,
// changing who its accounts are, turning password sign-in off): such people
// stop being joined, so they are invited again (the Owner makes them a new
// invite code, Team), and their sessions and MCP tokens end, so nothing of
// theirs comes back when they join again. The same answer whenever it runs.
function strandedCleanup(db: D1Database, now: string): D1PreparedStatement[] {
  return [
    db.prepare(`DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE ${STRANDED})`),
    db.prepare(`UPDATE mcp_tokens SET revoked_at = ? WHERE revoked_at IS NULL AND user_id IN (SELECT id FROM users WHERE ${STRANDED})`).bind(now),
    db.prepare(`UPDATE users SET joined_at = NULL WHERE ${STRANDED}`),
  ];
}

// Who would have no way in if password sign-in were turned off: shown
// before the switch is turned off.
export async function strandedIfPasswordsOff(env: KernelEnv): Promise<{ id: string; name: string; email: string; role: string }[]> {
  const db = await database(env);
  return (
    await db
      .prepare(
        "SELECT id, name, email, role FROM users WHERE joined_at IS NOT NULL AND disabled_at IS NULL AND NOT EXISTS (SELECT 1 FROM user_logins l WHERE l.user_id = users.id) ORDER BY role, email",
      )
      .all<{ id: string; name: string; email: string; role: string }>()
  ).results;
}

function slug(label: string): string {
  const s = label
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return /^[a-z]/.test(s) && s.length >= 2 ? s : `p-${s || "signin"}`.slice(0, 32);
}

function checkTrust(v: unknown): boolean {
  if (typeof v !== "boolean") throw new SigninInputError("Trusting the provider's confirmed emails must be on or off.");
  return v;
}

// A provider decides who can sign in, so adding one, changing one or
// trusting its emails is seen: a line in Activity and a notice to the other
// Owners (a change nobody expected may be an Owner's session in other hands).
async function providerNews(env: KernelEnv, by: User, title: string, detail: string): Promise<void> {
  const others = (await listUsers(env, { roles: ["owner"] })).filter((u) => u.active && u.id !== by.id).map((u) => u.id);
  await notifyUsers(env, "core", others, { title, body: `${by.email}: ${detail} If nobody expected this, check Settings, Sign-in.`, link: "#/settings/signin" });
  await recordKernelActivity(env, { title, message: detail, startedBy: by.id });
}

// Adds a provider. The secret goes to the vault.
export async function addProvider(env: KernelEnv, by: User, input: Record<string, unknown>): Promise<Provider> {
  const label = checkLabel(input.label);
  const config = checkConfig(input.config);
  const clientId = checkClientId(input.clientId);
  const secret = checkClientSecret(input.clientSecret);
  const trust = input.trustEmails === undefined ? false : checkTrust(input.trustEmails);
  const enabled = input.enabled === undefined ? true : input.enabled === true;
  const db = await database(env);
  const insert = (id: string) =>
    db
      .prepare("INSERT INTO signin_providers (id, label, config, client_id, trust_emails, enabled, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING")
      .bind(id, label, JSON.stringify(config), clientId, trust ? 1 : 0, enabled ? 1 : 0, new Date().toISOString(), by.id)
      .run();
  // A short name the Owner chose is the id as it is (it is in the callback
  // address they give the provider); without one it comes from the name.
  if (input.id !== undefined && input.id !== "") {
    if (typeof input.id !== "string" || !PROVIDER_ID.test(input.id)) throw new SigninInputError("The short name must be 2 to 40 lowercase letters, digits and dashes, starting with a letter.");
    if ((await insert(input.id)).meta.changes !== 1) throw new SigninInputError("Another provider has this short name.", 409, "signin.exists");
    return added(input.id);
  }
  const base = slug(label);
  for (let n = 1; n < 50; n++) {
    const id = n === 1 ? base : `${base}-${n}`;
    if ((await insert(id)).meta.changes === 1) return added(id);
  }
  throw new SigninInputError("Too many providers with this name.", 409, "signin.exists");

  async function added(id: string): Promise<Provider> {
    await putSecret(env, VAULT_OWNER, vaultName(id), secret, { userId: by.id });
    const p = toProvider((await providerRow(env, id))!);
    await providerNews(env, by, "A sign-in provider was added", `Sign-in provider ${p.label} was added${trust ? ", trusting its confirmed emails" : ""}.`);
    return p;
  }
}

// Changes a provider. Only what is given changes; a secret left out stays.
// A change to who its accounts are or where they are asked (IDENTITY_KEYS)
// ends every link to it and needs the client secret again; people left with
// no way in are invited again (strandedCleanup). Turning it off or such a
// change is refused when an Owner would have no way in.
export async function updateProvider(env: KernelEnv, by: User, id: string, input: Record<string, unknown>): Promise<Provider & { unlinked: number }> {
  const row = await providerRow(env, id);
  if (!row) throw new SigninInputError("No sign-in provider with this id.", 404, "signin.unknown");
  const before = JSON.parse(row.config) as ProviderConfig;
  const label = input.label === undefined ? row.label : checkLabel(input.label);
  const config = input.config === undefined ? before : checkConfig(input.config);
  const clientId = input.clientId === undefined ? row.client_id : checkClientId(input.clientId);
  const secret = input.clientSecret === undefined || input.clientSecret === "" ? null : checkClientSecret(input.clientSecret);
  const trust = input.trustEmails === undefined ? row.trust_emails === 1 : checkTrust(input.trustEmails);
  if (input.enabled !== undefined && typeof input.enabled !== "boolean") throw new SigninInputError("enabled must be true or false.");
  const enabled = input.enabled === undefined ? row.enabled === 1 : input.enabled;
  const relink = identityChanged(before, config);
  if (relink && secret === null) {
    throw new SigninInputError("Changing the provider's kind, addresses or account fields ends every link to it: enter the client secret again to confirm.", 400, "signin.secret_again");
  }
  const db = await database(env);
  const now = new Date().toISOString();
  // The links go only with the change itself, in the same batch: the
  // provider's row carries this change's time and author only if the
  // guarded update went in.
  const changed = "EXISTS (SELECT 1 FROM signin_providers WHERE id = ? AND updated_at = ? AND updated_by = ?)";
  const [r, links] = await db.batch([
    db
      .prepare(`UPDATE signin_providers SET label = ?, config = ?, client_id = ?, trust_emails = ?, enabled = ?, updated_at = ?, updated_by = ? WHERE id = ? AND ((? = 1 AND ? = 0) OR NOT ${OWNER_LEFT_OUT()})`)
      .bind(label, JSON.stringify(config), clientId, trust ? 1 : 0, enabled ? 1 : 0, now, by.id, id, enabled ? 1 : 0, relink ? 1 : 0, id),
    db.prepare(`DELETE FROM user_logins WHERE provider_id = ? AND ? = 1 AND ${changed}`).bind(id, relink ? 1 : 0, id, now, by.id),
    ...(relink ? strandedCleanup(db, now) : []),
  ]);
  if (r.meta.changes !== 1) throw new SigninInputError(LOCKOUT, 409, "signin.owner_lockout");
  if (secret !== null) await putSecret(env, VAULT_OWNER, vaultName(id), secret, { userId: by.id });
  const p = toProvider((await providerRow(env, id))!);
  const what = [
    trust && row.trust_emails !== 1 ? "now trusts its confirmed emails" : null,
    !trust && row.trust_emails === 1 ? "no longer trusts its confirmed emails" : null,
    relink ? `has new account settings, and its ${links.meta.changes} link(s) were ended` : null,
    enabled !== (row.enabled === 1) ? (enabled ? "was turned on" : "was turned off") : null,
    label !== row.label ? `was renamed from ${row.label}` : null,
    clientId !== row.client_id || secret !== null ? "has a new client id or secret" : null,
  ].filter((w): w is string => w !== null);
  const detail = what.length ? `Sign-in provider ${p.label} ${what.join("; ")}.` : `Sign-in provider ${p.label} was changed.`;
  await providerNews(env, by, trust && row.trust_emails !== 1 ? "A sign-in provider now trusts its emails" : "A sign-in provider was changed", detail);
  return { ...p, unlinked: links.meta.changes };
}

// Removes a provider, every link to it and its secret. People left with no
// way to sign in are invited again, without their sessions and MCP tokens
// (strandedCleanup). Refused when an Owner would have no way in.
export async function removeProvider(env: KernelEnv, id: string): Promise<{ unlinked: number }> {
  const row = await providerRow(env, id);
  if (!row) throw new SigninInputError("No sign-in provider with this id.", 404, "signin.unknown");
  const db = await database(env);
  const gone = "NOT EXISTS (SELECT 1 FROM signin_providers WHERE id = ?)";
  const [del, links] = await db.batch([
    db.prepare(`DELETE FROM signin_providers WHERE id = ? AND NOT ${OWNER_LEFT_OUT()}`).bind(id, id),
    db.prepare(`DELETE FROM user_logins WHERE provider_id = ? AND ${gone}`).bind(id, id),
    ...strandedCleanup(db, new Date().toISOString()),
  ]);
  if (del.meta.changes !== 1) throw new SigninInputError(LOCKOUT, 409, "signin.owner_lockout");
  await deleteSecret(env, VAULT_OWNER, vaultName(id));
  return { unlinked: links.meta.changes };
}

// ---------------------------------------------------------------------------
// The password switch
// ---------------------------------------------------------------------------

export async function signinSettings(env: KernelEnv): Promise<{ passwords: boolean }> {
  const db = await database(env);
  const row = await db.prepare("SELECT passwords FROM signin_settings WHERE id = 1").first<{ passwords: number }>();
  return { passwords: row ? row.passwords === 1 : true };
}

// Turning password sign-in off is refused unless every active Owner has a
// link to an enabled provider, checked in the same statement. Turned off,
// everyone else without a link (strandedIfPasswordsOff, shown first) is
// invited again, without their sessions and MCP tokens.
export async function setPasswords(env: KernelEnv, by: User, on: boolean): Promise<{ passwords: boolean }> {
  const db = await database(env);
  const now = new Date().toISOString();
  const [r] = await db.batch([
    db
      .prepare(
        `INSERT INTO signin_settings (id, passwords, updated_at, updated_by) SELECT 1, ?, ?, ? WHERE ? = 1 OR NOT ${OWNER_LEFT_OUT("off")}
         ON CONFLICT (id) DO UPDATE SET passwords = excluded.passwords, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      )
      .bind(on ? 1 : 0, now, by.id, on ? 1 : 0, ""),
    ...strandedCleanup(db, now),
  ]);
  if (r.meta.changes !== 1) throw new SigninInputError("Every Owner needs a linked sign-in provider before password sign-in can be turned off. Each Owner links one from their Profile.", 409, "signin.owner_lockout");
  return { passwords: on };
}

// ---------------------------------------------------------------------------
// A person's own links (Profile)
// ---------------------------------------------------------------------------

export type Login = { providerId: string; label: string; email: string | null; linkedAt: string };
export async function myLogins(env: KernelEnv, user: User): Promise<{ hasPassword: boolean; passwords: boolean; logins: Login[]; providers: { id: string; label: string }[] }> {
  const db = await database(env);
  const logins = (await db
    .prepare("SELECT l.provider_id, p.label, l.email, l.linked_at FROM user_logins l JOIN signin_providers p ON p.id = l.provider_id WHERE l.user_id = ? ORDER BY p.label")
    .bind(user.id)
    .all<{ provider_id: string; label: string; email: string | null; linked_at: string }>()).results;
  const pw = await db.prepare("SELECT pw_hash IS NOT NULL AS has FROM users WHERE id = ?").bind(user.id).first<{ has: number }>();
  return {
    hasPassword: pw?.has === 1,
    passwords: (await signinSettings(env)).passwords,
    logins: logins.map((l) => ({ providerId: l.provider_id, label: l.label, email: l.email, linkedAt: l.linked_at })),
    providers: await enabledProviders(env),
  };
}

// Refused when it is the person's only way to sign in, or would leave an
// Owner without one while password sign-in is off (the same check).
export async function unlink(env: KernelEnv, user: User, providerId: string): Promise<void> {
  const db = await database(env);
  const r = await db
    .prepare(`DELETE FROM user_logins WHERE user_id = ? AND provider_id = ? AND EXISTS (SELECT 1 FROM users u WHERE u.id = ? AND ${wayIn("u")})`)
    .bind(user.id, providerId, user.id, providerId)
    .run();
  if (r.meta.changes === 1) return;
  const linked = await db.prepare("SELECT 1 AS x FROM user_logins WHERE user_id = ? AND provider_id = ?").bind(user.id, providerId).first();
  if (!linked) throw new SigninInputError("This provider is not linked to your account.", 404, "signin.not_linked");
  throw new SigninInputError("This is your only way to sign in, so it cannot be removed. Link another provider first.", 409, "signin.last_way");
}

// ---------------------------------------------------------------------------
// The flow
// ---------------------------------------------------------------------------

export type Purpose = "signin" | "link" | "invite" | "recover";
export const FLOW_COOKIE = "__Host-os_signin";
const FLOW_MINUTES = 10;
export const START_MAX_PER_IP = 30;
export const flowCookie = (id: string) => `${FLOW_COOKIE}=${id}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${FLOW_MINUTES * 60}`;
export const clearedFlowCookie = () => `${FLOW_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
export function flowCookieValue(header: string | undefined | null): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === FLOW_COOKIE) return v.join("=") || null;
  }
  return null;
}

const b64url = (bytes: Uint8Array) => b64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
function unb64url(text: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error("not base64url");
  const s = text.replace(/-/g, "+").replace(/_/g, "/");
  return unb64(s + "=".repeat((4 - (s.length % 4)) % 4));
}
const challengeOf = async (verifier: string) => b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));

// A sign-in on its way through the provider. Nothing of it is stored when it
// starts: it is sealed into the flow cookie (AES-GCM under a key derived from
// VAULT_KEY with HKDF, like the backup run key), so starting sign-ins fills
// no table and cannot crowd out anyone else's. The callback opens it; only
// then is one row written (signin_used), to refuse the same one again.
type Flow = { provider: string; purpose: Purpose; state: string; nonce: string; verifier: string; redirectUri: string; userId: string | null; expires: number; next?: string };
const FLOW_INFO = "opensignoff-signin-flow-v1";

async function flowKey(env: KernelEnv): Promise<CryptoKey> {
  const secret = env.VAULT_KEY?.trim();
  if (!secret) throw new FlowError("the vault key (VAULT_KEY) is not configured");
  const base = await crypto.subtle.importKey("raw", unb64(secret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: new TextEncoder().encode(FLOW_INFO) }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

export async function sealFlow(env: KernelEnv, flow: Flow): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(FLOW_INFO) }, await flowKey(env), new TextEncoder().encode(JSON.stringify(flow))));
  return `${b64url(iv)}.${b64url(ct)}`;
}

// The flow in the cookie, or null when it is missing, changed, sealed under
// another key, or past its time.
async function openFlow(env: KernelEnv, sealed: string | null, now: number): Promise<Flow | null> {
  if (!sealed || sealed.length > 4000) return null;
  const [iv, ct, extra] = sealed.split(".");
  if (!iv || !ct || extra !== undefined) return null;
  try {
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64url(iv), additionalData: new TextEncoder().encode(FLOW_INFO) }, await flowKey(env), unb64url(ct));
    const f = JSON.parse(new TextDecoder().decode(plain)) as Flow;
    if (typeof f.expires !== "number" || f.expires <= now) return null;
    return f;
  } catch {
    return null;
  }
}

// Discovery and keys, kept a while per isolate. A failed read is not kept.
const KEEP_MS = 3600_000;
type Discovery = { issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string };
const discoveries = new Map<string, { at: number; value: Discovery }>();
const keySets = new Map<string, { at: number; keys: JsonWebKey[] }>();
// Test-only: forget what was kept (scripts/signin.unit.test.ts).
export function forgetProviderCache(): void {
  discoveries.clear();
  keySets.clear();
}

class FlowError extends Error {}

async function discover(env: KernelEnv, issuer: string): Promise<Discovery> {
  const kept = discoveries.get(issuer);
  if (kept && Date.now() - kept.at < KEEP_MS) return kept.value;
  const res = await oauthCall(env, `${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`, { method: "GET" }, "its discovery address");
  const d = res.body as Record<string, unknown>;
  if (res.status !== 200 || Array.isArray(res.body)) throw new FlowError(`discovery answered ${res.status}`);
  // The discovery document must name the issuer it was read from (OpenID
  // Connect Discovery section 4.3), and every address must be plain https.
  if (d.issuer !== issuer) throw new FlowError("discovery names another issuer");
  for (const k of ["authorization_endpoint", "token_endpoint", "jwks_uri"]) if (typeof d[k] !== "string" || !plainHttps(d[k] as string)) throw new FlowError(`discovery has no https ${k}`);
  const value = { issuer, authorization_endpoint: d.authorization_endpoint as string, token_endpoint: d.token_endpoint as string, jwks_uri: d.jwks_uri as string };
  discoveries.set(issuer, { at: Date.now(), value });
  return value;
}

async function keysOf(env: KernelEnv, uri: string, fresh: boolean): Promise<JsonWebKey[]> {
  const kept = keySets.get(uri);
  if (!fresh && kept && Date.now() - kept.at < KEEP_MS) return kept.keys;
  const res = await oauthCall(env, uri, { method: "GET" }, "its keys address");
  const keys = !Array.isArray(res.body) && Array.isArray(res.body.keys) ? (res.body.keys as JsonWebKey[]).filter((k) => k && typeof k === "object") : null;
  if (res.status !== 200 || !keys) throw new FlowError(`keys answered ${res.status}`);
  keySets.set(uri, { at: Date.now(), keys });
  return keys;
}

type ImportAlg = Parameters<SubtleCrypto["importKey"]>[2];
type VerifyAlg = Parameters<SubtleCrypto["verify"]>[0];
const ALGS: Record<string, { kty: string; import: ImportAlg; verify: VerifyAlg; crv?: string }> = {
  RS256: { kty: "RSA", import: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, verify: { name: "RSASSA-PKCS1-v1_5" } },
  ES256: { kty: "EC", crv: "P-256", import: { name: "ECDSA", namedCurve: "P-256" }, verify: { name: "ECDSA", hash: "SHA-256" } },
};

// Checks an ID token: RS256 or ES256 only (never "none", never a shared
// secret), signed by a key of the issuer's set picked by `kid` (read again
// once when the kid is unknown), then the issuer, the audience (and azp when
// there are several), the expiry and the nonce. The claims, or FlowError.
export async function verifyIdToken(env: KernelEnv, token: string, o: { issuer: string; clientId: string; nonce: string; jwksUri: string; now?: number }): Promise<Record<string, unknown>> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new FlowError("the ID token is not a JWT");
  let header: Record<string, unknown>;
  let claims: Record<string, unknown>;
  let signature: Uint8Array;
  try {
    header = JSON.parse(new TextDecoder().decode(unb64url(parts[0])));
    claims = JSON.parse(new TextDecoder().decode(unb64url(parts[1])));
    signature = unb64url(parts[2]);
  } catch {
    throw new FlowError("the ID token cannot be read");
  }
  const alg = typeof header.alg === "string" && Object.hasOwn(ALGS, header.alg) ? ALGS[header.alg] : null;
  if (!alg) throw new FlowError("the ID token's algorithm is not allowed");
  const kid = typeof header.kid === "string" ? header.kid : null;
  const pick = (keys: JsonWebKey[]) => {
    const fit = keys.filter((k) => k.kty === alg.kty && (!alg.crv || k.crv === alg.crv) && (k.use === undefined || k.use === "sig") && (k.alg === undefined || k.alg === header.alg));
    return kid !== null ? fit.find((k) => (k as { kid?: string }).kid === kid) : fit.length === 1 ? fit[0] : undefined;
  };
  let jwk = pick(await keysOf(env, o.jwksUri, false));
  if (!jwk) jwk = pick(await keysOf(env, o.jwksUri, true));
  if (!jwk) throw new FlowError("no key of the issuer fits the ID token");
  const { kty, n, e, crv, x, y } = jwk;
  let ok = false;
  try {
    const key = await crypto.subtle.importKey("jwk", { kty, n, e, crv, x, y }, alg.import, false, ["verify"]);
    ok = await crypto.subtle.verify(alg.verify, key, signature, new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  } catch {
    ok = false;
  }
  if (!ok) throw new FlowError("the ID token's signature is not valid");
  if (claims.iss !== o.issuer) throw new FlowError("the ID token is from another issuer");
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(o.clientId)) throw new FlowError("the ID token is for another client");
  // With several audiences, azp must name this client (and when given, always).
  if ((aud.length > 1 || claims.azp !== undefined) && claims.azp !== o.clientId) throw new FlowError("the ID token was issued to another client");
  const now = o.now ?? Date.now();
  // One minute's allowance for clocks.
  const SKEW = 60_000;
  if (typeof claims.exp !== "number" || claims.exp * 1000 + SKEW <= now) throw new FlowError("the ID token has expired");
  if (typeof claims.iat !== "number" || claims.iat * 1000 - SKEW > now) throw new FlowError("the ID token has no issue time, or one in the future");
  if (claims.nbf !== undefined && (typeof claims.nbf !== "number" || claims.nbf * 1000 - SKEW > now)) throw new FlowError("the ID token is not valid yet");
  if (typeof claims.nonce !== "string" || !(await sameSecret(claims.nonce, o.nonce))) throw new FlowError("the ID token's nonce does not match");
  if (typeof claims.sub !== "string" || claims.sub === "") throw new FlowError("the ID token has no subject");
  return claims;
}

function fieldOf(value: unknown, path: string): unknown {
  let at: unknown = value;
  for (const k of path.split(".")) {
    if (!at || typeof at !== "object" || Array.isArray(at) || !Object.hasOwn(at, k)) return undefined;
    at = (at as Record<string, unknown>)[k];
  }
  return at;
}

type Identity = { subject: string; emails: string[] };

async function oauth2Identity(env: KernelEnv, c: ProviderConfig, accessToken: string): Promise<Identity> {
  const auth = new Headers({ authorization: `Bearer ${accessToken}` });
  const user = await oauthCall(env, c.userUrl!, { method: "GET", headers: auth }, "its account details address");
  if (user.status !== 200 || Array.isArray(user.body)) throw new FlowError(`account details answered ${user.status}`);
  const sub = fieldOf(user.body, c.subjectField!);
  const subject = typeof sub === "number" && Number.isSafeInteger(sub) ? String(sub) : typeof sub === "string" ? sub : "";
  if (subject === "" || subject.length > 255) throw new FlowError("the account details have no account id");
  const emails: string[] = [];
  if (c.emailField && c.emailVerifiedField && fieldOf(user.body, c.emailVerifiedField) === true) {
    const e = fieldOf(user.body, c.emailField);
    if (typeof e === "string") emails.push(e);
  }
  if (c.emailsUrl) {
    const list = await oauthCall(env, c.emailsUrl, { method: "GET", headers: auth }, "its email list address");
    if (list.status !== 200 || !Array.isArray(list.body)) throw new FlowError(`the email list answered ${list.status}`);
    for (const item of list.body.slice(0, 50)) {
      if (fieldOf(item, c.emailsVerifiedField!) !== true) continue;
      const e = fieldOf(item, c.emailsAddressField!);
      if (typeof e === "string") emails.push(e);
    }
  }
  return { subject, emails };
}


// Where a provider sign-in may return to besides Home (issue #409): only the
// consent page of an AI app (#/authorize/<handle>). Anything else is
// ignored, so the callback never redirects anywhere the app did not name.
export const safeNext = (next: unknown): next is string => typeof next === "string" && /^authorize\/[A-Za-z0-9_-]{16,200}$/.test(next);

const UNAVAILABLE = refuse(503, "signin.unavailable", "This sign-in provider is not available. Try again later, or sign in another way.");

// Starts a flow: the sealed cookie and the provider's address to send the
// browser to. `userId`: the person a link or a recovery is for; for an
// invite, the code names them.
export async function startFlow(
  env: KernelEnv,
  o: { providerId: string; purpose: Purpose; from?: Request | URL | string; ip?: string | null; userId?: string; inviteToken?: unknown; next?: unknown },
): Promise<{ ok: true; url: string; cookie: string } | Refused> {
  // Each start reads the provider and may ask it for its discovery
  // document: at most START_MAX_PER_IP starts per address (an IPv6 one by
  // its /64) in the login window. Nothing is stored, so starts by others
  // never stop this one.
  const limited = await limitByIp(env, "signin-start", o.ip, START_MAX_PER_IP);
  if (!limited.ok) return limited;
  const redirectUri = callbackUrl(env, o.providerId, o.from);
  if (!redirectUri) return UNAVAILABLE;
  const row = await providerRow(env, o.providerId);
  if (!row || row.enabled !== 1) return refuse(404, "signin.unknown", "No sign-in provider with this id.");
  const db = await database(env);
  let userId = o.userId ?? null;
  if (o.purpose === "invite") {
    if (typeof o.inviteToken !== "string" || o.inviteToken === "") return refuse(400, "input.invalid", "The invite code is required.");
    const found = await db
      .prepare("SELECT id FROM users WHERE invite_hash = ? AND invite_expires_at > ? AND joined_at IS NULL AND disabled_at IS NULL")
      .bind(await sha256(o.inviteToken), new Date().toISOString())
      .first<{ id: string }>();
    if (!found) return refuse(403, "invite.invalid", "The invite is not valid or has expired.");
    userId = found.id;
  }
  if (o.purpose !== "signin" && !userId) return refuse(400, "input.invalid", "Nobody to link.");
  const p = toProvider(row);
  let authorize: string;
  try {
    if (!(await readSecret(env, VAULT_OWNER, vaultName(p.id)))) return UNAVAILABLE;
    authorize = p.config.kind === "oidc" ? (await discover(env, p.config.issuer!)).authorization_endpoint : p.config.authorizeUrl!;
  } catch (err) {
    console.error(`sign-in provider ${p.id}: ${err instanceof FlowError || err instanceof OAuthCallError ? err.message : "failed"}`);
    return UNAVAILABLE;
  }
  const state = randomToken();
  const nonce = randomToken();
  const verifier = randomToken();
  let sealed: string;
  try {
    sealed = await sealFlow(env, { provider: p.id, purpose: o.purpose, state, nonce, verifier, redirectUri, userId, expires: Date.now() + FLOW_MINUTES * 60_000, ...(o.purpose === "signin" && safeNext(o.next) ? { next: o.next as string } : {}) });
  } catch (err) {
    if (!(err instanceof FlowError)) throw err;
    console.error(`sign-in provider ${p.id}: ${err.message}`);
    return UNAVAILABLE;
  }
  const url = new URL(authorize);
  const scope = p.config.scopes ?? (p.config.kind === "oidc" ? "openid email" : "");
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", p.clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  if (scope) url.searchParams.set("scope", scope);
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", await challengeOf(verifier));
  url.searchParams.set("code_challenge_method", "S256");
  if (p.config.kind === "oidc") url.searchParams.set("nonce", nonce);
  return { ok: true, url: url.toString(), cookie: flowCookie(sealed) };
}

// How a callback ended. `refused` is the one answer for every failure: an
// unknown person, a disabled one, an unconfirmed email, a wrong state or
// nonce, a used or expired flow, a bad token. `taken`: the account is linked
// to someone else (a link or an invite). `limited`: the login limits.
export type FlowEnd = { ok: true; purpose: Purpose; user: User; next?: string } | { ok: false; purpose: Purpose | null; reason: "refused" | "taken" | "limited"; retryAfter?: number };

// `cookie`: the flow cookie's value, the sealed flow (sealFlow).
export async function finishFlow(env: KernelEnv, o: { providerId: string; params: URLSearchParams; cookie: string | null; ip?: string | null; now?: number }): Promise<FlowEnd> {
  const db = await database(env);
  const flow = await openFlow(env, o.cookie, Date.now());
  const refused = (why: string): FlowEnd => {
    console.error(`sign-in through ${o.providerId} refused: ${why}`);
    return { ok: false, purpose: flow?.purpose ?? null, reason: "refused" };
  };
  // Without a flow this browser started, sealed by this deploy and still in
  // time, nothing is done, and nothing is written or counted (a stranger's
  // callbacks cannot use up the address's sign-in limit).
  if (!flow) return refused("no sign-in was started in this browser, or it expired or was changed");
  const attempt = await beginAttempt(env, { ip: o.ip });
  if (!attempt.ok) return { ok: false, purpose: flow.purpose, reason: "limited", retryAfter: attempt.retryAfter };
  if (flow.provider !== o.providerId) return refused("the callback is for another provider");
  const state = o.params.get("state");
  if (state === null || !(await sameSecret(state, flow.state))) return refused("the state does not match");
  // Used once: the first callback with this state writes its mark, any
  // other (a replayed code, the same cookie again) finds it. Kept until the
  // flow could no longer come back; the cron deletes it after.
  const mark = await db
    .prepare("INSERT INTO signin_used (state_hash, expires_at) VALUES (?, ?) ON CONFLICT (state_hash) DO NOTHING")
    .bind(await sha256(flow.state), new Date(flow.expires).toISOString())
    .run();
  if (mark.meta.changes !== 1) return refused("this sign-in came back already");
  const code = o.params.get("code");
  if (o.params.has("error") || !code) return refused("the provider gave no code");
  const row = await providerRow(env, flow.provider);
  if (!row || row.enabled !== 1) return refused("the provider is gone or turned off");
  const p = toProvider(row);
  let identity: Identity;
  try {
    const secret = await readSecret(env, VAULT_OWNER, vaultName(p.id));
    if (!secret) throw new FlowError("the client secret is not set");
    const d = p.config.kind === "oidc" ? await discover(env, p.config.issuer!) : null;
    const body = await tokenRequest(
      env,
      d ? d.token_endpoint : p.config.tokenUrl!,
      { clientId: p.clientId, clientSecret: secret, clientAuth: p.config.clientAuth },
      { grant_type: "authorization_code", code, redirect_uri: flow.redirectUri, code_verifier: flow.verifier },
    );
    if (d) {
      if (typeof body.id_token !== "string") throw new FlowError("the token address gave no ID token");
      const claims = await verifyIdToken(env, body.id_token, { issuer: d.issuer, clientId: p.clientId, nonce: flow.nonce, jwksUri: d.jwks_uri, now: o.now });
      identity = { subject: claims.sub as string, emails: claims.email_verified === true && typeof claims.email === "string" ? [claims.email] : [] };
    } else {
      if (typeof body.access_token !== "string" || body.access_token === "") throw new FlowError("the token address gave no access token");
      identity = await oauth2Identity(env, p.config, body.access_token);
    }
  } catch (err) {
    if (!(err instanceof FlowError) && !(err instanceof OAuthCallError)) throw err;
    return refused(err.message);
  }
  const emails = [...new Set(identity.emails.map(normalizeEmail).filter((e): e is string => e !== null))];
  const end = await settle(env, flow, p, identity.subject, emails);
  if (!end.ok) return end.reason === "taken" ? (console.error(`sign-in through ${o.providerId}: the account is linked to someone else`), end) : refused(end.why);
  await attempt.succeeded();
  return { ok: true, purpose: flow.purpose, user: end.user, ...(flow.next && safeNext(flow.next) ? { next: flow.next } : {}) };
}

type Settled = { ok: true; user: User } | { ok: false; reason: "refused"; why: string } | { ok: false; reason: "taken"; purpose: Purpose };

// What the checked account means for the flow's purpose.
async function settle(env: KernelEnv, flow: Flow, p: Provider, subject: string, emails: string[]): Promise<Settled> {
  const db = await database(env);
  const now = new Date().toISOString();
  const no = (why: string): Settled => ({ ok: false, reason: "refused", why });
  const linkedTo = await db.prepare("SELECT user_id FROM user_logins WHERE provider_id = ? AND subject = ?").bind(p.id, subject).first<{ user_id: string }>();
  if (flow.purpose === "signin") {
    // A linked account decides alone. A confirmed email only when the Owner
    // trusts this provider's emails, the account is linked to nobody, and
    // the person has no link to this provider (a link is never overridden
    // by an email: another account with the same email is refused).
    let id = linkedTo?.user_id ?? null;
    if (!id && emails.length && p.trustEmails) {
      const found = (
        await db
          .prepare("SELECT id FROM users WHERE email IN (SELECT value FROM json_each(?)) AND NOT EXISTS (SELECT 1 FROM user_logins l WHERE l.user_id = users.id AND l.provider_id = ?)")
          .bind(JSON.stringify(emails), p.id)
          .all<{ id: string }>()
      ).results;
      if (found.length > 1) return no("the account's emails belong to more than one person");
      id = found[0]?.id ?? null;
    }
    const user = id ? await getUser(env, id) : null;
    if (!user) return no("nobody here has this account, or its confirmed email is not trusted or belongs to someone linked to another account");
    if (!user.active) return no("the person is disabled or has not joined");
    return { ok: true, user };
  }
  if (linkedTo && linkedTo.user_id !== flow.userId) return { ok: false, reason: "taken", purpose: flow.purpose };
  const userId = flow.userId!;
  const email = emails[0] ?? null;
  // One link per provider and person: a new account replaces the old one.
  const link = [
    db.prepare("DELETE FROM user_logins WHERE user_id = ? AND provider_id = ? AND subject <> ?").bind(userId, p.id, subject),
    db
      .prepare("INSERT INTO user_logins (provider_id, subject, user_id, email, linked_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (provider_id, subject) DO UPDATE SET email = excluded.email WHERE user_logins.user_id = excluded.user_id")
      .bind(p.id, subject, userId, email, now),
  ];
  try {
    if (flow.purpose === "link") {
      const user = await getUser(env, userId);
      if (!user?.active) return no("the person is disabled");
      await db.batch(link);
      // Told in the app, so a link made from a stolen session shows.
      await notifyUsers(env, "core", [userId], {
        title: `${p.label} was linked to your account`,
        body: `Your ${p.label} account${email ? ` (${email})` : ""} can now sign you in. If you did not do this, remove it in your Profile and tell an Owner.`,
        link: "#/profile",
      });
    } else if (flow.purpose === "invite") {
      // The invite must still be open, checked in the batch: the link goes
      // in only with it, and the person joins.
      const open = "EXISTS (SELECT 1 FROM users WHERE id = ? AND joined_at IS NULL AND disabled_at IS NULL AND invite_hash IS NOT NULL AND invite_expires_at > ?)";
      const [, ins] = await db.batch([
        db.prepare(`DELETE FROM user_logins WHERE user_id = ? AND ${open}`).bind(userId, userId, now),
        db.prepare(`INSERT INTO user_logins (provider_id, subject, user_id, email, linked_at) SELECT ?, ?, ?, ?, ? WHERE ${open}`).bind(p.id, subject, userId, email, now, userId, now),
        db.prepare(`UPDATE users SET joined_at = ?, invite_hash = NULL, invite_expires_at = NULL WHERE id = ? AND joined_at IS NULL AND disabled_at IS NULL AND invite_hash IS NOT NULL AND invite_expires_at > ?`).bind(now, userId, now),
      ]);
      if (ins.meta.changes !== 1) return no("the invite is no longer open");
    } else {
      // Recovery: an Owner who is not disabled. They have joined from now;
      // every session and MCP token of theirs ends (the session this
      // callback makes is the only one), and every other link goes, as with
      // a new password: the reason may be a provider account someone else
      // now holds. This account is their one link.
      const owner = await getUser(env, userId);
      if (!owner || owner.role !== "owner" || owner.disabled) return no("the Owner is disabled or gone");
      // Every statement holds only while the account is linked to nobody
      // else (checked above, and again here in case it was linked since).
      const free = "NOT EXISTS (SELECT 1 FROM user_logins WHERE provider_id = ? AND subject = ? AND user_id <> ?)";
      const [joined] = await db.batch([
        db.prepare(`UPDATE users SET joined_at = COALESCE(joined_at, ?), invite_hash = NULL, invite_expires_at = NULL WHERE id = ? AND ${free}`).bind(now, userId, p.id, subject, userId),
        db.prepare(`DELETE FROM sessions WHERE user_id = ? AND ${free}`).bind(userId, p.id, subject, userId),
        db.prepare(`UPDATE mcp_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL AND ${free}`).bind(now, userId, p.id, subject, userId),
        db.prepare(`DELETE FROM user_logins WHERE user_id = ? AND ${free}`).bind(userId, p.id, subject, userId),
        link[1],
      ]);
      if (joined.meta.changes !== 1) return { ok: false, reason: "taken", purpose: flow.purpose };
      await recovered(env, owner, `by linking their ${p.label} account`);
    }
  } catch (err) {
    if (/UNIQUE|PRIMARY/i.test(String(err))) return { ok: false, reason: "taken", purpose: flow.purpose };
    throw err;
  }
  const user = await getUser(env, userId);
  if (!user?.active) return no("the person is disabled");
  return { ok: true, user };
}

// ---------------------------------------------------------------------------
// Recovery with SETUP_TOKEN
// ---------------------------------------------------------------------------

// After a recovery: the other Owners are told in the app, and Activity has a
// line for it, so a recovery nobody expected is seen.
async function recovered(env: KernelEnv, owner: User, how: string): Promise<void> {
  const others = (await listUsers(env, { roles: ["owner"] })).filter((u) => u.active && u.id !== owner.id).map((u) => u.id);
  // Only Owners are told who it was; Activity, which every role reads, is not.
  const title = "An Owner's sign-in was reset with the setup token";
  const body = `${owner.email}'s sign-in was reset ${how}; their other sessions, MCP tokens and provider links were ended. If nobody expected this, the setup token may be known to someone else: change it, and check the Owner's account.`;
  await notifyUsers(env, "core", others, { title, body, link: "#/team" });
  await recordKernelActivity(env, { title, message: "Their other sessions, MCP tokens and provider links were ended, and the other Owners were told.", startedBy: null });
}

// The setup token resets an Owner's sign-in, so losing a provider account
// never locks the workspace: a new password, or a provider to link. Under
// the login limits. A new password also turns password sign-in back on and
// removes the Owner's provider links (the reason may be a provider account
// someone else now holds). Either way the Owner's other sessions end and
// the other Owners are told.
export async function recover(
  env: KernelEnv,
  input: Record<string, unknown>,
  from: { ip?: string | null; request?: Request | URL | string },
): Promise<{ ok: true; user: User } | { ok: true; url: string; cookie: string } | Refused> {
  if (!env.SETUP_TOKEN) return refuse(503, "setup.unavailable", "Setup is not configured on this server.");
  const email = normalizeEmail(input.email);
  // Issue #428: only the client address counts before the token is checked,
  // so guesses at the token are limited, while failed password sign-ins for
  // the Owner's email (anyone can send those) never block the recovery. The
  // token is the stronger secret: once it matches, no email limit applies.
  const attempt = await beginAttempt(env, { ip: from.ip });
  if (!attempt.ok) return attempt;
  if (typeof input.token !== "string" || !(await sameSecret(input.token, env.SETUP_TOKEN))) return refuse(403, "setup.token", "The setup token is not valid.");
  if (!email) return refuse(400, "input.invalid", "A valid email is required.");
  const db = await database(env);
  const owner = await db.prepare("SELECT id FROM users WHERE email = ? AND role = 'owner' AND disabled_at IS NULL").bind(email).first<{ id: string }>();
  if (!owner) return refuse(404, "user.unknown", "No Owner with this email who is not disabled.");
  if (typeof input.provider === "string" && input.provider !== "") {
    const started = await startFlow(env, { providerId: input.provider, purpose: "recover", from: from.request, ip: from.ip, userId: owner.id });
    if (started.ok) await attempt.succeeded();
    return started;
  }
  const pw = passwordProblem(input.password);
  if (pw) return refuse(400, "input.invalid", pw);
  const stored = await storePassword(input.password as string);
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare("UPDATE users SET pw_hash = ?, pw_salt = ?, pw_iterations = ?, pw_algorithm = ?, joined_at = COALESCE(joined_at, ?), invite_hash = NULL, invite_expires_at = NULL WHERE id = ?")
      .bind(stored.pw_hash, stored.pw_salt, stored.pw_iterations, stored.pw_algorithm, now, owner.id),
    db
      .prepare("INSERT INTO signin_settings (id, passwords, updated_at, updated_by) VALUES (1, 1, ?, ?) ON CONFLICT (id) DO UPDATE SET passwords = 1, updated_at = excluded.updated_at, updated_by = excluded.updated_by")
      .bind(now, owner.id),
    db.prepare("DELETE FROM user_logins WHERE user_id = ?").bind(owner.id),
    db.prepare("DELETE FROM sessions WHERE user_id = ?").bind(owner.id),
    db.prepare("UPDATE mcp_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").bind(now, owner.id),
  ]);
  await attempt.succeeded();
  const user = (await getUser(env, owner.id))!;
  await recovered(env, user, "with a new password (their provider links were removed)");
  return { ok: true, user };
}
