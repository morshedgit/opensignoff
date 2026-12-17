// Backup to S3-compatible storage 1.0 (GitHub issue 353): a backup destination
// (docs/contract.md section 7c) that keeps the workspace's sealed backups in
// a bucket on Cloudflare R2, Backblaze B2, Amazon S3 or Filebase.
// - The place is the target an Owner approves in Settings, Backups:
//   "<endpoint host>/<bucket>" or "<endpoint host>/<bucket>/<folder>". The
//   approval freezes it, so another endpoint, bucket or folder needs a new
//   approval.
// - Requests go through HTTP.transfer with the credential "storage" (kind
//   s3-sigv4): the core signs each one with AWS Signature Version 4. This
//   code never sees the key, its secret or the signature.
// - Path-style addresses (https://<endpoint>/<bucket>/<key>), which every
//   provider listed supports. A part larger than 5 MiB goes up as a
//   multipart upload of 5 MiB pieces (the last one smaller), as R2 needs
//   pieces of one size.
// - It only touches backup objects under its folder: names shaped as the
//   kernel makes them (<backup id>/manifest.json, <backup id>/part-NNNNNN-
//   <tag>.bin). It deletes only objects carrying its own mark
//   (x-amz-meta-opensignoff: backup), set on every upload. Reading and
//   listing need no mark, so a new workspace can restore what another made.
// - Its database keeps one row per upload (name, size, time) for the screen;
//   get and list write nothing.
import type { Plugin, PluginContext } from "@opensignoff/contract/v0";

type Scopes = "backup.destination";
type Ctx = PluginContext<Scopes>;

const CREDENTIAL = "storage";
const PIECE = 5 * 1024 * 1024;
const MARK = "x-amz-meta-opensignoff";
const MARK_VALUE = "backup";
// The kernel's object names (worker/kernel/backup-format.ts).
const NAME = /^bk-\d{8}T\d{6}Z-[a-z0-9]{6}\/(manifest\.json|part-\d{6}(-[a-z0-9]+)?\.bin)$/;
const PREFIX = /^(bk-\d{8}T\d{6}Z-[a-z0-9]{6}\/)?$/;
const HOST = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const BUCKET = /^[A-Za-z0-9][A-Za-z0-9.-]{1,61}[A-Za-z0-9]$/;
const FOLDER = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

type Place = { host: string; bucket: string; folder: string };

// "<host>/<bucket>[/<folder>]". The gateway checks the host against the
// manifest's allowed hosts too; this check names the problem in plain words.
function placeOf(target: string): Place {
  const [host = "", bucket = "", ...rest] = target.split("/");
  const folder = rest.join("/");
  if (!HOST.test(host) || !providerOf(host)) throw new Error(`the place must start with a storage address this plugin may reach, such as <account id>.r2.cloudflarestorage.com or s3.<region>.backblazeb2.com; got ${host || "nothing"}`);
  if (!BUCKET.test(bucket)) throw new Error("the place must name a bucket after the address: <address>/<bucket>, or <address>/<bucket>/<folder>");
  if (folder !== "" && (!FOLDER.test(folder) || folder.split("/").some((s) => s === "." || s === ".."))) throw new Error("the folder may hold letters, digits, dots, dashes, underscores and single slashes");
  return { host, bucket, folder };
}

function providerOf(host: string): string | null {
  if (host.endsWith(".r2.cloudflarestorage.com")) return "Cloudflare R2";
  if (host.endsWith(".backblazeb2.com")) return "Backblaze B2";
  if (host === "s3.filebase.io") return "Filebase";
  if (/^s3(\.[a-z0-9-]+)?\.amazonaws\.com$/.test(host)) return "Amazon S3";
  return null;
}

const keyOf = (p: Place, name: string) => (p.folder ? `${p.folder}/${name}` : name);
const encKey = (key: string) => key.split("/").map(encodeURIComponent).join("/");
const objectUrl = (p: Place, key: string, query = "") => `https://${p.host}/${encodeURIComponent(p.bucket)}/${encKey(key)}${query}`;
const bucketUrl = (p: Place, query: string) => `https://${p.host}/${encodeURIComponent(p.bucket)}${query}`;

function checkName(name: string): void {
  if (typeof name !== "string" || !NAME.test(name)) throw new Error("only backup objects named as the core names them are kept here");
}

const xmlText = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&amp;/g, "&");
const xmlEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const tag = (xml: string, name: string) => {
  const m = new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml);
  return m ? xmlText(m[1]) : null;
};

type Answer = { status: number; headers: Record<string, string>; body?: { text: string }; bytes?: Uint8Array };

async function send(ctx: Ctx, req: { url: string; method: "GET" | "POST" | "PUT" | "DELETE"; headers?: Record<string, string>; body?: string | Uint8Array; bytes?: boolean }): Promise<Answer> {
  return (await ctx.env.HTTP.transfer({ url: req.url, method: req.method, headers: req.headers, body: req.body, credential: CREDENTIAL, response: req.bytes ? "bytes" : "text" })) as Answer;
}

// The storage service's own words for a refusal, short, as data.
function refused(what: string, a: Answer): Error {
  const text = a.body?.text ?? "";
  const code = tag(text, "Code");
  return new Error(`the storage service refused to ${what} (${a.status}${code ? ` ${code.slice(0, 60)}` : ""})`);
}

async function putSingle(ctx: Ctx, p: Place, key: string, data: Uint8Array): Promise<void> {
  const a = await send(ctx, { url: objectUrl(p, key), method: "PUT", headers: { "content-type": "application/octet-stream", [MARK]: MARK_VALUE }, body: data });
  if (a.status !== 200) throw refused("store a backup part", a);
}

async function putMultipart(ctx: Ctx, p: Place, key: string, data: Uint8Array): Promise<number> {
  const started = await send(ctx, { url: objectUrl(p, key, "?uploads"), method: "POST", headers: { "content-type": "application/octet-stream", [MARK]: MARK_VALUE } });
  const uploadId = started.status === 200 ? tag(started.body?.text ?? "", "UploadId") : null;
  if (!uploadId) throw refused("start a multipart upload", started);
  const q = (extra: string) => `?${extra}uploadId=${encodeURIComponent(uploadId)}`;
  try {
    const etags: string[] = [];
    for (let at = 0, n = 1; at < data.length; at += PIECE, n++) {
      const a = await send(ctx, { url: objectUrl(p, key, q(`partNumber=${n}&`)), method: "PUT", body: data.slice(at, Math.min(at + PIECE, data.length)) });
      const etag = a.headers.etag;
      if (a.status !== 200 || !etag) throw refused(`store piece ${n} of a backup part`, a);
      etags.push(etag);
    }
    const xml = `<CompleteMultipartUpload>${etags.map((e, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>${xmlEscape(e)}</ETag></Part>`).join("")}</CompleteMultipartUpload>`;
    const done = await send(ctx, { url: objectUrl(p, key, q("")), method: "POST", headers: { "content-type": "application/xml" }, body: xml });
    // S3 can answer 200 with an error in the body.
    if (done.status !== 200 || /<Error>/.test(done.body?.text ?? "")) throw refused("finish a multipart upload", done);
    return etags.length;
  } catch (err) {
    await send(ctx, { url: objectUrl(p, key, q("")), method: "DELETE" }).catch(() => undefined);
    throw err;
  }
}

const sizeText = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} bytes`);
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const STYLE = `<style>body{margin:0;font-family:var(--os-font);color:var(--os-text);background:transparent;font-size:var(--os-size-sm);line-height:1.5}.box{padding:var(--os-space-lg);border:1px solid var(--os-border);border-radius:var(--os-radius);background:var(--os-surface)}h2{margin:0 0 var(--os-space-xs);font-family:var(--os-font-heading);font-size:var(--os-size-lg)}p{margin:0 0 var(--os-space-sm)}.muted{color:var(--os-muted)}details{margin-top:var(--os-space-md)}summary{cursor:pointer;color:var(--os-muted)}code{font-family:var(--os-font-mono, monospace)}ol{margin:0 0 var(--os-space-sm);padding-left:1.2em}dl{display:grid;grid-template-columns:max-content 1fr;gap:var(--os-space-xs) var(--os-space-md);margin:var(--os-space-sm) 0 0}dt{color:var(--os-muted)}dd{margin:0}</style>`;

export default {
  actions: {
    async statusView(_input: Record<string, never>, ctx: Ctx) {
      const last = ctx.sql.exec("SELECT key, place, size, parts, at FROM uploads ORDER BY at DESC, key DESC LIMIT 1").toArray()[0] as { key: string; place: string; size: number; parts: number; at: string } | undefined;
      const count = (ctx.sql.exec("SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM uploads WHERE place = ?", last?.place ?? "").toArray()[0] ?? { n: 0, bytes: 0 }) as { n: number; bytes: number };
      const setup = `<ol><li>Make a bucket at your storage provider and an access key that may read, write and delete in that bucket only.</li><li>An Owner connects the key to this plugin: its access key id, its secret, the region (<code>auto</code> for Cloudflare R2) and the service <code>s3</code>.</li><li>In Settings, Backups, choose this plugin and type the place: <code>&lt;storage address&gt;/&lt;bucket&gt;</code>, or <code>&lt;storage address&gt;/&lt;bucket&gt;/&lt;folder&gt;</code>. An Owner approves it once; another address, bucket or folder needs a new approval.</li></ol>`;
      if (!last) {
        return { html: `${STYLE}<div class="box"><h2>No backups uploaded yet</h2><p>This plugin saves your encrypted backups in a bucket you own: Cloudflare R2 in another account, Backblaze B2, Amazon S3 or Filebase.</p>${setup}</div>` };
      }
      const p = placeOf(last.place);
      const provider = providerOf(p.host) ?? p.host;
      const when = last.at.replace("T", " ").slice(0, 16) + " UTC";
      // The last backup: every object under its backup id.
      const id = /(^|\/)(bk-[^/]+)\//.exec(last.key)?.[2] ?? "";
      const backup = (ctx.sql.exec("SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM uploads WHERE place = ? AND instr(key, ?) > 0", last.place, `${id}/`).toArray()[0] ?? { n: 0, bytes: 0 }) as { n: number; bytes: number };
      return {
        html: `${STYLE}<div class="box"><h2>Saves your encrypted backups to bucket ${esc(p.bucket)} at ${esc(provider)}</h2><p>Last upload ${esc(when)}: a backup of ${esc(sizeText(backup.bytes))} in ${backup.n} ${backup.n === 1 ? "file" : "files"}. ${count.n} ${count.n === 1 ? "object" : "objects"} uploaded by this plugin are in this place now, ${esc(sizeText(count.bytes))} in all.</p><p class="muted">The backups are encrypted before they leave this workspace. Your storage provider, and this plugin, cannot read them.</p><details><summary>Technical details</summary><dl><dt>Address</dt><dd><code>https://${esc(p.host)}</code></dd><dt>Bucket</dt><dd><code>${esc(p.bucket)}</code></dd><dt>Folder</dt><dd>${p.folder ? `<code>${esc(p.folder)}</code>` : "none (the top of the bucket)"}</dd><dt>Last object</dt><dd><code>${esc(last.key)}</code>${last.parts > 1 ? `, uploaded in ${last.parts} pieces` : ""}</dd><dt>Signing</dt><dd>AWS Signature Version 4, made by the core with the connected key</dd></dl><p class="muted">How to set it up again:</p>${setup}</details></div>`,
      };
    },
  },
  backup: {
    async put({ target, name, data }, ctx: Ctx) {
      checkName(name);
      const p = placeOf(target);
      const key = keyOf(p, name);
      const parts = data.length > PIECE ? await putMultipart(ctx, p, key, data) : (await putSingle(ctx, p, key, data), 1);
      ctx.sql.exec("INSERT OR REPLACE INTO uploads (key, place, size, parts, at) VALUES (?, ?, ?, ?, ?)", key, target, data.length, parts, new Date().toISOString());
    },
    async get({ target, name }, ctx: Ctx) {
      checkName(name);
      const p = placeOf(target);
      const a = await send(ctx, { url: objectUrl(p, keyOf(p, name)), method: "GET", bytes: true });
      if (a.status === 404) return null;
      if (a.status !== 200 || !a.bytes) throw refused("read a backup part", a);
      return a.bytes;
    },
    async list({ target, prefix }, ctx: Ctx) {
      if (typeof prefix !== "string" || !PREFIX.test(prefix)) throw new Error("only backups are listed here");
      const p = placeOf(target);
      const base = p.folder ? `${p.folder}/` : "";
      const out: string[] = [];
      let token: string | null = null;
      for (let page = 0; page < 10_000; page++) {
        const query = `?list-type=2&prefix=${encodeURIComponent(base + prefix)}${token ? `&continuation-token=${encodeURIComponent(token)}` : ""}`;
        const a = await send(ctx, { url: bucketUrl(p, query), method: "GET" });
        if (a.status !== 200) throw refused("list the backups", a);
        const xml = a.body?.text ?? "";
        for (const m of xml.matchAll(/<Key>([^<]*)<\/Key>/g)) {
          const key = xmlText(m[1]);
          if (!key.startsWith(base)) continue;
          const name = key.slice(base.length);
          if (NAME.test(name)) out.push(name);
        }
        token = /<IsTruncated>true<\/IsTruncated>/.test(xml) ? tag(xml, "NextContinuationToken") : null;
        if (!token) break;
      }
      return out;
    },
    async delete({ target, name }, ctx: Ctx) {
      checkName(name);
      const p = placeOf(target);
      const key = keyOf(p, name);
      // Only an object this plugin made: read its mark (one byte of it).
      const head = await send(ctx, { url: objectUrl(p, key), method: "GET", headers: { range: "bytes=0-0" }, bytes: true });
      if (head.status === 404) {
        ctx.sql.exec("DELETE FROM uploads WHERE key = ?", key);
        return;
      }
      if (head.status !== 200 && head.status !== 206) throw refused("check a backup part before deleting it", head);
      if (head.headers[MARK] !== MARK_VALUE) throw new Error(`${name} was not uploaded by this plugin, so it is left in place`);
      const a = await send(ctx, { url: objectUrl(p, key), method: "DELETE" });
      if (a.status !== 204 && a.status !== 200 && a.status !== 404) throw refused("delete an old backup part", a);
      ctx.sql.exec("DELETE FROM uploads WHERE key = ?", key);
    },
  },
} satisfies Plugin<Scopes>;
