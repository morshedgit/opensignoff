// The pages store, the publish check, publish tickets, unpublish, the draft
// previews and the preview documents (issue #76, docs/public.md sections 6
// and 9a). The public router that serves live pages to visitors is issue #77;
// the form endpoint is issue #78.
//
// - The publish check runs the kernel sanitizer (page-sanitizer.ts), then the
//   checks that need the store: every placed form is declared by the plugin's
//   installed manifest, a consent form needs the business identity settings,
//   a form's thanksPath is a live page (or the page itself), every image is
//   an uploaded raster image, and the path is not another plugin's page. A
//   failure is a list of problems, never a stripped page.
// - requestPublish stores the checked page in a `pages.publish` ticket and
//   nothing live. Approving it (approvals.ts) runs the store checks again and
//   makes the ticket's own serialized document the live version at its path.
// - Unpublish is immediate and recorded with who did it.
// - Previews show the stored document with only the image URLs changed (to
//   signed capability links) under the preview CSP of section 6.
import { coreManifest } from "./things.ts";
import type { Bundle, Manifest } from "../../contract/v0/validate.ts";
import { hiddenChars, hiddenPositions } from "../../src/shell/visible.ts";
import { errorMessage, plugins, type KernelEnv } from "./env.ts";
import { pluginLog } from "./events.ts";
import { unb64 } from "./identity.ts";
import { checkPageInput, DOCUMENT_MAX_BYTES, type PageAsset, type PreparedPage } from "./page-check.ts";
import { canonicalJson, declarationHash, formsOf, identityLine, renderPageForms, snapshotTexts, type FormSnapshot } from "./forms.ts";
import { ASSET_PATH, styleHash, type PageProblem } from "./page-sanitizer.ts";
import { database } from "./schema.ts";

export { checkPageInput, ORIGIN_NOT_CONFIGURED, type PageAsset, type PreparedPage } from "./page-check.ts";

export const PUBLISH_SCOPE = "pages.publish";
export const DRAFT_PREVIEW_TTL_MS = 60 * 60 * 1000;
export const PREVIEW_LINK_TTL_MS = 15 * 60 * 1000;
// Unexpired draft previews kept per plugin; the oldest go first.
export const MAX_DRAFT_PREVIEWS = 20;
// Hidden characters listed on a sign-off (the shell card shows them, #93).
const MAX_HIDDEN_LISTED = 200;

// Only raster images go public (docs/public.md section 5).
export const PUBLIC_IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"];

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
  // The plugin's installed manifest now (null when it is not installed), so
  // the router can tell whether a rendered form is still declared as shown.
  manifest: Manifest | null;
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
  plugin_manifest: string | null;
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
  manifest: r.plugin_manifest ? (JSON.parse(r.plugin_manifest) as Manifest) : null,
  approvalId: r.approval_id,
  approvedBy: r.approved_by,
  publishedAt: r.published_at,
});

const LIVE_SQL = "SELECT v.*, pl.manifest AS plugin_manifest FROM pages p JOIN page_versions v ON v.id = p.version_id LEFT JOIN plugins pl ON pl.name = v.plugin";

// Issue #97: the two statements that make the live_page_assets rows for
// `path` match whatever is live there once the statements before them in the
// same batch have run: drop the path's rows, then add one per image of the
// version now live (none if nothing is). Rebuilt from `pages` itself, so a
// publish the upsert refused (another plugin holds the path) or an unpublish
// that lost to a newer publish leaves the rows of the page actually live.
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

export async function livePages(env: KernelEnv, filter: { plugin?: string } = {}): Promise<LivePage[]> {
  const db = await database(env);
  const q = filter.plugin === undefined ? db.prepare(`${LIVE_SQL} ORDER BY p.path`) : db.prepare(`${LIVE_SQL} WHERE p.plugin = ? ORDER BY p.path`).bind(filter.plugin);
  return (await q.all<VersionRow>()).results.map(fromVersion);
}

// Takes the live page at `path` down at once. `plugin` limits it to that
// plugin's own pages (PAGES.unpublish); `actor` is the workspace user who ran
// the plugin's action, recorded in the log (issue #109). Returns the page
// taken down, or null when there was none (for that plugin).
export async function unpublishPage(env: KernelEnv, path: string, by: { userId: string } | { plugin: string; actor: string }): Promise<LivePage | null> {
  if (typeof path !== "string") return null;
  const page = await livePage(env, path);
  if (!page) return null;
  if ("plugin" in by && page.plugin !== by.plugin) return null;
  const who = "userId" in by ? by.userId : `plugin:${by.plugin}`;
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
    const message = "userId" in by ? `workspace user ${by.userId}` : `the plugin, in an action run by workspace user ${by.actor}`;
    await pluginLog(env, page.plugin, "page.unpublished", `The page at ${path} was taken down by ${message}.`, { path, versionId: page.versionId, by: who, ...("actor" in by ? { actor: by.actor } : {}) });
  } catch (err) {
    console.error(`could not log the unpublish of ${path}: ${errorMessage(err)}`);
  }
  return page;
}

// ---------------------------------------------------------------------------
// The publish check
// ---------------------------------------------------------------------------

// The installed manifest, or for "core" the one made from the form things.
async function manifestOf(env: KernelEnv, plugin: string): Promise<Manifest | null> {
  return plugin === "core" ? coreManifest(env) : plugins(env, plugin).manifest();
}

// The checks that read the store and the plugin's installed manifest. Run when
// the plugin asks (check, requestPublish) and again when a ticket is approved;
// on approval the page carries the forms as rendered into its document
// (`formSnapshots`), and each must still match the installed declaration and
// the business identity, or the stored document would not be what the
// kernel renders now (issue #78).
async function storeProblems(env: KernelEnv, plugin: string, page: { path: string; forms: string[]; formSnapshots?: FormSnapshot[] }): Promise<PageProblem[]> {
  const out: PageProblem[] = [];
  const holder = await livePage(env, page.path);
  if (holder && holder.plugin !== plugin) out.push(problem("page.path-taken", `Another plugin (${holder.plugin}) has a live page at ${page.path}. A plugin can only replace its own pages.`, "path"));
  const declared = new Map(formsOf(await manifestOf(env, plugin)).map((f) => [f.id, f]));
  const placed = page.forms.map((id) => ({ id, form: declared.get(id) }));
  for (const { id, form } of placed) {
    if (!form) out.push(problem("page.form-unknown", `<os-form ref="${id}"> places a form this plugin does not declare under public.forms in its manifest.`, `form ${id}`));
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

async function pageAssets(env: KernelEnv, ids: string[]): Promise<{ assets: PageAsset[]; problems: PageProblem[] }> {
  const assets: PageAsset[] = [];
  const problems: PageProblem[] = [];
  if (ids.length === 0) return { assets, problems };
  const db = await database(env);
  for (const id of ids) {
    const r = await db.prepare("SELECT content_type, bytes FROM assets WHERE id = ?").bind(id).first<{ content_type: string; bytes: ArrayBuffer | number[] }>();
    if (!r) {
      problems.push(problem("page.asset", `No uploaded file has the id ${id}.`, `asset ${id}`));
      continue;
    }
    if (!PUBLIC_IMAGE_TYPES.includes(r.content_type)) {
      problems.push(problem("page.asset", `The file ${id} is ${r.content_type}. Only PNG, JPEG, GIF, WebP and AVIF images can be shown on a public page.`, `asset ${id}`));
      continue;
    }
    const bytes = new Uint8Array(r.bytes instanceof ArrayBuffer ? r.bytes : new Uint8Array(r.bytes).buffer);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    assets.push({ assetId: id, contentType: r.content_type, sha256: [...digest].map((b) => b.toString(16).padStart(2, "0")).join("") });
  }
  return { assets, problems };
}

// The whole publish check for one plugin.
export async function preparePage(env: KernelEnv, plugin: string, input: unknown): Promise<Prepared> {
  const pure = await checkPageInput(env, input);
  if (!pure.ok) return pure;
  const { assetIds, ...rest } = pure.page;
  const { assets, problems } = await pageAssets(env, assetIds);
  problems.push(...(await storeProblems(env, plugin, rest)));
  if (problems.length) return { ok: false, problems };
  if (rest.forms.length === 0) return { ok: true, page: { ...rest, assets, formSnapshots: [] } };
  // The kernel renders each placed form into the document now, from the
  // installed declaration and the business identity, so the stored document
  // (what the approver sees and the digest covers) is what visitors get.
  const declared = new Map(formsOf(await manifestOf(env, plugin)).map((f) => [f.id, f]));
  const identity = await getBusinessIdentity(env);
  const r = await renderPageForms({ document: rest.document, forms: rest.forms, plugin, origin: new URL(rest.url).origin, declared, identity });
  if (new TextEncoder().encode(r.document).length > DOCUMENT_MAX_BYTES) {
    return { ok: false, problems: [problem("page.too-large", `The page is too large once its forms are written out: the document can be at most ${DOCUMENT_MAX_BYTES / 1024} KiB.`, "html")] };
  }
  return { ok: true, page: { ...rest, assets, document: r.document, formSnapshots: r.snapshots } };
}

// ---------------------------------------------------------------------------
// Publish: the ticket and what approving it does
// ---------------------------------------------------------------------------

// Approving a pages.publish ticket: the store checks again (another plugin may
// have taken the path, a thanksPath page may be gone, the identity cleared,
// a form removed by an upgrade), then the ticket's own document goes live.
// Returns problems instead of throwing, so the caller can word the failure.
export async function publishFromTicket(env: KernelEnv, plugin: string, approvalId: string, page: PreparedPage, by: { userId: string }): Promise<{ ok: true; versionId: string; path: string; url: string } | { ok: false; problems: PageProblem[] }> {
  const problems = await storeProblems(env, plugin, page);
  if (problems.length) return { ok: false, problems };
  const db = await database(env);
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare(
        "INSERT INTO page_versions (id, path, plugin, title, description, fragment, css, document, style_hash, assets, forms, links, approval_id, approved_by, published_at, form_snapshots) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(id, page.path, plugin, page.title, page.description, page.fragment, page.css, page.document, page.styleHash, JSON.stringify(page.assets), JSON.stringify(page.forms), JSON.stringify(page.links), approvalId, by.userId, now, JSON.stringify(page.formSnapshots ?? [])),
    // One live page per path, and only the plugin that holds it may replace it.
    db
      .prepare("INSERT INTO pages (path, plugin, version_id, published_at) VALUES (?, ?, ?, ?) ON CONFLICT (path) DO UPDATE SET version_id = excluded.version_id, published_at = excluded.published_at WHERE pages.plugin = excluded.plugin")
      .bind(page.path, plugin, id, now),
    ...liveAssetStatements(db, page.path),
  ]);
  const live = await livePage(env, page.path);
  if (!live || live.versionId !== id) {
    await db.prepare("DELETE FROM page_versions WHERE id = ? AND NOT EXISTS (SELECT 1 FROM pages WHERE version_id = ?)").bind(id, id).run();
    return { ok: false, problems: [problem("page.path-taken", `Another plugin published a page at ${page.path} first.`, "path")] };
  }
  return { ok: true, versionId: id, path: page.path, url: page.url };
}

// What the approver is shown for a pages.publish ticket (docs/public.md
// section 6). Built from the stored page plus what is true now: the page live
// at that path (the diff's "before"), the installed form declarations, which
// same-site links are not published pages, and the business identity if a
// consent form is placed. Any of those changing changes the digest, so an
// approval of an older view is refused with approval.changed. Nothing here
// depends on the viewer or the time.
export async function pagePayload(env: KernelEnv, approvalId: string, plugin: string, page: PreparedPage): Promise<Record<string, unknown>> {
  const live = await livePage(env, page.path);
  const declared = new Map(formsOf(await manifestOf(env, plugin)).map((f) => [f.id, f]));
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
    live: live ? { plugin: live.plugin, title: live.title, description: live.description, fragment: live.fragment, css: live.css, document: live.document, approvalId: live.approvalId, publishedAt: live.publishedAt } : null,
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

// Pending pages.publish tickets one plugin may have at once (manager
// decision on #94): each holds a whole page, so one plugin cannot fill the
// inbox. ApprovalQueue.create enforces it in the queue's own transaction.
export const MAX_PENDING_PUBLISH = 5;

// ---------------------------------------------------------------------------
// Draft previews (docs/public.md section 9a)
// ---------------------------------------------------------------------------

export async function createDraftPreview(env: KernelEnv, plugin: string, createdBy: string | null, page: PreparedPage): Promise<string> {
  const db = await database(env);
  const now = Date.now();
  const id = crypto.randomUUID();
  await db.batch([
    db.prepare("DELETE FROM page_previews WHERE expires_at <= ?").bind(new Date(now).toISOString()),
    db
      .prepare("INSERT INTO page_previews (id, plugin, created_by, path, url, document, assets, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(id, plugin, createdBy, page.path, page.url, page.document, JSON.stringify(page.assets), new Date(now).toISOString(), new Date(now + DRAFT_PREVIEW_TTL_MS).toISOString()),
    db
      .prepare("DELETE FROM page_previews WHERE plugin = ? AND id NOT IN (SELECT id FROM page_previews WHERE plugin = ? ORDER BY created_at DESC, id DESC LIMIT ?)")
      .bind(plugin, plugin, MAX_DRAFT_PREVIEWS),
  ]);
  return id;
}

export type DraftPreview = { id: string; plugin: string; createdBy: string | null; path: string; url: string; document: string; assets: PageAsset[]; expiresAt: string };

export async function draftPreview(env: KernelEnv, id: string): Promise<DraftPreview | null> {
  if (!UUID.test(id)) return null;
  const db = await database(env);
  const r = await db
    .prepare("SELECT * FROM page_previews WHERE id = ? AND expires_at > ?")
    .bind(id, new Date().toISOString())
    .first<{ id: string; plugin: string; created_by: string | null; path: string; url: string; document: string; assets: string; expires_at: string }>();
  return r ? { id: r.id, plugin: r.plugin, createdBy: r.created_by, path: r.path, url: r.url, document: r.document, assets: JSON.parse(r.assets), expiresAt: r.expires_at } : null;
}

// The unexpired draft previews a person may open (the preview route's rule:
// an Owner sees every one, anyone else only their own), newest first. For the
// shell's Pages view; the document itself is not read.
export type DraftPreviewInfo = { id: string; plugin: string; path: string; createdBy: string | null; createdAt: string; expiresAt: string; preview: string };

export async function listDraftPreviews(env: KernelEnv, viewer: { id: string; role: string }): Promise<DraftPreviewInfo[]> {
  const db = await database(env);
  const now = new Date().toISOString();
  const cols = "SELECT id, plugin, path, created_by, created_at, expires_at FROM page_previews WHERE expires_at > ?";
  const q =
    viewer.role === "owner"
      ? db.prepare(`${cols} ORDER BY created_at DESC, id DESC`).bind(now)
      : db.prepare(`${cols} AND created_by = ? ORDER BY created_at DESC, id DESC`).bind(now, viewer.id);
  const { results } = await q.all<{ id: string; plugin: string; path: string; created_by: string | null; created_at: string; expires_at: string }>();
  return results.map((r) => ({ id: r.id, plugin: r.plugin, path: r.path, createdBy: r.created_by, createdAt: r.created_at, expiresAt: r.expires_at, preview: previewBase("p", r.id) }));
}

// ---------------------------------------------------------------------------
// Preview documents and their image links
// ---------------------------------------------------------------------------

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// "t": a ticket's preview; "p": a draft preview.
export type PreviewKind = "t" | "p";
export const previewBase = (kind: PreviewKind, id: string) => (kind === "t" ? `/api/pages/preview/${id}` : `/api/pages/preview/p/${id}`);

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

const IMG_SRC = new RegExp(`(<img\\b[^>]*?\\ssrc=")${ASSET_PATH.replace(/\//g, "\\/")}([0-9a-f-]{36})"`, "g");
const CSS_URL = new RegExp(`url\\(${ASSET_PATH.replace(/\//g, "\\/")}([0-9a-f-]{36})\\)`, "g");

// The stored document with its image URLs (img src and CSS url()) changed to
// signed links under the preview's own path, and the response headers of
// section 6: the public page's CSP with no forms, frame-ancestors 'self' and
// img-src on the app origin. Every other byte is the stored document.
export async function previewResponse(env: Pick<KernelEnv, "VAULT_KEY">, o: { kind: PreviewKind; id: string; document: string; pageUrl: string; appOrigin: string }): Promise<Response> {
  const exp = Date.now() + PREVIEW_LINK_TTL_MS;
  const base = previewBase(o.kind, o.id);
  const ids = new Set<string>();
  for (const m of o.document.matchAll(IMG_SRC)) ids.add(m[2]);
  const start = o.document.indexOf("<style>");
  const end = o.document.indexOf("</style>", start);
  const style = start >= 0 && end > start ? o.document.slice(start + "<style>".length, end) : "";
  for (const m of style.matchAll(CSS_URL)) ids.add(m[1]);
  const links = new Map<string, string>();
  for (const id of ids) links.set(id, `${base}/a/${id}?t=${await signImageLink(env, o.kind, o.id, id, exp)}`);
  const newStyle = style.replace(CSS_URL, (_m, id: string) => `url(${links.get(id)})`);
  let doc = start >= 0 && end > start ? o.document.slice(0, start + "<style>".length) + newStyle + o.document.slice(end) : o.document;
  doc = doc.replace(IMG_SRC, (_m, head: string, id: string) => `${head}${links.get(id)!.replace(/&/g, "&amp;")}"`);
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

// ---------------------------------------------------------------------------
// Upgrades: live pages that place a form the new version removes
// ---------------------------------------------------------------------------

function bundleForms(b: Bundle | undefined): Map<string, string> {
  try {
    return new Map(formsOf(JSON.parse(b?.["manifest.json"] ?? "null") as Manifest).map((f) => [f.id, canonicalJson(f)]));
  } catch {
    return new Map();
  }
}

// docs/public.md section 9: `affectedPages`, the live pages of this plugin
// whose forms stop working after the upgrade: a form the new version removes,
// or one it changes, because a live page shows the form exactly as it was
// approved and the kernel never re-renders it (issue #78); such a form is
// served as "This form is no longer available." until the page is published
// again.
export async function affectedPages(env: KernelEnv, plugin: string, installed: Bundle | undefined, next: Bundle | undefined): Promise<{ path: string; forms: string[] }[]> {
  const kept = bundleForms(next);
  const removed = [...bundleForms(installed)].filter(([id, json]) => kept.get(id) !== json).map(([id]) => id);
  if (removed.length === 0) return [];
  return (await livePages(env, { plugin }))
    .map((p) => ({ path: p.path, forms: p.forms.filter((f) => removed.includes(f)) }))
    .filter((p) => p.forms.length > 0);
}
