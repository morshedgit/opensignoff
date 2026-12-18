// Starts the kernel Worker in Wrangler's local runtime (workerd via
// Miniflare) and gives tests a small HTTP client. No Vite, no Vitest.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { writeCatalogModule } from "./catalog.ts";

const root = fileURLToPath(new URL("..", import.meta.url));

export type Reply<T = any> = { status: number; body: T; headers: Headers };

export type Started = {
  url: URL;
  post<T = any>(path: string, body?: unknown): Promise<{ status: number; body: T }>;
  get<T = any>(path: string): Promise<{ status: number; body: T }>;
  // Any request with full control of headers and body. `body` is sent as
  // JSON unless it is a string.
  request<T = any>(method: string, path: string, opts?: { body?: unknown; headers?: Record<string, string> }): Promise<Reply<T>>;
  stop(): Promise<void>;
};

// Test values for the Worker secrets in wrangler.jsonc secrets.required.
// They exist only here; a deploy sets its own with `wrangler secret put`.
export const TEST_SECRETS = {
  VAULT_KEY: Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1)).toString("base64"),
  SETUP_TOKEN: "test-setup-token-not-a-secret",
};

export function pluginSource(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}/worker.ts`, import.meta.url), "utf8");
}

// `vars` adds plain-text bindings, for example TEST_HTTP_ORIGINS (see
// docs/loader.md). They are test-only and never in wrangler.jsonc.
// `fakeCore: false` leaves FakeCore off even with the test routes on.
// `secrets` overrides TEST_SECRETS; a null value leaves that secret unset.
// `name` and `registry` (issue #77): run the kernel under another Worker name
// and register it in a private dev registry directory, so a second local
// Worker started with the same registry can bind to it (and never to a kernel
// another test run started at the same time).
// `config` (issue #131): another Wrangler config instead of wrangler.jsonc,
// for example scripts/fixtures/embed-worker.jsonc (the kernel embedded in a
// stand-in site, every kernel name with the OS_ prefix).
export async function startKernel(opts: { spikeRoutes?: boolean; fakeCore?: boolean; vars?: Record<string, string>; secrets?: Record<string, string | null>; name?: string; registry?: string; config?: string; r2?: string[] } = {}): Promise<Started> {
  const { spikeRoutes = true, fakeCore = true, vars = {} } = opts;
  // The Worker embeds the catalog as data (issue #343); test:affected skips the build.
  writeCatalogModule();
  const bindings: Record<string, { type: "plain_text" | "secret_text"; value: string } | { type: "r2_bucket"; bucket_name: string }> = {};
  // Issue #351: extra R2 buckets, such as BACKUP_BUCKET (commented out in
  // wrangler.jsonc), each local to this kernel.
  for (const name of opts.r2 ?? []) bindings[name] = { type: "r2_bucket", bucket_name: name.toLowerCase().replace(/_/g, "-") };
  if (spikeRoutes) bindings.SPIKE_ROUTES = { type: "plain_text", value: "1" };
  if (fakeCore) bindings.FAKE_CORE_ON = { type: "plain_text", value: "1" };
  // Issue #374: the app host is the host the local server listens on, so
  // the API, MCP and the shell answer there; public routes are reached on
  // the public host (PUBLIC_ORIGIN) through /test/public-loopback.
  if (!opts.config) bindings.APP_HOST = { type: "plain_text", value: "127.0.0.1" };
  for (const [name, value] of Object.entries(vars)) bindings[name] = { type: "plain_text", value };
  for (const [name, value] of Object.entries({ ...TEST_SECRETS, ...opts.secrets })) if (value !== null) bindings[name] = { type: "secret_text", value };
  const worker = await unstable_startWorker({
    config: opts.config ?? `${root}wrangler.jsonc`,
    ...(opts.name ? { name: opts.name } : {}),
    bindings,
    dev: {
      ...(opts.registry ? { registry: opts.registry } : {}),
      server: { hostname: "127.0.0.1", port: 0 },
      inspector: false,
      watch: false,
      persist: false,
      logLevel: "warn",
    },
  } as Parameters<typeof unstable_startWorker>[0]);
  await worker.ready;
  const url = await worker.url;

  async function call(method: string, path: string, body?: unknown) {
    const res = await fetch(new URL(path, url), {
      method,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {}
    return { status: res.status, body: parsed as any };
  }

  async function request(method: string, path: string, o: { body?: unknown; headers?: Record<string, string> } = {}) {
    const res = await fetch(new URL(path, url), {
      method,
      headers: o.headers,
      body: o.body === undefined ? undefined : typeof o.body === "string" ? o.body : JSON.stringify(o.body),
      redirect: "manual",
    });
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {}
    return { status: res.status, body: parsed as any, headers: res.headers };
  }

  return {
    url,
    request,
    post: (path, body = {}) => call("POST", path, body),
    get: (path) => call("GET", path),
    stop: () => worker.dispose(),
  };
}
