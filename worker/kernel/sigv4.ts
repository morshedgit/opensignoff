// AWS Signature Version 4 (issue #353): the gateway signs a request for an
// http.credentials entry of kind "s3-sigv4" (contract section 4, "Network").
// Pure: WebCrypto and strings only, no Worker imports, so the AWS test
// vectors run against it in Node (scripts/sigv4.unit.test.ts).
//
// Spec: https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_sigv-create-signed-request.html
// - Canonical request: method, canonical URI, canonical query, canonical
//   headers, signed headers, payload hash, each on its own line.
// - Canonical URI: each path segment URI-encoded with the unreserved set
//   A-Z a-z 0-9 - _ . ~ (UTF-8, upper-case hex). Service "s3" encodes the
//   object key once and keeps the path as it is (no dot-segment removal, no
//   merging of slashes); every other service encodes the path as sent again
//   (so "%" becomes "%25") after normalizing it.
// - Canonical query: each name and value encoded, sorted by name then value
//   by code unit; a name with no "=" has an empty value.
// - Canonical headers: names lower-cased, values trimmed with runs of spaces
//   folded to one, sorted by name, values of a repeated name joined by ",".
// - String to sign: AWS4-HMAC-SHA256, the date, the scope
//   (<yyyymmdd>/<region>/<service>/aws4_request), the request's SHA-256.
// - Signing key: HMAC-SHA256 chain "AWS4"+secret, date, region, service,
//   "aws4_request".

const enc = new TextEncoder();

export type SigV4Credential = { accessKeyId: string; secretAccessKey: string; region: string; service: string };

const hex = (b: ArrayBuffer | Uint8Array) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", typeof data === "string" ? enc.encode(data) : data));
}

async function hmac(key: Uint8Array, data: string): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(data)));
}

// RFC 3986 unreserved characters stay; every other UTF-8 byte is %XX, upper
// case. "/" is kept only when `keepSlash`.
export function uriEncode(s: string, keepSlash = false): string {
  let out = "";
  for (const b of enc.encode(s)) {
    const c = String.fromCharCode(b);
    if (/[A-Za-z0-9\-_.~]/.test(c) || (keepSlash && c === "/")) out += c;
    else out += "%" + b.toString(16).toUpperCase().padStart(2, "0");
  }
  return out;
}

// Decodes %XX where it is valid UTF-8; anything else is kept as it is.
function decode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

// Removes "." and ".." segments and merges repeated slashes, keeping a
// trailing slash (for services other than S3).
function normalizePath(path: string): string {
  const out: string[] = [];
  for (const seg of path.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") out.pop();
    else out.push(seg);
  }
  const p = "/" + out.join("/");
  return path.endsWith("/") && p !== "/" ? p + "/" : p;
}

// The path as it is signed and, for S3, as it is sent. `path` is the path
// as given (encoded or not).
export function canonicalPath(path: string, service: string): string {
  if (path === "") return "/";
  if (service === "s3") return path.split("/").map((seg) => uriEncode(decode(seg))).join("/");
  return uriEncode(normalizePath(path), true);
}

// The query as it is signed and sent. `query` is the raw query string,
// without "?". "+" is a literal plus here, never a space.
export function canonicalQuery(query: string): string {
  if (query === "") return "";
  const pairs = query
    .split("&")
    .filter((p) => p !== "")
    .map((p) => {
      const i = p.indexOf("=");
      const name = i < 0 ? p : p.slice(0, i);
      const value = i < 0 ? "" : p.slice(i + 1);
      return [uriEncode(decode(name)), uriEncode(decode(value))] as const;
    });
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  return pairs.map(([n, v]) => `${n}=${v}`).join("&");
}

export type SignInput = {
  method: string;
  // The path and query as sent (no "?").
  path: string;
  query: string;
  // Every header to sign, host included, as [name, value] pairs (a name may
  // repeat).
  headers: readonly (readonly [string, string])[];
  // The hex SHA-256 of the body, or "UNSIGNED-PAYLOAD".
  payloadHash: string;
  // yyyymmddThhmmssZ
  amzDate: string;
  credential: SigV4Credential;
};

export type Signed = { authorization: string; canonicalRequest: string; stringToSign: string; signature: string; signedHeaders: string };

export async function signV4(i: SignInput): Promise<Signed> {
  const byName = new Map<string, string[]>();
  for (const [k, v] of i.headers) {
    const name = k.toLowerCase().trim();
    const value = v.trim().replace(/ +/g, " ");
    byName.set(name, [...(byName.get(name) ?? []), value]);
  }
  const names = [...byName.keys()].sort();
  const canonicalHeaders = names.map((n) => `${n}:${byName.get(n)!.join(",")}\n`).join("");
  const signedHeaders = names.join(";");
  const canonicalRequest = [i.method.toUpperCase(), canonicalPath(i.path, i.credential.service), canonicalQuery(i.query), canonicalHeaders, signedHeaders, i.payloadHash].join("\n");
  const day = i.amzDate.slice(0, 8);
  const scope = `${day}/${i.credential.region}/${i.credential.service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", i.amzDate, scope, await sha256Hex(canonicalRequest)].join("\n");
  let key = await hmac(enc.encode(`AWS4${i.credential.secretAccessKey}`), day);
  key = await hmac(key, i.credential.region);
  key = await hmac(key, i.credential.service);
  key = await hmac(key, "aws4_request");
  const signature = hex(await hmac(key, stringToSign));
  return {
    authorization: `AWS4-HMAC-SHA256 Credential=${i.credential.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    canonicalRequest,
    stringToSign,
    signature,
    signedHeaders,
  };
}

export const amzDate = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

// What the Owner connects for an s3-sigv4 credential, stored in the vault as
// one JSON value. Each check's message is fixed text and never quotes a
// value. Throws Error with that text.
const KEY_ID = /^[A-Za-z0-9]{1,128}$/;
const SECRET = /^[\x21-\x7e]{1,256}$/;
const REGION = /^[a-z0-9][a-z0-9-]{0,62}$/;
export function parseSigV4Credential(input: unknown): SigV4Credential {
  const o = (input && typeof input === "object" && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
  const accessKeyId = typeof o.accessKeyId === "string" ? o.accessKeyId.trim() : "";
  const secretAccessKey = typeof o.secretAccessKey === "string" ? o.secretAccessKey.trim() : "";
  // region: auto (Cloudflare R2) when left out; service: s3.
  const region = o.region === undefined || o.region === "" ? "auto" : typeof o.region === "string" ? o.region.trim() : "";
  const service = o.service === undefined || o.service === "" ? "s3" : typeof o.service === "string" ? o.service.trim() : "";
  if (!KEY_ID.test(accessKeyId)) throw new Error("The access key id must be 1 to 128 letters and digits.");
  if (!SECRET.test(secretAccessKey)) throw new Error("The secret access key must be 1 to 256 visible characters, with no spaces or line breaks.");
  if (!REGION.test(region)) throw new Error("The region must be lower-case letters, digits and dashes, such as auto or us-east-1.");
  if (!REGION.test(service)) throw new Error("The service must be lower-case letters, digits and dashes, such as s3.");
  return { accessKeyId, secretAccessKey, region, service };
}
