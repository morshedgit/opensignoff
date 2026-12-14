// Test helper, not the kernel: the shape of a kernel database on the
// node:sqlite stand-in (fake-d1.ts), for comparing a migrated database with
// the committed snapshot (scripts/fixtures/kernel-schema.json, issue #294).
// Tables with every column in order, their indexes and foreign keys, and the
// CREATE text with its whitespace collapsed, which holds what the pragmas do
// not show (CHECK constraints, partial index WHERE clauses).
//
// node scripts/kernel-schema.ts writes the snapshot from a fresh database.
// Do that only when the schema changes on purpose.
import { writeFileSync } from "node:fs";
import type { D1Like } from "./fake-d1.ts";

export const SNAPSHOT_PATH = new URL("./fixtures/kernel-schema.json", import.meta.url);

type Row = Record<string, unknown>;

const flat = (sql: unknown) =>
  typeof sql === "string"
    ? sql
        .replace(/\s+/g, " ")
        .replace(/\s*([(),])\s*/g, "$1")
        .trim()
    : sql;

export function schemaOf(db: D1Like): Record<string, unknown> {
  const raw = db.raw;
  const all = (sql: string) => JSON.parse(JSON.stringify(raw.prepare(sql).all())) as Row[];
  const tables = all("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> '_kernel_migrations' ORDER BY name");
  const out: Record<string, unknown> = {};
  for (const t of tables) {
    const name = String(t.name);
    const indexes = all(`PRAGMA index_list("${name}")`)
      .sort((a, b) => String(a.name).localeCompare(String(b.name)))
      .map((i) => ({
        name: i.name,
        unique: i.unique,
        origin: i.origin,
        partial: i.partial,
        columns: all(`PRAGMA index_xinfo("${String(i.name)}")`).filter((c) => c.key === 1).map((c) => [c.name, c.desc]),
        sql: flat((raw.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(String(i.name)) as Row | undefined)?.sql ?? null),
      }));
    out[name] = {
      columns: all(`PRAGMA table_xinfo("${name}")`).map((c) => [c.name, c.type, c.notnull, c.dflt_value, c.pk, c.hidden]),
      indexes,
      foreignKeys: all(`PRAGMA foreign_key_list("${name}")`).map((f) => [f.table, f.from, f.to]),
      sql: flat(t.sql),
    };
  }
  return out;
}

if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, "/").replace(/^\//, "")}`) {
  const { fakeD1 } = await import("./fake-d1.ts");
  const { migrate } = await import("../worker/kernel/schema.ts");
  const db = fakeD1();
  await migrate(db as any);
  // Arrays of plain values on one line, so a diff of the snapshot reads well.
  const text = JSON.stringify(schemaOf(db), null, 1).replace(/\[\s+([^[\]{}]*?)\s+\]/g, (_m, inner: string) => `[${inner.replace(/\s*\n\s*/g, " ")}]`);
  writeFileSync(SNAPSHOT_PATH, text + "\n");
  console.log(`wrote ${SNAPSHOT_PATH.pathname}`);
}
