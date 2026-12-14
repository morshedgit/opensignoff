// Where a file is used, and deleting one that nothing approved uses (issue
// #288, docs/kernel.md section 25).
//
// The kernel keeps no list of uses: a file is used where its id is written.
// - A live page: its document holds the file's public address (/_os/m/<id>),
//   the only way a page names a file.
// - A thing in the store: its data holds the id (an image field) or an
//   address with it (/_os/m/<id> or /api/files/<id> in an html field).
// - An approved email: a thing whose send approval is active. An active
//   approval means the item is unchanged since the yes, so its data now is
//   what was approved.
//
// A file is refused deletion while a live page or an active approval uses
// it. Once the page is taken down or the approval ends (withdrawn, replaced,
// or the item changed), it can be deleted, even if emails already sent show
// it: the public address then answers 404.
import type { KernelEnv } from "./env.ts";
import { getFile, MediaInputError, PUBLIC_FILE_PATH, removeFile } from "./media.ts";
import { untrustedText } from "./mcp-shared.ts";
import { database } from "./schema.ts";
import { thingsHolding } from "./store.ts";

type UntrustedText = ReturnType<typeof untrustedText>;
export type FileUses = {
  // Titles and names are plugins' or people's text, wrapped as such.
  pages: { path: string; title: UntrustedText; plugin: string }[];
  // Things whose data holds the file; `approval` is the state of the latest
  // send approval of the thing, when it has one.
  things: { id: string; kind: string; owner: string; name: UntrustedText; approval: "pending" | "active" | null }[];
  // Why it cannot be deleted now, or null.
  inUse: string | null;
};

export async function fileUses(env: Pick<KernelEnv, "DB">, id: string): Promise<FileUses> {
  const db = await database(env);
  const pages = (await db.prepare("SELECT path, title, plugin FROM published_pages WHERE instr(document, ?) > 0 ORDER BY path LIMIT 20").bind(`${PUBLIC_FILE_PATH}${id}`).all<{ path: string; title: string; plugin: string }>()).results;
  const holding = await thingsHolding(env, id);
  const states = holding.length
    ? (await db.prepare("SELECT item_id, state FROM item_approvals WHERE item_id IN (SELECT value FROM json_each(?)) AND state IN ('pending', 'active')").bind(JSON.stringify(holding.map((t) => t.id))).all<{ item_id: string; state: "pending" | "active" }>()).results
    : [];
  const stateOf = (thing: string): "pending" | "active" | null => (states.some((s) => s.item_id === thing && s.state === "active") ? "active" : states.some((s) => s.item_id === thing) ? "pending" : null);
  const things = holding.map((t) => ({ ...t, name: untrustedText(t.name, t.owner === "core" ? "user" : "plugin"), approval: stateOf(t.id) }));
  const approved = things.filter((t) => t.approval === "active");
  const inUse = pages.length
    ? `the published page ${pages[0].path} uses it; take the page down first`
    : approved.length
      ? `an approved email (${approved[0].kind}) uses it; withdraw its approval or change the item first`
      : null;
  return { pages: pages.map((p) => ({ ...p, title: untrustedText(p.title, "plugin") })), things, inUse };
}

// POST /api/files/:id/delete (Owner, Marketer). Refused with 409 file.in_use
// while a live page or an active approval uses the file.
export async function deleteUnusedFile(env: Pick<KernelEnv, "DB" | "FILES">, id: string): Promise<void> {
  const file = await getFile(env, id);
  if (!file) throw new MediaInputError("No such file.", 404, "file.unknown");
  const uses = await fileUses(env, id);
  if (uses.inUse) throw new MediaInputError(`This file cannot be deleted: ${uses.inUse}.`, 409, "file.in_use");
  await removeFile(env, id);
}
