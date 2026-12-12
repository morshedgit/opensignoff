// Spike probe plugin. It is compiled by @cloudflare/worker-bundler inside the
// kernel Worker and loaded through the Worker Loader binding. It is not part
// of the kernel bundle. Every method reports what it could or could not do,
// so the tests can assert on the sandbox from the outside.
import { DurableObject, WorkerEntrypoint, env as ambientEnv, exports as ambientExports } from "cloudflare:workers";
import { connect } from "cloudflare:sockets";

// The only capability the kernel hands to a plugin in this spike.
interface CoreStub {
  whoami(): Promise<{ plugin: string }>;
  echo(text: string): Promise<string>;
}

interface PluginEnv {
  CORE: CoreStub;
}

type Outcome = { ok: true; value: unknown } | { ok: false; error: string };

async function attempt(fn: () => unknown): Promise<Outcome> {
  try {
    return { ok: true, value: await fn() };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? `${err.name}: ${err.message}` : String(err) };
  }
}

// TypeScript-only syntax on purpose (enum, type annotations, generics), so a
// missing compile step fails loudly.
// The tests rewrite this string to install a new code version.
const VERSION: string = "probe-v1";

enum Marker {
  Compiled = "compiled-from-typescript",
}

export class Probe extends WorkerEntrypoint<PluginEnv> {
  marker(): string {
    return Marker.Compiled;
  }

  // Other ways a plugin might find capabilities besides its env argument.
  ambient(): Record<string, string[]> {
    const keys = (o: unknown) => (o && typeof o === "object" ? Object.keys(o).sort() : [String(o)]);
    return {
      ctxExports: keys((this.ctx as unknown as { exports?: unknown }).exports),
      importedEnv: keys(ambientEnv),
      importedExports: keys(ambientExports),
      globalNames: Object.getOwnPropertyNames(globalThis).filter((n) => /^(LOADER|PLUGIN_HOST|APPROVAL|CORE|CoreApi|PluginHost)$/.test(n)),
    };
  }

  envKeys(): string[] {
    return Object.keys(this.env ?? {}).sort();
  }

  async tryFetch(url: string): Promise<Outcome> {
    return attempt(async () => (await fetch(url)).status);
  }

  async tryConnect(): Promise<Outcome> {
    return attempt(async () => {
      const socket = connect({ hostname: "example.com", port: 80 });
      await socket.opened;
      await socket.close();
      return "connected";
    });
  }

  async callCore(): Promise<Outcome> {
    return attempt(async () => ({
      whoami: await this.env.CORE.whoami(),
      echo: await this.env.CORE.echo("hello"),
    }));
  }

  async callUndeclared(): Promise<Outcome> {
    // A method the kernel stub does not define.
    return attempt(() => (this.env.CORE as unknown as { deleteEverything(): Promise<unknown> }).deleteEverything());
  }

  async readUnboundEnv(): Promise<Outcome> {
    // A binding the manifest never granted.
    return attempt(() => {
      const db = (this.env as unknown as Record<string, unknown>).DB;
      if (db === undefined) throw new Error("DB is not bound");
      return "DB present";
    });
  }
}

export default {
  async fetch(_request: Request, env: PluginEnv): Promise<Response> {
    return Response.json({ marker: Marker.Compiled, envKeys: Object.keys(env ?? {}).sort() });
  },
};

// Runs as a Durable Object Facet under the kernel's PluginHost supervisor.
export class App extends DurableObject<PluginEnv> {
  constructor(ctx: DurableObjectState, env: PluginEnv) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS visits (n INTEGER NOT NULL)");
  }

  version(): string {
    return VERSION;
  }

  bump(): number {
    this.ctx.storage.sql.exec("INSERT INTO visits (n) VALUES (1)");
    const row = this.ctx.storage.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM visits").one();
    return row.c;
  }

  tables(): string[] {
    return this.ctx.storage.sql
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .toArray()
      .map((r) => r.name);
  }

  readSupervisorTable(): Outcome {
    try {
      return { ok: true, value: this.ctx.storage.sql.exec("SELECT * FROM supervisor_secrets").toArray() };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async tryFetch(url: string): Promise<Outcome> {
    return attempt(async () => (await fetch(url)).status);
  }

  async callCore(): Promise<Outcome> {
    return attempt(() => this.env.CORE.whoami());
  }
}
