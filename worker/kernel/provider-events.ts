// Delivery callbacks of a provider plugin (issue #155): POST /_os/p/<plugin>
// on the public router, next to the kernel's own `generic` format (issue
// #162, suppression.ts). The plugin's manifest describes them
// (`provider.events`); the kernel checks the signature with one scheme it
// implements itself, HMAC-SHA-256, under a secret the Owner pastes in
// Settings, and reads only each event's type and address. A hard bounce, a
// spam complaint or a STOP reply puts the address on the suppression list
// exactly as a `generic` event does; anything else is ignored.
//
// The check order and the single 401 follow handleProviderEvents: the
// plugin and its description (one D1 read, the registry), the headers and
// the timestamp, the content type, the size with a hard cap, the secret,
// the signature over the raw bytes, and only then the JSON. No text from an
// event becomes a reason, a timeline summary, a notice or a stored field.
import type { ProviderDecl } from "../../contract/v0/validate.ts";
import { errorMessage, type KernelEnv } from "./env.ts";
import { readCapped } from "./forms.ts";
import { pointerValue } from "./providers.ts";
import { registryEntry } from "./registry.ts";
import { addSuppression, normalizeAddress, PROVIDER_BODY_MAX, PROVIDER_MAX_EVENTS, PROVIDER_REFUSED_TEXT, PROVIDER_SKEW_S } from "./suppression.ts";
import { checkSecret, deleteSecret, listSecrets, putSecret, readSecret } from "./vault.ts";

// The vault's owner for kernel secrets (as suppression.ts); the name is
// namespaced so it can never be the `generic` secret's.
const VAULT_OWNER = "_kernel";
export const pluginEventsSecretName = (plugin: string) => `provider-events:plugin:${plugin}`;

// The Owner pastes the provider's signing secret (most providers make their
// own), or, with none given, the kernel makes one and shows it once.
export async function setPluginEventsSecret(env: KernelEnv, plugin: string, given: unknown, userId: string): Promise<string | null> {
  if (given !== undefined) {
    checkSecret(given);
    await putSecret(env, VAULT_OWNER, pluginEventsSecretName(plugin), given, { userId });
    return null;
  }
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const secret = `whsec_${btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
  await putSecret(env, VAULT_OWNER, pluginEventsSecretName(plugin), secret, { userId });
  return secret;
}
export const deletePluginEventsSecret = (env: KernelEnv, plugin: string) => deleteSecret(env, VAULT_OWNER, pluginEventsSecretName(plugin));
export async function pluginEventsStatus(env: KernelEnv, plugins: string[]): Promise<{ provider: string; connected: boolean; updatedAt: string | null }[]> {
  const rows = await listSecrets(env, VAULT_OWNER);
  return plugins.map((p) => {
    const r = rows.find((x) => x.name === pluginEventsSecretName(p));
    return { provider: p, connected: !!r, updatedAt: r?.updatedAt ?? null };
  });
}

const PLAIN = { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "no-store" };
const refused = () => new Response(PROVIDER_REFUSED_TEXT, { status: 401, headers: PLAIN });
const plain = (status: number, text: string) => new Response(text, { status, headers: PLAIN });
const TS_RE = /^\d{1,12}$/;

function decodeSignature(raw: string, encoding: "hex" | "base64"): Uint8Array | null {
  if (encoding === "hex") {
    if (!/^[0-9a-fA-F]{64}$/.test(raw)) return null;
    return new Uint8Array(raw.match(/../g)!.map((x) => parseInt(x, 16)));
  }
  if (!/^[A-Za-z0-9+/_-]{43}={0,1}$/.test(raw)) return null;
  try {
    const bin = atob(raw.replace(/-/g, "+").replace(/_/g, "/").replace(/=*$/, "="));
    const out = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return out.length === 32 ? out : null;
  } catch {
    return null;
  }
}

// One event's suppression, or null when the kernel does not act on it.
function eventOf(p: ProviderDecl, e: unknown): { address: string; reason: "hard_bounce" | "complaint" | "stop" } | null {
  const ev = p.events!;
  const type = pointerValue(ev.type, e);
  if (typeof type !== "string") return null;
  const kind = ev.types.find((t) => t.value === type)?.event;
  if (!kind) return null;
  const raw = pointerValue(ev.address, e);
  if (typeof raw !== "string" || raw.length > 320) return null;
  const address = normalizeAddress(p.channel, raw);
  return address ? { address, reason: kind } : null;
}

export async function handlePluginProviderEvents(request: Request, env: KernelEnv, plugin: string, now = Date.now()): Promise<Response> {
  let p: ProviderDecl | undefined;
  try {
    p = (await registryEntry(env, plugin))?.manifest.provider;
  } catch (err) {
    console.error(`provider events: the plugin list could not be read: ${errorMessage(err)}`);
    return refused();
  }
  const ev = p?.events;
  if (!p || !ev) return refused();
  const header = request.headers.get(ev.signature.header) ?? "";
  const prefix = ev.signature.prefix ?? "";
  if (!header.startsWith(prefix)) return refused();
  const sig = decodeSignature(header.slice(prefix.length).trim(), ev.signature.encoding);
  if (!sig) return refused();
  let ts: string | null = null;
  if (ev.signature.timestampHeader) {
    ts = request.headers.get(ev.signature.timestampHeader) ?? "";
    if (!TS_RE.test(ts) || Math.abs(Math.floor(now / 1000) - Number(ts)) > PROVIDER_SKEW_S) return refused();
  }
  const type = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") return plain(415, "Send the events as application/json.\n");
  const declared = request.headers.get("content-length");
  if (declared !== null && !(Number(declared) <= PROVIDER_BODY_MAX)) return plain(413, "Too large.\n");
  const body = await readCapped(request, PROVIDER_BODY_MAX);
  if (!body) return plain(413, "Too large.\n");
  let secret: string | null;
  try {
    secret = await readSecret(env, VAULT_OWNER, pluginEventsSecretName(plugin));
  } catch (err) {
    console.error(`provider events: the ${plugin} secret could not be read: ${errorMessage(err)}`);
    return refused();
  }
  if (!secret) return refused();
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const lead = ts === null ? new Uint8Array(0) : new TextEncoder().encode(`${ts}.`);
  const signed = new Uint8Array(lead.length + body.length);
  signed.set(lead), signed.set(body, lead.length);
  if (!(await crypto.subtle.verify("HMAC", key, sig, signed))) return refused();
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body));
  } catch {
    return plain(400, "The body is not JSON.\n");
  }
  const events = ev.list === undefined ? [parsed] : pointerValue(ev.list, parsed);
  if (!Array.isArray(events) || events.length < 1 || events.length > PROVIDER_MAX_EVENTS) {
    return plain(400, `The body must hold 1 to ${PROVIDER_MAX_EVENTS} events where the provider's description says.\n`);
  }
  let accepted = 0;
  for (const e of events) {
    const one = eventOf(p, e);
    if (!one) continue;
    await addSuppression(env, { channel: p.channel, ...one, source: plugin }, now);
    accepted++;
  }
  return Response.json({ accepted, ignored: events.length - accepted }, { headers: { "cache-control": "no-store" } });
}

// For tests and the docs: a signature as a provider described by `p` sends it.
export async function signPluginEvents(secret: string, body: string, ts: number | null, encoding: "hex" | "base64"): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(ts === null ? body : `${ts}.${body}`)));
  return encoding === "hex" ? [...mac].map((b) => b.toString(16).padStart(2, "0")).join("") : btoa(String.fromCharCode(...mac));
}
