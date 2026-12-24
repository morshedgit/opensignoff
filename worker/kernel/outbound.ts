// The outbound channel an approved email goes through (sends.ts): Cloudflare
// Email Service when the deploy has the send_email binding (EMAIL,
// email-channel.ts), the test channel when the harness turns FakeCore on,
// and nothing otherwise. Every channel is wrapped in the suppression guard,
// so no caller can send past the suppression list.
import { cloudflareEmailChannel, emailBody } from "./email-channel.ts";
import type { KernelEnv } from "./env.ts";
import { fakeCore, fakeCoreOn } from "./fake-core-access.ts";
import { normalizeEmail } from "./identity.ts";
import { activeSuppression, suppressedText } from "./suppression.ts";

// One email to one contact: the subject and the plain text as approved. The
// HTML part, when there is one, travels in the ref.
export type OutMessage = { contactId: string; subject: string; body: string };

// `approvalId` is the sign-off the send was approved in (for a standing
// rule, the rule's). `purpose` decides the footer's unsubscribe line and
// which suppressions apply (a transactional email is stopped only by a hard
// bounce). `html`: the HTML part as approved; the channel adds the footer.
// `sender` (issue #258): the identity the approval froze; without it, the
// Owner's default sender.
// "internal" (issue #367, internal.ts): an email to the workspace's own team;
// like transactional it has no unsubscribe line and only a hard bounce stops it.
export type OutboundRef = { approvalId: string | null; plugin: string; purpose: "marketing" | "transactional" | "internal"; html?: string; sender?: { address: string; name: string | null; replyTo: string | null } };

// A failure may carry `reason`, the kernel's own words; provider text is
// never a reason.
export type SendResult = { ok: true; providerRef: string } | { ok: false; error: string; reason?: string; suppressed?: true };
export interface OutboundChannel {
  readonly name: string;
  // Set by a channel that sends every email from the Owner's sender address
  // (Settings) and so sends none while that is not set.
  readonly fromEmailSender?: true;
  // Issue #309: the provider-events endpoint (/_os/p/<name>, suppression.ts)
  // that reports on this channel's emails, if any.
  readonly eventsFrom?: string;
  // `opts.keys` (issue #425): the vault key ring the caller read once for
  // its step; only the kernel's guard (below) uses it, and it never reaches
  // the channel itself.
  send(to: string, message: OutMessage, ref: OutboundRef, opts?: { keys?: string[] }): Promise<SendResult>;
}

// Test-only channel: records the email as the kernel would send it (the
// footer and unsubscribe link added) in FakeCore and says it was sent.
const testChannel = (env: KernelEnv): OutboundChannel => ({
  name: "test-email",
  eventsFrom: "generic",
  async send(to, message, ref) {
    if (await fakeCore(env).channelFails()) return { ok: false, error: "the test channel refused the message" };
    const body = await emailBody(env, message, ref);
    if (!body.ok) return body;
    const { html, text } = body.email;
    const seq = await fakeCore(env).record(ref.plugin, "OUTBOUND", "send", [{ to, channel: "email", approvalId: ref.approvalId, purpose: ref.purpose, message, text, ...(html !== null ? { html } : {}), ...(ref.sender ? { from: ref.sender } : {}) }]);
    return { ok: true, providerRef: `test-${seq}` };
  },
});

function guarded(env: KernelEnv, inner: OutboundChannel): OutboundChannel {
  return {
    name: inner.name,
    ...(inner.fromEmailSender ? { fromEmailSender: true as const } : {}),
    ...(inner.eventsFrom ? { eventsFrom: inner.eventsFrom } : {}),
    async send(to, message, ref, opts) {
      // Issue #224: an address that does not normalize (stored before hidden
      // characters were refused, or loaded from an older backup) cannot be
      // looked up on the suppression or do-not-contact list, so "not found"
      // would mean nothing. It is not sent to.
      if (normalizeEmail(to) === null) return { ok: false, error: "the address is not a valid email address; nothing was sent", reason: NOT_SENDABLE_REASON, suppressed: true };
      const reason = await activeSuppression(env, "email", to, ref.purpose === "marketing" ? "marketing" : "transactional", opts?.keys);
      if (reason) return { ok: false, error: `the address is on the suppression list (${reason}); nothing was sent`, reason: `${suppressedText(reason, "email")} Nothing was sent.`, suppressed: true };
      return inner.send(to, message, ref);
    },
  };
}

export const NOT_SENDABLE_REASON = "This email address is not valid (it may hold a hidden character), so the stop lists cannot be checked for it. Nothing was sent. Correct the address on the contact.";

export type ResolvedChannel = { ok: true; channel: OutboundChannel } | { ok: false; error: string; reason: string };

export async function resolveChannel(env: KernelEnv): Promise<ResolvedChannel> {
  if (fakeCoreOn(env)) return { ok: true, channel: guarded(env, testChannel(env)) };
  if (env.EMAIL) return { ok: true, channel: guarded(env, cloudflareEmailChannel(env, env.EMAIL)) };
  return { ok: false, error: "no email channel is configured; nothing was sent", reason: NO_CHANNEL_REASON };
}

export const NO_CHANNEL_REASON = "No email channel is connected yet, so nothing was sent.";
