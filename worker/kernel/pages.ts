// The gate's publish verb (contract gate.publish, docs/public.md) and the
// business identity setting.
//
// - GATE.publish: a plugin asks to publish a page at a path. The kernel builds
//   the whole document once (the plugin's HTML, its CSS in a <style>
//   element, the title), freezes it in a gate.publish ticket, and after an
//   Owner's yes stores it as the live page at that path. The public router
//   (public-site.ts) serves exactly that document, scripts included, on the
//   business site only, never on the app's origin.
// - A path belongs to the plugin that published it: another plugin cannot
//   publish over it until it is taken down.
// - GATE.unpublish takes a plugin's own page down at once; an Owner or a
//   Marketer can take any page down (app and MCP).
// - A form on the page posts to /_os/f<path> (forms.ts, the receive verb).
import type { ApprovalTicket, KeepRule, PublishRequest } from "../../contract/v0/types.ts";
import { effectiveScopes, pagePathProblem } from "../../contract/v0/validate.ts";
import { hiddenChars } from "../../src/shell/visible.ts";
import { approvalQueue, type Approval } from "./approvals.ts";
import { filesUsed, hiddenFileRefProblem, missingFiles, missingFilesMessage, publishFiles, stampFiles, type FileCard } from "./media.ts";
import { plugins, type KernelEnv } from "./env.ts";
import { pluginLog } from "./events.ts";
import { database } from "./schema.ts";

export const PUBLISH_SCOPE = "gate.publish";
export const DOCUMENT_MAX = 1_000_000;
export const MAX_PENDING_PUBLISH = 10;

export class PageInputError extends Error {}
const bad = (m: string): never => {
  throw new PageInputError(m);
};

// ---------------------------------------------------------------------------
// Business identity: the name and address every email and consent form shows
// ---------------------------------------------------------------------------

export type BusinessIdentity = { name: string; address: string; updatedAt: string; updatedBy: string };

export async function getBusinessIdentity(env: KernelEnv): Promise<BusinessIdentity | null> {
  const db = await database(env);
  const r = await db.prepare("SELECT name, address, updated_at, updated_by FROM business_identity WHERE id = 1").first<{ name: string; address: string; updated_at: string; updated_by: string }>();
  return r ? { name: r.name, address: r.address, updatedAt: r.updated_at, updatedBy: r.updated_by } : null;
}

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
// Publish
// ---------------------------------------------------------------------------

// What a visitor's post on the page records (forms.ts).
export type PageForm = { consentText: string | null; tags: string[]; thanksPath: string | null; keep: KeepRule[] };

// What a gate.publish ticket stores: the document exactly as it will be
// served.
export type PublishTicket = { path: string; title: string; document: string; form: PageForm; files?: FileCard[] };

const escText = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// The whole document: a full document as given, with the CSS added before
// </head>; or the HTML as the body of a document the kernel writes around
// it with the title.
export function pageDocument(title: string, html: string, css: string | null): string {
  const style = css ? `<style>${css}</style>` : "";
  if (/^\s*(<!doctype html|<html)/i.test(html)) {
    if (!style) return html;
    const at = html.toLowerCase().indexOf("</head>");
    return at === -1 ? html.replace(/(<html[^>]*>)/i, `$1<head>${style}</head>`) : html.slice(0, at) + style + html.slice(at);
  }
  return `<!DOCTYPE html>\n<html>\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>${escText(title)}</title>\n${style}\n</head>\n<body>\n${html}\n</body>\n</html>\n`;
}

function checkPublish(input: unknown): PublishTicket {
  if (typeof input !== "object" || input === null || Array.isArray(input)) bad("the page must be an object");
  const o = input as PublishRequest & Record<string, unknown>;
  for (const k of Object.keys(o)) if (!["path", "title", "html", "css", "form"].includes(k)) bad(`unknown field ${k}`);
  const pathProblem = typeof o.path === "string" ? pagePathProblem(o.path) : "path must be a string";
  if (pathProblem) bad(pathProblem);
  if (typeof o.title !== "string" || o.title.trim() === "" || o.title.length > 200 || /[\r\n]/.test(o.title)) bad("title must be one line of 1 to 200 characters");
  if (typeof o.html !== "string" || o.html.trim() === "") bad("html must be the page's HTML");
  if (o.css !== undefined && typeof o.css !== "string") bad("css must be text");
  const f = (o.form ?? {}) as Record<string, unknown>;
  if (typeof f !== "object" || f === null || Array.isArray(f)) bad("form must be an object");
  for (const k of Object.keys(f)) if (!["consentText", "tags", "thanksPath", "keep"].includes(k)) bad(`unknown field form.${k}`);
  const keep = (f.keep ?? []) as Record<string, unknown>[];
  if (!Array.isArray(keep) || keep.length > 20) bad("form.keep must be a list of at most 20 rules");
  keep.forEach((r, i) => {
    const at = `form.keep[${i}]`;
    if (typeof r !== "object" || r === null || Array.isArray(r)) bad(`${at} must be an object`);
    for (const k of Object.keys(r)) if (!["input", "param", "field", "keep"].includes(k)) bad(`unknown field ${at}.${k}`);
    const from = r.input ?? r.param;
    if ((r.input === undefined) === (r.param === undefined) || typeof from !== "string" || !/^[A-Za-z0-9_.-]{1,64}$/.test(from)) bad(`${at} names one input or one param, of 1 to 64 letters, digits, dots, underscores or hyphens`);
    if (typeof r.field !== "string" || r.field === "") bad(`${at}.field must name one of this plugin's contact fields`);
    if (r.keep !== "first" && r.keep !== "latest") bad(`${at}.keep must be first or latest`);
  });
  if (f.consentText !== undefined && (typeof f.consentText !== "string" || f.consentText.trim() === "" || f.consentText.length > 1000)) bad("form.consentText must be 1 to 1000 characters");
  if (f.tags !== undefined && (!Array.isArray(f.tags) || f.tags.length > 10 || f.tags.some((t) => typeof t !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(t)))) bad("form.tags must be at most 10 tags of lowercase letters, digits and hyphens");
  if (f.thanksPath !== undefined && (typeof f.thanksPath !== "string" || pagePathProblem(f.thanksPath))) bad("form.thanksPath must be a page path, such as /thanks");
  const document = pageDocument(o.title, o.html, o.css ?? null);
  if (document.length > DOCUMENT_MAX) bad(`the page must be at most ${DOCUMENT_MAX} characters`);
  return {
    path: o.path,
    title: o.title,
    document,
    form: { consentText: (f.consentText as string | undefined) ?? null, tags: (f.tags as string[] | undefined) ?? [], thanksPath: (f.thanksPath as string | undefined) ?? null, keep: keep as unknown as KeepRule[] },
  };
}

export type LivePage = { path: string; plugin: string; title: string; document: string; form: PageForm; approvalId: string; publishedAt: string };
type PageRow = { path: string; plugin: string; title: string; document: string; form: string; approval_id: string; published_at: string };
const fromRow = (r: PageRow): LivePage => ({ path: r.path, plugin: r.plugin, title: r.title, document: r.document, form: JSON.parse(r.form) as PageForm, approvalId: r.approval_id, publishedAt: r.published_at });

import { livePage } from "./forms.ts";
export { livePage };

export async function livePages(env: KernelEnv): Promise<Omit<LivePage, "document">[]> {
  const db = await database(env);
  const rows = (await db.prepare("SELECT path, plugin, title, form, approval_id, published_at FROM published_pages ORDER BY path").all<PageRow>()).results;
  return rows.map((r) => {
    const { document: _d, ...rest } = fromRow({ ...r, document: "" });
    return rest;
  });
}

export async function askPublish(env: KernelEnv, plugin: string, input: unknown, runBy: string | null): Promise<ApprovalTicket> {
  const page = checkPublish(input);
  const fields = (await plugins(env, plugin).manifest())?.contactFields ?? [];
  for (const r of page.form.keep) if (!fields.some((d) => d.name === r.field)) bad(`form.keep: ${r.field} is not one of the contact fields this plugin declares (${fields.map((d) => d.name).join(", ") || "none"})`);
  const live = await livePage(env, page.path);
  if (live && live.plugin !== plugin) bad(`the path ${page.path} holds a page of plugin ${live.plugin}; it must be taken down first`);
  return approvalQueue(env).create({ plugin, scope: PUBLISH_SCOPE, title: `Publish ${page.path}: ${page.title}`, request: await pinned(env, page), runBy, maxPending: MAX_PENDING_PUBLISH });
}

// Issue #262: the files the page uses, for the card; exactly these become
// public at the yes. Issue #297: each at its current version, and the
// document's addresses of them set to that version's own address, so the
// card, its digest and the page served all name the version approved.
async function pinned(env: KernelEnv, page: PublishTicket): Promise<PublishTicket> {
  const hidden = hiddenFileRefProblem([page.document]);
  if (hidden) bad(hidden);
  const files = await filesUsed(env, [page.document]);
  const document = stampFiles(page.document, files);
  if (document.length > DOCUMENT_MAX) bad(`the page is ${document.length} characters with its file addresses; the limit is ${DOCUMENT_MAX}`);
  return { ...page, document, files };
}

// Issue #297, "Use the new version": the live page at `path` asked for again
// by the kernel for its plugin, with its document as it is live and each file
// at its current version. Nothing changes until an Owner's yes.
export async function askRepublish(env: KernelEnv, path: string, runBy: string, why: string): Promise<ApprovalTicket> {
  const live = await livePage(env, path);
  if (!live) bad(`no page is live at ${path}`);
  const request = await pinned(env, { path: live!.path, title: live!.title, document: live!.document, form: live!.form });
  return approvalQueue(env).create({ plugin: live!.plugin, scope: PUBLISH_SCOPE, title: `Publish ${live!.path}: ${live!.title} (${why})`.slice(0, 200), request, runBy, maxPending: MAX_PENDING_PUBLISH });
}

const failed = (reason: string) => ({ ok: false, error: reason, reason });

export async function performPublish(env: KernelEnv, a: Approval): Promise<unknown> {
  const page = a.request as PublishTicket;
  const m = await plugins(env, a.plugin).manifest();
  if (!m || !effectiveScopes(m.scopes).includes(PUBLISH_SCOPE)) return failed(`Plugin ${a.plugin} no longer holds gate.publish, so nothing was published.`);
  // Issue #288: every file the card showed must still be there.
  const gone = await missingFiles(env, page.files);
  if (gone.length) return failed(missingFilesMessage(gone, "nothing was published"));
  const db = await database(env);
  const at = new Date().toISOString();
  const r = await db
    .prepare(
      `INSERT INTO published_pages (path, plugin, title, document, form, approval_id, published_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (path) DO UPDATE SET title = excluded.title, document = excluded.document, form = excluded.form, approval_id = excluded.approval_id, published_at = excluded.published_at
       WHERE published_pages.plugin = excluded.plugin`,
    )
    .bind(page.path, a.plugin, page.title, page.document, JSON.stringify(page.form), a.approvalId, at)
    .run();
  if ((r.meta.changes ?? 0) === 0) return failed(`The path ${page.path} now holds another plugin's page, so nothing was published.`);
  // A file deleted between the check and the write: the live page now holds
  // the rest, so none can go; this page is taken back down.
  const lost = await missingFiles(env, page.files);
  if (lost.length) {
    await db.prepare("DELETE FROM published_pages WHERE path = ? AND approval_id = ?").bind(page.path, a.approvalId).run();
    return failed(missingFilesMessage(lost, "nothing was published"));
  }
  await publishFiles(env, page.files);
  await pluginLog(env, a.plugin, "page.published", `The page ${page.path} was published, approved in ${a.approvalId}.`, { path: page.path, approvalId: a.approvalId });
  return { ok: true, path: page.path };
}

// `plugin`: only that plugin's page (GATE.unpublish); null: any page (an
// Owner or a Marketer, in the app or over MCP). True when a page was taken down.
export async function unpublishPage(env: KernelEnv, path: string, plugin: string | null, by: string): Promise<boolean> {
  const db = await database(env);
  const r = await db.prepare(`DELETE FROM published_pages WHERE path = ?${plugin ? " AND plugin = ?" : ""} RETURNING plugin`).bind(path, ...(plugin ? [plugin] : [])).first<{ plugin: string }>();
  if (!r) return false;
  await pluginLog(env, r.plugin, "page.unpublished", `The page ${path} was taken down by ${by}.`, { path });
  return true;
}

// An uninstalled plugin's pages go with it.
export async function unpublishAllOf(env: KernelEnv, plugin: string): Promise<number> {
  const db = await database(env);
  return (await db.prepare("DELETE FROM published_pages WHERE plugin = ?").bind(plugin).run()).meta.changes ?? 0;
}
