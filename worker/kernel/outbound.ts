// The outbound channel an approved contact message, or a double opt-in
// confirmation, goes through (notify.ts, forms.ts). No real SMS or email
// provider is connected in this version: outside the test harness there is
// no channel. Kept apart from notify.ts so plain Node tests can load forms.ts.
import type { ContactMessage } from "../../contract/v0/types.ts";
import type { KernelEnv } from "./env.ts";
import { fakeCore, fakeCoreOn } from "./fake-core-access.ts";

// The interface a real SMS or email provider will implement. `approvalId` is
// null only for a double opt-in confirmation, which the kernel sends without
// a ticket (its wording was approved with the form; consent.ts).
export interface OutboundChannel {
  readonly name: string;
  // The provider's own daily limit, when it has one lower than the Owner's
  // (issue #164): messages over it wait for the next UTC day too.
  readonly dailyLimit?: number;
  send(to: string, message: ContactMessage, ref: { approvalId: string | null; plugin: string }): Promise<{ ok: true; providerRef: string } | { ok: false; error: string }>;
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
  return null;
}

export const noChannelReason = (channel: "email" | "sms") => `No ${channel === "sms" ? "text message (SMS)" : "email"} channel is connected yet, so nothing was sent.`;

