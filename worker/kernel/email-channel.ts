// The email channel: Cloudflare Email Service, the `send_email` binding
// (EMAIL standalone, OS_EMAIL embedded), behind OutboundChannel.
// docs/kernel.md describes it.
//
// - The binding is the whole switch: without it, outboundChannel() has no
//   email channel and an approved email fails as before ("No email channel is
//   connected yet").
// - The sender (from address, from name, reply-to) is an Owner setting, never
//   a plugin's. Until a from address is set, every send is refused with a
//   plain reason.
// - The kernel adds a footer to every email: the business name and address
//   (Settings, Business) and, for a marketing message, an unsubscribe line.
//   The unsubscribe link and the one-click List-Unsubscribe headers are
//   issue #162 (unsubscribeLink below, unsubscribe.ts).
// - Email Service errors are mapped to kernel words by their `code`; the
//   service's own message never becomes a reason (issue #52).
//
// Checked against developers.cloudflare.com, Email Service "Email Sending
// Workers API" and "Send bindings" (both last updated 2026-11-17), on
// 2026-12-11: send(builder) with from, to, subject, text, replyTo; an
// EmailAddress needs both email and name; errors are Error objects with a
// `code`; a malformed argument is a TypeError without one.
import { hiddenChars } from "../../src/shell/visible.ts";
import type { KernelEnv } from "./env.ts";
import type { OutboundChannel, OutboundRef, OutMessage } from "./outbound.ts";
import { database } from "./schema.ts";
import { unsubscribeFor, type UnsubscribeLink } from "./unsubscribe.ts";

export const EMAIL_CHANNEL_NAME = "cloudflare-email";

// The part of the binding the channel uses (workers-types `SendEmail`), so a
// test can pass a fake.
export type EmailBinding = { send(message: EmailMessageBuilder): Promise<EmailSendResult> };

export type SendOutcome = { ok: true; providerRef: string } | { ok: false; error: string; reason: string };

// ---------------------------------------------------------------------------
// The sender: an Owner setting (GET/POST /api/settings/email)
// ---------------------------------------------------------------------------

export type EmailSender = { fromAddress: string; fromName: string | null; replyTo: string | null; updatedAt: string; updatedBy: string };

export class EmailSettingsError extends Error {}

// A plain address: no display name, no comments, no spaces. Email Service
// checks the rest (and refuses a domain that is not onboarded).
export const ADDRESS = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]{1,64}@(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

export async function getEmailSender(env: Pick<KernelEnv, "DB">): Promise<EmailSender | null> {
  const db = await database(env);
  const r = await db.prepare("SELECT from_address, from_name, reply_to, updated_at, updated_by FROM email_sender WHERE id = 1").first<{ from_address: string; from_name: string | null; reply_to: string | null; updated_at: string; updated_by: string }>();
  return r ? { fromAddress: r.from_address, fromName: r.from_name, replyTo: r.reply_to, updatedAt: r.updated_at, updatedBy: r.updated_by } : null;
}

export async function setEmailSender(env: Pick<KernelEnv, "DB">, input: Record<string, unknown>, by: { userId: string }): Promise<EmailSender> {
  for (const k of Object.keys(input)) if (!["fromAddress", "fromName", "replyTo"].includes(k)) throw new EmailSettingsError(`unknown field ${k}`);
  const address = (field: "fromAddress" | "replyTo", optional: boolean): string | null => {
    const v = input[field];
    if (optional && (v === undefined || v === null || v === "")) return null;
    if (typeof v !== "string" || !ADDRESS.test(v.trim())) throw new EmailSettingsError(`${field} must be a plain email address, such as hello@example.com.`);
    return v.trim();
  };
  const fromAddress = address("fromAddress", false)!;
  const replyTo = address("replyTo", true);
  let fromName: string | null = null;
  const n = input.fromName;
  if (n !== undefined && n !== null && n !== "") {
    if (typeof n !== "string" || n.trim() === "" || n.length > 100) throw new EmailSettingsError("fromName must be 1 to 100 characters.");
    if (hiddenChars(n, { newlines: false }).length || /[\r\n]/.test(n)) throw new EmailSettingsError("fromName is one line of text with no hidden or control characters.");
    fromName = n.trim();
  }
  const db = await database(env);
  const now = new Date().toISOString();
  await db
    .prepare(
      "INSERT INTO email_sender (id, from_address, from_name, reply_to, updated_at, updated_by) VALUES (1, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET from_address = excluded.from_address, from_name = excluded.from_name, reply_to = excluded.reply_to, updated_at = excluded.updated_at, updated_by = excluded.updated_by",
    )
    .bind(fromAddress, fromName, replyTo, now, by.userId)
    .run();
  return { fromAddress, fromName, replyTo, updatedAt: now, updatedBy: by.userId };
}

// ---------------------------------------------------------------------------
// The footer
// ---------------------------------------------------------------------------

// Issue #162: the signed public unsubscribe link for this contact and
// channel, with the one-click List-Unsubscribe and List-Unsubscribe-Post
// headers (RFC 8058; both on Email Service's header allowlist, checked on
// developers.cloudflare.com "Email headers", last updated 2026-11-11, on
// 2026-12-11; List-Unsubscribe must be an https: URI). Null when PUBLIC_ORIGIN is
// not an https: origin or VAULT_KEY is missing: then the footer asks the
// reader to reply instead, and no header is sent.
export async function unsubscribeLink(env: KernelEnv, to: { contactId: string; channel: "email" }): Promise<UnsubscribeLink | null> {
  try {
    return await unsubscribeFor(env, to);
  } catch (err) {
    console.error(`email channel: the unsubscribe link could not be made, so this marketing email asks for a reply instead: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

// What the approval card shows where the personal unsubscribe link goes: the
// link is made for each person when the email is sent.
export const FOOTER_LINK_STANDIN = "[a link made for this person when the email is sent]";

export function emailFooter(business: { name: string; address: string }, marketing: boolean, unsubscribeUrl: string | null): string {
  const lines = ["-- ", business.name, business.address];
  if (marketing) {
    lines.push(
      "",
      unsubscribeUrl
        ? `You are getting this email because you agreed to hear from ${business.name}. To stop, open ${unsubscribeUrl}`
        : `You are getting this email because you agreed to hear from ${business.name}. To stop, reply to this email and ask to unsubscribe.`,
    );
  }
  return lines.join("\n");
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// The HTML part as sent: the plugin's HTML exactly, then the kernel's footer
// (the lines of the text footer, the unsubscribe link as a link), before the
// last </body> when there is one, else at the end. `unsubscribeUrl`
// "standin": the approval card's view.
export function emailHtml(html: string, footer: { business: { name: string; address: string }; marketing: boolean; unsubscribeUrl: string | null | "standin" }): string {
  const b = footer.business;
  const stop =
    footer.unsubscribeUrl === "standin"
      ? `To stop, <a>unsubscribe</a> ${esc(FOOTER_LINK_STANDIN)}.`
      : footer.unsubscribeUrl
        ? `To stop, <a href="${esc(footer.unsubscribeUrl)}">unsubscribe</a>.`
        : "To stop, reply to this email and ask to unsubscribe.";
  const block =
    `<div style="margin-top:24px;padding-top:12px;border-top:1px solid #ccc;font:13px/1.4 sans-serif;color:#555"><p>${esc(b.name)}<br>${esc(b.address)}</p>` +
    (footer.marketing ? `<p>You are getting this email because you agreed to hear from ${esc(b.name)}. ${stop}</p>` : "") +
    "</div>";
  const at = html.toLowerCase().lastIndexOf("</body>");
  return at === -1 ? html + block : html.slice(0, at) + block + html.slice(at);
}

// ---------------------------------------------------------------------------
// Errors: Email Service codes in kernel words
// ---------------------------------------------------------------------------

const NOT_SENT = "Nothing was sent.";
const SENDER_DOMAIN = `The sender address is not on a domain set up for Cloudflare Email Sending. Onboard its domain in Cloudflare's Email Service, or use another sender, then ask again. ${NOT_SENT}`;
const RECIPIENT_RESTRICTED = `Cloudflare Email Service may only send to the account's verified addresses for now (the sender's domain is not onboarded for sending, or the plan allows only verified addresses). ${NOT_SENT}`;
const LIMIT = `Cloudflare Email Service's sending limit was reached. ${NOT_SENT} Ask again later.`;
const MALFORMED = `Cloudflare Email Service refused the message as malformed. ${NOT_SENT}`;

const REASONS: Record<string, string> = {
  E_SENDER_NOT_VERIFIED: SENDER_DOMAIN,
  E_SENDER_DOMAIN_NOT_AVAILABLE: SENDER_DOMAIN,
  E_SENDER_DOMAIN_NOT_CONFIGURED: SENDER_DOMAIN,
  E_EMAIL_SENDING_NOT_READY: `Cloudflare is still setting up email sending for the sender's domain. ${NOT_SENT} Ask again later.`,
  E_RECIPIENT_NOT_ALLOWED: RECIPIENT_RESTRICTED,
  E_RECIPIENT_PLAN_RESTRICTED: RECIPIENT_RESTRICTED,
  E_RECIPIENT_SUPPRESSED: `Cloudflare Email Service has this address, or the sender address, on its suppression list (an earlier bounce or complaint). ${NOT_SENT}`,
  E_ACCOUNT_SUSPENDED: `Cloudflare has paused email sending for this account. Check Email Service in the Cloudflare dashboard. ${NOT_SENT}`,
  E_RATE_LIMIT_EXCEEDED: LIMIT,
  E_DAILY_LIMIT_EXCEEDED: LIMIT,
  E_DELIVERY_FAILED: "The recipient's mail server did not accept the email, so it was not delivered.",
  E_INTERNAL_SERVER_ERROR: "Cloudflare Email Service was unavailable, so the email may not have been sent. Check the Email Service logs before asking again.",
  E_CONTENT_TOO_LARGE: `The email is larger than Cloudflare Email Service allows. ${NOT_SENT}`,
  E_VALIDATION_ERROR: MALFORMED,
  E_FIELD_MISSING: MALFORMED,
  E_TOO_MANY_RECIPIENTS: MALFORMED,
  E_TOO_MANY_ATTACHMENTS: MALFORMED,
};
const UNKNOWN_REASON = `Cloudflare Email Service refused the message. ${NOT_SENT}`;

// The kernel's failure for a thrown send(): the reason in kernel words, and
// as the stored error only the code (when it looks like one), never the
// service's message.
export function emailFailure(err: unknown): { ok: false; error: string; reason: string } {
  const raw = err instanceof Error ? (err as Error & { code?: unknown }).code : undefined;
  const code = typeof raw === "string" && /^E_[A-Z_]{1,60}$/.test(raw) ? raw : null;
  const reason = (code && REASONS[code]) ?? (code?.startsWith("E_HEADER") ? MALFORMED : UNKNOWN_REASON);
  // Delivery failed or the service was down: it may have gone out after all.
  const unsure = code === "E_DELIVERY_FAILED" || code === "E_INTERNAL_SERVER_ERROR";
  return { ok: false, error: `Cloudflare Email Service refused the message (${code ?? (err instanceof TypeError ? "TypeError" : "no code")}); ${unsure ? "it may not have been sent" : "nothing was sent"}`, reason };
}

// ---------------------------------------------------------------------------
// The channel
// ---------------------------------------------------------------------------

export const NO_SENDER_REASON = `No sender address is set for email yet. An Owner sets it in Settings (the from address, and optionally a name and a reply-to address). ${NOT_SENT}`;
export const NO_BUSINESS_REASON = `The business name and address are not set yet, and every email carries them at the bottom. An Owner sets them in Settings, Business. ${NOT_SENT}`;
const SUBJECT_LINE_BREAK = `The subject has a line break, which an email subject cannot have. ${NOT_SENT}`;

async function businessIdentity(env: Pick<KernelEnv, "DB">): Promise<{ name: string; address: string } | null> {
  const db = await database(env);
  return db.prepare("SELECT name, address FROM business_identity WHERE id = 1").first<{ name: string; address: string }>();
}

// An email as the kernel sends it, whatever carries it: the Owner's sender,
// the subject (the business fallback when the message has none), the
// approved body with the kernel's footer, and for marketing the personal
// unsubscribe link and its headers.
export type PreparedEmail = {
  sender: EmailSender;
  subject: string;
  text: string;
  // The HTML part, with the same footer, when the message has one.
  html: string | null;
  unsubscribe: UnsubscribeLink | null;
};

export async function prepareEmail(env: KernelEnv, message: OutMessage, ref: OutboundRef): Promise<{ ok: true; email: PreparedEmail } | { ok: false; error: string; reason: string }> {
  // Issue #258: the sender the approval froze, else the Owner's default.
  const sender: EmailSender | null = ref.sender ? { fromAddress: ref.sender.address, fromName: ref.sender.name, replyTo: ref.sender.replyTo, updatedAt: "", updatedBy: "" } : await getEmailSender(env);
  if (!sender) return { ok: false, error: "no sender address is set; nothing was sent", reason: NO_SENDER_REASON };
  const body = await emailBody(env, message, ref);
  return body.ok ? { ok: true, email: { sender, ...body.email } } : body;
}

// The email itself, whatever carries it (the test channel records this):
// the approved subject, text and HTML with the kernel's footer, and for
// marketing the personal unsubscribe link.
export async function emailBody(env: KernelEnv, message: OutMessage, ref: OutboundRef): Promise<{ ok: true; email: Omit<PreparedEmail, "sender"> } | { ok: false; error: string; reason: string }> {
  const business = await businessIdentity(env);
  if (!business) return { ok: false, error: "the business name and address are not set; nothing was sent", reason: NO_BUSINESS_REASON };
  const subject = message.subject;
  if (/[\r\n]/.test(subject)) return { ok: false, error: "the subject has a line break; nothing was sent", reason: SUBJECT_LINE_BREAK };
  const marketing = ref.purpose === "marketing";
  const unsubscribe = marketing ? await unsubscribeLink(env, { contactId: message.contactId, channel: "email" }) : null;
  const footer = emailFooter(business, marketing, unsubscribe?.url ?? null);
  const html = ref.html !== undefined ? emailHtml(ref.html, { business, marketing, unsubscribeUrl: unsubscribe?.url ?? null }) : null;
  return { ok: true, email: { subject, text: `${message.body}\n\n${footer}\n`, html, unsubscribe } };
}

// `binding` is env.EMAIL; outboundChannel() (outbound.ts) calls this only
// when it is there.
export function cloudflareEmailChannel(env: KernelEnv, binding: EmailBinding): OutboundChannel {
  return {
    name: EMAIL_CHANNEL_NAME,
    fromEmailSender: true,
    async send(to: string, message: OutMessage, ref: OutboundRef): Promise<SendOutcome> {
      const prepared = await prepareEmail(env, message, ref);
      if (!prepared.ok) return prepared;
      const { sender, subject, text, html, unsubscribe } = prepared.email;
      const builder: EmailMessageBuilder = {
        from: sender.fromName ? { email: sender.fromAddress, name: sender.fromName } : sender.fromAddress,
        to,
        subject,
        text,
        ...(html !== null ? { html } : {}),
        ...(sender.replyTo ? { replyTo: sender.replyTo } : {}),
        ...(unsubscribe ? { headers: unsubscribe.headers } : {}),
      };
      let result: EmailSendResult | undefined;
      try {
        result = await binding.send(builder);
      } catch (err) {
        return emailFailure(err);
      }
      // With "Drop suppressed recipients" on, Cloudflare may drop the only
      // recipient; what send() returns then is not documented. Without a
      // message id the kernel cannot say it was sent.
      const id = result?.messageId;
      if (typeof id !== "string" || id === "") {
        return { ok: false, error: "Cloudflare Email Service returned no message id", reason: "Cloudflare Email Service returned no message id, so the kernel cannot tell whether the email was sent. Check the Email Service logs before asking again." };
      }
      return { ok: true, providerRef: id.slice(0, 300) };
    },
  };
}
