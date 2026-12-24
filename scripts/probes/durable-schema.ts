// Durable Object schema probe for the deployed Workers runtime (docs/deploy.md
// section 6, issue #397). The kernel's Durable Objects version their tables
// with migrateDurable and rebuild them with rebuildTable
// (worker/kernel/durable-schema.ts), which runs ALTER TABLE ... RENAME inside
// storage.transactionSync, in the constructor. That was only ever run on local
// workerd. This Worker imports the real kernel code and runs it the same way
// on a deployed Worker. It is deployed on its own, under its own name, run
// against and then deleted. It has no secrets and keeps only its own rows.
//
//   GET /?name=p1  ->  { ok, version, rows: [{ rowid, id, note, extra }] } or { ok: false, error }
//
// Each new name is a new object, so its constructor runs from scratch:
// migration 1 makes the table and three rows with gapped rowids, migration 2
// rebuilds it with one more column. The rowids must come out unchanged.
import { DurableObject } from "cloudflare:workers";
import { migrateDurable, rebuildTable } from "../../worker/kernel/durable-schema.ts";

type Env = { PROBE: DurableObjectNamespace<SchemaProbe> };

const MIGRATIONS = [
  (sql: SqlStorage) => {
    // A TEXT primary key, so the rowid is a hidden column of its own, and
    // explicit, gapped rowids, so a rebuild that renumbers them shows.
    sql.exec("CREATE TABLE probe_rows (id TEXT PRIMARY KEY, note TEXT NOT NULL)");
    sql.exec("INSERT INTO probe_rows (rowid, id, note) VALUES (5, 'a', 'first'), (9, 'b', 'second'), (12, 'c', 'third')");
  },
  (sql: SqlStorage) => rebuildTable(sql, "probe_rows", "id TEXT PRIMARY KEY, note TEXT NOT NULL, extra TEXT", (t) => [`CREATE INDEX IF NOT EXISTS "${t}_note" ON "${t}" (note)`]),
];

export class SchemaProbe extends DurableObject<Env> {
  startError: string | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      try {
        migrateDurable(ctx.storage, MIGRATIONS);
      } catch (err) {
        const e = err as { name?: string; message?: string };
        this.startError = `${e?.name}: ${e?.message}`;
      }
    });
  }

  report() {
    const sql = this.ctx.storage.sql;
    try {
      const version = sql.exec<{ version: number }>("SELECT version FROM _os_schema WHERE id = 1").toArray()[0]?.version ?? 0;
      const rows = sql.exec("SELECT rowid, * FROM probe_rows ORDER BY rowid").toArray();
      return { ok: this.startError === null, version, rows, ...(this.startError ? { error: this.startError } : {}) };
    } catch (err) {
      const e = err as { name?: string; message?: string };
      return { ok: false, version: null, rows: [], error: this.startError ?? `${e?.name}: ${e?.message}` };
    }
  }

  async fetch(): Promise<Response> {
    return Response.json(this.report());
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const name = new URL(request.url).searchParams.get("name") ?? "";
    if (!/^[a-z0-9-]{1,40}$/.test(name)) return Response.json({ error: "name must match ^[a-z0-9-]{1,40}$" }, { status: 400 });
    try {
      return await env.PROBE.get(env.PROBE.idFromName(name)).fetch(request);
    } catch (err) {
      const e = err as { name?: string; message?: string };
      return Response.json({ ok: false, error: `${e?.name}: ${e?.message}` });
    }
  },
};
