// Test-only (issue #331): what one kernel API request asks of D1 and of the
// Durable Objects (the approval queue, the plugin supervisors). With the test
// routes on (SPIKE_ROUTES "1") and the request header `x-test-count: 1`, the
// API middleware (api.ts) runs the request against an env whose DB and
// object namespaces count, and answers with `x-test-d1` (statements run, a
// batch counted once: one round trip) and `x-test-objects` (calls on a
// Durable Object stub). scripts/query-counts.test.ts holds the ceilings.
// Never on without the test routes, so a deployed Worker never wraps.
import type { KernelEnv } from "./env.ts";
import { shareReadiness } from "./schema.ts";

export type Counts = { d1: number; objects: number };

export const COUNT_HEADER = "x-test-count";

const RAW = Symbol("raw statement");
type Counted = D1PreparedStatement & { [RAW]: D1PreparedStatement };

function statement(s: D1PreparedStatement, n: Counts): Counted {
  return {
    [RAW]: s,
    bind: (...args: unknown[]) => statement(s.bind(...args), n),
    first: ((col?: string) => (n.d1++, col === undefined ? s.first() : s.first(col))) as D1PreparedStatement["first"],
    all: (() => (n.d1++, s.all())) as D1PreparedStatement["all"],
    run: (() => (n.d1++, s.run())) as D1PreparedStatement["run"],
    raw: ((o?: { columnNames?: boolean }) => (n.d1++, s.raw(o as { columnNames: true }))) as D1PreparedStatement["raw"],
  } as Counted;
}

function database(db: D1Database, n: Counts): D1Database {
  const out = {
    prepare: (q: string) => statement(db.prepare(q), n),
    batch: ((list: D1PreparedStatement[]) => (n.d1++, db.batch(list.map((x) => (x as Counted)[RAW] ?? x)))) as D1Database["batch"],
    exec: (q: string) => (n.d1++, db.exec(q)),
    dump: () => db.dump(),
    withSession: (c?: string) => db.withSession(c),
  } as unknown as D1Database;
  shareReadiness(db, out);
  return out;
}

// A stub whose every method call counts. `then` stays undefined, so a stub
// is never taken for a promise.
function stub<T extends object>(s: T, n: Counts): T {
  return new Proxy(s, {
    get(t, p) {
      if (p === "then") return undefined;
      const v = (t as Record<PropertyKey, unknown>)[p];
      if (typeof v !== "function") return v;
      return (...args: unknown[]) => {
        n.objects++;
        return (t as Record<PropertyKey, (...a: unknown[]) => unknown>)[p](...args);
      };
    },
  });
}

function namespace<T extends object>(ns: T, n: Counts): T {
  return new Proxy(ns, {
    get(t, p) {
      const v = (t as Record<PropertyKey, unknown>)[p];
      if (typeof v !== "function") return v;
      if (p === "getByName" || p === "get") return (...args: unknown[]) => stub((v as (...a: unknown[]) => object).apply(t, args), n);
      return (v as (...a: unknown[]) => unknown).bind(t);
    },
  });
}

export function countingEnv(env: KernelEnv, n: Counts): KernelEnv {
  return { ...env, DB: database(env.DB, n), PLUGINS: namespace(env.PLUGINS, n), APPROVAL_QUEUE: namespace(env.APPROVAL_QUEUE, n) };
}
