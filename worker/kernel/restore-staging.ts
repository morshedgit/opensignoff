// Issue #403: a scratch SQLite database where a restore (and its dry run)
// brings an older backup's D1 rows to this version's shape. The backup's
// own migrations make its tables, its rows go in as they are, then the
// migrations it did not have run on them, the same statements a live
// upgrade runs on D1 (schema.ts), and the restore reads the result out.
//
// Issue #427: every dry run, self-check and restore loads a backup here, not
// only an older one, because a backup taken while the workspace was in use
// can hold rows that do not load as they are: a row that refers to a
// contact made after the contacts were read (its parent is not in the
// backup), or one key twice (a row deleted and written again while its
// table was read). Such rows are left out here and counted (`leftOut`), so
// the rows that come out always load, and the dry run says how many.
//
// One run at a time uses it (backups.ts runs one run at a time). It holds a
// workspace's rows unencrypted, so a run wipes it when it ends, and the next
// run's first call wipes whatever an earlier one left. Issue #422: only a
// live run (running, and the step holding its lease) makes that first call,
// and an alarm wipes it when the run is over or past its age, should the
// cron that ends runs stop.
import { DurableObject } from "cloudflare:workers";
import { RUN_MAX_AGE_MS } from "./backups.ts";
import type { KernelEnv } from "./env.ts";

export type StagedMigration = { name: string; statements: string[] };
type Value = string | number | null | ArrayBuffer;

// The scratch database's own records, never a kernel table's name.
const RUN = "_os_staging_run";
const APPLIED = "_os_staging_migrations";
const MARKS = "_os_staging_marks";
// Rows left out, per table and why ("orphan" or "repeat").
const LEFT = "_os_staging_left";

export type LeftOut = { orphans: Record<string, number>; repeats: Record<string, number> };

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

// Issue #422: how often the alarm looks at the run that holds the scratch
// database.
const ALARM_MS = 3_600_000;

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
  // goes on where it stopped. `fresh`: the run's first call, with the lease
  // of the step making it; a database left by another run is wiped first.
  // Issue #422: only a run that is running, called by the step that holds
  // its lease, takes the database over: a late step of a run that ended
  // (or lost its lease) never wipes the next run's rows. The check and the
  // takeover hold every other call to this object back, so no other run
  // takes it in between.
  async migrate(run: string, migrations: StagedMigration[], fresh: { lease: string } | null): Promise<number> {
    if (fresh && this.#run() !== run) {
      // A throw inside blockConcurrencyWhile resets the object, so a
      // refusal comes out as a value and is thrown after.
      // Issue #499: so is a D1 error from the live-run check, rethrown after.
      let failed = false;
      let failure: unknown;
      const taken = await this.ctx.blockConcurrencyWhile(async () => {
        if (this.#run() === run) return true;
        let live: unknown;
        try {
          live = await this.env.DB.prepare("SELECT 1 AS x FROM backup_runs WHERE id = ? AND state = 'running' AND lease = ?").bind(run, fresh.lease).first();
        } catch (err) {
          failed = true;
          failure = err;
          return false;
        }
        if (!live) return false;
        await this.#wipe();
        const sql = this.#sql();
        sql.exec(`CREATE TABLE ${RUN} (id INTEGER PRIMARY KEY CHECK (id = 1), run TEXT NOT NULL)`);
        sql.exec(`CREATE TABLE ${APPLIED} (name TEXT PRIMARY KEY)`);
        sql.exec(`CREATE TABLE ${MARKS} (mark TEXT PRIMARY KEY)`);
        sql.exec(`CREATE TABLE ${LEFT} (tbl TEXT NOT NULL, why TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (tbl, why))`);
        sql.exec(`INSERT INTO ${RUN} (id, run) VALUES (1, ?)`, run);
        await this.ctx.storage.setAlarm(Date.now() + ALARM_MS);
        return true;
      });
      if (failed) throw failure;
      if (!taken) throw new Error("the restore's scratch database is only for a run that is running, from the step that holds it; start the run again");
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
  // record, so a part read again after an interruption adds nothing. A row
  // whose primary key or a unique key is already here (a repeat), or that
  // refers to a row that is not (an orphan, when the database checks
  // foreign keys as it loads), is left out and counted.
  stage(run: string, mark: string, table: string, cols: string[], rows: Value[][]): boolean {
    this.#own(run);
    const sql = this.#sql();
    if (sql.exec(`SELECT 1 FROM ${MARKS} WHERE mark = ?`, mark).toArray().length) return false;
    if (table.startsWith("_os_staging") || !this.#tables().includes(table)) throw new Error(`the backup holds a table its own version of opensignoff did not have: ${table}`);
    const insert = `INSERT OR IGNORE INTO ${quote(table)} (${cols.map(quote).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`;
    this.ctx.storage.transactionSync(() => {
      let repeats = 0;
      let orphans = 0;
      for (const r of rows) {
        try {
          if (sql.exec(insert, ...r).rowsWritten === 0) repeats++;
        } catch (err) {
          if (!/FOREIGN KEY/i.test(String(err))) throw err;
          orphans++;
        }
      }
      this.#left(table, "repeat", repeats);
      this.#left(table, "orphan", orphans);
      sql.exec(`INSERT INTO ${MARKS} (mark) VALUES (?)`, mark);
    });
    return true;
  }

  // Once every row is in, before the migrations run: rows that refer to a
  // row that is not here are deleted and counted as orphans (whether or not
  // the load checked foreign keys), again until none is left, as deleting
  // one can leave another without its parent.
  dropOrphans(run: string): number {
    this.#own(run);
    const sql = this.#sql();
    let total = 0;
    this.ctx.storage.transactionSync(() => {
      for (let round = 0; round < 10; round++) {
        let n = 0;
        for (const t of this.#tables().filter((x) => !x.startsWith("_os_staging"))) {
          for (const fk of sql.exec<{ table: string; from: string; to: string | null }>(`SELECT "table", "from", "to" FROM pragma_foreign_key_list(?)`, t).toArray()) {
            const to = fk.to ?? sql.exec<{ name: string }>("SELECT name FROM pragma_table_info(?) WHERE pk = 1", fk.table).toArray()[0]?.name ?? "rowid";
            const gone = sql.exec(`DELETE FROM ${quote(t)} WHERE ${quote(fk.from)} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${quote(fk.table)} p WHERE p.${quote(to)} = ${quote(t)}.${quote(fk.from)})`).rowsWritten;
            this.#left(t, "orphan", gone);
            n += gone;
          }
        }
        total += n;
        if (n === 0) break;
      }
    });
    return total;
  }

  // What was left out, per table.
  leftOut(run: string): LeftOut {
    this.#own(run);
    const out: LeftOut = { orphans: {}, repeats: {} };
    if (!this.#tables().includes(LEFT)) return out;
    for (const r of this.#sql().exec<{ tbl: string; why: string; n: number }>(`SELECT tbl, why, n FROM ${LEFT} WHERE n > 0 ORDER BY tbl`).toArray()) (r.why === "orphan" ? out.orphans : out.repeats)[r.tbl] = r.n;
    return out;
  }

  #left(table: string, why: "orphan" | "repeat", n: number): void {
    if (n > 0) this.#sql().exec(`INSERT INTO ${LEFT} (tbl, why, n) VALUES (?, ?, ?) ON CONFLICT (tbl, why) DO UPDATE SET n = n + excluded.n`, table, why, n);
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

  // Issue #422: the backstop for the wipe at a run's end, should the cron
  // that steps and ends runs stop: the rows go once the run that holds them
  // is not running any more (or its row is gone), or is older than the age
  // past which the cron would end it; until then it looks again later.
  async alarm(): Promise<void> {
    const run = this.#run();
    if (run === null) return;
    // Issue #499: a D1 error must not end the alarm's retries with no alarm
    // left: log it and look again later.
    let row: { state: string; started_at: string } | null;
    try {
      row = await this.env.DB.prepare("SELECT state, started_at FROM backup_runs WHERE id = ?").bind(run).first<{ state: string; started_at: string }>();
    } catch (err) {
      console.error(`the restore's scratch database could not check its run: ${err instanceof Error ? err.message : String(err)}`);
      await this.ctx.storage.setAlarm(Date.now() + ALARM_MS);
      return;
    }
    // Another run may have taken the database over while D1 answered (its
    // takeover set its own alarm).
    if (this.#run() !== run) return;
    if (!row || row.state !== "running" || Date.now() - Date.parse(row.started_at) > RUN_MAX_AGE_MS) {
      await this.#wipe();
      return;
    }
    await this.ctx.storage.setAlarm(Date.now() + ALARM_MS);
  }

  // Test-only (test routes): the alarm's time (null: none), and the alarm
  // run now.
  async alarmAtForTest(): Promise<number | null> {
    return this.ctx.storage.getAlarm();
  }
  async alarmForTest(): Promise<void> {
    await this.alarm();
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
    // A SQLite-backed object's deleteAll removes its SQL tables too; the
    // alarm goes on its own.
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }
}
