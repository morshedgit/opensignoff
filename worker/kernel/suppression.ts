// The suppression list and provider events (issue #162, contract 0.3).
//
// An address on the list never receives what its entry forbids, whatever
// consent says:
// - `hard_bounce` (email or sms): the address does not exist. Nothing is
//   sent to it, transactional messages and sign-up confirmations included.
// - `complaint` (email): the person marked an email as spam. No marketing
//   email is sent to the address.
// - `stop` (sms): the person replied STOP. No marketing text message is sent
//   to the number.
// The list is checked when a contact message's ticket is made (notify.ts
// prepareContactMessage) and again by every send, because the outbound
// channel itself checks it (outbound.ts), so no caller can skip it. A
// complaint or a STOP also withdraws the matching contact's consent for that
// channel (consent.ts withdrawFor), so the contact's consent shows it too.
//
// Storage. Each entry holds the address normalized (lower-case email; phone
// without spaces, dots, dashes or brackets) and an HMAC of it under a key
// derived from VAULT_KEY. Lookups go by the HMAC only. The plain address is
// what the Owner sees and searches for, and a contact deletion (#163) can
// clear it while the HMAC keeps the address suppressed: a keyed HMAC, not a
// plain hash, because addresses are easy to guess.
//
// Entries come only from a provider event (below) in this version. The
// Owner sees the list and removes entries (api.ts); a removal is recorded
// (who, when), and a later event for the same address and reason puts it
// back.
//
// Provider events. POST /_os/p/<provider> on the public router. The one
// provider is `generic` (Cloudflare Email Service, #156, keeps its own
// suppression list and sends the kernel no events): signed
// JSON, documented in docs/kernel.md section 19, verified with a secret the
// Owner creates (stored in the vault, AES-GCM, under the kernel's own name
// `_kernel`, which no plugin can have). Everything in an event is untrusted:
// only its type, channel and address are read, the address is normalized,
// and no text from it becomes a reason, a timeline summary or a notice.
import { appendHistory } from "./crm.ts";
import { withdrawFor, type Channel } from "./consent.ts";
import { errorMessage, type KernelEnv } from "./env.ts";
import { derivedKey, readCapped } from "./forms.ts";
import { normalizeEmail } from "./identity.ts";
import { defaultCountryCode, e164Candidates, parsePhone, phoneForms } from "./phone.ts";
import { database } from "./schema.ts";
import { deleteSecret, listSecrets, putSecret, readSecret } from "./vault.ts";

export type SuppressionReason = "hard_bounce" | "complaint" | "stop";
const REASONS: Record<SuppressionReason, Channel[]> = { hard_bounce: ["email", "sms"], complaint: ["email"], stop: ["sms"] };

const FINGERPRINT_LABEL = "opensignoff-suppression-v1";
const hex = (b: ArrayBuffer | Uint8Array) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

// A phone number is an SMS address only in full international form (E.164,
// phone.ts, issue #183): written without + or 00 it needs the Owner's default
// country (`cc`), and without one it is not an address.
export function normalizeAddress(channel: Channel, raw: unknown, cc: string | null = null): string | null {
  return channel === "email" ? normalizeEmail(raw) : (parsePhone(raw, cc)?.e164 ?? null);
}

// The keyed one-way fingerprint of a normalized address. Exported for #163
// (the do-not-contact list after a deletion).
export async function addressFingerprint(env: Pick<KernelEnv, "VAULT_KEY">, channel: Channel, address: string): Promise<string> {
  const sig = await crypto.subtle.sign("HMAC", await derivedKey(env, FINGERPRINT_LABEL), new TextEncoder().encode(`${channel}\n${address}`));
  return hex(sig);
}

// The kernel's words for a send the list forbids.
export function suppressedText(reason: SuppressionReason, channel: Channel): string {
  if (reason === "hard_bounce") {
    return channel === "email"
      ? "Email to this address bounced permanently, so nothing more is sent to it. An Owner can remove it from the suppression list once the address works again."
      : "Text messages to this number failed permanently, so nothing more is sent to it. An Owner can remove it from the suppression list once the number works again.";
  }
  return reason === "complaint"
    ? "This person marked an earlier email as spam, so no marketing email is sent to this address."
    : "This person replied STOP, so no marketing text messages are sent to this number.";
}

// The addresses an entry for this address may be keyed under (normalized;
// for a phone number, also as if its country code was typed twice,
// phone.ts e164Candidates). Empty when it does not normalize: such an
// address cannot be on the list. Shared with segments (issue #158), which
// check many contacts at once with the same rule.
export function suppressionAddresses(channel: Channel, address: string, cc: string | null): string[] {
  const a = normalizeAddress(channel, address, cc);
  if (!a) return [];
  return channel === "sms" ? e164Candidates(address, cc) : [a];
}

// The entry that forbids this send, or null. `purpose`: a transactional
// message (a declared class, or a sign-up confirmation) is stopped only by a
// hard bounce; anything else counts as marketing. An address that does not
// normalize cannot be on the list.
export async function activeSuppression(env: Pick<KernelEnv, "DB" | "VAULT_KEY">, channel: Channel, address: string, purpose: "marketing" | "transactional" = "marketing"): Promise<SuppressionReason | null> {
  const reasons = (await entriesInForce(env, channel, address)).map((r) => r.reason);
  if (reasons.includes("hard_bounce")) return "hard_bounce";
  if (purpose === "transactional") return null;
  return reasons.find((r) => r === "complaint" || r === "stop") ?? null;
}

// The entries in force for one address, looked up by its fingerprints.
async function entriesInForce(env: Pick<KernelEnv, "DB" | "VAULT_KEY">, channel: Channel, address: string): Promise<{ id: string; reason: SuppressionReason; created_at: string }[]> {
  const cc = channel === "sms" ? await defaultCountryCode(env) : null;
  const addrs = suppressionAddresses(channel, address, cc);
  if (addrs.length === 0) return [];
  const fps = await Promise.all(addrs.map((x) => addressFingerprint(env, channel, x)));
  const db = await database(env);
  return (
    await db
      .prepare(`SELECT id, reason, created_at FROM suppressions WHERE channel = ? AND fingerprint IN (${fps.map(() => "?").join(", ")}) AND removed_at IS NULL`)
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
// timeline, and for a complaint or a STOP withdraws that contact's consent
// for the channel. True when the entry is new or was put back.
export async function addSuppression(env: KernelEnv, o: { channel: Channel; address: string; reason: SuppressionReason; source: string }, now = Date.now()): Promise<boolean> {
  if (!REASONS[o.reason].includes(o.channel)) throw new Error(`a ${o.reason} cannot be on the ${o.channel} list`);
  const cc = o.channel === "sms" ? await defaultCountryCode(env) : null;
  const address = normalizeAddress(o.channel, o.address, cc);
  if (!address) throw new Error("the address does not normalize");
  const fp = await addressFingerprint(env, o.channel, address);
  const db = await database(env);
  const at = new Date(now).toISOString();
  const r = await db
    .prepare(
      "INSERT INTO suppressions (id, channel, fingerprint, address, reason, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (channel, fingerprint, reason) DO UPDATE SET address = excluded.address, source = excluded.source, created_at = excluded.created_at, removed_at = NULL, removed_by = NULL WHERE suppressions.removed_at IS NOT NULL",
    )
    .bind(crypto.randomUUID(), o.channel, fp, address, o.reason, o.source, at)
    .run();
  const changed = r.meta.changes > 0;
  // A phone matches a contact stored in any form of the number.
  const forms = o.channel === "email" ? [address] : phoneForms(address, cc);
  const contact = await db.prepare(`SELECT id FROM contacts WHERE ${o.channel === "email" ? "email" : "phone"} IN (${forms.map(() => "?").join(", ")}) ORDER BY created_at LIMIT 1`).bind(...forms).first<{ id: string }>();
  // Only for a new (or put back) entry: an event repeated while the entry
  // stands does not withdraw again consent an Owner recorded since.
  if (contact && changed) {
    await appendHistory(env, "core", contact.id, {
      kind: "suppression.added",
      summary: `${o.channel === "email" ? "This email address" : "This phone number"} is on the suppression list: ${SUMMARY[o.reason]}`,
      data: { channel: o.channel, reason: o.reason, source: o.source },
    });
    if (o.reason === "complaint") await withdrawFor(env, contact.id, "email", "complaint");
    if (o.reason === "stop") await withdrawFor(env, contact.id, "sms", "stop");
  }
  return changed;
}
const SUMMARY: Record<SuppressionReason, string> = {
  hard_bounce: "messages to it failed permanently, so nothing more is sent to it",
  complaint: "the person marked an email as spam, so no marketing email is sent to it",
  stop: "the person replied STOP, so no marketing text messages are sent to it",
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
    const fps: string[] = [];
    const cc = await defaultCountryCode(env);
    for (const ch of ["email", "sms"] as const) {
      const a = normalizeAddress(ch, o.address, cc);
      if (a) fps.push(await addressFingerprint(env, ch, a));
    }
    if (fps.length === 0) return [];
    where += ` AND s.fingerprint IN (${fps.map(() => "?").join(", ")})`;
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
  const cc = await defaultCountryCode(env);
  const out: SuppressionEntry[] = [];
  for (const r of rows) {
    let contact = r.contact_id ? { id: r.contact_id, name: r.contact_name } : null;
    // A phone entry finds its contact in any form the number is stored in.
    if (!contact && r.channel === "sms" && r.address !== null) {
      const forms = phoneForms(r.address, cc);
      const c = forms.length === 0 ? null : await db.prepare(`SELECT id, name FROM contacts WHERE phone IN (${forms.map(() => "?").join(", ")}) ORDER BY created_at LIMIT 1`).bind(...forms).first<{ id: string; name: string | null }>();
      if (c) contact = { id: c.id, name: c.name };
    }
    out.push({ id: r.id, channel: r.channel, address: r.address, reason: r.reason, source: r.source, createdAt: r.created_at, contact });
  }
  return out;
}

// Owner only (api.ts). Recorded, not deleted. False when there is no such
// entry in force.
export async function removeSuppression(env: KernelEnv, id: string, userId: string): Promise<boolean> {
  const db = await database(env);
  const r = await db.prepare("UPDATE suppressions SET removed_at = ?, removed_by = ? WHERE id = ? AND removed_at IS NULL").bind(new Date().toISOString(), userId, id).run();
  return r.meta.changes > 0;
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
// (another type, such as a soft bounce or a delivery; a type for the other
// channel; an address that does not normalize).
const ACTS: Record<string, SuppressionReason> = { hard_bounce: "hard_bounce", complaint: "complaint", stop: "stop" };
function eventOf(e: unknown): { channel: Channel; address: string; reason: SuppressionReason } | null {
  if (typeof e !== "object" || e === null || Array.isArray(e)) return null;
  const v = e as Record<string, unknown>;
  const reason = typeof v.type === "string" ? ACTS[v.type] : undefined;
  if (!reason || (v.channel !== "email" && v.channel !== "sms")) return null;
  const channel = v.channel as Channel;
  if (!REASONS[reason].includes(channel)) return null;
  if (typeof v.address !== "string" || v.address.length > 320) return null;
  const address = normalizeAddress(channel, v.address);
  return address ? { channel, address, reason } : null;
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
    await addSuppression(env, { ...ev, source: provider }, now);
    accepted++;
  }
  return Response.json({ accepted, ignored: events.length - accepted }, { headers: { "cache-control": "no-store" } });
}

// For tests and the docs: the signature header a provider sends.
export async function signProviderBody(secret: string, ts: number, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return `v1=${hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${ts}.${body}`)))}`;
}
