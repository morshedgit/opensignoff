// Backup to Google Drive 1.0 (issue #352): a backup destination
// (docs/contract.md section 7c). The kernel makes and encrypts every backup;
// this plugin only carries the sealed parts and manifest to one Drive folder
// and fetches them back for a self-check or a restore.
// - Every Drive call goes through HTTP.transfer with the credential "google",
//   an OAuth 2.0 client the Owner connects. The kernel gets and refreshes the
//   access token; the plugin never sees it or the client secret.
// - With the drive.file scope Drive shows this app only the files and folders
//   it made, so the folder named by the target is found among those, or made.
// - put is a resumable upload in chunks of 4 MiB (a multiple of 256 KiB, as
//   Drive asks), resumed from where Drive says it got to. A file of the same
//   name made earlier in the folder is deleted after the new one is complete,
//   so a repeated put replaces. get takes the newest of that name, delete
//   removes every one, list pages through the folder.
// - The screen reads only the plugin's own table: outside a backup call the
//   plugin has no network at all.
import type { Plugin, PluginContext, BackupTransferRequest, BackupTransferResponse } from "@opensignoff/contract/v0";

type Ctx = PluginContext<"backup.destination">;
const API = "https://www.googleapis.com/drive/v3/files";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
const FOLDER = "application/vnd.google-apps.folder";
const CREDENTIAL = "google";
// 16 x 256 KiB. A part is at most about 9 MiB, so at most 3 chunks.
const CHUNK = 4 * 1024 * 1024;
// Tries for one chunk after a 5xx or a lost connection, asking Drive each
// time how much it already has.
const RETRIES = 4;
const KEEP_CALLS = 2000;
// A private marker on the folder and every file this plugin makes, and in
// every query, so even a key with a broader Drive scope than drive.file
// lists, reads and deletes only the plugin's own files.
const MARK = { opensignoff: "backup" };
const MARKED = "appProperties has { key='opensignoff' and value='backup' }";

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
// A string inside a Drive query: backslash and single quote escaped.
const q = (s: string) => `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
const now = () => new Date().toISOString();

class DriveError extends Error {}

async function drive(ctx: Ctx, req: Omit<BackupTransferRequest, "credential">): Promise<BackupTransferResponse> {
  return ctx.env.HTTP.transfer({ ...req, credential: CREDENTIAL });
}

// Drive's reason for a refusal, when it gives a short code: never its free text.
function reason(r: BackupTransferResponse): string {
  try {
    const j = JSON.parse(r.body?.text ?? "");
    const code = j?.error?.errors?.[0]?.reason ?? j?.error?.status;
    if (typeof code === "string" && /^[A-Za-z0-9_]{1,60}$/.test(code)) return ` (${code})`;
  } catch {}
  return "";
}
const refused = (what: string, r: BackupTransferResponse) => new DriveError(`Google Drive answered ${r.status}${reason(r)} while ${what}`);
const json = (r: BackupTransferResponse): any => JSON.parse(r.body?.text ?? "null");

// ---------------------------------------------------------------------------
// The folder
// ---------------------------------------------------------------------------

async function folderId(ctx: Ctx, target: string, create: boolean): Promise<string | null> {
  const known = ctx.sql.exec("SELECT id FROM folders WHERE target = ?", target).toArray()[0] as { id: string } | undefined;
  if (known) {
    // Still there and not in the trash (an upload into a trashed folder
    // would succeed and be lost with it)?
    const r = await drive(ctx, { method: "GET", url: `${API}/${encodeURIComponent(known.id)}?fields=${encodeURIComponent("id,trashed,appProperties")}` });
    if (r.status === 200 && json(r)?.trashed !== true && json(r)?.appProperties?.opensignoff === MARK.opensignoff) return known.id;
    if (r.status !== 200 && r.status !== 404) throw refused(`checking the folder ${target}`, r);
    ctx.sql.exec("DELETE FROM folders WHERE target = ?", target);
  }
  const query = `name = ${q(target)} and mimeType = ${q(FOLDER)} and trashed = false and ${MARKED}`;
  const found = await drive(ctx, { method: "GET", url: `${API}?q=${encodeURIComponent(query)}&pageSize=100&spaces=drive&fields=${encodeURIComponent("files(id,createdTime)")}` });
  if (found.status !== 200) throw refused(`looking for the folder ${target}`, found);
  // The oldest, if there are several of the name (ties by id, as the kernel's newestFirst does).
  const all = ((json(found)?.files ?? []) as { id?: unknown; createdTime?: unknown }[]).filter((f) => typeof f.id === "string").sort((a, b) => String(a.createdTime ?? "").localeCompare(String(b.createdTime ?? "")) || String(a.id).localeCompare(String(b.id)));
  let id = all[0]?.id as string | undefined;
  if (!id && !create) return null;
  if (!id) {
    const made = await drive(ctx, { method: "POST", url: `${API}?fields=id`, headers: { "content-type": "application/json; charset=UTF-8" }, body: JSON.stringify({ name: target, mimeType: FOLDER, appProperties: MARK }) });
    if (made.status !== 200) throw refused(`making the folder ${target}`, made);
    id = json(made)?.id;
    if (typeof id !== "string") throw new DriveError(`Google Drive made the folder ${target} but gave no id`);
  }
  ctx.sql.exec("INSERT OR REPLACE INTO folders (target, id, at) VALUES (?, ?, ?)", target, id, now());
  return id;
}

// Runs fn with the folder's id. Without `missing` (a put) the folder is made
// when there is none; with it, `missing` is the answer then, so a list, get
// or delete never makes an empty folder. When Drive says the folder is gone
// (deleted in Drive), it is looked up (or made) again once.
async function inFolder<T>(ctx: Ctx, target: string, fn: (folder: string) => Promise<T>, missing?: T): Promise<T> {
  const create = missing === undefined;
  const run = async () => {
    const id = await folderId(ctx, target, create);
    return id === null ? (missing as T) : fn(id);
  };
  try {
    return await run();
  } catch (err) {
    if (!(err instanceof FolderGone)) throw err;
    ctx.sql.exec("DELETE FROM folders WHERE target = ?", target);
    return run();
  }
}
class FolderGone extends Error {}

type DriveFile = { id: string; name: string; size?: string; createdTime?: string };

// Every file in the folder, or those of one name, newest first (sorted here:
// Drive advises against ordering by createdTime on large collections).
async function files(ctx: Ctx, folder: string, name?: string): Promise<DriveFile[]> {
  const query = `${q(folder)} in parents and trashed = false and ${MARKED}${name !== undefined ? ` and name = ${q(name)}` : ""}`;
  const out: DriveFile[] = [];
  let page: string | undefined;
  do {
    const r = await drive(ctx, {
      method: "GET",
      url: `${API}?q=${encodeURIComponent(query)}&pageSize=1000&spaces=drive&fields=${encodeURIComponent("nextPageToken,files(id,name,size,createdTime)")}${page ? `&pageToken=${encodeURIComponent(page)}` : ""}`,
    });
    if (r.status === 404) throw new FolderGone();
    if (r.status !== 200) throw refused("listing the folder", r);
    const j = json(r);
    for (const f of j?.files ?? []) if (typeof f?.id === "string" && typeof f?.name === "string") out.push(f);
    page = typeof j?.nextPageToken === "string" ? j.nextPageToken : undefined;
  } while (page);
  // A tie (the same createdTime) goes to the later id, so the order is total (mirrors the kernel's newestFirst).
  return out.sort((a, b) => String(b.createdTime ?? "").localeCompare(String(a.createdTime ?? "")) || b.id.localeCompare(a.id));
}

async function remove(ctx: Ctx, id: string, what: string): Promise<void> {
  const r = await drive(ctx, { method: "DELETE", url: `${API}/${encodeURIComponent(id)}` });
  if (r.status !== 204 && r.status !== 200 && r.status !== 404) throw refused(`deleting ${what}`, r);
}

// ---------------------------------------------------------------------------
// The resumable upload
// ---------------------------------------------------------------------------

// The next byte Drive wants, from a 308's Range header ("bytes=0-N"); 0 when
// it has none.
function nextByte(r: BackupTransferResponse): number {
  const m = /^bytes=0-(\d+)$/.exec(r.headers["range"] ?? "");
  return m ? Number(m[1]) + 1 : 0;
}

async function upload(ctx: Ctx, folder: string, name: string, data: Uint8Array): Promise<string> {
  const total = data.length;
  const start = await drive(ctx, {
    method: "POST",
    url: `${UPLOAD}?uploadType=resumable&fields=id`,
    headers: { "content-type": "application/json; charset=UTF-8", "x-upload-content-type": "application/octet-stream", "x-upload-content-length": String(total) },
    body: JSON.stringify({ name, parents: [folder], mimeType: "application/octet-stream", appProperties: MARK }),
  });
  if (start.status === 404) throw new FolderGone();
  if (start.status !== 200) throw refused(`starting the upload of ${name}`, start);
  const session = start.headers["location"];
  if (!session) throw new DriveError(`Google Drive gave no upload address for ${name}`);

  let at = 0;
  let tries = 0;
  for (;;) {
    const end = Math.min(at + CHUNK, total);
    let r: BackupTransferResponse | null = null;
    try {
      r = await drive(ctx, {
        method: "PUT",
        url: session,
        headers: { "content-range": total === 0 ? "bytes */0" : `bytes ${at}-${end - 1}/${total}` },
        body: data.subarray(at, end),
      });
    } catch {
      r = null; // a lost connection: ask Drive below
    }
    if (r && (r.status === 200 || r.status === 201)) {
      const id = json(r)?.id;
      if (typeof id !== "string") throw new DriveError(`Google Drive finished the upload of ${name} but gave no id`);
      return id;
    }
    if (r && r.status === 308) {
      // Progress resets the tries; a Range that does not move counts as one.
      const next = nextByte(r);
      if (next > at) {
        at = next;
        tries = 0;
        continue;
      }
      at = next;
      if (++tries > RETRIES) throw new DriveError(`Google Drive kept taking none of ${name} (stuck at byte ${at})`);
      continue;
    }
    if (r && r.status === 404) throw new DriveError(`Google Drive's upload address for ${name} expired`);
    if (r && r.status < 500) throw refused(`uploading ${name}`, r);
    // A 5xx or no answer: ask how much Drive has, then go on from there.
    if (++tries > RETRIES) throw r ? refused(`uploading ${name}`, r) : new DriveError(`Google Drive could not be reached while uploading ${name}`);
    const status = await drive(ctx, { method: "PUT", url: session, headers: { "content-range": `bytes */${total}` } });
    if (status.status === 200 || status.status === 201) {
      const id = json(status)?.id;
      if (typeof id !== "string") throw new DriveError(`Google Drive finished the upload of ${name} but gave no id`);
      return id;
    }
    if (status.status !== 308) throw refused(`asking how much of ${name} arrived`, status);
    at = nextByte(status);
  }
}

// ---------------------------------------------------------------------------
// The screen's record
// ---------------------------------------------------------------------------

function note(ctx: Ctx, op: string, target: string, name: string, size: number | null, error: string | null) {
  ctx.sql.exec("INSERT INTO calls (at, op, target, name, size, error) VALUES (?, ?, ?, ?, ?, ?)", now(), op, target, name, size, error);
  ctx.sql.exec("DELETE FROM calls WHERE id <= (SELECT MAX(id) FROM calls) - ?", KEEP_CALLS);
}

async function noted<T>(ctx: Ctx, op: string, target: string, name: string, size: number | null, fn: () => Promise<T>): Promise<T> {
  try {
    const v = await fn();
    if (op === "put") note(ctx, op, target, name, size, null);
    return v;
  } catch (err) {
    note(ctx, op, target, name, size, String((err as Error)?.message ?? err).slice(0, 300));
    throw err;
  }
}

const VIEW_CSS = `<style>
*{box-sizing:border-box}
body{margin:0;background:var(--os-bg);color:var(--os-text);font-family:var(--os-font);font-size:var(--os-size-sm);line-height:1.5}
.wrap{display:flex;flex-direction:column;gap:var(--os-space-sm);padding:var(--os-space-md);max-width:860px;margin:0 auto}
h2{margin:0;font-family:var(--os-font-heading);font-size:var(--os-size-lg)}
.does{margin:0;font-size:var(--os-size-base)}
.does em{font-style:normal;font-weight:600}
.muted{color:var(--os-muted);margin:0}
.warn{margin:0;padding:var(--os-space-sm) var(--os-space-md);border:1px solid var(--os-warning);background:var(--os-warning-soft);border-radius:var(--os-radius)}
details{border:1px solid var(--os-border);background:var(--os-surface);border-radius:var(--os-radius)}
summary{cursor:pointer;padding:var(--os-space-sm) var(--os-space-md);font-weight:600}
.in{padding:0 var(--os-space-md) var(--os-space-md)}
.in p,.in li{color:var(--os-muted)}
ol{margin:0;padding-left:1.25em}
dl{margin:0;display:grid;grid-template-columns:auto 1fr;gap:2px var(--os-space-sm)}
dt{color:var(--os-muted)}dd{margin:0}
code{font-family:var(--os-font-mono);font-size:var(--os-size-xs)}
</style>`;

const fold = (title: string, inner: string, id: string) => `<details id="${id}"><summary>${esc(title)}</summary><div class="in">${inner}</div></details>`;
const size = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} bytes`);
const when = (iso: string) => iso.replace("T", " ").slice(0, 16) + " UTC";

const SETUP = `<ol>
<li>In the Google Cloud console, make a project (or pick one) and turn on the Google Drive API.</li>
<li>Set up the OAuth consent screen. Add the scope <code>https://www.googleapis.com/auth/drive.file</code> only. Publish the app ("In production"): while it is in Testing, Google ends its refresh tokens after 7 days and backups stop.</li>
<li>Make an OAuth client ID of type "Web application" and note its client id and client secret.</li>
<li>Get a refresh token for that client with the <code>drive.file</code> scope and offline access, signed in as the Google account whose Drive keeps the backups. The plugin's README shows one way.</li>
<li>Here, open About this plugin, Keys it uses, and connect <code>google</code> with the client id, client secret and refresh token.</li>
<li>In Settings, Backups, choose this plugin as the destination and type the folder name, such as <code>opensignoff-backups</code>. An Owner approves it once; the folder is made in My Drive at the first backup.</li>
</ol>`;

export default {
  actions: {
    async driveView(_input: Record<string, never>, ctx: Ctx) {
      const last = ctx.sql.exec("SELECT at, target, name, size FROM calls WHERE op = 'put' AND error IS NULL ORDER BY id DESC LIMIT 1").toArray()[0] as { at: string; target: string; name: string; size: number } | undefined;
      // The size of that whole backup: its parts and manifest uploaded.
      const backup = last ? last.name.split("/")[0] : "";
      const total = last ? Number((ctx.sql.exec("SELECT COALESCE(SUM(size), 0) AS n FROM calls WHERE op = 'put' AND error IS NULL AND target = ? AND substr(name, 1, ?) = ?", last.target, backup.length + 1, `${backup}/`).toArray()[0] as { n: number }).n) : 0;
      const failed = ctx.sql.exec("SELECT at, op, name, error FROM calls WHERE error IS NOT NULL ORDER BY id DESC LIMIT 1").toArray()[0] as { at: string; op: string; name: string; error: string } | undefined;
      const folder = ctx.sql.exec("SELECT target, id FROM folders ORDER BY at DESC LIMIT 1").toArray()[0] as { target: string; id: string } | undefined;
      const target = last?.target ?? folder?.target;
      const head = target
        ? `<p class="does" id="drive-does">Saves your encrypted backups to the folder <em>${esc(target)}</em> in Google Drive.</p>`
        : `<p class="does" id="drive-does">Saves your encrypted backups to a folder in your Google Drive, once it is set up and an Owner chose it under Settings, Backups.</p>`;
      const lastLine = last
        ? `<p class="muted" id="drive-last">Last upload ${esc(when(last.at))}: a backup of ${esc(size(total))}.</p>`
        : `<p class="muted" id="drive-last">Nothing uploaded yet.</p>`;
      const problem = failed && (!last || failed.at > last.at) ? `<p class="warn" id="drive-problem">The last try did not work (${esc(when(failed.at))}): ${esc(failed.error)}</p>` : "";
      const technical = [
        fold("How to set it up", SETUP, "drive-setup"),
        fold(
          "Technical details",
          `<dl>` +
            `<dt>Folder</dt><dd>${folder ? `<code>${esc(folder.target)}</code>, Drive id <code>${esc(folder.id)}</code>` : "Not made yet"}</dd>` +
            `<dt>Files</dt><dd>One per backup part and one manifest per backup, named <code>&lt;backup id&gt;/part-…</code> and <code>&lt;backup id&gt;/manifest.json</code>. They are encrypted; neither Google nor this plugin can read them.</dd>` +
            `<dt>Access</dt><dd>The <code>drive.file</code> scope: only the files and folders this plugin made. It cannot see anything else in the Drive.</dd>` +
            `<dt>Uploads</dt><dd>Resumable, in chunks of 4 MB; old backups are deleted by the retention you set under Settings, Backups.</dd>` +
            `<dt>Key</dt><dd>The credential <code>google</code>. opensignoff keeps it and gets short-lived access tokens with it; this plugin never sees them.</dd>` +
            `</dl>`,
          "drive-technical",
        ),
      ].join("");
      return { html: `${VIEW_CSS}<div class="wrap"><h2>Backup to Google Drive</h2>${head}${lastLine}${problem}${technical}</div>` };
    },
  },
  backup: {
    async put({ target, name, data }, ctx) {
      await noted(ctx, "put", target, name, data.length, () =>
        inFolder(ctx, target, async (folder) => {
          const id = await upload(ctx, folder, name, data);
          // A repeated put replaces: earlier files of the same name go.
          for (const f of await files(ctx, folder, name)) if (f.id !== id) await remove(ctx, f.id, name);
        }),
      );
    },
    async get({ target, name }, ctx) {
      return noted(ctx, "get", target, name, null, () =>
        inFolder(ctx, target, async (folder) => {
          const f = (await files(ctx, folder, name))[0];
          if (!f) return null;
          const r = await drive(ctx, { method: "GET", url: `${API}/${encodeURIComponent(f.id)}?alt=media`, response: "bytes" });
          if (r.status === 404) return null;
          if (r.status !== 200 || !r.bytes) throw refused(`downloading ${name}`, r);
          return r.bytes;
        }, null),
      );
    },
    async list({ target, prefix }, ctx) {
      return noted(ctx, "list", target, prefix, null, () =>
        inFolder(ctx, target, async (folder) => [...new Set((await files(ctx, folder)).map((f) => f.name).filter((n) => n.startsWith(prefix)))].sort(), [] as string[]),
      );
    },
    async delete({ target, name }, ctx) {
      await noted(ctx, "delete", target, name, null, () =>
        inFolder(ctx, target, async (folder) => {
          for (const f of await files(ctx, folder, name)) await remove(ctx, f.id, name);
          return true;
        }, false),
      );
    },
  },
} satisfies Plugin<"backup.destination">;
