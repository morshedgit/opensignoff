// Compiles plugin TypeScript inside the kernel Worker (spike point 5). Only
// worker.ts is passed and there is no package.json, so the bundler has nothing
// to fetch.
import { createWorker } from "@cloudflare/worker-bundler";

export type Compiled = { mainModule: string; modules: Record<string, string | WorkerLoaderModule> };

export async function compilePlugin(source: string): Promise<Compiled> {
  const { mainModule, modules } = await createWorker({
    files: { "worker.ts": source },
    entryPoint: "worker.ts",
  });
  return { mainModule, modules: modules as Record<string, string | WorkerLoaderModule> };
}
