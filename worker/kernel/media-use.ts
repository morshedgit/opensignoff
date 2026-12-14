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
import { getFile, MediaInputError, PUBLIC_FILE_PATH, removeFile } from "./media.ts";
import { untrustedText } from "./mcp-shared.ts";
import { PUBLISH_SCOPE } from "./pages.ts";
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
    .prepare("SELECT a.kind AS kind, a.state AS state FROM item_approvals a JOIN things t ON t.id = a.item_id WHERE a.state IN ('pending', 'active') AND instr(t.data, ?) > 0 ORDER BY a.state = 'active' DESC LIMIT 1")
    .bind(id)
    .first<{ kind: string; state: "pending" | "active" }>();
  if (item?.state === "active") return `an approved email (${item.kind}) uses it; withdraw its approval or change the item first`;
  if (item) return `an email waiting for sign-off (${item.kind}) uses it; decide it, or change the item first`;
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
  return { pages: pages.map((p) => ({ ...p, title: untrustedText(p.title, "plugin") })), things, inUse };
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
