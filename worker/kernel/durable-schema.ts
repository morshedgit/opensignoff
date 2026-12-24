// Issue #394: a Durable Object's own tables are versioned like D1's (schema.ts):
// an ordered list of numbered migrations, and the version the object has
// reached, stored in it (`_os_schema`). A change to such a table is a new
// migration at the end of its list, never an ALTER run when a column is
// missing.

export type DurableMigration = (sql: SqlStorage) => void;

// Runs the migrations this object has not had yet, each with its version in
// one transaction. An object at a newer version than the code fails loudly.
export function migrateDurable(storage: DurableObjectStorage, migrations: readonly DurableMigration[]): void {
  const sql = storage.sql;
  sql.exec("CREATE TABLE IF NOT EXISTS _os_schema (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)");
  const at = sql.exec<{ version: number }>("SELECT version FROM _os_schema WHERE id = 1").toArray()[0]?.version ?? 0;
  if (at > migrations.length) throw new Error(`this object's tables are at version ${at}, newer than this code knows (${migrations.length})`);
  for (let v = at; v < migrations.length; v++) {
    storage.transactionSync(() => {
      migrations[v](sql);
      sql.exec("INSERT INTO _os_schema (id, version) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET version = excluded.version", v + 1);
    });
  }
}

export function tableColumns(sql: SqlStorage, table: string): string[] {
  return sql.exec<{ name: string }>(`PRAGMA table_info("${table}")`).toArray().map((c) => c.name);
}

// Brings `table`, whatever shape it has, to the shape `columns` gives: a new
// table at that shape takes the columns both have, by name, and replaces the
// old one. A column only the old table has goes, with its values. No table
// yet: it is made. `indexes` (given the table's name) are made after.
export function rebuildTable(sql: SqlStorage, table: string, columns: string, indexes: (table: string) => string[] = () => []): void {
  const old = tableColumns(sql, table);
  if (old.length) {
    const next = `${table}_os_next`;
    sql.exec(`DROP TABLE IF EXISTS "${next}"`);
    sql.exec(`CREATE TABLE "${next}" (${columns})`);
    const info = sql.exec<{ name: string; type: string; pk: number }>(`PRAGMA table_info("${next}")`).toArray();
    const names = info.filter((c) => old.includes(c.name)).map((c) => c.name);
    // Rows keep their rowids (issue #397): a backup that pages by rowid across
    // the deploy that rebuilds must not skip rows. A lone INTEGER PRIMARY KEY
    // is the rowid itself, so when it is copied by name the rowid is not named
    // a second time.
    const pks = info.filter((c) => c.pk > 0);
    const alias = pks.length === 1 && pks[0].type.toUpperCase() === "INTEGER" ? pks[0].name : null;
    const cols = alias !== null && names.includes(alias) ? names : ["rowid", ...names];
    const keep = cols.map((c) => (c === "rowid" ? c : `"${c}"`)).join(", ");
    if (cols.length) sql.exec(`INSERT INTO "${next}" (${keep}) SELECT ${keep} FROM "${table}"`);
    sql.exec(`DROP TABLE "${table}"`);
    sql.exec(`ALTER TABLE "${next}" RENAME TO "${table}"`);
  } else sql.exec(`CREATE TABLE "${table}" (${columns})`);
  for (const s of indexes(table)) sql.exec(s);
}
