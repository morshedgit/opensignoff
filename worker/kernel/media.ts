// The workspace's files (issue #262, docs/kernel.md section 25): one store
// in R2, what each file is in D1.
//
// - In: an upload from the app (POST /api/files, Owner or Marketer) or over
//   MCP (upload_file), or MEDIA.import from a plugin's allowed hosts
//   (scope media.import). The kernel decides the type from the bytes, never
//   from a name or a header alone, and checks the size against the Owner's
//   limits (one file, the whole workspace).
// - Read: MEDIA.list and MEDIA.get (scope media.read) give details, never
//   bytes; the app shows a file at /api/files/<id>.
// - Out: a file version becomes public at /_os/m/<id>/v<n>/<name> only when an approved
//   page or approved item uses it. The ticket lists the files it uses when it
//   is asked for, the card shows them, and the yes makes exactly those
//   public. They stay public: an email is read long after it is sent.
// - Versions (issue #297): a file id is a stable name with versions. An
//   editor's save (media.write) adds a version and makes it current; each
//   older version is removed by a guarded delete once nothing pins it (an
//   approval pins the version it was asked with), so a file nothing uses is
//   in effect edited in place. Public addresses carry the version.
// - Delete (issue #288, media-use.ts): an Owner or a Marketer, refused while
//   a live page or an active email approval uses the file.
//
// Sources (a CMS, a drive, a design tool) are plugins over media.read and
// media.import. Details such as alt text, tags or a folder are fields a
// plugin declares (media.fields, file-fields.ts), which the kernel keeps and
// Media shows, searches and filters by.
import type { HttpConfig } from "./gateway.ts";
import { gatewayResponse } from "./gateway.ts";
import type { KernelEnv } from "./env.ts";
import { b64url, derivedKey, unb64url } from "./forms.ts";
import { underAnyKey } from "./key-ring.ts";
import { database } from "./schema.ts";

// Plain fields (no parameter properties), so Node's type stripping can load
// this module in unit tests.
export class MediaInputError extends Error {
  readonly status: 400 | 404 | 409 | 413 | 415 | 503;
  readonly code: string;
  constructor(message: string, status: 400 | 404 | 409 | 413 | 415 | 503 = 400, code = "input.invalid") {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const bad = (m: string, status: MediaInputError["status"] = 400, code = "input.invalid"): never => {
  throw new MediaInputError(m, status, code);
};

// The types a file may have. Others are refused.
export const FILE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/svg+xml", "application/pdf", "text/plain"] as const;
// Shown in place (a thumbnail in the app, an image on a page). Everything
// else, SVG included, is served as a download, so it never runs.
export const RASTER_TYPES: readonly string[] = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"];
const EXTENSIONS: Record<string, string[]> = {
  "image/png": ["png"],
  "image/jpeg": ["jpg", "jpeg"],
  "image/gif": ["gif"],
  "image/webp": ["webp"],
  "image/avif": ["avif"],
  "image/svg+xml": ["svg"],
  "application/pdf": ["pdf"],
  "text/plain": ["txt"],
};

const MIB = 1024 * 1024;
export const DEFAULT_MEDIA_SETTINGS = { maxFileBytes: 25 * MIB, quotaBytes: 5 * 1024 * MIB };
// A Worker has 128 MB of memory. A file whose length is known and whose
// type shows in its first bytes (PNG, JPEG, GIF, WebP, AVIF, PDF) streams to
// R2 without being held; any other file is read into one buffer of its size
// (or of the limit when the length is not given). 25 MiB is both the default
// and the most an Owner can set, so one buffer always fits.
export const MAX_FILE_BYTES_CEILING = 25 * MIB;
export const MAX_QUOTA_BYTES = 1024 * 1024 * MIB;

export const PUBLIC_FILE_PATH = "/_os/m/";
export const previewUrl = (id: string) => `/api/files/${id}`;
// One version, for a card: the app's address of exactly the bytes approved.
export const versionPreviewUrl = (id: string, version: number) => `/api/files/${id}?v=${version}`;
// Issue #297: the public address carries the version, so a cache never
// serves a changed image under an approved address.
export const publicPath = (id: string, name: string, version: number) => `${PUBLIC_FILE_PATH}${id}/v${version}/${name}`;
// The first version keeps the file's own key; later ones get a key of their
// own each (file_versions.object_key), so two saves at once never share one.
const firstKey = (id: string) => `files/${id}`;
const versionKey = (id: string) => `files/${id}/${crypto.randomUUID()}`;

export const FILE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
// A file a text uses: its public address, with or without the version and
// the name. Group 1 the id, 2 the version.
const FILE_REF = /\/_os\/m\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/v(\d{1,9})(?=\/|[^A-Za-z0-9._-]|$))?(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,99})?/g;

export type FileSource = "upload" | "import";
// What the kernel tells about a file: the app, MCP and plugins (MEDIA.get).
export type FileInfo = {
  id: string;
  name: string;
  contentType: string;
  size: number;
  // "upload" (a person, in the app or over MCP) or "import" (a plugin).
  source: FileSource;
  // The plugin that imported it; null for an upload.
  plugin: string | null;
  // Where an imported file was copied from.
  sourceUrl: string | null;
  // The workspace user who uploaded it; null for an import.
  addedBy: string | null;
  addedAt: string;
  // The current version (issue #297): 1 for a new file, one more for each
  // save from an editor.
  version: number;
  // Same origin, for the app (any signed-in role). In a View's html the
  // kernel signs it for a short time (issue #278, signViewImages).
  previewUrl: string;
  // The current version's address on the business site, answered once that
  // version is public.
  publicPath: string;
  public: boolean;
  // Issue #351: the current version was restored from a backup that did not
  // hold its contents. Absent otherwise.
  missing?: true;
};
// What a card shows of each file an item or page uses: the version the ask
// pinned, with its own preview address (`?v=`) and public address.
export type FileCard = Pick<FileInfo, "id" | "name" | "contentType" | "size" | "previewUrl" | "publicPath" | "version">;

type FileRow = { id: string; name: string; content_type: string; size: number; source: FileSource; plugin: string | null; source_url: string | null; added_by: string | null; created_at: string; version: number; published_at?: string | null; missing_since?: string | null };
const COLUMNS = "f.id, f.name, f.content_type, f.size, f.source, f.plugin, f.source_url, f.added_by, f.created_at, f.version, p.published_at, cv.missing_since";
const FROM = "FROM files f LEFT JOIN public_files p ON p.file_id = f.id AND p.version = f.version LEFT JOIN file_versions cv ON cv.file_id = f.id AND cv.version = f.version";

const info = (r: FileRow): FileInfo => ({
  id: r.id,
  name: r.name,
  contentType: r.content_type,
  size: r.size,
  source: r.source,
  plugin: r.plugin,
  sourceUrl: r.source_url,
  addedBy: r.added_by,
  addedAt: r.created_at,
  version: r.version,
  previewUrl: previewUrl(r.id),
  publicPath: publicPath(r.id, r.name, r.version),
  public: r.published_at != null,
  ...(r.missing_since ? { missing: true as const } : {}),
});
export const fileCard = (f: FileInfo): FileCard => ({ id: f.id, name: f.name, contentType: f.contentType, size: f.size, version: f.version, previewUrl: versionPreviewUrl(f.id, f.version), publicPath: f.publicPath });

function bucket(env: Pick<KernelEnv, "FILES">): R2Bucket {
  if (!env.FILES) return bad("The file store is not connected (no FILES binding), so files cannot be stored or read.", 503, "files.unavailable");
  return env.FILES!;
}

// ---------------------------------------------------------------------------
// Names and types
// ---------------------------------------------------------------------------

// A name that is safe in a URL path and a download: letters, digits, dot,
// dash and underscore, at most 100 characters, ending in the type's
// extension. "Menu (May) 2026.PDF" becomes "Menu-May-2026.PDF".
export function safeName(raw: unknown, contentType: string): string {
  const base = typeof raw === "string" ? (raw.split(/[\\/]/).pop() ?? "") : "";
  let s = base
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "");
  const exts = EXTENSIONS[contentType] ?? [];
  const ext = /\.([A-Za-z0-9]+)$/.exec(s)?.[1]?.toLowerCase();
  if (!s) s = "file";
  if (!ext || !exts.includes(ext)) s = `${s}.${exts[0] ?? "bin"}`;
  if (s.length > 100) {
    const tail = s.slice(s.lastIndexOf("."));
    s = s.slice(0, 100 - tail.length).replace(/[-._]+$/, "") + tail;
  }
  return s;
}

const startsWith = (b: Uint8Array, sig: number[], at = 0) => b.length >= at + sig.length && sig.every((x, i) => b[at + i] === x);
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));

function utf8(bytes: Uint8Array): string | null {
  try {
    const s = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
    return s.includes("\u0000") ? null : s;
  } catch {
    return null;
  }
}

// The type, from the bytes. Images and PDF by their signature; SVG and plain
// text are text, told apart by what the uploader said (the name's extension
// or the declared type) and, for SVG, an <svg element. Null: not a type the
// store keeps.
// The types known from their first bytes alone (at most 12 are needed).
export function magicType(bytes: Uint8Array): string | null {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith(bytes, ascii("GIF87a")) || startsWith(bytes, ascii("GIF89a"))) return "image/gif";
  if (startsWith(bytes, ascii("RIFF")) && startsWith(bytes, ascii("WEBP"), 8)) return "image/webp";
  if (startsWith(bytes, ascii("ftypavif"), 4) || startsWith(bytes, ascii("ftypavis"), 4)) return "image/avif";
  if (startsWith(bytes, ascii("%PDF-"))) return "application/pdf";
  return null;
}

export function detectType(bytes: Uint8Array, name: unknown, declared?: unknown): string | null {
  const magic = magicType(bytes);
  if (magic) return magic;
  const text = utf8(bytes);
  if (text === null) return null;
  const ext = typeof name === "string" ? /\.([A-Za-z0-9]+)$/.exec(name)?.[1]?.toLowerCase() : undefined;
  const said = typeof declared === "string" ? declared.split(";")[0].trim().toLowerCase() : "";
  if ((ext === "svg" || said === "image/svg+xml") && /<svg[\s>]/i.test(text)) return "image/svg+xml";
  if (ext === "txt" || said === "text/plain") return "text/plain";
  return null;
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export type MediaSettings = { maxFileBytes: number; quotaBytes: number; updatedAt: string | null; updatedBy: string | null };

export async function mediaSettings(env: Pick<KernelEnv, "DB">): Promise<MediaSettings> {
  const db = await database(env);
  const r = await db.prepare("SELECT max_file_bytes, quota_bytes, updated_at, updated_by FROM media_settings WHERE id = 1").first<{ max_file_bytes: number; quota_bytes: number; updated_at: string; updated_by: string }>();
  if (!r) return { ...DEFAULT_MEDIA_SETTINGS, updatedAt: null, updatedBy: null };
  return { maxFileBytes: r.max_file_bytes, quotaBytes: r.quota_bytes, updatedAt: r.updated_at, updatedBy: r.updated_by };
}

// An Owner's change (POST /api/settings/files). Lowering a limit removes no
// file; it only refuses new ones over it.
export async function setMediaSettings(env: Pick<KernelEnv, "DB">, input: Record<string, unknown>, userId: string): Promise<MediaSettings> {
  for (const k of Object.keys(input)) if (k !== "maxFileBytes" && k !== "quotaBytes") bad(`unknown field ${k}`);
  const now = await mediaSettings(env);
  const int = (v: unknown, field: string, min: number, max: number): number => {
    if (v === undefined) return field === "maxFileBytes" ? now.maxFileBytes : now.quotaBytes;
    if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) bad(`${field} must be a whole number of bytes from ${min} to ${max}`);
    return v as number;
  };
  const maxFileBytes = int(input.maxFileBytes, "maxFileBytes", 1024, MAX_FILE_BYTES_CEILING);
  const quotaBytes = int(input.quotaBytes, "quotaBytes", 1024, MAX_QUOTA_BYTES);
  if (quotaBytes < maxFileBytes) bad("quotaBytes must be at least maxFileBytes");
  const at = new Date().toISOString();
  const db = await database(env);
  await db
    .prepare("INSERT INTO media_settings (id, max_file_bytes, quota_bytes, updated_by, updated_at) VALUES (1, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET max_file_bytes = excluded.max_file_bytes, quota_bytes = excluded.quota_bytes, updated_by = excluded.updated_by, updated_at = excluded.updated_at")
    .bind(maxFileBytes, quotaBytes, userId, at)
    .run();
  return { maxFileBytes, quotaBytes, updatedAt: at, updatedBy: userId };
}

// Every version kept counts against the quota, not only the current one.
export async function mediaUsage(env: Pick<KernelEnv, "DB">): Promise<{ files: number; bytes: number }> {
  const db = await database(env);
  const r = await db.prepare("SELECT (SELECT COUNT(*) FROM files) AS n, (SELECT COALESCE(SUM(size), 0) FROM file_versions) AS bytes").first<{ n: number; bytes: number }>();
  return { files: r?.n ?? 0, bytes: r?.bytes ?? 0 };
}

const mib = (n: number) => (n < MIB ? `${Math.round((n / 1024) * 10) / 10} KiB` : `${Math.round((n / MIB) * 10) / 10} MiB`);

// The size checks, before any byte is stored. Two uploads at the same moment
// can both pass the quota check (it is a sum, not a reservation); the quota
// is a guard against a runaway plugin, not a bill.
async function checkSize(env: Pick<KernelEnv, "DB">, size: number, settings?: MediaSettings): Promise<void> {
  const s = settings ?? (await mediaSettings(env));
  if (size === 0) bad("the file is empty");
  if (size > s.maxFileBytes) bad(`a file can be at most ${mib(s.maxFileBytes)} (this one is ${mib(size)})`, 413, "file.too_large");
  const used = (await mediaUsage(env)).bytes;
  if (used + size > s.quotaBytes) bad(`the workspace's files would pass its limit of ${mib(s.quotaBytes)} (${mib(used)} is used). An Owner can raise it in Settings.`, 413, "files.quota");
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export type NewFile = { bytes: Uint8Array; name?: unknown; declaredType?: unknown; source: FileSource; plugin?: string | null; sourceUrl?: string | null; addedBy: string | null };

// What a body turned out to be once it is in R2 under its key.
type Received = { contentType: string; size: number; name: string };
type Naming = { name?: unknown; declaredType?: unknown };

// Bytes already held: the size and type checks, then R2 under `key`.
async function putBytes(env: Pick<KernelEnv, "DB" | "FILES">, bytes: Uint8Array, meta: Naming, key: string, settings?: MediaSettings): Promise<Received> {
  const store = bucket(env);
  await checkSize(env, bytes.length, settings);
  const contentType = detectType(bytes, meta.name, meta.declaredType);
  if (!contentType) bad("this is not a file type the store keeps: PNG, JPEG, GIF, WebP, AVIF, SVG, PDF or plain text (.txt)", 415, "file.type");
  await store.put(key, bytes, { httpMetadata: { contentType: contentType! } });
  return { contentType: contentType!, size: bytes.length, name: safeName(meta.name, contentType!) };
}

export async function storeFile(env: Pick<KernelEnv, "DB" | "FILES">, f: NewFile, settings?: MediaSettings): Promise<FileInfo> {
  const id = crypto.randomUUID();
  const r = await putBytes(env, f.bytes, f, firstKey(id), settings);
  return insertFile(env, { ...f, ...r, id });
}

// The row and its first version, after the object is in R2; without the
// rows the object is deleted.
async function insertFile(env: Pick<KernelEnv, "DB" | "FILES">, f: Received & { id: string; source: FileSource; plugin?: string | null; sourceUrl?: string | null; addedBy: string | null }): Promise<FileInfo> {
  const at = new Date().toISOString();
  try {
    const db = await database(env);
    await db.batch([
      db
        .prepare("INSERT INTO files (id, name, content_type, size, source, plugin, source_url, added_by, created_at, version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)")
        .bind(f.id, f.name, f.contentType, f.size, f.source, f.plugin ?? null, f.sourceUrl ?? null, f.addedBy, at),
      db
        .prepare("INSERT INTO file_versions (file_id, version, name, content_type, size, object_key, plugin, added_by, created_at) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?)")
        .bind(f.id, f.name, f.contentType, f.size, firstKey(f.id), f.plugin ?? null, f.addedBy, at),
    ]);
  } catch (err) {
    await bucket(env).delete(firstKey(f.id)).catch(() => {});
    throw err;
  }
  return { id: f.id, name: f.name, contentType: f.contentType, size: f.size, source: f.source, plugin: f.plugin ?? null, sourceUrl: f.sourceUrl ?? null, addedBy: f.addedBy, addedAt: at, version: 1, previewUrl: previewUrl(f.id), publicPath: publicPath(f.id, f.name, 1), public: false };
}

// A body's stated length: a whole number, or null when none is given.
export function statedLength(headers: Headers): number | null {
  const raw = headers.get("content-length");
  if (raw === null || !/^\d{1,15}$/.test(raw.trim())) return null;
  return Number(raw.trim());
}

const tooLarge = (max: number, size?: number): never => bad(`a file can be at most ${mib(max)}${size === undefined ? "" : ` (this one is ${mib(size)})`}`, 413, "file.too_large");
const SNIFF_BYTES = 16;

type BodyMeta = Omit<NewFile, "bytes">;

// Writes a body to R2 under `key`, holding as little of it as it can (see
// MAX_FILE_BYTES_CEILING): with a stated length and a type shown in the
// first bytes it streams through a FixedLengthStream; otherwise it reads
// into one buffer of the stated length, or of the limit, and nothing more.
// Nothing is left under `key` when it throws.
async function receiveBody(env: Pick<KernelEnv, "DB" | "FILES">, body: ReadableStream<Uint8Array> | null, length: number | null, meta: Naming, key: string): Promise<Received> {
  const store = bucket(env);
  const settings = await mediaSettings(env);
  const max = settings.maxFileBytes;
  if (length !== null && length > max) {
    await body?.cancel().catch(() => {});
    tooLarge(max, length);
  }
  if (!body || length === 0) {
    await body?.cancel().catch(() => {});
    return bad("the file is empty");
  }
  const cap = length ?? max;
  const reader = body.getReader();
  const fail = async (err: unknown): Promise<never> => {
    await reader.cancel().catch(() => {});
    throw err;
  };
  // The first bytes, for the type.
  const head: Uint8Array[] = [];
  let n = 0;
  while (n < SNIFF_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > cap) return fail(length === null ? new MediaInputError(`a file can be at most ${mib(max)}`, 413, "file.too_large") : new MediaInputError("the file is longer than its stated length", 400, "input.invalid"));
    head.push(value);
  }
  const first = head.length === 1 ? head[0] : join(head, n);
  const magic = length !== null && n < length ? magicType(first) : null;
  if (magic && length !== null) {
    try {
      await checkSize(env, length, settings);
    } catch (err) {
      return fail(err);
    }
    const fixed = new FixedLengthStream(length);
    const writer = fixed.writable.getWriter();
    const put = store.put(key, fixed.readable, { httpMetadata: { contentType: magic } });
    try {
      await writer.write(first);
      let total = n;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > length) throw new MediaInputError("the file is longer than its stated length", 400, "input.invalid");
        await writer.write(value);
      }
      if (total !== length) throw new MediaInputError("the file ended before its stated length", 400, "input.invalid");
      await writer.close();
      await put;
    } catch (err) {
      await writer.abort(err).catch(() => {});
      await reader.cancel().catch(() => {});
      await put.catch(() => {});
      await store.delete(key).catch(() => {});
      throw err instanceof MediaInputError ? err : new MediaInputError("the file could not be stored", 503, "files.unavailable");
    }
    return { contentType: magic, size: length, name: safeName(meta.name, magic) };
  }
  // One buffer, filled in place.
  const buf = new Uint8Array(cap);
  let at = 0;
  for (const part of head) buf.set(part, at), (at += part.length);
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (at + value.length > cap) return fail(length === null ? new MediaInputError(`a file can be at most ${mib(max)}`, 413, "file.too_large") : new MediaInputError("the file is longer than its stated length", 400, "input.invalid"));
    buf.set(value, at);
    at += value.length;
  }
  if (length !== null && at !== length) bad("the file ended before its stated length");
  return putBytes(env, buf.subarray(0, at), meta, key, settings);
}

// Stores a body as a new file (an upload or an import).
export async function storeBody(env: Pick<KernelEnv, "DB" | "FILES">, body: ReadableStream<Uint8Array> | null, length: number | null, meta: BodyMeta): Promise<FileInfo> {
  const id = crypto.randomUUID();
  const r = await receiveBody(env, body, length, meta, firstKey(id));
  return insertFile(env, { ...meta, ...r, id });
}

// ---------------------------------------------------------------------------
// Versions (issue #297)
// ---------------------------------------------------------------------------

// A new version must be the same sort of file: a raster image stays a
// raster image (image fields and a theme's logo hold the id and need one);
// any other file keeps its type.
export function versionTypeProblem(current: string, next: string): string | null {
  if (RASTER_TYPES.includes(current)) return RASTER_TYPES.includes(next) ? null : "this file is an image (PNG, JPEG, GIF, WebP or AVIF), so its new version must be one too";
  return next === current ? null : `this file is ${current}, so its new version must be too`;
}

// An editor's save (media.write, POST .../experiences/:id/files/:fileId):
// the body becomes the file's newest version, checked like an upload (the
// type from the bytes, the size limits) and of the same sort as the current
// one. Version numbers come from one INSERT ... SELECT MAX + 1, and files
// moves forward only, so two saves at once each get their own version and
// the later one is current. The older versions are then swept: one that
// nothing pins goes at once, so a file nothing uses is in effect edited in
// place (media-use.ts sweepVersions).
export async function saveVersion(env: Pick<KernelEnv, "DB" | "FILES">, fileId: string, body: ReadableStream<Uint8Array> | null, length: number | null, meta: { declaredType?: unknown; plugin: string; addedBy: string }): Promise<FileInfo> {
  const file = await getFile(env, fileId);
  if (!file) {
    await body?.cancel().catch(() => {});
    return bad("No such file.", 404, "file.unknown");
  }
  const key = versionKey(fileId);
  const base = file.name.replace(/\.[A-Za-z0-9]+$/, "");
  // The name's extension follows the new bytes; the type found in them is
  // the one kept (a declared type only tells SVG and text apart, as for an
  // upload).
  const r = await receiveBody(env, body, length, { name: file.name, declaredType: meta.declaredType }, key);
  const problem = versionTypeProblem(file.contentType, r.contentType);
  const store = bucket(env);
  if (problem) {
    await store.delete(key).catch(() => {});
    bad(problem, 415, "file.type");
  }
  const name = safeName(`${base}.${EXTENSIONS[r.contentType]?.[0] ?? "bin"}`, r.contentType);
  const at = new Date().toISOString();
  const db = await database(env);
  let version: number | null = null;
  try {
    const [ins] = await db.batch([
      db
        .prepare(
          `INSERT INTO file_versions (file_id, version, name, content_type, size, object_key, plugin, added_by, created_at)
           SELECT ?, MAX(version) + 1, ?, ?, ?, ?, ?, ?, ? FROM file_versions WHERE file_id = ? AND EXISTS (SELECT 1 FROM files WHERE id = ?) HAVING MAX(version) IS NOT NULL
           RETURNING version`,
        )
        .bind(fileId, name, r.contentType, r.size, key, meta.plugin, meta.addedBy, at, fileId, fileId),
      db
        .prepare(
          `UPDATE files SET version = v.version, name = v.name, content_type = v.content_type, size = v.size
           FROM (SELECT version, name, content_type, size FROM file_versions WHERE file_id = ? AND object_key = ?) AS v
           WHERE files.id = ? AND files.version < v.version`,
        )
        .bind(fileId, key, fileId),
    ]);
    version = (ins.results as { version: number }[])[0]?.version ?? null;
  } catch (err) {
    await store.delete(key).catch(() => {});
    throw err;
  }
  if (version === null) {
    // The file was deleted while the bytes came in.
    await store.delete(key).catch(() => {});
    return bad("No such file.", 404, "file.unknown");
  }
  return (await getFile(env, fileId))!;
}

// One version's details and R2 key, or null.
export type VersionRow = { file_id: string; version: number; name: string; content_type: string; size: number; object_key: string; plugin: string | null; added_by: string | null; created_at: string };
export async function fileVersion(env: Pick<KernelEnv, "DB">, id: string, version: number): Promise<VersionRow | null> {
  if (!FILE_ID.test(id) || !Number.isInteger(version) || version < 1) return null;
  const db = await database(env);
  return db.prepare("SELECT * FROM file_versions WHERE file_id = ? AND version = ?").bind(id, version).first<VersionRow>();
}

// Every version kept, newest first, with whether each is public.
// `missing` (issue #351): restored from a backup that did not hold its bytes.
export type VersionInfo = { version: number; name: string; contentType: string; size: number; addedBy: string | null; plugin: string | null; addedAt: string; current: boolean; public: boolean; previewUrl: string; publicPath: string; missing?: true };
export async function fileVersions(env: Pick<KernelEnv, "DB">, id: string): Promise<VersionInfo[]> {
  const db = await database(env);
  const rows = (
    await db
      .prepare("SELECT v.*, f.version AS current_version, p.published_at FROM file_versions v JOIN files f ON f.id = v.file_id LEFT JOIN public_files p ON p.file_id = v.file_id AND p.version = v.version WHERE v.file_id = ? ORDER BY v.version DESC")
      .bind(id)
      .all<VersionRow & { current_version: number; published_at: string | null }>()
  ).results;
  return rows.map((r) => ({ version: r.version, name: r.name, contentType: r.content_type, size: r.size, addedBy: r.added_by, plugin: r.plugin, addedAt: r.created_at, current: r.version === r.current_version, public: r.published_at != null, previewUrl: versionPreviewUrl(id, r.version), publicPath: publicPath(id, r.name, r.version), ...((r as { missing_since?: string | null }).missing_since ? { missing: true as const } : {}) }));
}

// Removes one old version (never the current one) in one statement guarded
// by `guard` (SQL true while nothing pins it, media-use.ts), then its public
// mark and its bytes. False when nothing was removed.
export async function removeVersion(env: Pick<KernelEnv, "DB" | "FILES">, id: string, version: number, guard: { sql: string; binds: unknown[] }): Promise<boolean> {
  const row = await fileVersion(env, id, version);
  if (!row) return false;
  const db = await database(env);
  const [r] = await db.batch([
    db.prepare(`DELETE FROM file_versions WHERE file_id = ? AND version = ? AND version <> (SELECT version FROM files WHERE id = ?) AND ${guard.sql}`).bind(id, version, id, ...guard.binds),
    db.prepare("DELETE FROM public_files WHERE file_id = ? AND version = ? AND NOT EXISTS (SELECT 1 FROM file_versions WHERE file_id = ? AND version = ?)").bind(id, version, id, version),
  ]);
  if ((r.meta.changes ?? 0) === 0) return false;
  await bucket(env).delete(row.object_key);
  return true;
}

function join(parts: Uint8Array[], n: number): Uint8Array {
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) out.set(p, at), (at += p.length);
  return out;
}

// POST /api/files: the request body is the file itself.
export async function uploadRequest(env: Pick<KernelEnv, "DB" | "FILES">, req: Request, userId: string): Promise<FileInfo> {
  bucket(env);
  const url = new URL(req.url);
  return storeBody(env, req.body, statedLength(req.headers), { name: url.searchParams.get("name") ?? undefined, declaredType: req.headers.get("x-file-type") ?? undefined, source: "upload", addedBy: userId });
}

// The longest base64 text a file of `maxBytes` can be.
export const base64Length = (maxBytes: number): number => Math.ceil(maxBytes / 3) * 4;

// upload_file over MCP: the bytes as base64. Too long is refused before any
// decoding, and the decode writes into one buffer.
export async function uploadBase64(env: Pick<KernelEnv, "DB" | "FILES">, input: { name?: unknown; data?: unknown; contentType?: unknown }, userId: string): Promise<FileInfo> {
  if (typeof input.data !== "string" || input.data === "") bad("data must be the file as base64");
  bucket(env);
  const settings = await mediaSettings(env);
  const data = input.data as string;
  if (data.length > base64Length(settings.maxFileBytes)) tooLarge(settings.maxFileBytes, Math.floor((data.length * 3) / 4));
  let bytes: Uint8Array;
  try {
    bytes = fromBase64(data);
  } catch {
    return bad("data is not valid base64");
  }
  return storeFile(env, { bytes, name: input.name, declaredType: input.contentType, source: "upload", addedBy: userId }, settings);
}

export function fromBase64(data: string): Uint8Array {
  const native = (Uint8Array as unknown as { fromBase64?: (s: string) => Uint8Array }).fromBase64;
  if (native) return native(data);
  const bin = atob(data);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// MEDIA.import (media.import): a copy of a file on one of the plugin's
// allowed hosts. The gateway checks the URL (https, an allowed host, no
// redirect); no credential is sent.
export async function importFile(env: KernelEnv, plugin: string, http: HttpConfig | null, input: unknown): Promise<FileInfo> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) bad("MEDIA.import takes { url, name? }");
  const o = input as Record<string, unknown>;
  for (const k of Object.keys(o)) if (k !== "url" && k !== "name") bad(`unknown field ${k}`);
  if (typeof o.url !== "string") bad("url must be a string");
  if (o.name !== undefined && (typeof o.name !== "string" || o.name.length > 200)) bad("name must be text of at most 200 characters");
  bucket(env);
  let res: Response;
  let url: string;
  try {
    ({ res, url } = await gatewayResponse(env, plugin, http, { url: o.url as string, method: "GET" }));
  } catch (err) {
    if (err instanceof Error && !(err instanceof MediaInputError)) bad(err.name === "TimeoutError" ? "the file took too long to fetch" : err.message);
    throw err;
  }
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => {});
    bad(res.status >= 300 && res.status < 400 ? `the host answered with a redirect (${res.status}); give the file's own address` : `the host answered ${res.status}, not the file`);
  }
  // The address kept with the file, without its query or fragment (a
  // token there is not the workspace's to keep).
  const at = new URL(url);
  at.search = "";
  at.hash = "";
  const segment = at.pathname.split("/").pop() ?? "";
  let fromPath = segment;
  try {
    fromPath = decodeURIComponent(segment);
  } catch {
    // A bad %-escape: the raw segment; safeName keeps only safe characters.
  }
  const name = (o.name as string | undefined) ?? fromPath.slice(0, 200);
  return storeBody(env, res.body, statedLength(res.headers), { name, declaredType: res.headers.get("content-type") ?? undefined, source: "import", plugin, sourceUrl: at.toString(), addedBy: null });
}

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

export async function getFile(env: Pick<KernelEnv, "DB">, id: string): Promise<FileInfo | null> {
  if (typeof id !== "string" || !FILE_ID.test(id)) return null;
  const db = await database(env);
  const r = await db.prepare(`SELECT ${COLUMNS} ${FROM} WHERE f.id = ?`).bind(id).first<FileRow>();
  return r ? info(r) : null;
}

// Several files by id (issue #288: the images a page of things shows);
// unknown ids are left out.
export async function getFiles(env: Pick<KernelEnv, "DB">, ids: readonly string[]): Promise<FileInfo[]> {
  const known = [...new Set(ids.filter((id) => FILE_ID.test(id)))];
  if (known.length === 0) return [];
  const db = await database(env);
  return (await db.prepare(`SELECT ${COLUMNS} ${FROM} WHERE f.id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(known)).all<FileRow>()).results.map(info);
}

// Issue #288: values that must each be a raster image the workspace keeps
// (an image field of a thing, an image input of an action): the field
// names that are not.
export async function notRasterImages(env: Pick<KernelEnv, "DB">, values: readonly { field: string; id: string }[]): Promise<string[]> {
  if (values.length === 0) return [];
  const files = new Map((await getFiles(env, values.map((v) => v.id))).map((f) => [f.id, f]));
  return values.filter((v) => !RASTER_TYPES.includes(files.get(v.id)?.contentType ?? "")).map((v) => v.field);
}
export const notRasterMessage = (field: string) => `${field} must be the id of an image (PNG, JPEG, GIF, WebP or AVIF) in the workspace's files`;

const TYPE_GROUPS: Record<string, string[]> = { image: FILE_TYPES.filter((t) => t.startsWith("image/")), pdf: ["application/pdf"], text: ["text/plain"] };

// MEDIA.list: newest first. `text` matches the name; `type` is image, pdf,
// text or one content type; `after` is the last id of the page before.
// `fields` (the app's Media screen only, issue #295, file-fields.ts
// fileFieldConditions): `text` also matches plugins' file fields, and each
// filter keeps the files a field holds a value for. A plugin's MEDIA.list
// never passes it.
type Condition = { sql: string; binds: unknown[] };
export async function listFiles(env: Pick<KernelEnv, "DB">, options: unknown, fields: { text: Condition | null; filters: Condition[] } | null = null): Promise<{ files: FileInfo[]; next: string | null }> {
  const o = (options ?? {}) as Record<string, unknown>;
  if (typeof o !== "object" || Array.isArray(o)) bad("MEDIA.list takes { text?, type?, after?, limit? }");
  for (const k of Object.keys(o)) if (!["text", "type", "after", "limit"].includes(k)) bad(`unknown field ${k}`);
  const where: string[] = [];
  const args: unknown[] = [];
  if (o.text !== undefined) {
    if (typeof o.text !== "string" || o.text.length > 100) bad("text must be at most 100 characters");
    where.push(fields?.text ? `(instr(lower(f.name), lower(?)) > 0 OR ${fields.text.sql})` : "instr(lower(f.name), lower(?)) > 0");
    args.push(o.text, ...(fields?.text?.binds ?? []));
  }
  for (const c of fields?.filters ?? []) {
    where.push(c.sql);
    args.push(...c.binds);
  }
  if (o.type !== undefined) {
    const types = typeof o.type === "string" ? (TYPE_GROUPS[o.type] ?? ((FILE_TYPES as readonly string[]).includes(o.type) ? [o.type] : null)) : null;
    if (!types) return bad(`type must be image, pdf, text or one of ${FILE_TYPES.join(", ")}`);
    where.push(`f.content_type IN (${types.map(() => "?").join(", ")})`);
    args.push(...types);
  }
  const db = await database(env);
  if (o.after !== undefined) {
    const at = typeof o.after === "string" && FILE_ID.test(o.after) ? await db.prepare("SELECT created_at FROM files WHERE id = ?").bind(o.after).first<{ created_at: string }>() : null;
    if (!at) bad("after must be the id of a file from the page before");
    where.push("(f.created_at < ? OR (f.created_at = ? AND f.id < ?))");
    args.push(at!.created_at, at!.created_at, o.after);
  }
  const limit = o.limit === undefined ? 50 : o.limit;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100) bad("limit must be 1 to 100");
  const rows = (
    await db
      .prepare(`SELECT ${COLUMNS} ${FROM}${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY f.created_at DESC, f.id DESC LIMIT ?`)
      .bind(...args, (limit as number) + 1)
      .all<FileRow>()
  ).results;
  const page = rows.slice(0, limit as number).map(info);
  return { files: page, next: rows.length > (limit as number) ? page[page.length - 1].id : null };
}

// The file's headers wherever it is served: never sniffed, never run. A
// raster image is shown in place; anything else is a download.
export function fileHeaders(f: Pick<FileInfo, "name" | "contentType" | "size">): Record<string, string> {
  return {
    "content-type": f.contentType,
    "content-length": String(f.size),
    "content-disposition": `${RASTER_TYPES.includes(f.contentType) ? "inline" : "attachment"}; filename="${f.name}"`,
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox",
  };
}

// The bytes, for the app (GET /api/files/:id, `?v=` for one version): the
// current version, or the one asked for while it is kept. `file` carries
// that version's name, type and size.
export async function openFile(env: Pick<KernelEnv, "DB" | "FILES">, id: string, version?: number): Promise<{ file: FileInfo; body: ReadableStream } | null> {
  const file = await getFile(env, id);
  if (!file) return null;
  const v = await fileVersion(env, id, version ?? file.version);
  if (!v) return null;
  const obj = await bucket(env).get(v.object_key);
  return obj ? { file: { ...file, version: v.version, name: v.name, contentType: v.content_type, size: v.size }, body: obj.body } : null;
}

// Signed preview URLs for plugin Views (issue #278). A View renders in a
// sealed frame with an opaque origin, so the session cookie is not sent and
// a plain previewUrl cannot load. When the kernel serves a View it adds
// `?exp=<unix seconds>&sig=<HMAC>` to each raster image's previewUrl in the
// View's html. The HMAC covers the id and the expiry, under a key derived
// from VAULT_KEY (HKDF label below), so there is no new secret. Only a
// View of a plugin that holds media.read is signed. Its own code gets the
// plain previewUrl, but its CSS in the frame (style-src *, img-src *) can
// leak a signed URL: for up to 10 minutes, raster images only, and only to
// a signed-off plugin that can already read every file through media.read.
const FILE_URL_LABEL = "opensignoff-file-url-v1";
export const SIGNED_URL_SECONDS = 10 * 60;
const fileUrlMessage = (id: string, exp: number) => new TextEncoder().encode(`v1\n${id}\n${exp}`);

export async function signFileUrl(env: Pick<KernelEnv, "VAULT_KEY">, id: string, exp: number): Promise<string> {
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await derivedKey(env, FILE_URL_LABEL), fileUrlMessage(id, exp)));
  return `${previewUrl(id)}?exp=${exp}&sig=${b64url(sig)}`;
}

// True only for a well-formed, unexpired signature over this id.
export async function fileUrlSignatureValid(env: Pick<KernelEnv, "VAULT_KEY"> & { DB?: D1Database }, id: string, exp: string, sig: string, nowSeconds = Math.floor(Date.now() / 1000)): Promise<boolean> {
  if (!FILE_ID.test(id) || !/^\d{1,12}$/.test(exp) || !/^[A-Za-z0-9_-]{43}$/.test(sig)) return false;
  const at = Number(exp);
  if (at <= nowSeconds || at > nowSeconds + SIGNED_URL_SECONDS + 60) return false;
  const bytes = unb64url(sig);
  // Only the one spelling the kernel writes: a last character that differs
  // only in its unused bits is another address for the same bytes.
  if (!bytes || b64url(bytes) !== sig) return false;
  return underAnyKey(env, async (e) => crypto.subtle.verify("HMAC", await derivedKey(e, FILE_URL_LABEL), bytes, fileUrlMessage(id, at)));
}

// A View's html with each plain previewUrl of a raster image signed. A
// reference already followed by `?` or `/` is left alone; so is any id that
// is not a stored raster image. At most 200 distinct files a View.
const PREVIEW_REF = /\/api\/files\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?![\w?/-])/g;
export async function signViewImages(env: Pick<KernelEnv, "DB" | "VAULT_KEY">, html: string, nowSeconds = Math.floor(Date.now() / 1000)): Promise<string> {
  const ids = [...new Set([...html.matchAll(PREVIEW_REF)].map((m) => m[1]))].slice(0, 200);
  if (ids.length === 0) return html;
  const db = await database(env);
  const rows = await db
    .prepare(`SELECT id FROM files WHERE id IN (${ids.map(() => "?").join(", ")}) AND content_type IN (${RASTER_TYPES.map(() => "?").join(", ")})`)
    .bind(...ids, ...RASTER_TYPES)
    .all<{ id: string }>();
  const exp = nowSeconds + SIGNED_URL_SECONDS;
  const signed = new Map<string, string>();
  for (const r of rows.results) signed.set(r.id, await signFileUrl(env, r.id, exp));
  return html.replace(PREVIEW_REF, (whole, id: string) => signed.get(id) ?? whole);
}

/// Removes a file (issue #288): its row, then its public marks and the bytes
// of every version. The row goes in one statement only while `guard` (SQL
// that is true when nothing holds the file, media-use.ts) holds, so a use
// that starts between a check and the delete still stops it. Its versions go
// with it (ON DELETE CASCADE). The bytes go only when the row did. False
// when no row was deleted (no such file, or the guard failed).
export async function removeFile(env: Pick<KernelEnv, "DB" | "FILES">, id: string, guard: { sql: string; binds: unknown[] }): Promise<boolean> {
  if (!FILE_ID.test(id)) return false;
  const store = bucket(env);
  const db = await database(env);
  const keys = (await db.prepare("SELECT object_key FROM file_versions WHERE file_id = ?").bind(id).all<{ object_key: string }>()).results.map((r) => r.object_key);
  const [r] = await db.batch([
    db.prepare(`DELETE FROM files WHERE id = ? AND ${guard.sql}`).bind(id, ...guard.binds),
    db.prepare("DELETE FROM public_files WHERE file_id = ? AND NOT EXISTS (SELECT 1 FROM files WHERE id = ?)").bind(id, id),
  ]);
  if ((r.meta.changes ?? 0) === 0) return false;
  // A version saved between the read of the keys and the delete: its row
  // went with the file, and its bytes go too.
  await store.delete([...new Set([...keys, firstKey(id)])]);
  const more = await store.list({ prefix: `${firstKey(id)}/` });
  if (more.objects.length) await store.delete(more.objects.map((o) => o.key));
  return true;
}

// The bytes for the public router: only a public version, and only at its
// exact name.
export async function openPublicFile(env: Pick<KernelEnv, "DB" | "FILES">, id: string, version: number, name: string): Promise<{ file: Pick<FileInfo, "name" | "contentType" | "size">; body: ReadableStream } | null> {
  const db = await database(env);
  const v = await db
    .prepare("SELECT v.name, v.content_type, v.size, v.object_key FROM file_versions v JOIN public_files p ON p.file_id = v.file_id AND p.version = v.version WHERE v.file_id = ? AND v.version = ?")
    .bind(id, version)
    .first<{ name: string; content_type: string; size: number; object_key: string }>();
  if (!v || v.name !== name || !env.FILES) return null;
  const obj = await env.FILES.get(v.object_key);
  return obj ? { file: { name: v.name, contentType: v.content_type, size: v.size }, body: obj.body } : null;
}

// ---------------------------------------------------------------------------
// Use and publish
// ---------------------------------------------------------------------------

// The files these texts use, at their public address, in the order first
// used, each pinned at its current version (issue #297: an ask pins the
// version it shows; whatever version the text named, the card shows and the
// yes makes public the current one). An id that names no file is left out
// (it can never become a file).
export async function filesUsed(env: Pick<KernelEnv, "DB">, texts: unknown[]): Promise<FileCard[]> {
  const ids = [...new Set(texts.filter((t): t is string => typeof t === "string").flatMap((t) => [...t.matchAll(FILE_REF)].map((m) => m[1])))].slice(0, 100);
  if (ids.length === 0) return [];
  const db = await database(env);
  const rows = (await db.prepare(`SELECT ${COLUMNS} ${FROM} WHERE f.id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(ids)).all<FileRow>()).results;
  const byId = new Map(rows.map((r) => [r.id, r]));
  return ids.flatMap((id) => (byId.has(id) ? [fileCard(info(byId.get(id)!))] : []));
}

// A text with every address of a pinned file set to the pinned version's
// own address (issue #297): a page's document when it is asked for, and
// each email sent under an approval. Addresses of files not pinned are left
// as they are.
export function stampFiles(text: string, pins: readonly Pick<FileCard, "id" | "name" | "version">[]): string {
  if (pins.length === 0) return text;
  const byId = new Map(pins.map((p) => [p.id, p]));
  return text.replace(FILE_REF, (whole, id: string) => {
    const p = byId.get(id);
    return p ? publicPath(p.id, p.name, p.version) : whole;
  });
}

// A file address the kernel would not see (PR #305 review): one written
// with HTML character references (`&#47;_os&#47;m...`, `&sol;`) or without
// its leading "/" (a relative `_os/m/...`, `../_os/m/...`). The browser
// would still load it, unpinned and not on the card, so an ask or a send
// with one is refused: every file address is written plainly as
// `/_os/m/<id>...`. Null when every one is plain.
const ENTITY = /&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|(sol|lowbar|UnderBar|period|amp));?/g;
const NAMED: Record<string, string> = { sol: "/", lowbar: "_", UnderBar: "_", period: ".", amp: "&" };
export function decodeCharRefs(text: string): string {
  return text.replace(ENTITY, (whole, dec?: string, hex?: string, name?: string) => {
    const cp = dec !== undefined ? Number(dec) : hex !== undefined ? parseInt(hex, 16) : null;
    if (cp !== null) return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : whole;
    return NAMED[name!] ?? whole;
  });
}
export function hiddenFileRefProblem(texts: readonly unknown[]): string | null {
  for (const t of texts) {
    if (typeof t !== "string") continue;
    const plain = (t.match(/(?<!\.)\/_os\/m\//g) ?? []).length;
    const all = (decodeCharRefs(decodeCharRefs(t)).match(/_os\/m\//gi) ?? []).length;
    if (all !== plain) return "a file address is written with HTML character references or as a relative path; write each one plainly as /_os/m/<id>/... (its publicPath), so the card shows it and the approval covers it";
  }
  return null;
}

// The files a card showed that are no longer in the workspace at the
// version it showed (issue #288: deleted after the card was drawn; #297: that
// version removed). A yes then publishes nothing: the performers (pages.ts,
// sends.ts) check before and after their write.
export async function missingFiles(env: Pick<KernelEnv, "DB">, files: readonly { id: string; name?: string; version?: number }[] | undefined): Promise<string[]> {
  const list = files ?? [];
  if (list.length === 0) return [];
  const db = await database(env);
  const have = new Set(
    (
      await db
        .prepare("SELECT v.file_id || '/' || v.version AS k FROM file_versions v JOIN json_each(?) j ON v.file_id = json_extract(j.value, '$[0]') AND v.version = json_extract(j.value, '$[1]')")
        .bind(JSON.stringify(list.map((f) => [f.id, f.version ?? 1])))
        .all<{ k: string }>()
    ).results.map((r) => r.k),
  );
  return list.filter((f) => !have.has(`${f.id}/${f.version ?? 1}`)).map((f) => f.name ?? f.id);
}
export const missingFilesMessage = (names: readonly string[], what: string) =>
  `${names.length === 1 ? `The file ${names[0]} on the card is` : `The files ${names.join(", ")} on the card are`} no longer in Media, so ${what}. Ask for a new sign-off.`;

// At an approval's yes: exactly the versions its card showed become public.
export async function publishFiles(env: Pick<KernelEnv, "DB">, files: readonly { id: string; version?: number }[] | undefined): Promise<number> {
  const pins = (files ?? []).filter((f) => FILE_ID.test(f.id)).map((f) => [f.id, f.version ?? 1]);
  if (pins.length === 0) return 0;
  const db = await database(env);
  const at = new Date().toISOString();
  const r = await db
    .prepare("INSERT OR IGNORE INTO public_files (file_id, version, published_at) SELECT v.file_id, v.version, ? FROM file_versions v JOIN json_each(?) j ON v.file_id = json_extract(j.value, '$[0]') AND v.version = json_extract(j.value, '$[1]')")
    .bind(at, JSON.stringify(pins))
    .run();
  return r.meta.changes ?? 0;
}
