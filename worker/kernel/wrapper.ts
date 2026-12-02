// The kernel-written module that turns a plugin's plain-object default export
// into a Durable Object class the supervisor can run as a facet.
//
// It is loaded next to the compiled worker.ts in the same Dynamic Worker, so
// it runs inside the plugin's sandbox (no network, only the granted stubs in
// env). It is NOT a security boundary: plugin code shares its isolate. Every
// check that matters runs in the kernel (supervisor.ts, stubs.ts): which
// stubs exist, which methods they allow, input validation, and which action
// names may be called.

export const WRAPPER_MODULE = "_os_host.js";
export const FACET_CLASS = "PluginFacet";
export const DESCRIBE_ENTRYPOINT = "Describe";

export type PluginShape = {
  isObject: boolean;
  actions: string[] | null;
  events: string[] | null;
  crons: string[] | null;
};

export type FacetApi = {
  osMigrate(statements: string[]): Promise<void>;
  osTables(): Promise<string[]>;
  osAction(name: string, input: unknown, meta: ActionMeta): Promise<unknown>;
};

export type ActionMeta = {
  plugin: { name: string; version: string };
  origin: "ui" | "mcp" | "workflow" | "cron" | "event" | "approval";
  actor?: { userId: string; role: "owner" | "marketer" | "staff" };
};

export function wrapperSource(pluginModule: string): string {
  return `import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import plugin from ${JSON.stringify(`./${pluginModule}`)};

const keys = (o) => (o !== null && typeof o === "object" ? Object.keys(o).sort() : null);

export class ${DESCRIBE_ENTRYPOINT} extends WorkerEntrypoint {
  describe() {
    return {
      isObject: plugin !== null && typeof plugin === "object",
      actions: keys(plugin?.actions),
      events: keys(plugin?.events),
      crons: keys(plugin?.crons),
    };
  }
}

export class ${FACET_CLASS} extends DurableObject {
  // All pending migrations in one transaction: a failure leaves the database
  // exactly as it was.
  osMigrate(statements) {
    const storage = this.ctx.storage;
    storage.transactionSync(() => {
      for (const sql of statements) storage.sql.exec(sql);
    });
  }

  osTables() {
    return this.ctx.storage.sql
      .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .toArray()
      .map((r) => r.name);
  }

  async osAction(name, input, meta) {
    const actions = plugin.actions;
    if (!Object.hasOwn(actions, name) || typeof actions[name] !== "function") throw new Error("no handler for action " + name);
    const sql = this.ctx.storage.sql;
    const ctx = Object.freeze({
      env: this.env,
      sql: Object.freeze({ exec: (query, ...bindings) => sql.exec(query, ...bindings) }),
      plugin: Object.freeze({ ...meta.plugin }),
      origin: meta.origin,
      ...(meta.actor ? { actor: Object.freeze({ ...meta.actor }) } : {}),
    });
    return await actions[name](input, ctx);
  }
}
`;
}
