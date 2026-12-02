// FAKE CORE, FOR TESTS ONLY.
//
// The real CRM, event bus, workflow runner and notification delivery are
// later issues. The loader needs something behind the CRM, EVENTS, WORKFLOWS
// and NOTIFY stubs so that the permission checks in stubs.ts can be tested
// and the salon-walkin example can run. This Durable Object records every
// call it receives and returns plausible values. It sends nothing, stores no
// real contact data and must be replaced before anything depends on it.
import { DurableObject } from "cloudflare:workers";
import { testMode, type KernelEnv, type Remote } from "./env.ts";

export type FakeLogEntry = { seq: number; plugin: string; binding: string; method: string; args: unknown[] };

export class FakeCore extends DurableObject<KernelEnv> {
  constructor(ctx: DurableObjectState, env: KernelEnv) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS log (seq INTEGER PRIMARY KEY AUTOINCREMENT, plugin TEXT NOT NULL, binding TEXT NOT NULL, method TEXT NOT NULL, args TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS contacts (id TEXT PRIMARY KEY, phone TEXT, email TEXT, data TEXT NOT NULL);
    `);
  }

  record(plugin: string, binding: string, method: string, args: unknown[]): number {
    return this.ctx.storage.sql
      .exec<{ seq: number }>("INSERT INTO log (plugin, binding, method, args) VALUES (?, ?, ?, ?) RETURNING seq", plugin, binding, method, JSON.stringify(args))
      .one().seq;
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

  upsertContact(input: { email?: string; phone?: string; name?: string; notes?: string; tags?: string[] }) {
    const existing = this.ctx.storage.sql
      .exec<{ id: string }>("SELECT id FROM contacts WHERE (email IS NOT NULL AND email = ?) OR (phone IS NOT NULL AND phone = ?)", input.email ?? null, input.phone ?? null)
      .toArray()[0];
    const id = existing?.id ?? `fake-contact-${crypto.randomUUID()}`;
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO contacts (id, phone, email, data) VALUES (?, ?, ?, ?)", id, input.phone ?? null, input.email ?? null, JSON.stringify(input));
    return { contact: this.#contact(id)!, created: !existing };
  }

  getContact(id: string) {
    return this.#contact(id);
  }

  #contact(id: string) {
    const row = this.ctx.storage.sql.exec<{ id: string; data: string }>("SELECT id, data FROM contacts WHERE id = ?", id).toArray()[0];
    if (!row) return null;
    const d = JSON.parse(row.data) as { email?: string; phone?: string; name?: string; notes?: string; tags?: string[] };
    const wrap = (text?: string) => (text === undefined ? null : { kind: "untrusted_text", text, source: "form" });
    const now = new Date().toISOString();
    return { id: row.id, name: wrap(d.name), email: d.email ?? null, phone: d.phone ?? null, notes: wrap(d.notes), tags: d.tags ?? [], createdAt: now, updatedAt: now };
  }
}

// Usable only when the test harness turns it on (SPIKE_ROUTES and FAKE_CORE
// both "1"; neither is in wrangler.jsonc). In any other build the CRM,
// EVENTS, WORKFLOWS and NOTIFY stubs refuse every call, so no contact data is
// ever stored here outside tests.
export function fakeCore(env: KernelEnv): Remote<FakeCore> {
  if (!testMode(env) || env.FAKE_CORE_ON !== "1") throw new Error("this core module is not available yet");
  return env.FAKE_CORE.getByName("core") as unknown as Remote<FakeCore>;
}
