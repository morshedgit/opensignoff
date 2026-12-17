// Where a file is used, and deleting one that nothing holds (issue #288,
// docs/kernel.md section 25).
//
// The kernel keeps no list of uses: a file is used where its id is written.
// - A live page: its document holds the file's public address (/_os/m/<id>),
//   the only way a page names a file.
// - A page waiting for sign-off: the files its ticket froze (pages.ts).
// - A thing in the store: its data holds the id (an image field) or an
//   address with it (/_os/m/<id> or /api/files/<id> in an html field).
// - An email item waiting for sign-off or approved: a thing whose send
//   approval is pending or active. Either means the item is unchanged since
//   the ask, so its data now is what the card shows or what was approved.
// - A theme: an installed plugin's theme names it as its logo.
//
// A file is refused deletion while any of these holds it. The D1 part is
// one guard on the DELETE itself (removeFile), so a use that starts after
// the check still stops the delete. Pending page tickets live in the
// approval queue's Durable Object, outside D1: they are checked just before
// the delete. Once the page is taken down or the approval ends (rejected,
// withdrawn, replaced, the item changed), the file can be deleted, even if
// emails already sent show it: its public address then answers 404.
import { approvalQueue } from "./approvals.ts";
import type { KernelEnv } from "./env.ts";
import { fileVersions, getFile, MediaInputError, PUBLIC_FILE_PATH, removeFile, removeVersion, type VersionInfo } from "./media.ts";
import { untrustedText } from "./mcp-shared.ts";
import { askRepublish, PUBLISH_SCOPE } from "./pages.ts";
import { askItem } from "./sends.ts";
import { database } from "./schema.ts";
import { thingsHolding } from "./store.ts";

type UntrustedText = ReturnType<typeof untrustedText>;
export type FileUses = {
  // Titles and names are plugins' or people's text, wrapped as such. Each
  // list shows at most 20; the refusal (`inUse`) counts every use.
  pages: { path: string; title: UntrustedText; plugin: string }[];
  // Things whose data holds the file; `approval` is the state of the
  // thing's send approval, when one is pending or active.
  things: { id: string; kind: string; owner: string; name: UntrustedText; approval: "pending" | "active" | null }[];
  // Why it cannot be deleted now, or null.
  inUse: string | null;
  // Issue #297: every version kept, newest first, and the places that use
  // an older version than the current one (at most 20 each): live pages
  // and approved items, which "Use the new version" asks to sign off again,
  // and those waiting for sign-off, which keep the version their card shows.
  versions: VersionInfo[];
  older: {
    pages: { path: string; title: UntrustedText; plugin: string; version: number }[];
    items: { approvalId: string; itemId: string; kind: string; name: UntrustedText; state: "pending" | "active"; version: number }[];
    waitingPages: { approvalId: string; path: string; version: number }[];
  };
};

const SHOWN = 20;
const pagePath = (id: string) => `${PUBLIC_FILE_PATH}${id}`;

// SQL true when nothing in D1 holds the file: no live page, no pending or
// active item approval whose item holds it, no installed theme's logo.
// Binds: the page path, the id, the id.
const FREE_SQL = `NOT EXISTS (SELECT 1 FROM published_pages WHERE instr(document, ?) > 0)
  AND NOT EXISTS (SELECT 1 FROM item_approvals a JOIN things t ON t.id = a.item_id WHERE a.state IN ('pending', 'active') AND instr(t.data, ?) > 0)
  AND NOT EXISTS (SELECT 1 FROM plugins WHERE json_extract(manifest, '$.theme.logo') = ?)`;
const freeGuard = (id: string) => ({ sql: FREE_SQL, binds: [pagePath(id), id, id] });

// The first reason the file is held, uncapped: each query looks at every
// row, not the 20 the details list.
async function heldBy(env: Pick<KernelEnv, "DB">, id: string): Promise<string | null> {
  const db = await database(env);
  const page = await db.prepare("SELECT path FROM published_pages WHERE instr(document, ?) > 0 ORDER BY path LIMIT 1").bind(pagePath(id)).first<{ path: string }>();
  if (page) return `the published page ${page.path} uses it; take the page down first`;
  const item = await db
    .prepare(
      "SELECT a.kind AS kind, a.state AS state, EXISTS (SELECT 1 FROM approval_shares s WHERE s.approval_id = a.id) AS share FROM item_approvals a JOIN things t ON t.id = a.item_id WHERE a.state IN ('pending', 'active') AND instr(t.data, ?) > 0 ORDER BY a.state = 'active' DESC LIMIT 1",
    )
    .bind(id)
    .first<{ kind: string; state: "pending" | "active"; share: number }>();
  // Issue #350: a share item hands the file out by link; it sends no email.
  const what = item?.share ? "share item" : "email";
  if (item?.state === "active") return `an approved ${what} (${item.kind}) uses it; withdraw its approval or change the item first`;
  if (item) return `a${item.share ? "" : "n"} ${what} waiting for sign-off (${item.kind}) uses it; decide it, or change the item first`;
  const theme = await db.prepare("SELECT name FROM plugins WHERE json_extract(manifest, '$.theme.logo') = ? ORDER BY name LIMIT 1").bind(id).first<{ name: string }>();
  if (theme) return `the theme of plugin ${theme.name} uses it as its logo`;
  return null;
}

// Pages waiting for sign-off whose ticket froze the file (the approval
// queue's Durable Object; its pending gate.publish tickets, at most 10 a
// plugin, MAX_PENDING_PUBLISH).
async function pendingPage(env: KernelEnv, id: string): Promise<string | null> {
  const pending = await approvalQueue(env).list({ scope: PUBLISH_SCOPE, state: "pending", limit: 500 });
  const hit = pending.find((a) => ((a.request as { files?: { id: string }[] }).files ?? []).some((f) => f.id === id));
  return hit ? `the page ${(hit.request as { path?: string }).path ?? ""} waiting for sign-off uses it; decide it first` : null;
}

export async function fileUses(env: KernelEnv, id: string): Promise<FileUses> {
  const db = await database(env);
  const pages = (await db.prepare(`SELECT path, title, plugin FROM published_pages WHERE instr(document, ?) > 0 ORDER BY path LIMIT ${SHOWN}`).bind(pagePath(id)).all<{ path: string; title: string; plugin: string }>()).results;
  const holding = await thingsHolding(env, id, SHOWN);
  const states = holding.length
    ? (await db.prepare("SELECT item_id, state FROM item_approvals WHERE item_id IN (SELECT value FROM json_each(?)) AND state IN ('pending', 'active')").bind(JSON.stringify(holding.map((t) => t.id))).all<{ item_id: string; state: "pending" | "active" }>()).results
    : [];
  const stateOf = (thing: string): "pending" | "active" | null => (states.some((s) => s.item_id === thing && s.state === "active") ? "active" : states.some((s) => s.item_id === thing) ? "pending" : null);
  const things = holding.map((t) => ({ ...t, name: untrustedText(t.name, t.owner === "core" ? "user" : "plugin"), approval: stateOf(t.id) }));
  const inUse = (await heldBy(env, id)) ?? (await pendingPage(env, id));
  const versions = await fileVersions(env, id);
  return { pages: pages.map((p) => ({ ...p, title: untrustedText(p.title, "plugin") })), things, inUse, versions, older: await olderUses(env, id, versions.find((v) => v.current)?.version ?? 1) };
}

// ---------------------------------------------------------------------------
// Versions (issue #297)
// ---------------------------------------------------------------------------

// An old version of a file is pinned, and kept, while:
// - a live page's document holds its address (/_os/m/<id>/v<n>/);
// - a send approval that is pending or active pinned it (approval_files);
// - a page waiting for sign-off froze it (its ticket, in the approval
//   queue's Durable Object: read just before the delete).
// A version that has ever been public (an approved page or email used it)
// is never removed this way either: an email is read long after it is
// sent, so its address keeps answering (docs/public.md section 11). Only
// deleting the whole file, under section 25's rules, removes it.
// The current version is never removed this way. The D1 part is one guard
// on the DELETE itself (media.ts removeVersion), as for a whole file, so a
// pin made after the check still stops it. An ask always pins the current
// version, so a new pin on an old version can only come from an ask that
// read the version just before a save; its yes then finds the version gone
// and fails with a notice (missingFiles), and nothing is published.
const versionPath = (id: string, version: number) => `${PUBLIC_FILE_PATH}${id}/v${version}/`;
const VERSION_FREE_SQL = `NOT EXISTS (SELECT 1 FROM public_files WHERE file_id = ? AND version = ?)
  AND NOT EXISTS (SELECT 1 FROM published_pages WHERE instr(document, ?) > 0)
  AND NOT EXISTS (SELECT 1 FROM approval_files af JOIN item_approvals a ON a.id = af.approval_id WHERE af.file_id = ? AND af.version = ? AND a.state IN ('pending', 'active'))`;
export const versionGuard = (id: string, version: number) => ({ sql: VERSION_FREE_SQL, binds: [id, version, versionPath(id, version), id, version] });

// "<id>/<version>" of each file version a page waiting for sign-off froze.
async function waitingPagePins(env: KernelEnv): Promise<{ approvalId: string; path: string; id: string; version: number }[]> {
  const pending = await approvalQueue(env).list({ scope: PUBLISH_SCOPE, state: "pending", limit: 500 });
  return pending.flatMap((a) => ((a.request as { files?: { id: string; version?: number }[] }).files ?? []).map((f) => ({ approvalId: a.approvalId, path: (a.request as { path?: string }).path ?? "", id: f.id, version: f.version ?? 1 })));
}

// Removes the old versions nothing pins: right after an editor's save (one
// file), and from the cron every minute (any file, at most `limit`), which
// catches versions freed when a page is taken down or an approval ends.
// The number removed.
export async function sweepVersions(env: KernelEnv, fileId?: string, limit = 200): Promise<number> {
  const db = await database(env);
  const old = (
    await db
      .prepare(`SELECT v.file_id, v.version FROM file_versions v JOIN files f ON f.id = v.file_id WHERE v.version <> f.version AND NOT EXISTS (SELECT 1 FROM public_files p WHERE p.file_id = v.file_id AND p.version = v.version)${fileId ? " AND v.file_id = ?" : ""} ORDER BY v.created_at LIMIT ?`)
      .bind(...(fileId ? [fileId] : []), limit)
      .all<{ file_id: string; version: number }>()
  ).results;
  if (old.length === 0) return 0;
  const waiting = new Set((await waitingPagePins(env)).map((p) => `${p.id}/${p.version}`));
  let n = 0;
  for (const o of old) {
    if (waiting.has(`${o.file_id}/${o.version}`)) continue;
    if (await removeVersion(env, o.file_id, o.version, versionGuard(o.file_id, o.version))) n++;
  }
  return n;
}

// The places that use an older version than `current`.
async function olderUses(env: KernelEnv, id: string, current: number): Promise<FileUses["older"]> {
  const db = await database(env);
  const prefix = `${PUBLIC_FILE_PATH}${id}/v`;
  const docs = (await db.prepare("SELECT path, title, plugin, document FROM published_pages WHERE instr(document, ?) > 0 ORDER BY path").bind(prefix).all<{ path: string; title: string; plugin: string; document: string }>()).results;
  const pages: FileUses["older"]["pages"] = [];
  for (const d of docs) {
    const versions = [...d.document.matchAll(new RegExp(`${prefix.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}(\\d+)/`, "g"))].map((m) => Number(m[1])).filter((v) => v !== current);
    if (versions.length) pages.push({ path: d.path, title: untrustedText(d.title, "plugin"), plugin: d.plugin, version: Math.min(...versions) });
    if (pages.length >= SHOWN) break;
  }
  const items = (
    await db
      .prepare("SELECT a.id AS approval_id, a.item_id, a.kind, a.state, af.version, t.name, t.owner FROM approval_files af JOIN item_approvals a ON a.id = af.approval_id JOIN things t ON t.id = a.item_id WHERE af.file_id = ? AND af.version <> ? AND a.state IN ('pending', 'active') ORDER BY a.created_at DESC LIMIT ?")
      .bind(id, current, SHOWN)
      .all<{ approval_id: string; item_id: string; kind: string; state: "pending" | "active"; version: number; name: string; owner: string }>()
  ).results.map((r) => ({ approvalId: r.approval_id, itemId: r.item_id, kind: r.kind, name: untrustedText(r.name, r.owner === "core" ? "user" : "plugin"), state: r.state, version: r.version }));
  const waitingPages = (await waitingPagePins(env)).filter((p) => p.id === id && p.version !== current).slice(0, SHOWN).map((p) => ({ approvalId: p.approvalId, path: p.path, version: p.version }));
  return { pages, items, waitingPages };
}

// "Use the new version in N places" (POST /api/files/:id/use-latest, an
// Owner or a Marketer): each live page and each approved item that uses an
// older version is asked for again, at the current version, as the person
// who pressed it. Nothing changes until each is signed off: a page by an
// Owner, an item by an Owner or a Marketer, as any ask. Places waiting for
// sign-off are left as they are (decide them first). Each place answers on
// its own: a refusal (a pending cap, a plugin that lost its scope) is
// reported and the rest go on.
export type UseLatestResult = { asked: { what: string; approvalId: string }[]; refused: { what: string; reason: string }[] };
export async function useLatest(env: KernelEnv, id: string, userId: string): Promise<UseLatestResult> {
  const file = await getFile(env, id);
  if (!file) throw new MediaInputError("No such file.", 404, "file.unknown");
  const older = await olderUses(env, id, file.version);
  const out: UseLatestResult = { asked: [], refused: [] };
  const why = `version ${file.version} of ${file.name}`;
  for (const p of older.pages) {
    try {
      out.asked.push({ what: `the page ${p.path}`, approvalId: (await askRepublish(env, p.path, userId, why)).approvalId });
    } catch (err) {
      out.refused.push({ what: `the page ${p.path}`, reason: err instanceof Error ? err.message : String(err) });
    }
  }
  for (const it of older.items.filter((i) => i.state === "active")) {
    try {
      out.asked.push({ what: `the item ${it.itemId} (${it.kind})`, approvalId: (await askItem(env, null, it.itemId, userId)).approvalId });
    } catch (err) {
      out.refused.push({ what: `the item ${it.itemId} (${it.kind})`, reason: err instanceof Error ? err.message : String(err) });
    }
  }
  return out;
}

// POST /api/files/:id/delete (Owner, Marketer). Refused with 409 file.in_use
// while anything above holds the file.
export async function deleteUnusedFile(env: KernelEnv, id: string): Promise<void> {
  const file = await getFile(env, id);
  if (!file) throw new MediaInputError("No such file.", 404, "file.unknown");
  const waiting = await pendingPage(env, id);
  if (waiting) throw new MediaInputError(`This file cannot be deleted: ${waiting}.`, 409, "file.in_use");
  if (await removeFile(env, id, freeGuard(id))) return;
  const held = await heldBy(env, id);
  if (held) throw new MediaInputError(`This file cannot be deleted: ${held}.`, 409, "file.in_use");
  throw new MediaInputError("No such file.", 404, "file.unknown");
}

// Issue #297 (PR #305 review): a theme's logo was signed off with the
// plugin's install or upgrade, and the app shows the file's current
// version, so an editor may not save a new version of a file an installed
// theme names as its logo, or one in an install or upgrade waiting for
// sign-off: the logo would change without a sign-off. The plugin, or null.
export async function logoHolder(env: KernelEnv, id: string): Promise<string | null> {
  const db = await database(env);
  const theme = await db.prepare("SELECT name FROM plugins WHERE json_extract(manifest, '$.theme.logo') = ? ORDER BY name LIMIT 1").bind(id).first<{ name: string }>();
  if (theme) return theme.name;
  for (const scope of ["kernel.install", "kernel.upgrade"] as const) {
    for (const a of await approvalQueue(env).list({ scope, state: "pending", limit: 500 })) {
      const manifest = (a.request as { bundle?: Record<string, unknown> }).bundle?.["manifest.json"];
      if (typeof manifest !== "string") continue;
      try {
        if ((JSON.parse(manifest) as { theme?: { logo?: unknown } }).theme?.logo === id) return a.plugin;
      } catch {
        // Not a manifest the queue would hold; nothing to match.
      }
    }
  }
  return null;
}
