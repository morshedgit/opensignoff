// Provider plugins (issue #155, contract 0.4): a plugin whose manifest
// carries a `provider` description becomes a channel the Owner can pick for
// email or SMS. The description is data the kernel carries out, never plugin
// code (owner 2026-12-11, design review Q2: "providers start as declarative
// descriptions in the manifest that the kernel carries out; no AI-written
// provider code; code providers later, written or reviewed by a person").
//
// - The kernel builds one HTTPS request per message from the description:
//   the endpoint, the credential (sent by the gateway in its declared header),
//   and a body whose every field is either one of the kernel's message
//   fields or a fixed text from the manifest. No plugin code runs.
// - The request goes through the gateway (gateway.ts) under the provider
//   plugin's own name and http config: the host allowlist, the credential's
//   hosts, no redirects, the 30-second limit.
// - The channel is handed out by outboundChannel (outbound.ts) inside the
//   suppression guard, and deliverContactMessage (notify.ts) has done every
//   other check first: consent, the suppression and do-not-contact lists,
//   the footer's business, the daily limits. Nothing here relaxes them.
// - Every failure is the kernel's own words. The provider's answer is read
//   for its status and, on success, the message id at the declared pointer;
//   no text from it becomes a reason, an error or a stored field.
// - The Owner picks the provider per channel (migration 0026,
//   `channel_providers`). There is no fallback: one provider per channel
//   (owner on #155: no automatic fallback after a timeout).
import type { ContactMessage } from "../../contract/v0/types.ts";
import { PROVIDER_FORBIDDEN_SEGMENTS as FORBIDDEN_SEGMENTS, type Manifest, type ProviderDecl, type ProviderReason, type ProviderSource } from "../../contract/v0/validate.ts";
import { prepareEmail } from "./email-channel.ts";
import type { KernelEnv } from "./env.ts";
import { fakeCoreOn } from "./fake-core-access.ts";
import { gatewayFetch, gatewayTimeoutMs, prepareRequest } from "./gateway.ts";
import type { OutboundChannel, OutboundRef, SendResult } from "./outbound.ts";
import { pluginEventsSecretName } from "./provider-events.ts";
import { registryEntry } from "./registry.ts";
import { database } from "./schema.ts";
import { listSecrets } from "./vault.ts";

export type ProviderChannel = "email" | "sms";

// A provider channel's name, on the timeline ("Sent via plugin:<name>") and
// in the per-channel daily counter. Namespaced, so no plugin name can pass
// for the kernel's own `cloudflare-email` or a test channel.
export const providerChannelName = (plugin: string) => `plugin:${plugin}`;

// Issue #199 (owner, 2026-12-11: "Yes, build it"): every marketing text
// message ends with this line, on a line of its own. It is stored on the
// ticket when the ticket is made, shown on the card, and added at send
// (notify.ts). The business name is Settings, Business.
export const smsOptOutLine = (businessName: string) => `${businessName}: Reply STOP to opt out.`;

// "Reply STOP" is a promise only a provider that reports STOP replies can
// keep: its description maps a callback type to `stop`, and the Owner has
// connected its callback secret, so the reply reaches the suppression list.
// Null when a marketing text message may go; otherwise the kernel's reason
// (ending "Nothing was sent.") for refusing it.
export async function smsStopProblem(env: KernelEnv, plugin: string, manifest: Manifest | null): Promise<string | null> {
  const p = manifest?.provider;
  if (!p || p.channel !== "sms") return null; // resolveChannel refuses it in its own words
  if (!p.events?.types.some((t) => t.event === "stop")) {
    return `Marketing text messages are not sent through the provider ${plugin}: its description does not report STOP replies, so a person who replies STOP to the opt-out line could not be stopped. An Owner picks a provider that reports them in Settings. ${NOT_SENT}`;
  }
  if (!(await listSecrets(env, "_kernel")).some((s) => s.name === pluginEventsSecretName(plugin))) {
    return `Marketing text messages are not sent through the provider ${plugin} yet: its callback secret is not connected, so STOP replies to the opt-out line would not reach opensignoff. An Owner connects it in Settings. ${NOT_SENT}`;
  }
  return null;
}

// The same check for the provider that carries text messages now. With no
// provider picked there is nothing to send through (the test channel stands
// in when FakeCore is on).
export const NO_STOP_PROVIDER_REASON = `Marketing text messages are not sent: no provider that reports STOP replies is chosen for text messages, so a person who replies STOP to the opt-out line could not be stopped. An Owner picks one in Settings. Nothing was sent.`;
export async function marketingSmsProblem(env: KernelEnv): Promise<string | null> {
  const choice = await channelChoice(env, "sms");
  if (!choice) return fakeCoreOn(env) ? null : NO_STOP_PROVIDER_REASON;
  const entry = await registryEntry(env, choice.plugin);
  return smsStopProblem(env, choice.plugin, entry?.manifest ?? null);
}

const what = (channel: ProviderChannel) => (channel === "sms" ? "text message" : "email");
const NOT_SENT = "Nothing was sent.";

// ---------------------------------------------------------------------------
// The request: built from the description, the kernel's fields only
// ---------------------------------------------------------------------------

// The kernel's fields for one message. A field left undefined is not sent.
export type ProviderFields = Partial<Record<ProviderSource, string>>;

// The body the description asks for, as it will be sent. A field whose
// kernel value is missing (no sender name, no unsubscribe link) is left out.
export function providerBody(p: ProviderDecl, fields: ProviderFields, unsubscribeHeaders: Record<string, string> = {}): { contentType: string; body: string } {
  const pairs: [string, string][] = [];
  for (const f of p.request.fields) {
    const v = f.value ?? (f.from !== undefined ? fields[f.from] : undefined);
    if (v !== undefined) pairs.push([f.name, v]);
  }
  const u = p.request.unsubscribe;
  if (u?.in === "fields") for (const [name, v] of unsubscribePairs(u, unsubscribeHeaders)) pairs.push([name, v]);
  if (p.request.format === "form") return { contentType: "application/x-www-form-urlencoded", body: new URLSearchParams(pairs).toString() };
  // Objects with no prototype, and a level is entered only when it is this
  // body's own, so a field name such as `constructor.prototype.x` can never
  // reach Object.prototype (the validator refuses those segments too).
  const out: Record<string, unknown> = Object.create(null);
  fields: for (const [name, v] of pairs) {
    const parts = name.split(".");
    if (parts.some((part) => FORBIDDEN_SEGMENTS.includes(part))) continue;
    let at = out;
    for (const part of parts.slice(0, -1)) {
      if (!Object.hasOwn(at, part)) at[part] = Object.create(null);
      const next = at[part];
      // A value already there (the validator refuses this clash): skip.
      if (typeof next !== "object" || next === null) continue fields;
      at = next as Record<string, unknown>;
    }
    at[parts[parts.length - 1]] = v;
  }
  return { contentType: "application/json", body: JSON.stringify(out) };
}

// Issue #200: the two kernel-filled values (List-Unsubscribe and
// List-Unsubscribe-Post, from unsubscribeFor) at the names the description
// gave. Empty when the message has no https link (a transactional message, or
// an origin that is not https): unsubscribeFor then returns no headers.
export function unsubscribePairs(u: NonNullable<ProviderDecl["request"]["unsubscribe"]>, headers: Record<string, string>): [string, string][] {
  const link = headers["List-Unsubscribe"];
  const post = headers["List-Unsubscribe-Post"];
  if (link === undefined || post === undefined || !/^<https:\/\//.test(link)) return [];
  return [[u.listUnsubscribe, link], [u.listUnsubscribePost, post]];
}

// The extra request headers a description asks for (issue #200): only the
// two kernel-filled values, under names the validator has checked.
export function providerHeaders(p: ProviderDecl, unsubscribeHeaders: Record<string, string>): Record<string, string> {
  const u = p.request.unsubscribe;
  return u?.in === "headers" ? Object.fromEntries(unsubscribePairs(u, unsubscribeHeaders)) : {};
}

// The message id at a JSON Pointer of the answer, or null. Only a short
// string (or a whole number) of plain characters counts: anything else is
// treated as no id, so provider text never reaches the timeline.
const ID = /^[A-Za-z0-9._:@+=-]{1,200}$/;
// The value at a JSON Pointer (the schema allows only plain segments, so no
// escapes), or undefined.
export function pointerValue(pointer: string, root: unknown): unknown {
  let v = root;
  for (const key of pointer.split("/").slice(1)) {
    if (Array.isArray(v) && /^(0|[1-9][0-9]*)$/.test(key)) v = v[Number(key)];
    else if (v !== null && typeof v === "object" && !Array.isArray(v) && Object.hasOwn(v, key)) v = (v as Record<string, unknown>)[key];
    else return undefined;
  }
  return v;
}
export function providerMessageId(pointer: string, text: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const v = pointerValue(pointer, parsed);
  const id = typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? String(v) : v;
  return typeof id === "string" && ID.test(id) ? id : null;
}

// ---------------------------------------------------------------------------
// Failures in kernel words
// ---------------------------------------------------------------------------

export type ProviderFailure = { ok: false; error: string; reason: string };

// The reason a status maps to: the description's own list for a 4xx, then
// the defaults. Every 5xx is unavailable, whatever the list says, and so is
// any status outside 2xx, 4xx and 5xx (a 3xx: the gateway follows no
// redirects, so the request reached the provider and was not taken).
export function reasonFor(p: Pick<ProviderDecl, "errors">, status: number): ProviderReason {
  if (status >= 400 && status < 500) {
    const listed = (p.errors ?? []).find((e) => e.status === status);
    if (listed) return listed.reason;
    if (status === 401 || status === 403) return "auth";
    if (status === 429) return "rate_limited";
    return "rejected";
  }
  return status >= 500 ? "unavailable" : "rejected";
}

// "May not have been sent" for the reasons where the provider may have taken
// it; "nothing was sent" for a refusal.
const UNSURE: readonly ProviderReason[] = ["unavailable"];

export function providerReasonText(reason: ProviderReason, plugin: string, channel: ProviderChannel, status: number): string {
  const who = `The provider ${plugin}`;
  switch (reason) {
    case "invalid_recipient":
      return `${who} refused the recipient's ${channel === "sms" ? "number" : "address"}. ${NOT_SENT}`;
    case "auth":
      return `${who} did not accept its key. An Owner checks the key connected for it on the plugin's page. ${NOT_SENT}`;
    case "rate_limited":
      return `${who}'s sending limit was reached. ${NOT_SENT} Ask again later.`;
    case "account":
      return `${who} refused the ${what(channel)} because of the account there (for example its balance or a suspension). Check the account with the provider. ${NOT_SENT}`;
    case "unavailable":
      return `${who} was unavailable (it answered ${status}), so the ${what(channel)} may not have been sent. Check with the provider before asking again.`;
    case "rejected":
    default:
      return `${who} refused the ${what(channel)} (it answered ${status}). ${NOT_SENT}`;
  }
}

export function providerFailure(p: Pick<ProviderDecl, "errors">, plugin: string, channel: ProviderChannel, status: number): ProviderFailure {
  const reason = reasonFor(p, status);
  return {
    ok: false,
    error: `provider ${plugin} answered ${status} (${reason}); ${UNSURE.includes(reason) ? "it may not have been sent" : "nothing was sent"}`,
    reason: providerReasonText(reason, plugin, channel, status),
  };
}

// ---------------------------------------------------------------------------
// The channel
// ---------------------------------------------------------------------------

// `sender` is the Owner's SMS sender for this provider (Settings), sent as
// the `from` field; for email the sender is the email sender setting.
export function providerChannel(env: KernelEnv, plugin: string, manifest: Manifest, choice: { sender: string | null }): OutboundChannel {
  const p = manifest.provider!;
  const channel = p.channel;
  return {
    name: providerChannelName(plugin),
    ...(p.dailyLimit !== undefined ? { dailyLimit: p.dailyLimit } : {}),
    // An email provider sends from the email sender setting (below).
    ...(channel === "email" ? { fromEmailSender: true as const } : {}),
    async send(to: string, message: ContactMessage, ref: OutboundRef): Promise<SendResult> {
      const fields: ProviderFields = { to };
      let unsubscribeHeaders: Record<string, string> = {};
      if (channel === "email") {
        // The same email the Cloudflare channel sends: the Owner's sender,
        // the subject, the body with the kernel's footer and, for
        // marketing, the unsubscribe link (issue #190: as on the card).
        const prepared = await prepareEmail(env, message, ref);
        if (!prepared.ok) return prepared;
        const e = prepared.email;
        Object.assign(fields, {
          from: e.sender.fromAddress,
          subject: e.subject,
          text: e.text,
          ...(e.sender.fromName ? { fromName: e.sender.fromName } : {}),
          ...(e.sender.replyTo ? { replyTo: e.sender.replyTo } : {}),
          ...(e.unsubscribe ? { unsubscribeUrl: e.unsubscribe.url } : {}),
        });
        if (e.unsubscribe) unsubscribeHeaders = e.unsubscribe.headers;
      } else {
        // Issue #199: a marketing text message goes only through a provider
        // that reports STOP replies (checked again here, at the request).
        // notify.ts has added the opt-out line the card showed.
        if (ref.purpose === "marketing") {
          const problem = await smsStopProblem(env, plugin, manifest);
          if (problem) return { ok: false, error: `provider ${plugin} cannot carry marketing text messages (no STOP replies); nothing was sent`, reason: problem };
        }
        // A text message is sent exactly as approved (with the opt-out line
        // the card showed, for marketing); nothing is added to it here.
        fields.text = message.body;
        if (choice.sender !== null) fields.from = choice.sender;
        else if (p.request.fields.some((f) => f.from === "from")) {
          return { ok: false, error: `no sender is set for provider ${plugin}; nothing was sent`, reason: `No sender number or name is set for the provider ${plugin} yet. An Owner sets it in Settings, where the provider for text messages is chosen. ${NOT_SENT}` };
        }
      }
      const { contentType, body } = providerBody(p, fields, unsubscribeHeaders);
      const req = { url: p.request.url, method: p.request.method, headers: { ...providerHeaders(p, unsubscribeHeaders), "content-type": contentType }, body, ...(p.request.credential !== undefined ? { credential: p.request.credential } : {}) };
      // The checks the gateway makes again when sending, here first so a
      // description that cannot be sent says so in kernel words.
      try {
        prepareRequest(plugin, manifest.http ?? null, req);
      } catch {
        return { ok: false, error: `provider ${plugin}'s request is not allowed by its manifest; nothing was sent`, reason: `The provider ${plugin}'s endpoint or key is not allowed by its own description. ${NOT_SENT}` };
      }
      if (p.request.credential !== undefined && !(await listSecrets(env, plugin)).some((s) => s.name === p.request.credential)) {
        return { ok: false, error: `credential ${p.request.credential} of provider ${plugin} is not connected; nothing was sent`, reason: `The key ${p.request.credential} of the provider ${plugin} is not connected yet. An Owner connects it on the plugin's page. ${NOT_SENT}` };
      }
      const limit = gatewayTimeoutMs(env);
      let res: Awaited<ReturnType<typeof gatewayFetch>>;
      try {
        res = await gatewayFetch(env, plugin, manifest.http ?? null, req, undefined, limit);
      } catch (err) {
        // Kernel text only: a runtime error can echo a header or the URL.
        if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
          return { ok: false, error: `provider ${plugin} did not answer within ${limit / 1000} seconds; it may have been sent`, reason: `The provider ${plugin} did not answer within ${limit / 1000} seconds. The ${what(channel)} may still have been sent, so check with the provider before asking again.` };
        }
        return { ok: false, error: `provider ${plugin} could not be reached; it may not have been sent`, reason: `The provider ${plugin} could not be reached, so the ${what(channel)} may not have been sent. Check with the provider before asking again.` };
      }
      if (res.status < 200 || res.status > 299) return providerFailure(p, plugin, channel, res.status);
      const id = providerMessageId(p.response.messageId, res.body.text);
      if (id === null) {
        return { ok: false, error: `provider ${plugin} answered ${res.status} without a message id at ${p.response.messageId}`, reason: `The provider ${plugin} answered without a message id where its description says, so the kernel cannot tell whether the ${what(channel)} was sent. Check with the provider before asking again.` };
      }
      return { ok: true, providerRef: id };
    },
  };
}

// ---------------------------------------------------------------------------
// The Owner's choice per channel (Settings)
// ---------------------------------------------------------------------------

export type ChannelChoice = { channel: ProviderChannel; plugin: string; sender: string | null; updatedAt: string; updatedBy: string };

export class ChannelSettingsError extends Error {}

export async function channelChoice(env: Pick<KernelEnv, "DB">, channel: ProviderChannel): Promise<ChannelChoice | null> {
  const db = await database(env);
  const r = await db.prepare("SELECT channel, plugin, sender, updated_at, updated_by FROM channel_providers WHERE channel = ?").bind(channel).first<{ channel: ProviderChannel; plugin: string; sender: string | null; updated_at: string; updated_by: string }>();
  return r ? { channel: r.channel, plugin: r.plugin, sender: r.sender, updatedAt: r.updated_at, updatedBy: r.updated_by } : null;
}

// An SMS sender: a number in full international form, or an alphanumeric
// sender id (letters, digits and spaces, 1 to 11, with a letter), as SMS
// networks allow. Which one a provider and country accept is the
// provider's to say.
const SMS_SENDER = /^(\+[1-9][0-9]{6,14}|(?=[A-Za-z0-9 ]*[A-Za-z])[A-Za-z0-9][A-Za-z0-9 ]{0,10})$/;

// `{ channel, plugin, sender? }`: plugin null goes back to the kernel's
// default (Cloudflare Email Service for email when the deploy has it,
// nothing for SMS). Only an installed plugin whose description serves that
// channel can be picked.
export async function setChannelChoice(env: KernelEnv, input: Record<string, unknown>, by: { userId: string }): Promise<ChannelChoice | null> {
  for (const k of Object.keys(input)) if (!["channel", "plugin", "sender"].includes(k)) throw new ChannelSettingsError(`unknown field ${k}`);
  const channel = input.channel;
  if (channel !== "email" && channel !== "sms") throw new ChannelSettingsError('channel must be "email" or "sms".');
  const db = await database(env);
  if (input.plugin === null) {
    if (input.sender !== undefined && input.sender !== null) throw new ChannelSettingsError("sender is set with a provider plugin only.");
    await db.prepare("DELETE FROM channel_providers WHERE channel = ?").bind(channel).run();
    return null;
  }
  if (typeof input.plugin !== "string") throw new ChannelSettingsError("plugin must be the name of an installed provider plugin, or null for the default.");
  const entry = await registryEntry(env, input.plugin);
  if (!entry || entry.manifest.provider?.channel !== channel) throw new ChannelSettingsError(`No installed plugin named ${JSON.stringify(input.plugin).slice(0, 60)} is a provider for ${what(channel)}s.`);
  let sender: string | null = null;
  if (input.sender !== undefined && input.sender !== null && input.sender !== "") {
    if (channel === "email") throw new ChannelSettingsError("An email provider sends from the email sender address in Settings; sender is for text messages only.");
    if (typeof input.sender !== "string" || !SMS_SENDER.test(input.sender)) {
      throw new ChannelSettingsError("sender must be a number in full international form, such as +15550100100, or a sender name of 1 to 11 letters, digits and spaces with at least one letter.");
    }
    sender = input.sender;
  }
  const now = new Date().toISOString();
  await db
    .prepare(
      "INSERT INTO channel_providers (channel, plugin, sender, updated_at, updated_by) VALUES (?, ?, ?, ?, ?) ON CONFLICT (channel) DO UPDATE SET plugin = excluded.plugin, sender = excluded.sender, updated_at = excluded.updated_at, updated_by = excluded.updated_by",
    )
    .bind(channel, entry.name, sender, now, by.userId)
    .run();
  return { channel, plugin: entry.name, sender, updatedAt: now, updatedBy: by.userId };
}

// Issue #155: an uninstalled provider stops being the choice, so a later
// install of the same name is not picked without the Owner.
export async function forgetChannelChoices(env: Pick<KernelEnv, "DB">, plugin: string): Promise<void> {
  const db = await database(env);
  await db.prepare("DELETE FROM channel_providers WHERE plugin = ?").bind(plugin).run();
}

// What GET /api/settings/channels answers: per channel, the choice and the
// installed providers that could be picked, each with what it sends where.
export async function channelSettings(env: KernelEnv, installed: { name: string; displayName: string; manifest: Manifest }[]) {
  const out = [];
  for (const channel of ["email", "sms"] as const) {
    const choice = await channelChoice(env, channel);
    const providers = installed
      .filter((p) => p.manifest.provider?.channel === channel)
      .map((p) => ({ plugin: p.name, displayName: p.displayName, host: hostOf(p.manifest.provider!.request.url), sends: sentFields(p.manifest.provider!) }));
    const chosen = choice ? providers.some((p) => p.plugin === choice.plugin) : false;
    out.push({
      channel,
      choice,
      // The plugin chosen is gone or no longer serves the channel: nothing
      // is sent on it until an Owner picks again (no quiet fallback).
      ...(choice && !chosen ? { problem: `The provider ${choice.plugin} chosen for ${what(channel)}s is not installed or no longer serves them, so no ${what(channel)} is sent until an Owner picks again.` } : {}),
      kernelDefault: channel === "email" ? (env.EMAIL !== undefined ? "cloudflare-email" : null) : null,
      providers,
    });
  }
  return out;
}

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
};

// Plain words for the install card and Settings: which of the kernel's
// fields leave for the provider.
const SOURCE_WORDS: Record<ProviderSource, string> = {
  to: "the recipient's address or number",
  text: "the message text",
  subject: "the subject",
  from: "your sender",
  fromName: "your sender name",
  replyTo: "your reply-to address",
  unsubscribeUrl: "the person's unsubscribe link",
};
export function sentFields(p: ProviderDecl): string[] {
  return p.request.fields.filter((f) => f.from !== undefined).map((f) => SOURCE_WORDS[f.from!]);
}

// The install card's lines for a provider (install.ts consentItems).
export function providerConsentText(p: ProviderDecl): string {
  const fixed = p.request.fields.filter((f) => f.value !== undefined).map((f) => `${f.name}=${f.value}`);
  return [
    `Once you pick it in Settings, every approved ${what(p.channel)} goes to ${p.request.method} ${p.request.url}.`,
    `What leaves for ${hostOf(p.request.url)}: ${sentFields(p).join(", ")}.`,
    fixed.length ? `Fixed values it adds: ${fixed.join(", ")}.` : "",
    p.request.unsubscribe ? `For marketing email it also sends the one-click unsubscribe pair, filled by opensignoff, as ${p.request.unsubscribe.in === "headers" ? "request headers" : "body fields"} ${p.request.unsubscribe.listUnsubscribe} and ${p.request.unsubscribe.listUnsubscribePost}.` : "",
    p.request.credential ? `Sent with the key ${p.request.credential}.` : "No key is sent.",
    p.dailyLimit !== undefined ? `At most ${p.dailyLimit} messages a day (UTC) through it.` : "",
    p.events ? `It may report ${[...new Set(p.events.types.map((t) => t.event))].join(", ")} events, which put the address on the suppression list.` : "",
    "opensignoff checks consent, the suppression and do-not-contact lists and the daily limits before anything is sent; the plugin runs no code to send.",
  ]
    .filter((x) => x !== "")
    .join(" ");
}
