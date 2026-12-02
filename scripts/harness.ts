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

export async function startKernel(opts: { spikeRoutes?: boolean } = {}): Promise<Started> {
  const { spikeRoutes = true } = opts;
  const worker = await unstable_startWorker({
    config: `${root}wrangler.jsonc`,
    bindings: spikeRoutes ? { SPIKE_ROUTES: { type: "plain_text", value: "1" } } : {},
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
