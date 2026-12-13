// The check of APPROVALS.request input.
//
// Contract v0 lets a plugin put an item `{ kind: "asset", assetId }` in an
// approval request: the id of a file in the workspace's store (media.ts,
// issue #262). The ticket keeps its same-origin address, /api/files/<id>,
// so the shell can show it (docs/shell.md section 4).
import type { ApprovalItem, ApprovalRequest } from "../../contract/v0/types.ts";
import type { KernelEnv } from "./env.ts";
import { getUser } from "./identity.ts";
import { getFile } from "./media.ts";
import { parseDuration, MAX_WAIT_MS } from "./time.ts";

export class ApprovalInputError extends Error {}
const bad = (m: string): never => {
  throw new ApprovalInputError(m);
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// The item as stored and shown: an asset gains its same-origin url and
// content type, resolved now, so the payload does not change later.
export type StoredItem = Exclude<ApprovalItem, { kind: "asset" }> | { kind: "asset"; label: string; assetId: string; url: string; contentType: string };

function str(v: unknown, field: string, min: number, max: number): string {
  if (typeof v !== "string" || v.length < min || v.length > max) bad(`${field} must be ${min} to ${max} characters`);
  return v as string;
}

function only(o: Record<string, unknown>, keys: string[], where: string) {
  for (const k of Object.keys(o)) if (!keys.includes(k)) bad(`${where}: unknown field ${k}`);
}

// The shape of one item, without looking anything up. An asset item keeps
// only its id here; checkApprovalRequest resolves it.
type ShapedItem = Exclude<StoredItem, { kind: "asset" }> | { kind: "asset"; label: string; assetId: string };

function shapeItem(item: unknown, i: number): ShapedItem {
  const at = `items[${i}]`;
  if (typeof item !== "object" || item === null || Array.isArray(item)) return bad(`${at} must be an object`);
  const it = item as Record<string, unknown>;
  const label = str(it.label, `${at}.label`, 1, 120);
  switch (it.kind) {
    case "text":
      only(it, ["kind", "label", "text"], at);
      return { kind: "text", label, text: str(it.text, `${at}.text`, 1, 20_000) };
    case "link": {
      only(it, ["kind", "label", "url"], at);
      const url = str(it.url, `${at}.url`, 1, 2000);
      let u: URL;
      try {
        u = new URL(url);
      } catch {
        return bad(`${at}.url is not a valid URL`);
      }
      if (u.protocol !== "https:" && u.protocol !== "http:") bad(`${at}.url must be an http or https URL`);
      return { kind: "link", label, url };
    }
    case "diff":
      only(it, ["kind", "label", "before", "after"], at);
      return { kind: "diff", label, before: str(it.before, `${at}.before`, 0, 100_000), after: str(it.after, `${at}.after`, 0, 100_000) };
    case "asset":
      only(it, ["kind", "label", "assetId"], at);
      if (typeof it.assetId !== "string" || !UUID.test(it.assetId)) return bad(`${at}.assetId is not an asset id`);
      return { kind: "asset", label, assetId: it.assetId };
    default:
      return bad(`${at}.kind must be text, link, diff or asset`);
  }
}

export type ShapedRequest = { title: string; items: ShapedItem[]; approver: string | null; expiresInMs: number | undefined };

// APPROVALS.request input, checked for shape only: known item kinds, required
// fields, lengths, an approver given as { userId }, and expiresIn. It reads
// nothing, so a preview can use it (preview.ts, issue #27): a preview never
// looks at the real assets or users tables.
export function checkApprovalShape(request: ApprovalRequest): ShapedRequest {
  if (typeof request !== "object" || request === null || Array.isArray(request)) return bad("the request must be an object");
  const r = request as unknown as Record<string, unknown>;
  only(r, ["title", "items", "approver", "expiresIn"], "request");
  const title = str(r.title, "title", 1, 200);
  if (!Array.isArray(r.items) || r.items.length === 0 || r.items.length > 50) bad("items must be a list of 1 to 50 items");
  const items = (r.items as unknown[]).map((item, i) => shapeItem(item, i));
  let approver: string | null = null;
  if (r.approver !== undefined) {
    const a = r.approver as Record<string, unknown>;
    if (typeof a !== "object" || a === null || typeof a.userId !== "string") return bad("approver must be { userId }");
    only(a, ["userId"], "approver");
    approver = a.userId;
  }
  let expiresInMs: number | undefined;
  if (r.expiresIn !== undefined) {
    const ms = parseDuration(r.expiresIn);
    if (ms === null || ms > MAX_WAIT_MS) bad('expiresIn must look like "7 days" and be at most 365 days');
    expiresInMs = ms!;
  }
  return { title, items, approver, expiresInMs };
}

// APPROVALS.request input, checked when the ticket is created (PR #16
// review): the shape above, then same-origin assets that exist, and an
// approver who is an active workspace user (PR #11 review).
export async function checkApprovalRequest(env: KernelEnv, request: ApprovalRequest): Promise<{ title: string; items: StoredItem[]; approver: string | null; expiresInMs: number | undefined }> {
  const shaped = checkApprovalShape(request);
  const items: StoredItem[] = [];
  for (let i = 0; i < shaped.items.length; i++) {
    const it = shaped.items[i];
    if (it.kind !== "asset") {
      items.push(it);
      continue;
    }
    const file = await getFile(env, it.assetId);
    if (!file) return bad(`items[${i}].assetId: no such asset (a file id from the workspace's store)`);
    items.push({ kind: "asset", label: it.label, assetId: it.assetId, url: file.previewUrl, contentType: file.contentType });
  }
  if (shaped.approver !== null) {
    const user = await getUser(env, shaped.approver);
    if (!user || !user.active) bad("approver must be an active workspace user");
  }
  return { ...shaped, items };
}
