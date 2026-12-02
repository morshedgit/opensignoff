// Starts the kernel Worker in Wrangler's local runtime (workerd via
// Miniflare) and gives tests a small HTTP client. No Vite, no Vitest.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

const root = fileURLToPath(new URL("..", import.meta.url));

export type Started = {
  url: URL;
  post<T = any>(path: string, body?: unknown): Promise<{ status: number; body: T }>;
  get<T = any>(path: string): Promise<{ status: number; body: T }>;
  stop(): Promise<void>;
};

export function pluginSource(name: string): string {
  return readFileSync(new URL(`../plugins/${name}/worker.ts`, import.meta.url), "utf8");
}

// `vars` adds plain-text bindings, for example TEST_HTTP_ORIGINS (see
// docs/loader.md). They are test-only and never in wrangler.jsonc.
// `fakeCore: false` leaves FakeCore off even with the test routes on.
export async function startKernel(opts: { spikeRoutes?: boolean; fakeCore?: boolean; vars?: Record<string, string> } = {}): Promise<Started> {
  const { spikeRoutes = true, fakeCore = true, vars = {} } = opts;
  const bindings: Record<string, { type: "plain_text"; value: string }> = {};
  if (spikeRoutes) bindings.SPIKE_ROUTES = { type: "plain_text", value: "1" };
  if (fakeCore) bindings.FAKE_CORE_ON = { type: "plain_text", value: "1" };
  for (const [name, value] of Object.entries(vars)) bindings[name] = { type: "plain_text", value };
  const worker = await unstable_startWorker({
    config: `${root}wrangler.jsonc`,
    bindings,
    dev: {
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

  return {
    url,
    post: (path, body = {}) => call("POST", path, body),
    get: (path) => call("GET", path),
    stop: () => worker.dispose(),
  };
}
