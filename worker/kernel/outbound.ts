// The outbound channel an approved contact message, or a double opt-in
// confirmation, goes through (notify.ts, forms.ts). Email goes through
// Cloudflare Email Service when the deploy has the send_email binding
// (EMAIL; issue #156, email-channel.ts). No SMS provider is connected. Kept
// apart from notify.ts so plain Node tests can load forms.ts.
import type { ContactMessage } from "../../contract/v0/types.ts";
import { cloudflareEmailChannel } from "./email-channel.ts";
import type { KernelEnv } from "./env.ts";
import { fakeCore, fakeCoreOn } from "./fake-core-access.ts";

// `approvalId` is null only for a double opt-in confirmation, which the
// kernel sends without a ticket (its wording was approved with the form;
// consent.ts). `purpose` is what the caller resolved: "marketing" unless the
// message names a declared transactional class (notify.ts messagePurpose);
// the confirmation is "transactional". The email channel adds the
// unsubscribe line to marketing only.
export type OutboundRef = { approvalId: string | null; plugin: string; purpose: "marketing" | "transactional" };

// The interface a real SMS or email provider implements. A failure may carry
// `reason`, the kernel's own words for it (issue #52); provider text is never
// a reason.
export interface OutboundChannel {
  readonly name: string;
  // The provider's own daily limit, when it has one lower than the Owner's
  // (issue #164): messages over it wait for the next UTC day too.
  readonly dailyLimit?: number;
  send(to: string, message: ContactMessage, ref: OutboundRef): Promise<{ ok: true; providerRef: string } | { ok: false; error: string; reason?: string }>;
}

// Test-only channel: records the message in FakeCore and says it was sent.
// Available only when the harness turns FakeCore on.
const testChannel = (env: KernelEnv, channel: "email" | "sms"): OutboundChannel => ({
  name: `test-${channel}`,
  async send(to, message, ref) {
    if (await fakeCore(env).channelFails()) return { ok: false, error: "the test channel refused the message" };
    const seq = await fakeCore(env).record(ref.plugin, "OUTBOUND", "send", [{ to, channel, approvalId: ref.approvalId, message }]);
    return { ok: true, providerRef: `test-${seq}` };
  },
});

export function outboundChannel(env: KernelEnv, channel: "email" | "sms"): OutboundChannel | null {
  if (fakeCoreOn(env)) return testChannel(env, channel);
  if (channel === "email" && env.EMAIL) return cloudflareEmailChannel(env, env.EMAIL);
  return null;
}

export const noChannelReason = (channel: "email" | "sms") => `No ${channel === "sms" ? "text message (SMS)" : "email"} channel is connected yet, so nothing was sent.`;

