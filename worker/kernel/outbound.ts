// The outbound channel an approved contact message, or a double opt-in
// confirmation, goes through (notify.ts, forms.ts). No real SMS or email
// provider is connected in this version: outside the test harness there is
// no channel. Kept apart from notify.ts so plain Node tests can load forms.ts.
import type { ContactMessage } from "../../contract/v0/types.ts";
import type { KernelEnv } from "./env.ts";
import { fakeCore, fakeCoreOn } from "./fake-core-access.ts";
import { activeSuppression } from "./suppression.ts";

// The interface a real SMS or email provider will implement. `approvalId` is
// null only for a double opt-in confirmation, which the kernel sends without
// a ticket (its wording was approved with the form; consent.ts). `purpose`
// is what the suppression list checks against (missing counts as
// marketing): a transactional message is stopped only by a hard bounce.
//
// For the email channel (#156): return the adapter from outboundChannel
// below, so every send passes the suppression guard, and for every
// marketing email call unsubscribeFor (unsubscribe.ts) with the contact and
// channel: it returns the footer line with the link and the
// List-Unsubscribe and List-Unsubscribe-Post headers to add.
export type SendRef = { approvalId: string | null; plugin: string; purpose?: "marketing" | "transactional" };
export type SendResult = { ok: true; providerRef: string } | { ok: false; error: string; suppressed?: true };
export interface OutboundChannel {
  readonly name: string;
  send(to: string, message: ContactMessage, ref: SendRef): Promise<SendResult>;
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

// Issue #162: the suppression list, checked by the channel itself, so no
// caller can send past it. The error is kernel text with no address in it.
function guarded(env: KernelEnv, channel: "email" | "sms", inner: OutboundChannel): OutboundChannel {
  return {
    name: inner.name,
    async send(to, message, ref) {
      const reason = await activeSuppression(env, channel, to, ref.purpose ?? "marketing");
      if (reason) return { ok: false, error: `the address is on the suppression list (${reason}); nothing was sent`, suppressed: true };
      return inner.send(to, message, ref);
    },
  };
}

export function outboundChannel(env: KernelEnv, channel: "email" | "sms"): OutboundChannel | null {
  if (fakeCoreOn(env)) return guarded(env, channel, testChannel(env, channel));
  return null;
}

export const noChannelReason = (channel: "email" | "sms") => `No ${channel === "sms" ? "text message (SMS)" : "email"} channel is connected yet, so nothing was sent.`;

