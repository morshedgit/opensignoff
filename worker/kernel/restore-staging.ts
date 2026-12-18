// Issue #403: a scratch SQLite database where a restore (and its dry run)
// brings an older backup's D1 rows to this version's shape. The backup's
// own migrations make its tables, its rows go in as they are, then the
// migrations it did not have run on them, the same statements a live
// upgrade runs on D1 (schema.ts), and the restore reads the result out.
//
// One run at a time uses it (backups.ts runs one run at a time). It holds a
// workspace's rows unencrypted, so a run wipes it when it ends, and the next
// run's first call wipes whatever an earlier one left.
import { DurableObject } from "cloudflare:workers";
import type { KernelEnv } from "./env.ts";

export type StagedMigration = { name: string; statements: string[] };
type Value = string | number | null | ArrayBuffer;

// The scratch database's own records, never a kernel table's name.
const RUN = "_os_staging_run";
const APPLIED = "_os_staging_migrations";
const MARKS = "_os_staging_marks";

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

export class RestoreStaging extends DurableObject<KernelEnv> {
  #sql(): SqlStorage {
    return this.ctx.storage.sql;
  }
  #run(): string | null {
    const sql = this.#sql();
    if (!sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", RUN).toArray().length) return null;
    return sql.exec<{ run: string }>(`SELECT run FROM ${RUN} WHERE id = 1`).toArray()[0]?.run ?? null;
  }
  #own(run: string): void {
    const at = this.#run();
    if (at !== run) throw new Error(`the restore's scratch database belongs to ${at ? "another run" : "no run"}; start the run again`);
  }

  // Applies, in order, each of `migrations` this run's database has not had,
  // each in one transaction with its record, so a step that died part way
  // goes on where it stopped. `fresh`: the run's first call; a database left
  // by another run is wiped first.
  async migrate(run: string, migrations: StagedMigration[], fresh: boolean): Promise<number> {
    if (fresh && this.#run() !== run) {
      await this.#wipe();
      const sql = this.#sql();
      sql.exec(`CREATE TABLE ${RUN} (id INTEGER PRIMARY KEY CHECK (id = 1), run TEXT NOT NULL)`);
      sql.exec(`CREATE TABLE ${APPLIED} (name TEXT PRIMARY KEY)`);
      sql.exec(`CREATE TABLE ${MARKS} (mark TEXT PRIMARY KEY)`);
      sql.exec(`INSERT INTO ${RUN} (id, run) VALUES (1, ?)`, run);
    }
    this.#own(run);
    const sql = this.#sql();
    const done = new Set(sql.exec<{ name: string }>(`SELECT name FROM ${APPLIED}`).toArray().map((r) => r.name));
    let n = 0;
    for (const m of migrations) {
      if (done.has(m.name)) continue;
      this.ctx.storage.transactionSync(() => {
        for (const s of m.statements) sql.exec(s);
        sql.exec(`INSERT INTO ${APPLIED} (name) VALUES (?)`, m.name);
      });
      n++;
    }
    return n;
  }

  // Puts one record's rows into `table` as they are, once: `mark` names the
  // record, so a part read again after an interruption adds nothing.
  stage(run: string, mark: string, table: string, cols: string[], rows: Value[][]): boolean {
    this.#own(run);
    const sql = this.#sql();
    if (sql.exec(`SELECT 1 FROM ${MARKS} WHERE mark = ?`, mark).toArray().length) return false;
    if (table.startsWith("_os_staging") || !this.#tables().includes(table)) throw new Error(`the backup holds a table its own version of opensignoff did not have: ${table}`);
    const insert = `INSERT INTO ${quote(table)} (${cols.map(quote).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`;
    this.ctx.storage.transactionSync(() => {
      for (const r of rows) sql.exec(insert, ...r);
      sql.exec(`INSERT INTO ${MARKS} (mark) VALUES (?)`, mark);
    });
    return true;
  }

  // Rows per table, for the check before the migrations run.
  counts(run: string, tables: string[]): Record<string, number> {
    this.#own(run);
    const have = this.#tables();
    const out: Record<string, number> = {};
    for (const t of tables) out[t] = have.includes(t) ? this.#sql().exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${quote(t)}`).one().n : 0;
    return out;
  }

  // A page of `table` by rowid, in the table's own column order (the order
  // D1's table has, made by the same migrations). No such table: no rows.
  page(run: string, table: string, after: number, limit: number, maxBytes: number): { cols: string[]; rows: Value[][]; next: number | null } {
    this.#own(run);
    if (!this.#tables().includes(table)) return { cols: [], rows: [], next: null };
    const cursor = this.#sql().exec(`SELECT rowid AS _os_rowid, * FROM ${quote(table)} WHERE rowid > ? ORDER BY rowid LIMIT ?`, after, limit);
    const cols = cursor.columnNames.slice(1);
    const rows: Value[][] = [];
    let size = 0;
    let last = after;
    for (const r of cursor.raw()) {
      rows.push(r.slice(1) as Value[]);
      last = r[0] as number;
      for (const v of r) size += typeof v === "string" ? v.length * 2 : v instanceof ArrayBuffer ? v.byteLength : 8;
      if (size >= maxBytes) break;
    }
    return { cols, rows, next: rows.length < limit && size < maxBytes ? null : last };
  }

  // Everything goes when the run is over, but only if the scratch database
  // is still this run's: a late wipe from a run that ended never clears the
  // next run's rows.
  async wipe(run: string): Promise<boolean> {
    const at = this.#run();
    if (at !== null && at !== run) return false;
    await this.#wipe();
    return true;
  }

  // Test-only (test routes): its schema, as D1's sqlite_master lists it.
  schemaForTest(): { type: string; name: string; tbl_name: string; sql: string | null }[] {
    return this.#sql()
      .exec<{ type: string; name: string; tbl_name: string; sql: string | null }>(
        "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT LIKE '_os_staging_%' ORDER BY type, name",
      )
      .toArray();
  }
  // Test-only (test routes): the tables this scratch database holds now.
  tablesForTest(): string[] {
    return this.#tables();
  }

  #tables(): string[] {
    return this.#sql()
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'")
      .toArray()
      .map((r) => r.name);
  }
  async #wipe(): Promise<void> {
    // A SQLite-backed object's deleteAll removes its SQL tables too.
    await this.ctx.storage.deleteAll();
  }
}
