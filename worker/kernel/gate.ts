// The channel's conditions (docs/store.md section 4): the one place they
// are checked, at the ask (notify.ts prepareContactMessage, campaigns.ts
// createCampaign and sendCampaign), when a campaign is approved, and at the
// release (notify.ts deliverContactMessage).
import { getEmailSender } from "./email-channel.ts";
import type { KernelEnv } from "./env.ts";
import { resolveChannel } from "./outbound.ts";
import { marketingSmsProblem } from "./providers.ts";
import { database } from "./schema.ts";

export const NO_SMS_BUSINESS = "The business name is not set yet, and every marketing text message ends with it in its opt-out line. An Owner sets it in Settings, Business.";

// `reason` is what went wrong; `then` what to do about it. say() puts
// "Nothing was <done>." between them.
export type ChannelProblem = { code: "no-business" | "no-sender" | "sms-marketing"; reason: string; then?: string };
export const say = (p: ChannelProblem, done: "queued" | "created" | "sent"): string => `${p.reason} Nothing was ${done}.${p.then ? ` ${p.then}` : ""}`;

// What the channel needs before anything is asked for on it, the same for
// one message, an automation's message and a campaign: an email carries the
// business name and address and leaves from the Owner's sender address
// (when its carrier sends from it); a marketing text message ends with the
// business name in its opt-out line and goes only through a provider that
// reports STOP replies.
export async function channelProblem(env: KernelEnv, channel: "email" | "sms", purpose: "marketing" | "transactional"): Promise<ChannelProblem | null> {
  const db = await database(env);
  const business = await db.prepare("SELECT name, address FROM business_identity WHERE id = 1").first<{ name: string; address: string }>();
  if (channel === "email") {
    if (!business) return { code: "no-business", reason: "Every email carries the business name and address, and they are not set.", then: "An Owner sets them in Settings, Business." };
    if (!(await getEmailSender(env))) {
      const carrier = await resolveChannel(env, "email");
      if (carrier.ok && carrier.channel.fromEmailSender) return { code: "no-sender", reason: "Every email is sent from your sender address, and it is not set.", then: "An Owner sets it in Settings, Business, under Email sender." };
    }
    return null;
  }
  if (purpose !== "marketing") return null;
  const stop = await marketingSmsProblem(env);
  if (stop) return { code: "sms-marketing", reason: stop.replace(/ Nothing was sent\.$/, "") };
  if (!business?.name) return { code: "no-business", reason: NO_SMS_BUSINESS };
  return null;
}
