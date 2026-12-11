// The pure rules of a campaign (issue #160, docs/kernel.md section 26),
// apart from campaigns.ts so plain Node tests can load them
// (scripts/campaigns.unit.test.ts): the message's checks and rendering, the
// days the daily limit spreads a campaign over, and what a failed send means
// for the rest of it.
import { parseTemplate, renderTemplate, TemplateError, type MessageTemplate, type TemplateVar } from "../../src/shell/template.ts";

// The blanks a campaign may use: filled by the kernel from its own records,
// the same for an automation (automation-rules.ts). No values and no plugin
// contact fields: nothing a plugin writes per person.
export const CAMPAIGN_BLANKS: readonly string[] = ["contact.name", "contact.firstName", "business.name", "business.address"];

export class CampaignInputError extends Error {
  readonly status: 400 | 404 | 409 | 422;
  readonly code: string;
  constructor(status: 400 | 404 | 409 | 422, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
export const bad = (message: string): never => {
  throw new CampaignInputError(400, "input.invalid", message);
};


// Checks the message as written: sizes, one-line subject, and only the
// kernel's blanks. Throws CampaignInputError.
export function readCampaignMessage(input: { subject?: unknown; body?: unknown }, channel: "email" | "sms"): MessageTemplate {
  const { subject, body } = input;
  if (typeof body !== "string" || body.trim() === "" || body.length > 10_000) bad("body must be 1 to 10000 characters.");
  if (subject !== undefined && subject !== null && subject !== "") {
    if (channel === "sms") bad("A text message has no subject.");
    if (typeof subject !== "string" || subject.length > 200) bad("subject must be at most 200 characters.");
    if (/[\r\n]/.test(subject as string)) bad("A subject is one line.");
  }
  const t: MessageTemplate = { body: body as string, ...(typeof subject === "string" && subject !== "" ? { subject } : {}) };
  for (const [field, text] of [["subject", t.subject], ["body", t.body]] as const) {
    if (text === undefined) continue;
    let parts: ReturnType<typeof parseTemplate>;
    try {
      parts = parseTemplate(text, field);
    } catch (err) {
      if (err instanceof TemplateError) bad(`The message was not used: ${err.message}`);
      throw err;
    }
    for (const p of parts) {
      if (p.kind === "tag" && !CAMPAIGN_BLANKS.includes(p.name)) bad(`{{ ${p.name} }} cannot be used in a campaign: only {{ contact.name }}, {{ contact.firstName }}, {{ business.name }} and {{ business.address }}, which opensignoff fills from its own records.`);
    }
  }
  return t;
}

// The message for one recipient, from what was frozen: the name the
// approver saw and the business as it was. Pure, so the card (built from the
// same rows) and the send give the same text. Throws TemplateError.
export function renderFor(template: MessageTemplate, name: string | null, business: { name: string; address: string } | null): { subject?: string; body: string; vars: TemplateVar[] } {
  return renderTemplate(template, { contact: { name }, business, values: {} });
}

// How many UTC days the daily sending limit spreads `n` messages over, if
// nothing else is sent: from the setting only, so the card (and its digest)
// does not change as the day's count moves.
export const daysToSend = (n: number, dailyMessages: number): number => Math.max(1, Math.ceil(n / Math.max(1, dailyMessages)));

// What a failed send means for the campaign, from the kernel's own error
// text (notify.ts, outbound.ts, email-channel.ts):
// - skip: this recipient may not get it now (consent, suppression, the
//   address); the rest go on;
// - wait: the provider's rate or daily limit; the recipient waits;
// - unknown: the channel cannot tell whether it went (a timeout, an answer
//   without a message id); never sent again (issue #164's rule);
// - stop: every recipient would fail alike (no channel, no sender, the
//   business changed, the provider refuses the sender or the account), so
//   the campaign stops once with this reason;
// - fail: this message failed; it is counted, the rest go on.
export type Outcome = "skip" | "wait" | "unknown" | "stop" | "fail";
export function classify(error: string): Outcome {
  if (error.startsWith("no consent for marketing") || error.startsWith("the address is on the suppression list") || error.startsWith("the number is not in full international form")) return "skip";
  if (/E_RATE_LIMIT_EXCEEDED|E_DAILY_LIMIT_EXCEEDED/.test(error)) return "wait";
  if (/may (still )?have been sent|may not have been sent|cannot tell whether|without a message id|no message id/.test(error)) return "unknown";
  if (
    /^no (email|sms) channel is configured/.test(error) ||
    error.startsWith("no sender address is set") ||
    error.startsWith("the business name and address are not set") ||
    error.startsWith("the business name or address changed") ||
    error.startsWith("the subject has a line break") ||
    // Issue #199: a marketing text message with no provider that reports STOP
    // replies, or whose opt-out line no longer matches (every recipient alike).
    error.startsWith("the text message provider does not report STOP replies") ||
    /^provider .* cannot carry marketing text messages/.test(error) ||
    error.startsWith("the business name changed") ||
    error.startsWith("no opt-out line was approved") ||
    /^the (email|sms) provider .* is not installed/.test(error) ||
    /^no sender is set for provider/.test(error) ||
    /^credential .* is not connected/.test(error) ||
    /request is not allowed by its manifest/.test(error) ||
    /^provider .* answered \d+ \(account\)/.test(error) ||
    /E_SENDER_NOT_VERIFIED|E_SENDER_DOMAIN_NOT_AVAILABLE|E_SENDER_DOMAIN_NOT_CONFIGURED|E_EMAIL_SENDING_NOT_READY|E_ACCOUNT_SUSPENDED/.test(error)
  )
    return "stop";
  return "fail";
}
