// Share links (issue #350, docs/kernel.md section 33). An item of a kind
// with `approval.share` names files in its file or image fields. Asking
// for its approval (sends.ts askItem) freezes each of those files at its
// current version in approval_shares (and approval_files, so the version is
// kept). While the approval is active, the plugin that owns the item may ask
// for a link to one of them (GATE.shareLink, sends.ts shareLinkFor); the
// core signs it here, and serves it on the public site at
// /_os/s/<token>.
//
// - The token names the approval, the file, the frozen version and an
//   expiry as far ahead as the approval's lifetime (15 minutes by default;
//   the kind's approval.shareMinutes, frozen at the ask, up to 30 days:
//   issue #461), under an HMAC with a key derived from VAULT_KEY (HKDF
//   label below), so there is no new secret. A token is checked before any
//   database read: malformed, altered, expired or further ahead than the
//   longest lifetime is the plain 404.
// - Serving needs the approval still active and that exact file version
//   still frozen on it, read in one query, and an expiry no further ahead
//   than that approval's own lifetime. Changing the item or withdrawing
//   the approval stops every link at once, also one already given out.
// - The file is never made public (public_files): its /_os/m/ address
//   stays 404. The bytes go with the same headers as a public file
//   (nosniff, the sandbox CSP, a raster image in place, anything else as a
//   download), but `no-store`, so no cache outlives the link.
import { SHARE_MINUTES_MAX } from "../../contract/v0/validate.ts";
import { b64url, derivedKey, unb64url } from "./forms.ts";
import type { KernelEnv } from "./env.ts";
import { FILE_ID, fileHeaders } from "./media.ts";
import { database } from "./schema.ts";

export const SHARE_PATH = "/_os/s/";
// Clock skew allowed on an expiry's distance ahead.
const SKEW_SECONDS = 60;
const SHARE_LABEL = "opensignoff-share-link-v1";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const message = (approvalId: string, fileId: string, version: number, exp: number) => new TextEncoder().encode(`share-v1\n${approvalId}\n${fileId}\n${version}\n${exp}`);

export type ShareToken = { approvalId: string; fileId: string; version: number; exp: number };

// The token of a link: "<approval id>.<file id>.<version>.<expiry>.<sig>".
export async function signShare(env: Pick<KernelEnv, "VAULT_KEY">, t: ShareToken): Promise<string> {
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await derivedKey(env, SHARE_LABEL), message(t.approvalId, t.fileId, t.version, t.exp)));
  return `${t.approvalId}.${t.fileId}.${t.version}.${t.exp}.${b64url(sig)}`;
}

// The token's parts when it is well formed, signed by this deploy, and not
// expired (nor more than the longest lifetime ahead); null otherwise.
export async function verifyShare(env: Pick<KernelEnv, "VAULT_KEY">, token: string, nowSeconds = Math.floor(Date.now() / 1000)): Promise<ShareToken | null> {
  const parts = token.split(".");
  if (parts.length !== 5) return null;
  const [approvalId, fileId, v, e, sig] = parts;
  if (!UUID.test(approvalId) || !FILE_ID.test(fileId) || !/^[1-9]\d{0,8}$/.test(v) || !/^\d{1,12}$/.test(e) || !/^[A-Za-z0-9_-]{43}$/.test(sig)) return null;
  const version = Number(v);
  const exp = Number(e);
  if (exp <= nowSeconds || exp > nowSeconds + SHARE_MINUTES_MAX * 60 + SKEW_SECONDS) return null;
  const bytes = unb64url(sig);
  // Only the one spelling the kernel writes.
  if (!bytes || b64url(bytes) !== sig) return null;
  const ok = await crypto.subtle.verify("HMAC", await derivedKey(env, SHARE_LABEL), bytes, message(approvalId, fileId, version, exp));
  return ok ? { approvalId, fileId, version, exp } : null;
}

const NOT_FOUND = () => new Response("Not found.\n", { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "no-store" } });

// GET/HEAD /_os/s/<token> on the public site.
export async function serveShare(env: Pick<KernelEnv, "DB" | "FILES" | "VAULT_KEY">, token: string, nowSeconds = Math.floor(Date.now() / 1000)): Promise<Response> {
  const t = await verifyShare(env, token, nowSeconds);
  if (!t || !env.FILES) return NOT_FOUND();
  const db = await database(env);
  const v = await db
    .prepare(
      "SELECT v.name, v.content_type, v.size, v.object_key, s.minutes FROM approval_shares s JOIN item_approvals a ON a.id = s.approval_id AND a.state = 'active' JOIN file_versions v ON v.file_id = s.file_id AND v.version = s.version WHERE s.approval_id = ? AND s.file_id = ? AND s.version = ?",
    )
    .bind(t.approvalId, t.fileId, t.version)
    .first<{ name: string; content_type: string; size: number; object_key: string; minutes: number }>();
  // Issue #461: never further ahead than this approval's own lifetime.
  if (!v || t.exp > nowSeconds + v.minutes * 60 + SKEW_SECONDS) return NOT_FOUND();
  const obj = await env.FILES.get(v.object_key);
  if (!obj) return NOT_FOUND();
  return new Response(obj.body, { headers: { ...fileHeaders({ name: v.name, contentType: v.content_type, size: v.size }), "cache-control": "no-store", "referrer-policy": "no-referrer" } });
}
