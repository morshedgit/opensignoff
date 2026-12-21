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
// 3: osDumpSchema, osDump, osLoad and osBackup (issue #351).
// 4: osLoad's marker and osRestoreDone (issue #351).
export const WRAPPER_VERSION = "w4";
export const FACET_CLASS = "PluginFacet";
export const DESCRIBE_ENTRYPOINT = "Describe";

export type PluginShape = {
  isObject: boolean;
  actions: string[] | null;
  events: string[] | null;
  crons: string[] | null;
  // Issue #351: the keys of the export's `backup` object (a destination).
  backup: string[] | null;
};

// Issue #351: one page of a table of the plugin's database, for a backup.
// `next` is where the next page starts (a rowid, or an offset for a table
// WITHOUT ROWID), null at the end.
export type DumpPage = { cols: string[]; rows: unknown[][]; next: number | null };
export type SchemaRow = { type: string; name: string; tbl_name: string; sql: string };

export type FacetApi = {
  osMigrate(statements: string[]): Promise<void>;
  osTables(): Promise<string[]>;
  // Issue #351 (backups.ts), run by the kernel only: the database's schema,
  // a page of one table, the load of a restore into an empty database, and a
  // destination plugin's backup handler.
  osDumpSchema(): Promise<SchemaRow[]>;
  osDump(table: string, after: number, limit: number, maxBytes: number): Promise<DumpPage>;
  osLoad(schema: string[] | null, table: string | null, cols: string[], rows: unknown[][], marker?: string): Promise<void>;
  osRestoreDone(): Promise<void>;
  osBackup(op: string, input: unknown, meta: ActionMeta, env: Record<string, unknown>): Promise<unknown>;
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
  origin: "ui" | "mcp" | "workflow" | "cron" | "event" | "approval" | "inbound" | "backup" | "list";
  actor?: { userId: string; role: "owner" | "marketer" | "staff" };
  // Issue #341: for origin "inbound", how the kernel let the call in. The
  // plugin gets the same in the request's `auth`; the stubs get it as
  // StubProps.inboundAuth.
  inbound?: "key" | "public";
  // Issue #361: "site-worker" for a call from a site Worker through Hooks (no
  // key; the request's auth says key). The plugin does not see it.
  via?: "site-worker";
  // Issue #374: the public host's origin (env.ts publicOrigin), for
  // ctx.publicUrl. Null or absent: ctx.publicUrl gives null.
  publicOrigin?: string | null;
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
      backup: keys(plugin?.backup),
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
      .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%' AND name <> '_os_restore' ORDER BY name")
      .toArray()
      .map((r) => r.name);
  }

  osDumpSchema() {
    return this.ctx.storage.sql
      .exec("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%' AND tbl_name NOT LIKE '_cf_%' AND tbl_name <> '_os_restore' ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 WHEN 'view' THEN 2 ELSE 3 END, name")
      .toArray();
  }

  // A page of one table, cut at limit rows or about maxBytes, by rowid; a
  // table WITHOUT ROWID is read by offset.
  osDump(table, after, limit, maxBytes) {
    const sql = this.ctx.storage.sql;
    const q = '"' + String(table).replace(/"/g, '""') + '"';
    let cursor;
    let byRowid = true;
    try {
      cursor = sql.exec("SELECT rowid AS _os_rowid, * FROM " + q + " WHERE rowid > ? ORDER BY rowid LIMIT ?", after, limit);
    } catch {
      byRowid = false;
      cursor = sql.exec("SELECT * FROM " + q + " LIMIT ? OFFSET ?", limit, after);
    }
    const cols = cursor.columnNames.filter((c, i) => !(byRowid && i === 0));
    const rows = [];
    let size = 0;
    let last = after;
    for (const raw of cursor.raw()) {
      const row = byRowid ? raw.slice(1) : raw;
      for (const v of row) size += typeof v === "string" ? v.length * 2 : v instanceof ArrayBuffer ? v.byteLength : 8;
      rows.push(row);
      last = byRowid ? raw[0] : last + 1;
      if (size >= maxBytes) break;
    }
    const done = rows.length < limit && size < maxBytes;
    return { cols, rows, next: done ? null : last };
  }

  // A restore: the schema (into an empty database), then rows, in one
  // transaction. "marker" names one record of one part: a record already
  // loaded (the part replayed after an interruption) is not loaded twice.
  // The markers are in _os_restore, which the dump leaves out and
  // osRestoreDone drops when the restore ends.
  osLoad(schema, table, cols, rows, marker) {
    const storage = this.ctx.storage;
    storage.transactionSync(() => {
      for (const s of schema ?? []) storage.sql.exec(s);
      if (table === null || rows.length === 0) return;
      if (marker) {
        storage.sql.exec("CREATE TABLE IF NOT EXISTS _os_restore (k TEXT PRIMARY KEY)");
        if (storage.sql.exec("SELECT 1 FROM _os_restore WHERE k = ?", marker).toArray().length) return;
        storage.sql.exec("INSERT INTO _os_restore (k) VALUES (?)", marker);
      }
      const q = '"' + String(table).replace(/"/g, '""') + '"';
      const names = cols.map((c) => '"' + String(c).replace(/"/g, '""') + '"').join(", ");
      const stmt = "INSERT INTO " + q + " (" + names + ") VALUES (" + cols.map(() => "?").join(", ") + ")";
      for (const r of rows) storage.sql.exec(stmt, ...r);
    });
  }

  osRestoreDone() {
    this.ctx.storage.sql.exec("DROP TABLE IF EXISTS _os_restore");
  }

  async osBackup(op, input, meta, env) {
    const handlers = plugin.backup ?? {};
    if (!Object.hasOwn(handlers, op) || typeof handlers[op] !== "function") throw new Error("no backup handler " + op);
    return await handlers[op](input, this.osContext(meta, env));
  }

  osContext(meta, env) {
    const sql = this.ctx.storage.sql;
    return Object.freeze({
      env: env ?? {},
      sql: Object.freeze({ exec: (query, ...bindings) => sql.exec(query, ...bindings) }),
      plugin: Object.freeze({ ...meta.plugin }),
      origin: meta.origin,
      ...(meta.actor ? { actor: Object.freeze({ ...meta.actor }) } : {}),
      publicUrl: (path) => (typeof meta.publicOrigin === "string" && typeof path === "string" && path.startsWith("/") && !path.startsWith("//") ? meta.publicOrigin + path : null),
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
