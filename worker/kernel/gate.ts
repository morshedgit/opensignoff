// The gate for what leaves the system (docs/store.md section 4). Every
// email, text message and published page passes it: the ask, before a
// ticket exists, and the release, every time something actually leaves.
//
// - A message: askMessage (notify.ts prepareContactMessage) checks the
//   recipient (an address, the suppression and do-not-contact lists, consent
//   for its purpose and channel) and the channel's conditions below, and
//   freezes the exact content; releaseMessage (notify.ts
//   deliverContactMessage) checks all of it again and sends through the
//   channel within the daily limit. A single message, an automation's
//   message and every recipient of a campaign go through both.
// - A page: askPage (pages.ts preparePage) runs the page check; the
//   approval's performer publishes it (pages.ts publishFromTicket), which
//   runs the store checks again.
import { getEmailSender } from "./email-channel.ts";
import type { KernelEnv } from "./env.ts";
import { resolveChannel } from "./outbound.ts";
import { marketingSmsProblem } from "./providers.ts";
import { database } from "./schema.ts";

export { prepareContactMessage as askMessage, deliverContactMessage as releaseMessage } from "./notify.ts";
export { preparePage as askPage, publishFromTicket as releasePage } from "./pages.ts";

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
