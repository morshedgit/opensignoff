// Backups (issue #351, docs/kernel.md section 34): the archive format, its
// encryption, the row checksums, the schedule and the retention rule. Pure
// WebCrypto and plain functions, so the plain Node tests run them as the
// Worker does (scripts/backup-format.unit.test.ts).
//
// The key. The Owner's backup key is an X25519 private key, shown once as
// `osbk1_<base64url of its 32 bytes>`. The kernel keeps only the public key,
// which is also the check value: a key typed at restore is right when its
// public key is that one. The public key can encrypt (wrap) but never
// decrypt, so a scheduled run needs no one present and the kernel holds
// nothing that opens a backup.
//
// One archive. A fresh AES-256-GCM data key per backup. It is wrapped for the
// Owner's key: an ephemeral X25519 key pair, ECDH with the Owner's public
// key, HKDF-SHA-256 to a key-encryption key, AES-GCM. Each part is gzip, then
// AES-GCM under the data key with a random 12-byte IV and additional data
// naming the backup and the part's index, so a part moved to another index
// or another backup does not decrypt. The manifest is encrypted the same way
// (its counts are business data); only its header is plain: the format, the
// backup id, the time, the public key it was made for and the wrapped key.
// The manifest lists each part's size and SHA-256, so a missing, reordered
// or changed part is found before anything is restored.
//
// The signature (issue #425). Wrapping a data key needs only the Owner's
// public key, which every header shows, so anyone who can write to the
// backup storage could build an archive the Owner's key opens. So the header
// is signed: an HMAC-SHA-256, under a key derived (HKDF) from the Owner's
// private backup key, over every header field and the sealed manifest
// (which lists each part's SHA-256 and carries the vault keys). The deploy
// keeps that signing key in its vault, sealed under VAULT_KEY, from the
// moment the backup key is created (the only moment it holds the private
// key); the Owner holds it in the key they keep. A restore derives it again
// from the key typed, so it works in a deploy with another VAULT_KEY or a
// fresh one, and a header that is unsigned or signed otherwise is refused
// before anything in it is used.

export const BACKUP_FORMAT = 1;
export const KEY_PREFIX = "osbk1_";
// What a part holds before gzip: records are added until a part passes
// PART_TARGET, so a part is at most that plus one record (a page of rows of
// about 1 MiB, or one file slice). A file is cut into slices of FILE_SLICE
// bytes: a restore puts a file of several slices back with an R2 multipart
// upload, whose parts must all be one size of at least 5 MiB but the last.
export const PART_TARGET = 4 * 1024 * 1024;
export const FILE_SLICE = 5 * 1024 * 1024;

const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64url(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function fromB64url(text: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error("not base64url");
  const s = atob(text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}
export const hex = (bytes: ArrayBuffer | Uint8Array) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", bytes));
}

// ---------------------------------------------------------------------------
// The Owner's key
// ---------------------------------------------------------------------------

// The fixed PKCS#8 prefix of an X25519 private key (RFC 8410): the key is
// imported from its 32 bytes alone, and its public key read back from it.
const PKCS8_X25519 = Uint8Array.from([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20]);
const X25519 = { name: "X25519" } as const;

export class BackupKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackupKeyError";
  }
}

// A new key: the text the Owner keeps (shown once) and the public key the
// kernel keeps.
// `signKey`: the key backups made for it are signed with (signKey below).
export async function newBackupKey(): Promise<{ key: string; publicKey: string; signKey: Uint8Array }> {
  const pair = (await crypto.subtle.generateKey(X25519, true, ["deriveBits"])) as CryptoKeyPair;
  const pkcs8 = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
  const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  const d = pkcs8.slice(16);
  return { key: KEY_PREFIX + b64url(d), publicKey: jwk.x!, signKey: await signKeyOf(d) };
}

// Issue #425: the signing key of a backup key, derived from its 32 private
// bytes, so only the Owner's key and the deploy that made it (which keeps it
// in its vault) have it; the public key shown in every header does not.
async function signKeyOf(d: Uint8Array): Promise<Uint8Array> {
  const base = await crypto.subtle.importKey("raw", d, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: enc.encode("opensignoff-backup-sign-v1") }, base, 256));
}

// The private key from the text the Owner typed, its public key, and the
// signing key of the backups made for it.
export async function readBackupKey(text: string): Promise<{ privateKey: CryptoKey; publicKey: string; signKey: Uint8Array }> {
  const t = String(text ?? "").trim();
  if (!t.startsWith(KEY_PREFIX)) throw new BackupKeyError(`A backup key starts with ${KEY_PREFIX}.`);
  let d: Uint8Array;
  try {
    d = fromB64url(t.slice(KEY_PREFIX.length));
  } catch {
    throw new BackupKeyError("This is not a backup key: it has characters a key never has.");
  }
  if (d.length !== 32) throw new BackupKeyError("This is not a backup key: it is not the right length.");
  const pkcs8 = new Uint8Array(48);
  pkcs8.set(PKCS8_X25519);
  pkcs8.set(d, 16);
  const privateKey = await crypto.subtle.importKey("pkcs8", pkcs8, X25519, true, ["deriveBits"]);
  const jwk = (await crypto.subtle.exportKey("jwk", privateKey)) as JsonWebKey;
  return { privateKey, publicKey: jwk.x!, signKey: await signKeyOf(d) };
}

async function kek(shared: ArrayBuffer, epk: string, owner: string): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: enc.encode(`${epk}.${owner}`), info: enc.encode("opensignoff-backup-wrap-v1") }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

export type WrappedKey = { epk: string; iv: string; data: string };

// A new data key for one backup, and the same key wrapped for the Owner's
// public key.
export async function newDataKey(ownerPublicKey: string, backupId: string): Promise<{ raw: Uint8Array; wrapped: WrappedKey }> {
  const raw = crypto.getRandomValues(new Uint8Array(32));
  return { raw, wrapped: await wrapKey(raw, ownerPublicKey, backupId) };
}

export async function wrapKey(raw: Uint8Array, ownerPublicKey: string, backupId: string): Promise<WrappedKey> {
  const owner = await crypto.subtle.importKey("jwk", { kty: "OKP", crv: "X25519", x: ownerPublicKey }, X25519, true, []);
  const eph = (await crypto.subtle.generateKey(X25519, true, ["deriveBits"])) as CryptoKeyPair;
  const epk = ((await crypto.subtle.exportKey("jwk", eph.publicKey)) as JsonWebKey).x!;
  const shared = await crypto.subtle.deriveBits({ name: "X25519", public: owner } as never, eph.privateKey, 256);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(`opensignoff-backup|key|${backupId}`) }, await kek(shared, epk, ownerPublicKey), raw);
  return { epk, iv: b64url(iv), data: b64url(new Uint8Array(data)) };
}

// The data key, opened with the Owner's private key. A wrong key fails here.
export async function unwrapKey(wrapped: WrappedKey, privateKey: CryptoKey, ownerPublicKey: string, backupId: string): Promise<Uint8Array> {
  try {
    const eph = await crypto.subtle.importKey("jwk", { kty: "OKP", crv: "X25519", x: wrapped.epk }, X25519, true, []);
    const shared = await crypto.subtle.deriveBits({ name: "X25519", public: eph } as never, privateKey, 256);
    const raw = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64url(wrapped.iv), additionalData: enc.encode(`opensignoff-backup|key|${backupId}`) }, await kek(shared, wrapped.epk, ownerPublicKey), fromB64url(wrapped.data));
    return new Uint8Array(raw);
  } catch {
    throw new BackupKeyError("This key does not open this backup.");
  }
}

const aesKey = (raw: Uint8Array) => crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
// "vault-keys": the vault keys a backup carries (issue #392), sealed on
// their own inside the manifest.
type Sealed = number | "manifest" | "vault-keys";
const partAad = (backupId: string, index: Sealed) => enc.encode(`opensignoff-backup|v${BACKUP_FORMAT}|${backupId}|${index}`);

// One sealed blob: the IV, then the AES-GCM ciphertext with its tag.
export async function seal(raw: Uint8Array, backupId: string, index: Sealed, plain: Uint8Array): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: partAad(backupId, index) }, await aesKey(raw), plain));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  return out;
}

export async function open(raw: Uint8Array, backupId: string, index: Sealed, sealed: Uint8Array): Promise<Uint8Array> {
  if (sealed.length < 28) throw new Error(`part ${index} is too short`);
  try {
    return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: sealed.subarray(0, 12), additionalData: partAad(backupId, index) }, await aesKey(raw), sealed.subarray(12)));
  } catch {
    throw new Error(index === "manifest" ? "the manifest does not decrypt: it was changed, or belongs to another backup" : index === "vault-keys" ? "the vault keys in the manifest do not decrypt: they were changed, or belong to another backup" : `part ${index} does not decrypt: it was changed, moved, or belongs to another backup`);
  }
}

async function through(bytes: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  const out = new Response(new Response(bytes).body!.pipeThrough(stream));
  return new Uint8Array(await out.arrayBuffer());
}
export const gzip = (b: Uint8Array) => through(b, new CompressionStream("gzip"));
export const gunzip = (b: Uint8Array) => through(b, new DecompressionStream("gzip"));

// ---------------------------------------------------------------------------
// The manifest object: a plain header and the encrypted manifest
// ---------------------------------------------------------------------------

// `sig` (issue #425): the header's signature, base64url (signHeader).
export type ManifestHeader = { format: number; backupId: string; createdAt: string; publicKey: string; key: WrappedKey; manifest: string; sig?: string };

// What the signature covers: every field of the header, in a fixed order,
// with the sealed manifest as stored.
function signedBytes(h: Omit<ManifestHeader, "sig">): Uint8Array {
  return enc.encode(JSON.stringify(["opensignoff-backup-sig-v1", h.format, h.backupId, h.createdAt, h.publicKey, h.key?.epk, h.key?.iv, h.key?.data, h.manifest]));
}
const hmacKey = (signKey: Uint8Array, use: "sign" | "verify") => crypto.subtle.importKey("raw", signKey, { name: "HMAC", hash: "SHA-256" }, false, [use]);
export async function signHeader(signKey: Uint8Array, h: Omit<ManifestHeader, "sig">): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(signKey, "sign"), signedBytes(h))));
}
// "unsigned" (no signature), "wrong" (one that does not check out under
// this signing key), or "ok".
export async function headerSignature(signKey: Uint8Array, h: ManifestHeader): Promise<"ok" | "unsigned" | "wrong"> {
  if (typeof h.sig !== "string" || h.sig === "") return "unsigned";
  let sig: Uint8Array;
  try {
    sig = fromB64url(h.sig);
  } catch {
    return "wrong";
  }
  return (await crypto.subtle.verify("HMAC", await hmacKey(signKey, "verify"), sig, signedBytes(h))) ? "ok" : "wrong";
}

export async function sealManifest(raw: Uint8Array, header: Omit<ManifestHeader, "manifest" | "format" | "sig">, manifest: BackupManifest, signKey: Uint8Array): Promise<Uint8Array> {
  const sealed = await seal(raw, header.backupId, "manifest", enc.encode(JSON.stringify(manifest)));
  const h: Omit<ManifestHeader, "sig"> = { format: BACKUP_FORMAT, ...header, manifest: b64url(sealed) };
  return enc.encode(JSON.stringify({ ...h, sig: await signHeader(signKey, h) } satisfies ManifestHeader));
}

// Issue #425: the most a manifest object may be (its header and the sealed
// manifest), checked before it is parsed.
export const MANIFEST_MAX = 32 * 1024 * 1024;

export function readHeader(bytes: Uint8Array): ManifestHeader {
  if (bytes.length > MANIFEST_MAX) throw new Error("this is not an opensignoff backup manifest: it is larger than any manifest");
  let h: ManifestHeader;
  try {
    h = JSON.parse(dec.decode(bytes)) as ManifestHeader;
  } catch {
    throw new Error("this is not an opensignoff backup manifest");
  }
  if (!h || typeof h !== "object" || typeof h.backupId !== "string" || typeof h.manifest !== "string" || !h.key || typeof h.key !== "object" || typeof h.publicKey !== "string" || typeof h.createdAt !== "string") throw new Error("this is not an opensignoff backup manifest");
  if (h.format !== BACKUP_FORMAT) throw new Error(`this backup is not in format ${BACKUP_FORMAT}, the only one this version reads`);
  return h;
}

export async function openManifest(raw: Uint8Array, h: ManifestHeader): Promise<BackupManifest> {
  return JSON.parse(dec.decode(await open(raw, h.backupId, "manifest", fromB64url(h.manifest)))) as BackupManifest;
}

// A section's count and checksum. `sum` is the sum, modulo 2^64, of the
// FNV-1a hash of each row's canonical JSON (or each file slice), as decimal:
// order does not matter, so a section read in pages across many runs of the
// cron adds up the same, and the restored copy is read back and compared.
// `missing`: a file version whose bytes were not in storage when it was read.
export type Tally = { rows: number; sum: string; bytes?: number; missing?: boolean };
export type SectionKey = string;

export type BackupManifest = {
  format: number;
  backupId: string;
  createdAt: string;
  finishedAt: string;
  trigger: "scheduled" | "manual";
  // The kernel's schema: its D1 migrations, in order. A restore needs the
  // same or the first of its own (issue #403: brought forward through the rest).
  schema: string[];
  // A check of VAULT_KEY (HKDF, never the key): the do-not-contact list and
  // the suppression lookups are keyed by it.
  vaultCheck: string;
  // Issue #392: every key the deploy read its data with (its VAULT_KEY
  // first, then those it took over from earlier restores, key-ring.ts), as
  // JSON, sealed again under the data key on its own ("vault-keys"), base64url;
  // so the manifest as read holds no key. A restore into a deploy with
  // another VAULT_KEY takes them over. Every signed backup has it.
  vaultKeys?: string;
  // Each section: "d1:<table>", "approvals", "plugin:<name>:<table>",
  // "plugin:<name>" (its install record), "file:<id>:<version>".
  sections: Record<SectionKey, Tally>;
  plugins: string[];
  // `tag`: random for each write of a part, in its object name, so two steps
  // that both wrote part N (one of them lost the run) never share an object.
  parts: { index: number; bytes: number; sha256: string; tag: string }[];
  // Issue #351: false when the Owner left files out (Settings, Backups): the
  // file versions' rows are in it, their bytes are not. Absent means true.
  files?: boolean;
  // Issue #394: the versions of the Durable Objects' own tables it was made
  // at (durable-schema.ts). Absent: made before they were versioned (0). A
  // restore brings the tickets forward through the same migrations.
  durable?: { approvals: number; supervisor: number };
};

// ---------------------------------------------------------------------------
// Values and checksums
// ---------------------------------------------------------------------------

// A SQLite value in JSON: a BLOB as { "$b": base64url }. Every other value
// is JSON as it is (text, integer, real, null).
export type Cell = string | number | null | { $b: string };
export function cellOf(v: unknown): Cell {
  if (v === null || v === undefined) return null;
  if (typeof v === "string" || typeof v === "number") return v;
  if (typeof v === "bigint") return Number(v);
  if (v instanceof ArrayBuffer) return { $b: b64url(new Uint8Array(v)) };
  if (ArrayBuffer.isView(v)) return { $b: b64url(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) };
  if (typeof v === "boolean") return v ? 1 : 0;
  throw new Error(`a value of type ${typeof v} cannot be backed up`);
}
export function valueOf(c: Cell): string | number | null | ArrayBuffer {
  if (c !== null && typeof c === "object") {
    const b = fromB64url(c.$b);
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
  }
  return c;
}

const MASK = (1n << 64n) - 1n;
// Two 32-bit FNV-1a hashes with different offsets, as one 64-bit value
// (plain 32-bit arithmetic, so a large section stays cheap in CPU).
export function fnv64(bytes: Uint8Array): bigint {
  let a = 0x811c9dc5;
  let b = 0x050c5d1f;
  for (let i = 0; i < bytes.length; i++) {
    a = Math.imul(a ^ bytes[i], 0x01000193);
    b = Math.imul(b ^ bytes[i], 0x01000193) ^ (b >>> 15);
  }
  return (BigInt(a >>> 0) << 32n) | BigInt(b >>> 0);
}
export const rowHash = (row: readonly Cell[]) => fnv64(enc.encode(JSON.stringify(row)));
export function addTally(t: Tally | undefined, hashes: bigint[], bytes = 0): Tally {
  let sum = BigInt(t?.sum ?? "0");
  for (const h of hashes) sum = (sum + h) & MASK;
  const out: Tally = { rows: (t?.rows ?? 0) + hashes.length, sum: sum.toString() };
  if (bytes || t?.bytes !== undefined) out.bytes = (t?.bytes ?? 0) + bytes;
  return out;
}
// A file slice's hash: its offset and its bytes.
export function sliceHash(offset: number, bytes: Uint8Array): bigint {
  return (fnv64(bytes) ^ BigInt(offset) ^ (BigInt(bytes.length) << 32n)) & MASK;
}

// ---------------------------------------------------------------------------
// Part framing: records of [u32 header length][header JSON][u32 body length][body]
// ---------------------------------------------------------------------------

export type RecordHeader =
  | { t: "rows"; s: SectionKey; cols: string[] }
  | { t: "plugin"; s: SectionKey; name: string }
  | { t: "file"; s: SectionKey; fileId: string; version: number; key: string; offset: number; total: number };

export class PartWriter {
  #chunks: Uint8Array[] = [];
  size = 0;
  add(header: RecordHeader, body: Uint8Array): void {
    const h = enc.encode(JSON.stringify(header));
    const lens = new Uint8Array(4);
    new DataView(lens.buffer).setUint32(0, h.length);
    const blen = new Uint8Array(4);
    new DataView(blen.buffer).setUint32(0, body.length);
    this.#chunks.push(lens, h, blen, body);
    this.size += 8 + h.length + body.length;
  }
  addJson(header: RecordHeader, body: unknown): void {
    this.add(header, enc.encode(JSON.stringify(body)));
  }
  bytes(): Uint8Array {
    const out = new Uint8Array(this.size);
    let at = 0;
    for (const c of this.#chunks) (out.set(c, at), (at += c.length));
    return out;
  }
}

export function* readRecords(plain: Uint8Array): Generator<{ header: RecordHeader; body: Uint8Array }> {
  const view = new DataView(plain.buffer, plain.byteOffset, plain.byteLength);
  let at = 0;
  while (at < plain.length) {
    if (at + 4 > plain.length) throw new Error("a part ends inside a record");
    const hl = view.getUint32(at);
    const header = JSON.parse(dec.decode(plain.subarray(at + 4, at + 4 + hl))) as RecordHeader;
    at += 4 + hl;
    if (at + 4 > plain.length) throw new Error("a part ends inside a record");
    const bl = view.getUint32(at);
    const body = plain.subarray(at + 4, at + 4 + bl);
    if (body.length !== bl) throw new Error("a part ends inside a record");
    at += 4 + bl;
    yield { header, body };
  }
}
export const jsonBody = <T>(body: Uint8Array) => JSON.parse(dec.decode(body)) as T;

// The names a backup's objects have at a destination.
export const manifestName = (backupId: string) => `${backupId}/manifest.json`;
export const partName = (backupId: string, index: number, tag: string) => `${backupId}/part-${String(index).padStart(6, "0")}-${tag}.bin`;
export const BACKUP_ID = /^bk-\d{8}T\d{6}Z-[a-z0-9]{6}$/;
export function newBackupId(now = new Date()): string {
  const t = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const r = b64url(crypto.getRandomValues(new Uint8Array(6))).toLowerCase().replace(/[^a-z0-9]/g, "0").slice(0, 6);
  return `bk-${t}-${r}`;
}

// ---------------------------------------------------------------------------
// The schedule, in the workspace's time zone
// ---------------------------------------------------------------------------

export type Schedule = {
  frequency: "daily" | "weekly" | "monthly";
  // weekly: 0 (Sunday) to 6; monthly: 1 to 28.
  day: number;
  time: string; // HH:MM
  timeZone: string;
};

export function scheduleProblem(s: Schedule): string | null {
  if (!["daily", "weekly", "monthly"].includes(s.frequency)) return "How often must be daily, weekly or monthly.";
  if (s.frequency === "weekly" && !(Number.isInteger(s.day) && s.day >= 0 && s.day <= 6)) return "A weekly backup needs a day of the week.";
  if (s.frequency === "monthly" && !(Number.isInteger(s.day) && s.day >= 1 && s.day <= 28)) return "A monthly backup needs a day from 1 to 28.";
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(s.time)) return "The time must be HH:MM, 24-hour.";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: s.timeZone });
  } catch {
    return "The time zone is not known.";
  }
  return null;
}

// The wall-clock parts of an instant in a time zone.
function zoned(at: number, timeZone: string): { y: number; m: number; d: number; hh: number; mm: number; wd: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", weekday: "short" })
      .formatToParts(new Date(at))
      .map((p) => [p.type, p.value]),
  );
  const wd = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts.weekday);
  return { y: +parts.year, m: +parts.month, d: +parts.day, hh: +parts.hour % 24, mm: +parts.minute, wd };
}

// The instant a wall-clock time in a time zone names (the first, if a clock
// change makes it twice; the next valid minute, if it is skipped).
function instant(y: number, m: number, d: number, hh: number, mm: number, timeZone: string): number {
  let guess = Date.UTC(y, m - 1, d, hh, mm);
  for (let i = 0; i < 3; i++) {
    const z = zoned(guess, timeZone);
    const diff = Date.UTC(z.y, z.m - 1, z.d, z.hh, z.mm) - Date.UTC(y, m - 1, d, hh, mm);
    if (diff === 0) break;
    guess -= diff;
  }
  return guess;
}

// The latest time the schedule was due at or before `now`.
export function lastDue(s: Schedule, now: number): number {
  const [hh, mm] = s.time.split(":").map(Number);
  for (let back = 0; back <= 62; back++) {
    const z = zoned(now - back * 86_400_000, s.timeZone);
    if (s.frequency === "weekly" && z.wd !== s.day) continue;
    if (s.frequency === "monthly" && z.d !== s.day) continue;
    const at = instant(z.y, z.m, z.d, hh, mm, s.timeZone);
    if (at <= now) return at;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Retention: keep the newest backup of each of the newest N days, ISO weeks,
// months and years; delete the rest. The newest backup is always kept.
// ---------------------------------------------------------------------------

export type Retention = { daily: number; weekly: number; monthly: number; yearly: number };

export function retentionProblem(r: Retention): string | null {
  for (const k of ["daily", "weekly", "monthly", "yearly"] as const) {
    if (!Number.isInteger(r[k]) || r[k] < 0 || r[k] > 1000) return `Keep ${k} must be a whole number from 0 to 1000.`;
  }
  if (r.daily + r.weekly + r.monthly + r.yearly === 0) return "Keep at least one backup.";
  return null;
}

function isoWeek(z: { y: number; m: number; d: number }): string {
  const t = new Date(Date.UTC(z.y, z.m - 1, z.d));
  const day = (t.getUTCDay() + 6) % 7;
  t.setUTCDate(t.getUTCDate() - day + 3);
  const year = t.getUTCFullYear();
  const first = new Date(Date.UTC(year, 0, 4));
  const week = 1 + Math.round(((t.getTime() - first.getTime()) / 86_400_000 - 3 + ((first.getUTCDay() + 6) % 7)) / 7);
  return `${year}-W${week}`;
}

// Newest first, a total order: by creation time, and on a tie (two backups
// made in the same second) by id, whose name ends in a random suffix, so the
// same one is "newest" for retention and for "newest verified" on every run.
export function newestFirst(a: { id: string; createdAt: string }, b: { id: string; createdAt: string }): number {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? 1 : -1;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

// The ids to delete, of backups that finished, given as { id, createdAt }.
export function toDelete(backups: readonly { id: string; createdAt: string }[], r: Retention, timeZone: string): string[] {
  const sorted = [...backups].sort(newestFirst);
  const keep = new Set<string>();
  if (sorted[0]) keep.add(sorted[0].id);
  const buckets = { daily: new Set<string>(), weekly: new Set<string>(), monthly: new Set<string>(), yearly: new Set<string>() };
  for (const b of sorted) {
    const z = zoned(Date.parse(b.createdAt), timeZone);
    const keys = { daily: `${z.y}-${z.m}-${z.d}`, weekly: isoWeek(z), monthly: `${z.y}-${z.m}`, yearly: `${z.y}` };
    for (const k of ["daily", "weekly", "monthly", "yearly"] as const) {
      if (buckets[k].has(keys[k]) || buckets[k].size >= r[k]) continue;
      buckets[k].add(keys[k]);
      keep.add(b.id);
    }
  }
  return sorted.filter((b) => !keep.has(b.id)).map((b) => b.id);
}
