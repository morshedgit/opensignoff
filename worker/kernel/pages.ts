// The pages store, the publish check, publish tickets, unpublish and the
// preview documents (docs/public.md sections 6 and 9). Pages are page things
// in the store (docs/store.md); the public router that serves live pages is
// public-site.ts, the form endpoint forms.ts.
//
// - The publish check runs the kernel sanitizer (page-sanitizer.ts), then the
//   checks that need the store: every placed form is a form thing (any
//   owner), a consent form needs the business identity settings, a form's
//   thanksPath is a live page (or the page itself), and every image is an
//   uploaded raster image. A failure is a list of problems, never a stripped
//   page.
// - things.ts requestPagePublish stores the checked page in a
//   `pages.publish` ticket and nothing live. Approving it (approvals.ts)
//   runs the store checks again and makes the ticket's own serialized
//   document the live version at its path.
// - Unpublish is immediate and recorded with who did it.
// - Previews show the stored document with only the image URLs changed (to
//   signed capability links) under the preview CSP of section 6.
import { hiddenChars, hiddenPositions } from "../../src/shell/visible.ts";
import { errorMessage, type KernelEnv } from "./env.ts";
import { pluginLog } from "./events.ts";
import { unb64 } from "./identity.ts";
import { publicAssets } from "./assets.ts";
import { checkPageInput, DOCUMENT_MAX_BYTES, type PageAsset, type PreparedPage } from "./page-check.ts";
import { declarationHash, formThings, identityLine, renderPageForms, snapshotTexts, type FormSnapshot } from "./forms.ts";
import { ASSET_PATH, imageSrcIds, styleHash, swapImageSrcs, type PageProblem } from "./page-sanitizer.ts";
import { database } from "./schema.ts";

export { checkPageInput, ORIGIN_NOT_CONFIGURED, type PageAsset, type PreparedPage } from "./page-check.ts";

// The ticket scope of a page publish. The kernel asks for it (requester
// "core"); no plugin holds it.
export const PUBLISH_SCOPE = "pages.publish";
export const PREVIEW_LINK_TTL_MS = 15 * 60 * 1000;
// Hidden characters listed on a sign-off (the shell card shows them, #93).
const MAX_HIDDEN_LISTED = 200;

// Only raster images go public (docs/public.md section 5); the check is in
// assets.ts, shared with HTML email.
export { PUBLIC_IMAGE_TYPES } from "./assets.ts";

export type Prepared = { ok: true; page: PreparedPage } | { ok: false; problems: PageProblem[] };

const problem = (code: string, message: string, where: string): PageProblem => ({ code, message, where });

// ---------------------------------------------------------------------------
// Business identity (docs/public.md section 7, consent)
// ---------------------------------------------------------------------------

export type BusinessIdentity = { name: string; address: string; updatedAt: string; updatedBy: string };

export class PageInputError extends Error {}

export async function getBusinessIdentity(env: KernelEnv): Promise<BusinessIdentity | null> {
  const db = await database(env);
  const r = await db.prepare("SELECT name, address, updated_at, updated_by FROM business_identity WHERE id = 1").first<{ name: string; address: string; updated_at: string; updated_by: string }>();
  return r ? { name: r.name, address: r.address, updatedAt: r.updated_at, updatedBy: r.updated_by } : null;
}

// The business name and a mailing or web address, appended under every
// consent form (CASL). Each is one line of plain text.
export async function setBusinessIdentity(env: KernelEnv, input: Record<string, unknown>, by: { userId: string }): Promise<BusinessIdentity> {
  const one = (field: "name" | "address", max: number): string => {
    const v = input[field];
    if (typeof v !== "string" || v.trim() === "" || v.length > max) throw new PageInputError(`${field} must be 1 to ${max} characters.`);
    if (hiddenChars(v, { newlines: false }).length) throw new PageInputError(`${field} is one line of text with no hidden or control characters.`);
    return v.trim();
  };
  for (const k of Object.keys(input)) if (k !== "name" && k !== "address") throw new PageInputError(`unknown field ${k}`);
  const name = one("name", 200);
  const address = one("address", 500);
  const db = await database(env);
  const now = new Date().toISOString();
  await db
    .prepare("INSERT INTO business_identity (id, name, address, updated_at, updated_by) VALUES (1, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET name = excluded.name, address = excluded.address, updated_at = excluded.updated_at, updated_by = excluded.updated_by")
    .bind(name, address, now, by.userId)
    .run();
  return { name, address, updatedAt: now, updatedBy: by.userId };
}

// ---------------------------------------------------------------------------
// The store
// ---------------------------------------------------------------------------

export type LivePage = {
  path: string;
  plugin: string;
  versionId: string;
  title: string;
  description: string | null;
  fragment: string;
  css: string;
  document: string;
  styleHash: string;
  assets: PageAsset[];
  forms: string[];
  // Each placed form as rendered into `document` at publish (issue #78).
  formSnapshots: FormSnapshot[];
  approvalId: string;
  approvedBy: string;
  publishedAt: string;
};

type VersionRow = {
  id: string;
  path: string;
  plugin: string;
  title: string;
  description: string | null;
  fragment: string;
  css: string;
  document: string;
  style_hash: string;
  assets: string;
  forms: string;
  form_snapshots: string;
  approval_id: string;
  approved_by: string;
  published_at: string;
};

const fromVersion = (r: VersionRow): LivePage => ({
  path: r.path,
  plugin: r.plugin,
  versionId: r.id,
  title: r.title,
  description: r.description,
  fragment: r.fragment,
  css: r.css,
  document: r.document,
  styleHash: r.style_hash,
  assets: JSON.parse(r.assets),
  forms: JSON.parse(r.forms),
  formSnapshots: JSON.parse(r.form_snapshots ?? "[]"),
  approvalId: r.approval_id,
  approvedBy: r.approved_by,
  publishedAt: r.published_at,
});

const LIVE_SQL = "SELECT v.* FROM pages p JOIN page_versions v ON v.id = p.version_id";

// Issue #97: the two statements that make the live_page_assets rows for
// `path` match whatever is live there once the statements before them in the
// same batch have run: drop the path's rows, then add one per image of the
// version now live (none if nothing is). Rebuilt from `pages` itself, so an
// unpublish that lost to a newer publish leaves the rows of the page
// actually live.
export function liveAssetStatements(db: D1Database, path: string): D1PreparedStatement[] {
  return [
    db.prepare("DELETE FROM live_page_assets WHERE path = ?").bind(path),
    db
      .prepare(
        "INSERT OR IGNORE INTO live_page_assets (asset_id, path, sha256) SELECT json_extract(j.value, '$.assetId'), p.path, json_extract(j.value, '$.sha256') FROM pages p JOIN page_versions v ON v.id = p.version_id JOIN json_each(v.assets) j WHERE p.path = ?",
      )
      .bind(path),
  ];
}

// The live page at a path, or null. What the public router (#77) serves.
export async function livePage(env: KernelEnv, path: string): Promise<LivePage | null> {
  const db = await database(env);
  const r = await db.prepare(`${LIVE_SQL} WHERE p.path = ?`).bind(path).first<VersionRow>();
  return r ? fromVersion(r) : null;
}

export async function livePages(env: KernelEnv): Promise<LivePage[]> {
  const db = await database(env);
  return (await db.prepare(`${LIVE_SQL} ORDER BY p.path`).all<VersionRow>()).results.map(fromVersion);
}

// Takes the live page at `path` down at once, recorded with the workspace
// user who did it. Returns the page taken down, or null when there was none.
export async function unpublishPage(env: KernelEnv, path: string, by: { userId: string }): Promise<LivePage | null> {
  if (typeof path !== "string") return null;
  const page = await livePage(env, path);
  if (!page) return null;
  const who = by.userId;
  const db = await database(env);
  const now = new Date().toISOString();
  const [del] = await db.batch([
    // Only the version that was live when read: a publish in between wins.
    db.prepare("DELETE FROM pages WHERE path = ? AND version_id = ?").bind(path, page.versionId),
    db.prepare("UPDATE page_versions SET unpublished_at = ?, unpublished_by = ? WHERE id = ? AND unpublished_at IS NULL AND NOT EXISTS (SELECT 1 FROM pages WHERE version_id = ?)").bind(now, who, page.versionId, page.versionId),
    ...liveAssetStatements(db, path),
  ]);
  if (del.meta.changes === 0) return null;
  try {
    await pluginLog(env, page.plugin, "page.unpublished", `The page at ${path} was taken down by workspace user ${who}.`, { path, versionId: page.versionId, by: who });
  } catch (err) {
    console.error(`could not log the unpublish of ${path}: ${errorMessage(err)}`);
  }
  return page;
}

// ---------------------------------------------------------------------------
// The publish check
// ---------------------------------------------------------------------------

// The form things by formId, whoever made them.
async function declaredForms(env: KernelEnv) {
  return new Map((await formThings(env)).map((f) => [f.id, f]));
}

// The checks that read the store. Run when a person asks to publish and again
// when the ticket is approved; on approval the page carries the forms as
// rendered into its document (`formSnapshots`), and each must still match
// the form thing and the business identity, or the stored document would not
// be what the kernel renders now (issue #78).
async function storeProblems(env: KernelEnv, page: { path: string; forms: string[]; formSnapshots?: FormSnapshot[] }): Promise<PageProblem[]> {
  const out: PageProblem[] = [];
  const declared = await declaredForms(env);
  const placed = page.forms.map((id) => ({ id, form: declared.get(id) }));
  for (const { id, form } of placed) {
    if (!form) out.push(problem("page.form-unknown", `<os-form ref="${id}"> places a form that is not in the store: no form has the formId ${id}.`, `form ${id}`));
  }
  const identity = placed.some((p) => p.form?.consent) ? await getBusinessIdentity(env) : null;
  if (placed.some((p) => p.form?.consent) && !identity) {
    out.push(problem("page.identity-missing", "This page has a form that asks for consent. An Owner must first fill in the business name and address in the workspace settings; the kernel shows them under every consent form.", "forms"));
  }
  for (const s of page.formSnapshots ?? []) {
    const form = declared.get(s.id);
    if (!form) continue;
    const line = form.consent && identity ? identityLine(identity) : null;
    if ((await declarationHash(form)) !== s.hash || line !== s.identityLine) {
      out.push(problem("page.form-changed", `The form ${s.id} or the business name and address under it changed after this page was checked, so the page no longer shows the form as it is now. Ask for the page to be published again.`, `form ${s.id}`));
    }
  }
  const thanks = placed.flatMap(({ form }) => (form?.thanksPath !== undefined && form.thanksPath !== page.path ? [form.thanksPath] : []));
  const liveThanks = await liveSet(env, thanks);
  for (const { id, form } of placed) {
    const t = form?.thanksPath;
    if (t === undefined || t === page.path) continue;
    if (!liveThanks.has(t)) out.push(problem("page.thanks-path", `The form ${id} sends visitors to ${t} after they submit it, and no page is live there. Publish that page first.`, `form ${id}`));
  }
  return out;
}

// The whole publish check.
export async function preparePage(env: KernelEnv, input: unknown): Promise<Prepared> {
  const pure = await checkPageInput(env, input);
  if (!pure.ok) return pure;
  const { assetIds, ...rest } = pure.page;
  const { assets, problems } = await publicAssets(env, assetIds);
  problems.push(...(await storeProblems(env, rest)));
  if (problems.length) return { ok: false, problems };
  if (rest.forms.length === 0) return { ok: true, page: { ...rest, assets, formSnapshots: [] } };
  // The kernel renders each placed form into the document now, from the
  // form thing and the business identity, so the stored document (what the
  // approver sees and the digest covers) is what visitors get.
  const declared = await declaredForms(env);
  const identity = await getBusinessIdentity(env);
  const r = await renderPageForms({ document: rest.document, forms: rest.forms, origin: new URL(rest.url).origin, declared, identity });
  if (new TextEncoder().encode(r.document).length > DOCUMENT_MAX_BYTES) {
    return { ok: false, problems: [problem("page.too-large", `The page is too large once its forms are written out: the document can be at most ${DOCUMENT_MAX_BYTES / 1024} KiB.`, "html")] };
  }
  return { ok: true, page: { ...rest, assets, document: r.document, formSnapshots: r.snapshots } };
}

// ---------------------------------------------------------------------------
// Publish: the ticket and what approving it does
// ---------------------------------------------------------------------------

// Approving a pages.publish ticket: the store checks again (a thanksPath page
// may be gone, the identity cleared, a form changed or deleted), then the
// ticket's own document goes live at its path, replacing what was there.
// Returns problems instead of throwing, so the caller can word the failure.
export async function publishFromTicket(env: KernelEnv, approvalId: string, page: PreparedPage, by: { userId: string }): Promise<{ ok: true; versionId: string; path: string; url: string } | { ok: false; problems: PageProblem[] }> {
  const problems = await storeProblems(env, page);
  if (problems.length) return { ok: false, problems };
  const db = await database(env);
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare(
        "INSERT INTO page_versions (id, path, plugin, title, description, fragment, css, document, style_hash, assets, forms, links, approval_id, approved_by, published_at, form_snapshots) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(id, page.path, "core", page.title, page.description, page.fragment, page.css, page.document, page.styleHash, JSON.stringify(page.assets), JSON.stringify(page.forms), JSON.stringify(page.links), approvalId, by.userId, now, JSON.stringify(page.formSnapshots ?? [])),
    // One live page per path.
    db
      .prepare("INSERT INTO pages (path, plugin, version_id, published_at) VALUES (?, 'core', ?, ?) ON CONFLICT (path) DO UPDATE SET version_id = excluded.version_id, published_at = excluded.published_at")
      .bind(page.path, id, now),
    ...liveAssetStatements(db, page.path),
  ]);
  return { ok: true, versionId: id, path: page.path, url: page.url };
}

// What the approver is shown for a pages.publish ticket (docs/public.md
// section 6). Built from the stored page plus what is true now: the page live
// at that path (the diff's "before"), the form things placed, which
// same-site links are not published pages, and the business identity if a
// consent form is placed. Any of those changing changes the digest, so an
// approval of an older view is refused with approval.changed. Nothing here
// depends on the viewer or the time.
export async function pagePayload(env: KernelEnv, approvalId: string, page: PreparedPage): Promise<Record<string, unknown>> {
  const live = await livePage(env, page.path);
  const declared = await declaredForms(env);
  const forms = page.forms.map((id) => ({ id, declaration: declared.get(id) ?? null }));
  const sameSite = [...new Set(page.links.flatMap((l) => (l.kind === "same-site" ? [new URL(l.path, "https://x.invalid").pathname] : [])))];
  // One query for every link (security review of #94): never one per link.
  const livePaths = await liveSet(env, sameSite);
  const notPublished = sameSite.filter((p) => p !== page.path && !livePaths.has(p));
  const identity = forms.some((f) => f.declaration?.consent) ? await getBusinessIdentity(env) : null;
  const hidden = hiddenCharacters(page);
  return {
    kind: "page_publish",
    url: page.url,
    path: page.path,
    title: page.title,
    description: page.description,
    document: page.document,
    fragment: page.fragment,
    css: page.css,
    links: page.links,
    offSiteHosts: page.offSiteHosts,
    sameSiteNotPublished: notPublished.sort(),
    assets: page.assets,
    forms,
    ...(identity ? { businessIdentity: { name: identity.name, address: identity.address } } : {}),
    live: live ? { title: live.title, description: live.description, fragment: live.fragment, css: live.css, document: live.document, approvalId: live.approvalId, publishedAt: live.publishedAt } : null,
    // At most 200 listed, with the total, so the card can say "and N more".
    hiddenCharacters: hidden.slice(0, MAX_HIDDEN_LISTED),
    hiddenCharacterCount: hidden.length,
    preview: `/api/pages/preview/${approvalId}`,
  };
}

// Bidi and other format controls pass the sanitizer (right-to-left text needs
// them), so the sign-off lists every hidden character with where it is.
// The kernel's rendered forms are part of the page too (issue #78): their
// titles, labels, options, consent text and the business identity line.
export function hiddenCharacters(page: Pick<PreparedPage, "title" | "description" | "fragment" | "css" | "formSnapshots">): { field: string; line: number; column: number; marker: string }[] {
  const out: { field: string; line: number; column: number; marker: string }[] = [];
  const fields: [string, string | null][] = [["title", page.title], ["description", page.description], ["html", page.fragment], ["css", page.css], ...(page.formSnapshots ?? []).flatMap(snapshotTexts)];
  for (const [field, text] of fields) {
    if (text === null) continue;
    for (const p of hiddenPositions(text)) out.push({ field, line: p.line, column: p.column, marker: p.marker });
  }
  return out;
}

// Which of these paths have a live page, in one query.
async function liveSet(env: KernelEnv, paths: string[]): Promise<Set<string>> {
  const unique = [...new Set(paths)];
  if (unique.length === 0) return new Set();
  const db = await database(env);
  const rows = (await db.prepare("SELECT path FROM pages WHERE path IN (SELECT value FROM json_each(?))").bind(JSON.stringify(unique)).all<{ path: string }>()).results;
  return new Set(rows.map((r) => r.path));
}

// Pending pages.publish tickets at once: each holds a whole page.
// ApprovalQueue.create enforces it in the queue's own transaction.
export const MAX_PENDING_PUBLISH = 5;

// ---------------------------------------------------------------------------
// Preview documents and their image links
// ---------------------------------------------------------------------------

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// "t": a ticket's preview; "e": a campaign ticket's email frame (api.ts).
export type PreviewKind = "t" | "e";
export const previewBase = (_kind: PreviewKind, id: string) => `/api/pages/preview/${id}`;

const LINK_KEY_LABEL = "opensignoff-preview-image-v1";
const keys = new Map<string, Promise<CryptoKey>>();

// An HMAC key derived from VAULT_KEY with HKDF and its own label, so the
// vault key itself is never used for anything but the vault.
function linkKey(env: Pick<KernelEnv, "VAULT_KEY">): Promise<CryptoKey> {
  const secret = env.VAULT_KEY?.trim();
  if (!secret) return Promise.reject(new Error("the vault key (VAULT_KEY) is not configured; preview image links cannot be signed"));
  let p = keys.get(secret);
  if (!p) {
    p = (async () => {
      const base = await crypto.subtle.importKey("raw", unb64(secret), "HKDF", false, ["deriveKey"]);
      return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: new TextEncoder().encode(LINK_KEY_LABEL) }, base, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign", "verify"]);
    })();
    p.catch(() => keys.delete(secret));
    keys.set(secret, p);
  }
  return p;
}

const linkMessage = (kind: PreviewKind, id: string, assetId: string, exp: number) => new TextEncoder().encode(`${kind}:${id}:${assetId}:${exp}`);
const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
function unb64url(s: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(s)) return null;
  try {
    return unb64(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
  } catch {
    return null;
  }
}

// `<exp>.<signature>`, valid for one preview and one asset until `exp` (ms).
export async function signImageLink(env: Pick<KernelEnv, "VAULT_KEY">, kind: PreviewKind, id: string, assetId: string, exp: number): Promise<string> {
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await linkKey(env), linkMessage(kind, id, assetId, exp)));
  return `${exp}.${b64url(sig)}`;
}

export async function verifyImageLink(env: Pick<KernelEnv, "VAULT_KEY">, kind: PreviewKind, id: string, assetId: string, token: string | undefined, now = Date.now()): Promise<boolean> {
  const m = /^(\d{1,15})\.([A-Za-z0-9_-]{1,100})$/.exec(token ?? "");
  if (!m) return false;
  const exp = Number(m[1]);
  if (!(exp > now) || exp > now + PREVIEW_LINK_TTL_MS + 60_000) return false;
  const sig = unb64url(m[2]);
  if (!sig) return false;
  return crypto.subtle.verify("HMAC", await linkKey(env), sig, linkMessage(kind, id, assetId, exp));
}

const CSS_URL = new RegExp(`url\\(${ASSET_PATH.replace(/\//g, "\\/")}([0-9a-f-]{36})\\)`, "g");

// The stored document with its image URLs (img src and CSS url()) changed to
// signed links under the preview's own path, and the response headers of
// section 6: the public page's CSP with no forms, frame-ancestors 'self' and
// img-src on the app origin. Every other byte is the stored document.
export async function previewResponse(env: Pick<KernelEnv, "VAULT_KEY">, o: { kind: PreviewKind; id: string; document: string; pageUrl: string; appOrigin: string }): Promise<Response> {
  const exp = Date.now() + PREVIEW_LINK_TTL_MS;
  const base = previewBase(o.kind, o.id);
  const ids = new Set<string>();
  for (const id of imageSrcIds(o.document)) ids.add(id);
  const start = o.document.indexOf("<style>");
  const end = o.document.indexOf("</style>", start);
  const style = start >= 0 && end > start ? o.document.slice(start + "<style>".length, end) : "";
  for (const m of style.matchAll(CSS_URL)) ids.add(m[1]);
  const links = new Map<string, string>();
  for (const id of ids) links.set(id, `${base}/a/${id}?t=${await signImageLink(env, o.kind, o.id, id, exp)}`);
  const newStyle = style.replace(CSS_URL, (_m, id: string) => `url(${links.get(id)})`);
  let doc = start >= 0 && end > start ? o.document.slice(0, start + "<style>".length) + newStyle + o.document.slice(end) : o.document;
  doc = swapImageSrcs(doc, links);
  const publicOrigin = new URL(o.pageUrl).origin;
  const csp = [
    "default-src 'none'",
    `img-src ${o.appOrigin}${base}/a/`,
    `style-src ${await styleHash(newStyle)}`,
    `form-action ${publicOrigin}/_os/f/`,
    "base-uri 'none'",
    "frame-ancestors 'self'",
    "sandbox",
  ].join("; ");
  return new Response(doc, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": csp,
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
      "cache-control": "no-store",
    },
  });
}

