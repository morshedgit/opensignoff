// Test fixture, not the kernel: the small part of the D1 API that the
// kernel's modules use, on node:sqlite, so pure Node unit tests can run
// vault.ts and schema.ts without a Worker. The Worker tests use real D1
// (Miniflare).
import { DatabaseSync } from "node:sqlite";

export function fakeD1(): D1Like {
  const db = new DatabaseSync(":memory:");
  const prepare = (sql: string) => {
    let args: unknown[] = [];
    const stmt = {
      bind(...a: unknown[]) {
        args = a;
        return stmt;
      },
      async first<T>() {
        return (db.prepare(sql).get(...(args as never[])) as T | undefined) ?? null;
      },
      async all<T>() {
        return { results: db.prepare(sql).all(...(args as never[])) as T[] };
      },
      async run() {
        const r = db.prepare(sql).run(...(args as never[]));
        return { meta: { changes: Number(r.changes) } };
      },
      // What D1's batch returns for this statement: rows for a SELECT or a
      // RETURNING clause, as D1 does.
      async batchResult() {
        if (/^\s*select\b/i.test(sql) || /\breturning\b/i.test(sql)) return { results: db.prepare(sql).all(...(args as never[])), meta: { changes: 0 } };
        const r = db.prepare(sql).run(...(args as never[]));
        return { results: [], meta: { changes: Number(r.changes) } };
      },
    };
    return stmt;
  };
  return {
    prepare,
    async batch(stmts: { batchResult(): Promise<unknown> }[]) {
      const out: unknown[] = [];
      db.exec("BEGIN");
      try {
        for (const s of stmts) out.push(await s.batchResult());
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
      return out;
    },
    raw: db,
  };
}

export type D1Like = { prepare(sql: string): any; batch(stmts: any[]): Promise<unknown>; raw: DatabaseSync };
