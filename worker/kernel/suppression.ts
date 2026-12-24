// The suppression list and provider events (issue #162, contract 0.3).
//
// An address on the list never receives what its entry forbids, whatever
// consent says:
// - `hard_bounce`: the address does not exist. Nothing is sent to it,
//   transactional messages included.
// - `complaint`: the person marked an email as spam. No marketing email is
//   sent to the address.
// The list is checked by every send, because the outbound channel itself
// checks it (outbound.ts), so no caller can skip it. A complaint also
// withdraws the matching contact's consent (consent.ts withdrawFor), so the
// contact's consent shows it too.
//
// Storage. Each entry holds the address normalized (lower-case email) and
// an HMAC of it under a key
// derived from VAULT_KEY. Lookups go by the HMAC only. The plain address is
// what the Owner sees and searches for, and a contact deletion (#163) can
// clear it while the HMAC keeps the address suppressed: a keyed HMAC, not a
// plain hash, because addresses are easy to guess.
//
// Entries come only from a provider event (below) in this version. The
// Owner sees the list and removes entries (api.ts); a removal is recorded
// for good (who, when; suppression_removals), and a later event for the same
// address and reason puts the entry back.
//
// Provider events. POST /_os/p/<provider> on the public router. The one
// provider is `generic` (Cloudflare Email Service, #156, keeps its own
// suppression list and sends the kernel no events): signed
// JSON, documented in docs/kernel.md section 19, verified with a secret the
// Owner creates (stored in the vault, AES-GCM, under the kernel's own name
// `_kernel`, which no plugin can have). Everything in an event is untrusted:
// only its type, channel, address and message id are read, the address is
// normalized, and no text from it becomes a reason, a timeline summary or a
// notice. Issue #309: a delivery, a bounce or an open that names the
// provider's message id of a send becomes an engagement event
// (engagement.ts recordProviderEngagement).
import { appendHistory } from "./crm.ts";
import { MESSAGE_ID_MAX, recordProviderEngagement, type ProviderEngagement } from "./engagement.ts";
import { withdrawFor, type Channel } from "./consent.ts";
import { errorMessage, type KernelEnv } from "./env.ts";
import { derivedKey, readCapped } from "./forms.ts";
import { ringKeys } from "./key-ring.ts";
import { normalizeEmail } from "./identity.ts";
import { database } from "./schema.ts";
import { deleteSecret, listSecrets, putSecret, readSecret } from "./vault.ts";

export type SuppressionReason = "hard_bounce" | "complaint";

const FINGERPRINT_LABEL = "opensignoff-suppression-v1";
const hex = (b: ArrayBuffer | Uint8Array) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

export function normalizeAddress(_channel: Channel, raw: unknown): string | null {
  return normalizeEmail(raw);
}

// The keyed one-way fingerprint of a normalized address. Exported for #163
// (the do-not-contact list after a deletion).
export async function addressFingerprint(env: Pick<KernelEnv, "VAULT_KEY">, channel: Channel, address: string): Promise<string> {
  const sig = await crypto.subtle.sign("HMAC", await derivedKey(env, FINGERPRINT_LABEL), new TextEncoder().encode(`${channel}\n${address}`));
  return hex(sig);
}

// Issue #392: the address's fingerprint under each key of the vault key
// ring (key-ring.ts), this deploy's own first. An entry a restore brought
// from a deploy with another VAULT_KEY is found by the fingerprint under
// that key. `keys`: the ring, when the caller read it once for many lookups.
export async function addressFingerprints(env: Pick<KernelEnv, "DB" | "VAULT_KEY">, channel: Channel, address: string, keys?: string[]): Promise<string[]> {
  return Promise.all((keys ?? (await ringKeys(env))).map((k) => addressFingerprint({ VAULT_KEY: k }, channel, address)));
}
const marks = (n: number) => Array.from({ length: n }, () => "?").join(", ");

// The kernel's words for a send the list forbids.
export function suppressedText(reason: SuppressionReason, _channel: Channel): string {
  return reason === "hard_bounce"
    ? "Email to this address bounced permanently, so nothing more is sent to it. An Owner can remove it from the suppression list once the address works again."
    : "This person marked an earlier email as spam, so no marketing email is sent to this address.";
}

// The entry that forbids this send, or null. `purpose`: a transactional
// message is stopped only by a hard bounce; anything else counts as
// marketing. An address that does not normalize cannot be on the list.
// `keys` (issue #425): the ring, when the caller read it once for a step.
export async function activeSuppression(env: Pick<KernelEnv, "DB" | "VAULT_KEY">, channel: Channel, address: string, purpose: "marketing" | "transactional" = "marketing", keys?: string[]): Promise<SuppressionReason | null> {
  const reasons = (await entriesInForce(env, channel, address, keys)).map((r) => r.reason);
  if (reasons.includes("hard_bounce")) return "hard_bounce";
  if (purpose === "transactional") return null;
  return reasons.find((r) => r === "complaint") ?? null;
}

// The entries in force for one address, looked up by its fingerprint.
async function entriesInForce(env: Pick<KernelEnv, "DB" | "VAULT_KEY">, channel: Channel, address: string, keys?: string[]): Promise<{ id: string; reason: SuppressionReason; created_at: string }[]> {
  const a = normalizeAddress(channel, address);
  if (!a) return [];
  const fps = await addressFingerprints(env, channel, a, keys);
  const db = await database(env);
  return (
    await db
      .prepare(`SELECT id, reason, created_at FROM suppressions WHERE channel = ? AND fingerprint IN (${marks(fps.length)}) AND removed_at IS NULL`)
      .bind(channel, ...fps)
      .all<{ id: string; reason: SuppressionReason; created_at: string }>()
  ).results;
}

// The same entries for a contact's page in the app (issue #218): each with
// its reason and its date, the one that stops everything (a hard bounce)
// first. The caller adds the kernel's words (suppressedText).
export async function suppressionsFor(env: Pick<KernelEnv, "DB" | "VAULT_KEY">, channel: Channel, address: string): Promise<{ id: string; reason: SuppressionReason; since: string }[]> {
  return (await entriesInForce(env, channel, address))
    .map((r) => ({ id: r.id, reason: r.reason, since: r.created_at }))
    .sort((a, b) => Number(b.reason === "hard_bounce") - Number(a.reason === "hard_bounce") || (a.since < b.since ? 1 : -1));
}

// Adds (or puts back) an entry, notes it on the matching contact's
// timeline, and for a complaint withdraws that contact's consent. True when
// the entry is new or was put back.
export async function addSuppression(env: KernelEnv, o: { channel: Channel; address: string; reason: SuppressionReason; source: string }, now = Date.now()): Promise<boolean> {
  const address = normalizeAddress(o.channel, o.address);
  if (!address) throw new Error("the address does not normalize");
  const db = await database(env);
  // An entry for the address under a key taken over from a backup (issue
  // #392) is the one put back, so the address never gets a second entry.
  const fps = await addressFingerprints(env, o.channel, address);
  const held = await db
    .prepare(`SELECT fingerprint FROM suppressions WHERE channel = ? AND reason = ? AND fingerprint IN (${marks(fps.length)}) ORDER BY removed_at IS NULL DESC, created_at LIMIT 1`)
    .bind(o.channel, o.reason, ...fps)
    .first<{ fingerprint: string }>();
  const fp = held?.fingerprint ?? fps[0];
  const at = new Date(now).toISOString();
  const r = await db
    .prepare(
      "INSERT INTO suppressions (id, channel, fingerprint, address, reason, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (channel, fingerprint, reason) DO UPDATE SET address = excluded.address, source = excluded.source, created_at = excluded.created_at, removed_at = NULL, removed_by = NULL WHERE suppressions.removed_at IS NOT NULL",
    )
    .bind(crypto.randomUUID(), o.channel, fp, address, o.reason, o.source, at)
    .run();
  const changed = r.meta.changes > 0;
  const contact = await db.prepare("SELECT id FROM contacts WHERE email = ? ORDER BY created_at LIMIT 1").bind(address).first<{ id: string }>();
  // Only for a new (or put back) entry: an event repeated while the entry
  // stands does not withdraw again consent an Owner recorded since.
  if (contact && changed) {
    await appendHistory(env, "core", contact.id, {
      kind: "suppression.added",
      summary: `This email address is on the suppression list: ${SUMMARY[o.reason]}`,
      data: { channel: o.channel, reason: o.reason, source: o.source },
    });
    if (o.reason === "complaint") await withdrawFor(env, contact.id, "email", "complaint");
  }
  return changed;
}
const SUMMARY: Record<SuppressionReason, string> = {
  hard_bounce: "messages to it failed permanently, so nothing more is sent to it",
  complaint: "the person marked an email as spam, so no marketing email is sent to it",
};

export type SuppressionEntry = {
  id: string;
  channel: Channel;
  address: string | null;
  reason: SuppressionReason;
  source: string;
  createdAt: string;
  contact: { id: string; name: string | null } | null;
};

// The Owner's view: the entries in force, newest first; with `address`, only
// that address's (looked up by its fingerprint).
export async function listSuppressions(env: KernelEnv, o: { address?: string } = {}): Promise<SuppressionEntry[]> {
  const db = await database(env);
  let where = "s.removed_at IS NULL";
  const binds: string[] = [];
  if (o.address !== undefined) {
    const a = normalizeAddress("email", o.address);
    if (!a) return [];
    const fps = await addressFingerprints(env, "email", a);
    where += ` AND s.fingerprint IN (${marks(fps.length)})`;
    binds.push(...fps);
  }
  const rows = (
    await db
      .prepare(
        `SELECT s.id, s.channel, s.address, s.reason, s.source, s.created_at, c.id AS contact_id, c.name AS contact_name FROM suppressions s LEFT JOIN contacts c ON s.address IS NOT NULL AND s.channel = 'email' AND c.email = s.address WHERE ${where} ORDER BY s.created_at DESC LIMIT 500`,
      )
      .bind(...binds)
      .all<{ id: string; channel: Channel; address: string | null; reason: SuppressionReason; source: string; created_at: string; contact_id: string | null; contact_name: string | null }>()
  ).results;
  return rows.map((r) => ({ id: r.id, channel: r.channel, address: r.address, reason: r.reason, source: r.source, createdAt: r.created_at, contact: r.contact_id ? { id: r.contact_id, name: r.contact_name } : null }));
}

// Owner only (api.ts). The entry stays, marked removed, and the removal is
// kept for good in suppression_removals (who, when, the reason and the
// fingerprint, never the address), the way the do-not-contact list keeps its
// own. One batch, so there is never a removal without its record. False when
// there is no such entry in force.
export async function removeSuppression(env: KernelEnv, id: string, userId: string): Promise<boolean> {
  const db = await database(env);
  const at = new Date().toISOString();
  const [, r] = await db.batch([
    db
      .prepare("INSERT INTO suppression_removals (id, fingerprint, channel, reason, listed_at, removed_by, removed_at) SELECT ?, fingerprint, channel, reason, created_at, ?, ? FROM suppressions WHERE id = ? AND removed_at IS NULL")
      .bind(crypto.randomUUID(), userId, at, id),
    db.prepare("UPDATE suppressions SET removed_at = ?, removed_by = ? WHERE id = ? AND removed_at IS NULL").bind(at, userId, id),
  ]);
  return r.meta.changes > 0;
}

export type SuppressionRemoval = { id: string; channel: Channel; reason: SuppressionReason; listedAt: string; removedBy: string; removedByName: string | null; removedAt: string };

// Newest first, at most 50. No address, no fingerprint.
export async function listSuppressionRemovals(env: Pick<KernelEnv, "DB">): Promise<SuppressionRemoval[]> {
  const db = await database(env);
  const rows = (
    await db
      .prepare("SELECT r.id, r.channel, r.reason, r.listed_at, r.removed_by, r.removed_at, u.name AS user_name FROM suppression_removals r LEFT JOIN users u ON u.id = r.removed_by ORDER BY r.removed_at DESC, r.id DESC LIMIT 50")
      .all<{ id: string; channel: Channel; reason: SuppressionReason; listed_at: string; removed_by: string; removed_at: string; user_name: string | null }>()
  ).results;
  return rows.map((r) => ({ id: r.id, channel: r.channel, reason: r.reason, listedAt: r.listed_at, removedBy: r.removed_by, removedByName: r.user_name, removedAt: r.removed_at }));
}

// ---------------------------------------------------------------------------
// Provider events: POST /_os/p/<provider>
// ---------------------------------------------------------------------------

export const PROVIDER_PATH = "/_os/p/";
export const PROVIDERS = ["generic"] as const;
export type Provider = (typeof PROVIDERS)[number];
export const PROVIDER_BODY_MAX = 64 * 1024;
export const PROVIDER_MAX_EVENTS = 100;
// How far the signed timestamp may be from the kernel's clock.
export const PROVIDER_SKEW_S = 300;
// The vault's owner name for kernel secrets: not a valid plugin name (plugin
// names start with a letter), so no plugin's credential can collide.
const VAULT_OWNER = "_kernel";
const vaultName = (p: Provider) => `provider-events:${p}`;
export const isProvider = (p: string): p is Provider => (PROVIDERS as readonly string[]).includes(p);

// The Owner creates or replaces the secret; it is shown once (api.ts).
export async function rotateProviderSecret(env: KernelEnv, provider: Provider, userId: string): Promise<string> {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const secret = `whsec_${btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
  await putSecret(env, VAULT_OWNER, vaultName(provider), secret, { userId });
  return secret;
}
export const deleteProviderSecret = (env: KernelEnv, provider: Provider) => deleteSecret(env, VAULT_OWNER, vaultName(provider));
export async function providerStatus(env: KernelEnv): Promise<{ provider: Provider; connected: boolean; updatedAt: string | null }[]> {
  const rows = await listSecrets(env, VAULT_OWNER);
  return PROVIDERS.map((p) => {
    const r = rows.find((x) => x.name === vaultName(p));
    return { provider: p, connected: !!r, updatedAt: r?.updatedAt ?? null };
  });
}

const PLAIN = { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "no-store" };
// Every failure to prove who sent it gets this one answer: unknown provider,
// no secret yet, a missing, malformed or wrong signature, a stale timestamp.
export const PROVIDER_REFUSED_TEXT = "Not accepted.\n";
const refused = () => new Response(PROVIDER_REFUSED_TEXT, { status: 401, headers: PLAIN });
const plain = (status: number, text: string) => new Response(text, { status, headers: PLAIN });

const SIG_RE = /^v1=([0-9a-f]{64})$/;
const TS_RE = /^\d{1,12}$/;
const fromHex = (h: string) => new Uint8Array(h.match(/../g)!.map((x) => parseInt(x, 16)));

// What one event asks for, or null when the kernel does not act on it
// (another type; another channel than email; an address that does not
// normalize). A hard bounce or a complaint puts the address on the list; a
// delivery, a bounce or an open with the provider's message id of a send
// is that send's engagement (issue #309).
const ACTS: Record<string, { reason: SuppressionReason | null; engagement: ProviderEngagement | null }> = {
  hard_bounce: { reason: "hard_bounce", engagement: { type: "bounced", bounce: "hard" } },
  complaint: { reason: "complaint", engagement: null },
  soft_bounce: { reason: null, engagement: { type: "bounced", bounce: "soft" } },
  delivered: { reason: null, engagement: { type: "delivered" } },
  opened: { reason: null, engagement: { type: "opened" } },
};
type ProviderEvent = { channel: Channel; address: string; reason: SuppressionReason | null; engagement: ProviderEngagement | null; messageId: string | null };
function eventOf(e: unknown): ProviderEvent | null {
  if (typeof e !== "object" || e === null || Array.isArray(e)) return null;
  const v = e as Record<string, unknown>;
  const act = typeof v.type === "string" && Object.hasOwn(ACTS, v.type) ? ACTS[v.type] : undefined;
  if (!act || v.channel !== "email") return null;
  if (typeof v.address !== "string" || v.address.length > 320) return null;
  const address = normalizeAddress("email", v.address);
  if (!address) return null;
  const m = v.messageId;
  const messageId = typeof m === "string" && m.length >= 1 && m.length <= MESSAGE_ID_MAX && !/[\u0000-\u001f\u007f]/.test(m) ? m : null;
  if (!act.reason && !messageId) return null;
  return { channel: "email", address, reason: act.reason, engagement: act.engagement, messageId };
}

// The order: provider and headers (no I/O), size with a hard cap, the
// secret (one D1 read), the signature over the raw bytes, and only then the
// JSON. There is no event id: a signed request replayed within the 5-minute
// window repeats only what is not already in force (an entry the Owner
// removed in that window comes back).
export async function handleProviderEvents(request: Request, env: KernelEnv, provider: string, now = Date.now()): Promise<Response> {
  if (!isProvider(provider)) return refused();
  const ts = request.headers.get("x-opensignoff-timestamp") ?? "";
  const sig = SIG_RE.exec(request.headers.get("x-opensignoff-signature") ?? "");
  if (!TS_RE.test(ts) || !sig) return refused();
  if (Math.abs(Math.floor(now / 1000) - Number(ts)) > PROVIDER_SKEW_S) return refused();
  const type = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") return plain(415, "Send the events as application/json.\n");
  const declared = request.headers.get("content-length");
  if (declared !== null && !(Number(declared) <= PROVIDER_BODY_MAX)) return plain(413, "Too large.\n");
  const body = await readCapped(request, PROVIDER_BODY_MAX);
  if (!body) return plain(413, "Too large.\n");
  let secret: string | null;
  try {
    secret = await readSecret(env, VAULT_OWNER, vaultName(provider));
  } catch (err) {
    console.error(`provider events: the ${provider} secret could not be read: ${errorMessage(err)}`);
    return refused();
  }
  if (!secret) return refused();
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const prefix = new TextEncoder().encode(`${ts}.`);
  const signed = new Uint8Array(prefix.length + body.length);
  signed.set(prefix), signed.set(body, prefix.length);
  if (!(await crypto.subtle.verify("HMAC", key, fromHex(sig[1]), signed))) return refused();
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body));
  } catch {
    return plain(400, "The body is not JSON.\n");
  }
  const events = (parsed as { events?: unknown } | null)?.events;
  if (typeof parsed !== "object" || parsed === null || !Array.isArray(events) || events.length < 1 || events.length > PROVIDER_MAX_EVENTS) {
    return plain(400, `The body must be an object with "events", a list of 1 to ${PROVIDER_MAX_EVENTS} events.\n`);
  }
  let accepted = 0;
  for (const e of events) {
    const ev = eventOf(e);
    if (!ev) continue;
    let acted = false;
    if (ev.reason) {
      await addSuppression(env, { channel: ev.channel, address: ev.address, reason: ev.reason, source: provider }, now);
      acted = true;
    }
    if (ev.engagement && ev.messageId && (await recordProviderEngagement(env, { provider, messageId: ev.messageId, address: ev.address, what: ev.engagement }, now)) !== "unknown") acted = true;
    if (acted) accepted++;
  }
  return Response.json({ accepted, ignored: events.length - accepted }, { headers: { "cache-control": "no-store" } });
}

// For tests and the docs: the signature header a provider sends.
export async function signProviderBody(secret: string, ts: number, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return `v1=${hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${ts}.${body}`)))}`;
}
