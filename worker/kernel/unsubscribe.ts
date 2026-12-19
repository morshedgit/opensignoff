// The unsubscribe link (issue #162, contract 0.3).
//
// `<PUBLIC_ORIGIN>/_os/u/<token>`, the token `v1.<channel>.<contact id>.<HMAC>`
// with a key derived from VAULT_KEY (HKDF label `opensignoff-unsubscribe-v1`).
// It names one contact and one channel and never expires: a link in an old
// message must keep working.
//
// - GET shows a page with an Unsubscribe button and changes nothing, because
//   mail scanners open links.
// - POST withdraws the contact's consent to marketing on that channel,
//   through the kernel's withdrawal path (consent.ts withdrawFor), once. It
//   is also the one-click target of the email's List-Unsubscribe-Post header
//   (RFC 8058): the mailbox provider posts from its own servers, with no
//   Origin and a small body, which is never read.
//
// Neither page shows or changes anything else about the contact: no name,
// no address. A forged, altered or unknown token gets exactly the same
// answer as a good one, so the link cannot be used to learn whether a
// contact exists.
import { withdrawFor, type Channel } from "./consent.ts";
import type { KernelEnv } from "./env.ts";
import { b64url, derivedKey, unb64url } from "./forms.ts";
import { underAnyKey } from "./key-ring.ts";
const escAttr = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
import { publicOrigin, publicUrl } from "./env.ts";

const LABEL = "opensignoff-unsubscribe-v1";
export const UNSUBSCRIBE_PATH = "/_os/u/";
const TOKEN_RE = /^v1\.(email)\.([A-Za-z0-9-]{1,64})\.([A-Za-z0-9_-]{43})$/;
const message = (channel: Channel, contactId: string) => new TextEncoder().encode(`v1\n${channel}\n${contactId}`);

export async function signUnsubscribe(env: Pick<KernelEnv, "VAULT_KEY">, contactId: string, channel: Channel): Promise<string> {
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await derivedKey(env, LABEL), message(channel, contactId)));
  return `v1.${channel}.${contactId}.${b64url(sig)}`;
}

// A link signed under a key taken over from a backup still works (issue #392).
export async function verifyUnsubscribe(env: Pick<KernelEnv, "VAULT_KEY"> & { DB?: D1Database }, token: string): Promise<{ contactId: string; channel: Channel } | null> {
  const m = token.length <= 200 ? TOKEN_RE.exec(token) : null;
  if (!m) return null;
  const sig = unb64url(m[3]);
  if (!sig) return null;
  const channel = m[1] as Channel;
  return (await underAnyKey(env, async (e) => crypto.subtle.verify("HMAC", await derivedKey(e, LABEL), sig, message(channel, m[2])))) ? { contactId: m[2], channel } : null;
}

// For the email channel (#156) and any later channel: the link to put in a
// message, and for email the one-click headers. Call it for every marketing
// message (a transactional one may carry it too); `ref` names the message
// for the caller's own records and is not in the link, which is per contact
// and channel. Null when PUBLIC_ORIGIN is not an https: origin or VAULT_KEY
// is missing: then there is no working link, and a marketing message should
// not go out without one.
export type UnsubscribeLink = { url: string; headers: Record<string, string>; footer: string };
export async function unsubscribeFor(env: Pick<KernelEnv, "VAULT_KEY" | "PUBLIC_ORIGIN">, o: { contactId: string; channel: Channel; ref?: string }): Promise<UnsubscribeLink | null> {
  if (!publicOrigin(env) || !env.VAULT_KEY?.trim()) return null;
  const url = publicUrl(env, `${UNSUBSCRIBE_PATH}${await signUnsubscribe(env, o.contactId, o.channel)}`)!;
  // Email Service accepts List-Unsubscribe only with an https: URI, and the
  // one-click header only next to one; a localhost http: origin gets the
  // link without the headers.
  const headers: Record<string, string> = url.startsWith("https:") ? { "List-Unsubscribe": `<${url}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } : {};
  return o.channel === "email"
    ? { url, headers, footer: `To stop these emails, unsubscribe here: ${url}` }
    : { url, headers: {}, footer: `To stop these messages: ${url}` };
}

const PAGE = (title: string, body: string) =>
  `<!DOCTYPE html>\n<html>\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>${title}</title>\n</head>\n<body>\n<h1>${title}</h1>\n${body}\n</body>\n</html>\n`;

export function unsubscribeHeaders(origin: string): Record<string, string> {
  return {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": `default-src 'none'; form-action ${origin}${UNSUBSCRIBE_PATH}; base-uri 'none'; frame-ancestors 'none'; sandbox allow-forms`,
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cache-control": "no-store",
  };
}

export const UNSUBSCRIBED_BODY = "<p>You are unsubscribed. You will not get marketing messages from us here any more.</p>";

// `token` matched the router's character pattern. The answer depends only on
// the method and the origin check, never on whether the token is good.
export async function handleUnsubscribe(request: Request, env: KernelEnv, token: string, origin: string): Promise<Response> {
  const page = (title: string, body: string) => new Response(PAGE(title, body), { status: 200, headers: unsubscribeHeaders(origin) });
  if (request.method === "POST") {
    const o = request.headers.get("origin");
    if (o !== null && o !== "null" && o !== origin) {
      return new Response("This request did not come from this site.\n", { status: 403, headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "no-store" } });
    }
    const who = await verifyUnsubscribe(env, token);
    if (who) await withdrawFor(env, who.contactId, who.channel, "link");
    return page("Unsubscribed", UNSUBSCRIBED_BODY);
  }
  return page(
    "Unsubscribe",
    `<p>Press Unsubscribe to stop marketing messages from us.</p>\n<form method="post" action="${escAttr(publicUrl(env, `${UNSUBSCRIBE_PATH}${token}`) ?? "")}"><button type="submit">Unsubscribe</button></form>`,
  );
}
