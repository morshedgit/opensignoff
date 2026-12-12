// Approval assets and the check of APPROVALS.request input.
//
// Contract v0 lets a plugin put an item `{ kind: "asset", assetId }` in an
// approval request, but gives plugins no way to upload a file. In this
// version a workspace user uploads the file (POST /api/assets, Owner or
// Marketer) and the plugin refers to its id. The kernel serves it only from
// its own origin, /api/assets/:id, so the shell can show it (docs/shell.md
// section 4).
import type { ApprovalItem, ApprovalRequest } from "../../contract/v0/types.ts";
import type { KernelEnv } from "./env.ts";
import type { PageAsset } from "./page-check.ts";
import type { PageProblem } from "./page-sanitizer.ts";
import { getUser, unb64 } from "./identity.ts";
import { database } from "./schema.ts";
import { parseDuration, MAX_WAIT_MS } from "./time.ts";

export class ApprovalInputError extends Error {}
const bad = (m: string): never => {
  throw new ApprovalInputError(m);
};

export const ASSET_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/svg+xml", "application/pdf", "text/plain"];
export const ASSET_MAX_BYTES = 1024 * 1024;

export async function putAsset(env: KernelEnv, input: { contentType?: unknown; data?: unknown }, by: { userId: string }): Promise<{ assetId: string; url: string; contentType: string; size: number }> {
  if (typeof input.contentType !== "string" || !ASSET_TYPES.includes(input.contentType)) bad(`contentType must be one of ${ASSET_TYPES.join(", ")}`);
  if (typeof input.data !== "string" || input.data === "") bad("data must be the file as base64");
  let bytes: Uint8Array;
  try {
    bytes = unb64(input.data as string);
  } catch {
    return bad("data is not valid base64");
  }
  if (bytes.length > ASSET_MAX_BYTES) bad(`a file can be at most ${ASSET_MAX_BYTES} bytes`);
  const db = await database(env);
  const id = crypto.randomUUID();
  await db
    .prepare("INSERT INTO assets (id, content_type, bytes, size, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(id, input.contentType, bytes, bytes.length, by.userId, new Date().toISOString())
    .run();
  return { assetId: id, url: assetUrl(id), contentType: input.contentType as string, size: bytes.length };
}

// Only raster images go public (docs/public.md section 5): on a page and in
// HTML email (docs/store.md section 6).
export const PUBLIC_IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"];
const assetProblem = (code: string, message: string, where: string): PageProblem => ({ code, message, where });

// Each asset a page or an email uses: it exists and is a public raster type,
// with the SHA-256 of its bytes now (the public route serves only those bytes).
export async function publicAssets(env: KernelEnv, ids: string[]): Promise<{ assets: PageAsset[]; problems: PageProblem[] }> {
  const assets: PageAsset[] = [];
  const problems: PageProblem[] = [];
  if (ids.length === 0) return { assets, problems };
  const db = await database(env);
  for (const id of ids) {
    const r = await db.prepare("SELECT content_type, bytes FROM assets WHERE id = ?").bind(id).first<{ content_type: string; bytes: ArrayBuffer | number[] }>();
    if (!r) {
      problems.push(assetProblem("page.asset", `No uploaded file has the id ${id}.`, `asset ${id}`));
      continue;
    }
    if (!PUBLIC_IMAGE_TYPES.includes(r.content_type)) {
      problems.push(assetProblem("page.asset", `The file ${id} is ${r.content_type}. Only PNG, JPEG, GIF, WebP and AVIF images can be shown on a public page or in an email.`, `asset ${id}`));
      continue;
    }
    const bytes = new Uint8Array(r.bytes instanceof ArrayBuffer ? r.bytes : new Uint8Array(r.bytes).buffer);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    assets.push({ assetId: id, contentType: r.content_type, sha256: [...digest].map((b) => b.toString(16).padStart(2, "0")).join("") });
  }
  return { assets, problems };
}

export const assetUrl = (id: string) => `/api/assets/${id}`;

export async function getAsset(env: KernelEnv, id: string): Promise<{ contentType: string; bytes: ArrayBuffer } | null> {
  const db = await database(env);
  const row = await db.prepare("SELECT content_type, bytes FROM assets WHERE id = ?").bind(id).first<{ content_type: string; bytes: ArrayBuffer | number[] }>();
  if (!row) return null;
  const bytes = row.bytes instanceof ArrayBuffer ? row.bytes : new Uint8Array(row.bytes).buffer;
  return { contentType: row.content_type, bytes };
}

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
    const db = await database(env);
    const row = await db.prepare("SELECT content_type FROM assets WHERE id = ?").bind(it.assetId).first<{ content_type: string }>();
    if (!row) return bad(`items[${i}].assetId: no such asset`);
    items.push({ kind: "asset", label: it.label, assetId: it.assetId, url: assetUrl(it.assetId), contentType: row.content_type });
  }
  if (shaped.approver !== null) {
    const user = await getUser(env, shaped.approver);
    if (!user || !user.active) bad("approver must be an active workspace user");
  }
  return { ...shaped, items };
}
