// The core HTTP gateway behind the HTTP stub (contract section 4, "Network").
// Plugins have no network of their own (globalOutbound: null). This code runs
// in the kernel, checks the host against the plugin's http.allowedHosts, adds
// a connected credential the plugin never sees, and does not follow redirects
// (a redirect could point at a host outside the allowlist).
import type { Manifest } from "../../contract/v0/validate.ts";
import { plugins, testMode, type KernelEnv } from "./env.ts";

export type HttpConfig = NonNullable<Manifest["http"]>;

export type GatewayRequest = {
  url: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  headers?: Record<string, string>;
  body?: string;
  credential?: string;
};

export type GatewayResponse = {
  status: number;
  headers: Record<string, string>;
  body: { kind: "untrusted_text"; text: string; source: "http" };
};

// Headers the plugin may not set: auth is the gateway's job, and the test
// header must not be forgeable.
const DROPPED_HEADERS = new Set(["authorization", "proxy-authorization", "cookie", "host", "x-test-original-host"]);

export const normalizeHost = (host: string) => host.toLowerCase().replace(/\.$/, "");

// "*.x.test" covers a.x.test and a.b.x.test, not x.test or evilx.test.
export function hostAllowed(host: string, patterns: readonly string[]): boolean {
  const h = normalizeHost(host);
  return patterns.some((p) => {
    const pattern = normalizeHost(p);
    if (pattern.startsWith("*.")) return h.endsWith(pattern.slice(1)) && h.length > pattern.length - 1;
    return h === pattern;
  });
}

// Checks a request without sending it. Used by HTTP.get before sending and by
// HTTP.send before creating a ticket, so a request that can never be sent
// does not reach the approval queue.
export function checkRequest(plugin: string, http: HttpConfig | null, req: GatewayRequest): { url: URL; host: string } {
  if (!http) throw new Error(`plugin ${plugin} declares no http hosts`);
  let url: URL;
  try {
    url = new URL(req.url);
  } catch {
    throw new Error(`invalid url: ${req.url}`);
  }
  if (url.protocol !== "https:") throw new Error("only https URLs are allowed");
  if (url.port !== "") throw new Error("only the default https port is allowed");
  if (url.username !== "" || url.password !== "") throw new Error("URLs with user info are not allowed");
  const host = normalizeHost(url.hostname);
  if (!hostAllowed(host, http.allowedHosts)) throw new Error(`host ${host} is not in the plugin's allowed hosts`);
  if (req.credential !== undefined) {
    const cred = (http.credentials ?? []).find((c) => c.name === req.credential);
    if (!cred) throw new Error(`credential ${req.credential} is not declared in the manifest`);
    if (!hostAllowed(host, cred.hosts)) throw new Error(`credential ${req.credential} may not be sent to ${host}`);
  }
  if (req.headers !== undefined && (typeof req.headers !== "object" || req.headers === null)) throw new Error("headers must be an object");
  return { url, host };
}

// Test-only: route a hostname to a local server. Applied after every check
// above, so the allowlist decision is made on the plugin's own URL. Ignored
// unless SPIKE_ROUTES is "1".
export function testOrigin(env: Pick<KernelEnv, "SPIKE_ROUTES" | "TEST_HTTP_ORIGINS">, host: string): string | null {
  if (!testMode(env) || !env.TEST_HTTP_ORIGINS) return null;
  const map = JSON.parse(env.TEST_HTTP_ORIGINS) as Record<string, string>;
  return Object.hasOwn(map, host) ? map[host] : null;
}

export async function gatewayFetch(env: KernelEnv, plugin: string, http: HttpConfig | null, req: GatewayRequest): Promise<GatewayResponse> {
  const { url, host } = checkRequest(plugin, http, req);
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers ?? {})) {
    if (!DROPPED_HEADERS.has(k.toLowerCase())) headers.set(k, String(v));
  }
  if (req.credential !== undefined) {
    const secret = await plugins(env, plugin).credentialSecret(req.credential);
    if (secret === null) throw new Error(`credential ${req.credential} is not connected yet`);
    // Working assumption: the contract does not say how a credential is
    // presented. v0.1 sends it as a bearer token. See docs/loader.md.
    headers.set("authorization", `Bearer ${secret}`);
  }
  let target = url.toString();
  const local = testOrigin(env, host);
  if (local !== null) {
    target = `${local}${url.pathname}${url.search}`;
    headers.set("x-test-original-host", host);
  }
  const res = await fetch(target, { method: req.method, headers, body: req.body, redirect: "manual" });
  const out: Record<string, string> = {};
  res.headers.forEach((v, k) => {
    if (k !== "set-cookie") out[k] = v;
  });
  return { status: res.status, headers: out, body: { kind: "untrusted_text", text: await res.text(), source: "http" } };
}
