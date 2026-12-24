// Issue #397: rebuildTable keeps each row's rowid, so a backup that pages by
// rowid across the deploy that rebuilds a table does not skip rows. Runs the
// real function over node:sqlite behind the part of SqlStorage it uses.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { rebuildTable } from "../worker/kernel/durable-schema.ts";

function storage() {
  const db = new DatabaseSync(":memory:");
  const sql = {
    exec(q: string, ...args: unknown[]) {
      const st = db.prepare(q);
      const rows = st.columns().length ? (st.all(...(args as never[])) as unknown[]) : (st.run(...(args as never[])), []);
      return { toArray: () => rows };
    },
  };
  return { db, sql: sql as unknown as SqlStorage };
}

test("a table without an INTEGER PRIMARY KEY keeps its rowids, gaps included", () => {
  const { db, sql } = storage();
  db.exec("CREATE TABLE t (id TEXT PRIMARY KEY, a TEXT, gone TEXT)");
  for (const [rowid, id] of [[3, "x"], [7, "y"], [20, "z"]]) db.prepare("INSERT INTO t (rowid, id, a, gone) VALUES (?, ?, ?, 'g')").run(rowid, id, `a-${id}`);
  rebuildTable(sql, "t", "id TEXT PRIMARY KEY, a TEXT, b TEXT");
  assert.deepEqual(db.prepare("SELECT rowid AS r, id, a, b FROM t ORDER BY r").all().map((r) => ({ ...r })), [
    { r: 3, id: "x", a: "a-x", b: null }, { r: 7, id: "y", a: "a-y", b: null }, { r: 20, id: "z", a: "a-z", b: null },
  ]);
});

test("an INTEGER PRIMARY KEY (the rowid itself) is copied once and keeps its values", () => {
  const { db, sql } = storage();
  db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT)");
  db.exec("INSERT INTO t (id, a) VALUES (5, 'p'), (9, 'q')");
  rebuildTable(sql, "t", "id INTEGER PRIMARY KEY, a TEXT, b TEXT");
  assert.deepEqual(db.prepare("SELECT rowid AS r, id, a FROM t ORDER BY r").all().map((r) => ({ ...r })), [{ r: 5, id: 5, a: "p" }, { r: 9, id: 9, a: "q" }]);
});

test("an INTEGER PRIMARY KEY the old table lacked is given the old rowid", () => {
  const { db, sql } = storage();
  db.exec("CREATE TABLE t (a TEXT)");
  db.prepare("INSERT INTO t (rowid, a) VALUES (4, 'p'), (11, 'q')").run();
  rebuildTable(sql, "t", "id INTEGER PRIMARY KEY, a TEXT");
  assert.deepEqual(db.prepare("SELECT rowid AS r, id, a FROM t ORDER BY r").all().map((r) => ({ ...r })), [{ r: 4, id: 4, a: "p" }, { r: 11, id: 11, a: "q" }]);
});

test("no shared column still keeps the rows' rowids; no table yet makes one", () => {
  const { db, sql } = storage();
  db.exec("CREATE TABLE t (a TEXT)");
  db.prepare("INSERT INTO t (rowid, a) VALUES (6, 'p')").run();
  rebuildTable(sql, "t", "b TEXT");
  assert.deepEqual(db.prepare("SELECT rowid AS r, b FROM t").all().map((r) => ({ ...r })), [{ r: 6, b: null }]);
  rebuildTable(sql, "fresh", "b TEXT", (t) => [`CREATE INDEX "${t}_b" ON "${t}" (b)`]);
  assert.equal(db.prepare("SELECT count(*) AS n FROM fresh").get()?.n, 0);
});
