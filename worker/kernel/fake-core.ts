// FAKE CORE, FOR TESTS ONLY.
//
// It records stub calls so tests can see what a plugin asked the core to
// do. The CRM is real (crm.ts, D1) and only logs its calls here when the
// harness turns FakeCore on. EVENTS, WORKFLOWS and NOTIFY delivery are still
// fake until their modules land: without FakeCore they refuse every call. It
// sends nothing and stores no contact data.
import { DurableObject } from "cloudflare:workers";
import type { KernelEnv } from "./env.ts";

export type FakeLogEntry = { seq: number; plugin: string; binding: string; method: string; args: unknown[] };

export class FakeCore extends DurableObject<KernelEnv> {
  constructor(ctx: DurableObjectState, env: KernelEnv) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS log (seq INTEGER PRIMARY KEY AUTOINCREMENT, plugin TEXT NOT NULL, binding TEXT NOT NULL, method TEXT NOT NULL, args TEXT NOT NULL);
    `);
  }

  record(plugin: string, binding: string, method: string, args: unknown[]): number {
    return this.ctx.storage.sql
      .exec<{ seq: number }>("INSERT INTO log (plugin, binding, method, args) VALUES (?, ?, ?, ?) RETURNING seq", plugin, binding, method, JSON.stringify(args))
      .one().seq;
  }

  // Test switch: make the test outbound channel report a failure.
  setChannelFails(on: boolean): void {
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS switches (k TEXT PRIMARY KEY, v INTEGER NOT NULL)");
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO switches (k, v) VALUES ('channel_fails', ?)", on ? 1 : 0);
  }

  channelFails(): boolean {
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS switches (k TEXT PRIMARY KEY, v INTEGER NOT NULL)");
    return (this.ctx.storage.sql.exec<{ v: number }>("SELECT v FROM switches WHERE k = 'channel_fails'").toArray()[0]?.v ?? 0) === 1;
  }

  log(plugin?: string): FakeLogEntry[] {
    const rows = this.ctx.storage.sql
      .exec<{ seq: number; plugin: string; binding: string; method: string; args: string }>(
        plugin ? "SELECT * FROM log WHERE plugin = ? ORDER BY seq" : "SELECT * FROM log ORDER BY seq",
        ...(plugin ? [plugin] : []),
      )
      .toArray();
    return rows.map((r) => ({ ...r, args: JSON.parse(r.args) as unknown[] }));
  }
}

// fakeCoreOn and fakeCore live in fake-core-access.ts, which has no
// runtime import of cloudflare:workers, so plain Node tests can load the
// modules that use them (forms.ts through outbound.ts).
export { fakeCore, fakeCoreOn } from "./fake-core-access.ts";
