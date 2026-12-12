// The outbound channel an approved contact message, or a double opt-in
// confirmation, goes through (notify.ts, forms.ts). Email goes through
// Cloudflare Email Service when the deploy has the send_email binding
// (EMAIL; issue #156, email-channel.ts), or through the provider plugin an
// Owner picked for the channel (issue #155, providers.ts). Kept apart from
// notify.ts so plain Node tests can load forms.ts.
import type { ContactMessage } from "../../contract/v0/types.ts";
import { cloudflareEmailChannel } from "./email-channel.ts";
import type { KernelEnv } from "./env.ts";
import { fakeCore, fakeCoreOn } from "./fake-core-access.ts";
import { defaultCountryCode } from "./phone.ts";
import { channelChoice, providerChannel } from "./providers.ts";
import { registryEntry } from "./registry.ts";
import { activeSuppression, normalizeAddress, suppressedText } from "./suppression.ts";

// `approvalId` is null only for a double opt-in confirmation, which the
// kernel sends without a ticket (its wording was approved with the form;
// consent.ts). `purpose` is what the caller resolved: "marketing" unless the
// message names a declared transactional class (notify.ts messagePurpose);
// the confirmation is "transactional". The email channel adds the
// unsubscribe line and the one-click headers to marketing only
// (unsubscribe.ts, issue #162), and the suppression list checks against it:
// a transactional message is stopped only by a hard bounce.
// `html`: the HTML version of an email body, rendered for this person and
// approved with the text (docs/store.md section 6); the channel adds the
// footer to it as to the text.
export type OutboundRef = { approvalId: string | null; plugin: string; purpose: "marketing" | "transactional"; html?: string };

// The interface a real SMS or email provider implements. A failure may carry
// `reason`, the kernel's own words for it (issue #52); provider text is never
// a reason. Every channel is handed out by outboundChannel below, wrapped in
// the suppression guard (issue #162).
export type SendResult = { ok: true; providerRef: string } | { ok: false; error: string; reason?: string; suppressed?: true };
export interface OutboundChannel {
  readonly name: string;
  // The provider's own daily limit, when it has one lower than the Owner's
  // (issue #164): messages over it wait for the next UTC day too.
  readonly dailyLimit?: number;
  // Set by a channel that sends every email from the Owner's sender address
  // (Settings; email-channel.ts prepareEmail) and so sends none while that
  // is not set. An email campaign is not made then (campaigns.ts, issue
  // #214). The test channel has no sender.
  readonly fromEmailSender?: true;
  send(to: string, message: ContactMessage, ref: OutboundRef): Promise<SendResult>;
}

// Test-only channel: records the message in FakeCore and says it was sent.
// Available only when the harness turns FakeCore on.
const testChannel = (env: KernelEnv, channel: "email" | "sms"): OutboundChannel => ({
  name: `test-${channel}`,
  async send(to, message, ref) {
    if (await fakeCore(env).channelFails()) return { ok: false, error: "the test channel refused the message" };
    const seq = await fakeCore(env).record(ref.plugin, "OUTBOUND", "send", [{ to, channel, approvalId: ref.approvalId, message, ...(ref.html !== undefined ? { html: ref.html } : {}) }]);
    return { ok: true, providerRef: `test-${seq}` };
  },
});

// Issue #162: the suppression list, checked by the channel itself, so no
// caller can send past it. The error and reason are kernel text with no
// address in them.
export const NOT_INTERNATIONAL = "The number is not in full international form, so it cannot be checked against the suppression list. Nothing was sent.";
function guarded(env: KernelEnv, channel: "email" | "sms", inner: OutboundChannel): OutboundChannel {
  return {
    name: inner.name,
    ...(inner.dailyLimit !== undefined ? { dailyLimit: inner.dailyLimit } : {}),
    ...(inner.fromEmailSender ? { fromEmailSender: true as const } : {}),
    async send(to, message, ref) {
      // A phone number is checked, and sent to, only in full international
      // form (issue #183); a number that cannot be put in it is not sent.
      if (channel === "sms") {
        const full = normalizeAddress("sms", to, await defaultCountryCode(env));
        if (full === null) return { ok: false, error: "the number is not in full international form; nothing was sent", reason: NOT_INTERNATIONAL, suppressed: true };
        to = full;
      }
      const reason = await activeSuppression(env, channel, to, ref.purpose);
      if (reason) return { ok: false, error: `the address is on the suppression list (${reason}); nothing was sent`, reason: `${suppressedText(reason, channel)} Nothing was sent.`, suppressed: true };
      return inner.send(to, message, ref);
    },
  };
}

// Which channel carries a message (issue #155): the provider plugin the
// Owner picked for the channel in Settings, if any; otherwise the test
// channel when FakeCore is on, Cloudflare Email Service for email when the
// deploy has the binding, and nothing for SMS. A choice whose plugin is gone
// or no longer serves the channel gives no channel, with a kernel reason:
// never a quiet switch to another provider.
export type ResolvedChannel = { ok: true; channel: OutboundChannel } | { ok: false; error: string; reason: string };

export async function resolveChannel(env: KernelEnv, channel: "email" | "sms"): Promise<ResolvedChannel> {
  const choice = await channelChoice(env, channel);
  if (choice) {
    const entry = await registryEntry(env, choice.plugin);
    if (!entry || entry.manifest.provider?.channel !== channel) {
      return {
        ok: false,
        error: `the ${channel} provider ${choice.plugin} is not installed or no longer serves ${channel}; nothing was sent`,
        reason: `The provider chosen for ${channel === "sms" ? "text messages" : "email"}, ${choice.plugin}, is not installed or no longer serves them. An Owner picks one again in Settings. Nothing was sent.`,
      };
    }
    return { ok: true, channel: guarded(env, channel, providerChannel(env, entry.name, entry.manifest, choice)) };
  }
  if (fakeCoreOn(env)) return { ok: true, channel: guarded(env, channel, testChannel(env, channel)) };
  if (channel === "email" && env.EMAIL) return { ok: true, channel: guarded(env, channel, cloudflareEmailChannel(env, env.EMAIL)) };
  return { ok: false, error: `no ${channel} channel is configured; nothing was sent`, reason: noChannelReason(channel) };
}

export async function outboundChannel(env: KernelEnv, channel: "email" | "sms"): Promise<OutboundChannel | null> {
  const r = await resolveChannel(env, channel);
  return r.ok ? r.channel : null;
}

export const noChannelReason = (channel: "email" | "sms") => `No ${channel === "sms" ? "text message (SMS)" : "email"} channel is connected yet, so nothing was sent.`;
