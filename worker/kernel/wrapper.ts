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
// Part of every loader id (supervisor.ts): change it with the wrapper's code.
// 2: osAction answers { result, ms } (issue #266).
export const WRAPPER_VERSION = "w2";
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
  // `env` is the call's own stubs, minted for this one call (issue #23): they
  // carry the call's causation chain (events.ts) and are refused once the
  // call has ended. The Dynamic Worker's own env is empty.
  // `ms`: the handler's own time, read inside the sandbox (issue #266). The
  // plugin shares that isolate, so it is a measurement, never a guard.
  osAction(name: string, input: unknown, meta: ActionMeta, env: Record<string, unknown>): Promise<{ result: unknown; ms: number }>;
  osEvent(type: string, event: unknown, meta: ActionMeta, env: Record<string, unknown>): Promise<void>;
  osCron(name: string, meta: ActionMeta, env: Record<string, unknown>): Promise<void>;
  // false when the plugin has no approvalDecided handler.
  osApprovalDecided(status: unknown, meta: ActionMeta, env: Record<string, unknown>): Promise<boolean>;
};

export type ActionMeta = {
  plugin: { name: string; version: string };
  origin: "ui" | "mcp" | "workflow" | "cron" | "event" | "approval" | "inbound";
  actor?: { userId: string; role: "owner" | "marketer" | "staff" };
  // Issue #341: for origin "inbound", how the kernel let the call in. The
  // plugin gets the same in the request's `auth`; the stubs get it as
  // StubProps.inboundAuth.
  inbound?: "key" | "public";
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

  osContext(meta, env) {
    const sql = this.ctx.storage.sql;
    return Object.freeze({
      env: env ?? {},
      sql: Object.freeze({ exec: (query, ...bindings) => sql.exec(query, ...bindings) }),
      plugin: Object.freeze({ ...meta.plugin }),
      origin: meta.origin,
      ...(meta.actor ? { actor: Object.freeze({ ...meta.actor }) } : {}),
    });
  }

  async osAction(name, input, meta, env) {
    const actions = plugin.actions;
    if (!Object.hasOwn(actions, name) || typeof actions[name] !== "function") throw new Error("no handler for action " + name);
    const start = Date.now();
    const result = await actions[name](input, this.osContext(meta, env));
    return { result, ms: Date.now() - start };
  }

  async osEvent(type, event, meta, env) {
    const events = plugin.events ?? {};
    if (!Object.hasOwn(events, type) || typeof events[type] !== "function") throw new Error("no handler for event " + type);
    await events[type](event, this.osContext(meta, env));
  }

  async osCron(name, meta, env) {
    const crons = plugin.crons ?? {};
    if (!Object.hasOwn(crons, name) || typeof crons[name] !== "function") throw new Error("no handler for cron " + name);
    await crons[name](this.osContext(meta, env));
  }

  async osApprovalDecided(status, meta, env) {
    if (typeof plugin.approvalDecided !== "function") return false;
    await plugin.approvalDecided(status, this.osContext(meta, env));
    return true;
  }
}
`;
}
