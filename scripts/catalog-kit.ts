// The kit a catalog plugin's own tests use (catalog/<name>/tests/*.test.ts,
// issue #343, docs/catalog.md). It is scripts/plugin-test-kit.ts with the
// bundle read from catalog/<name>/ the way the Worker reads it
// (scripts/catalog.ts), plus the catalog's own paths: the install an Owner
// asks for on the Catalog page, approved in the inbox, and a preview over MCP
// as an AI client makes one. A catalog plugin is tested through the same
// kernel API as any plugin: it may use nothing a generated plugin couldn't.
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { Bundle } from "../contract/v0/validate.ts";
import { CATALOG_DIR, readCatalogBundle } from "./catalog.ts";
import type { Session } from "./kit.ts";
import { pluginTestKernel } from "./plugin-test-kit.ts";

const root = fileURLToPath(new URL("..", import.meta.url));

export const catalogBundle = (name: string): Bundle => readCatalogBundle(join(root, CATALOG_DIR, name));

export type CatalogTestKernel = Awaited<ReturnType<typeof catalogTestKernel>>;

export async function catalogTestKernel(name: string, opts: { timeScale?: number; vars?: Record<string, string> } = {}) {
  const t = await pluginTestKernel(name, { ...opts, bundle: catalogBundle(name) });
  const clients: Client[] = [];

  // The install an Owner asks for from the Catalog page
  // (POST /api/catalog/:name/request), approved in the inbox.
  async function installFromCatalog() {
    const r = await t.A.post(`/catalog/${name}/request`, {}, t.owner);
    assert.equal(r.status, 202, JSON.stringify(r.body));
    const d = await t.decide(r.body.ticket.approvalId, "approve");
    assert.equal(d.status, 200, JSON.stringify(d.body));
    assert.equal(d.body.approval.state, "approved");
    return d.body.approval;
  }

  // An MCP client signed in as `as` (the Owner by default).
  async function mcp(as: Session = t.owner): Promise<Client> {
    const me = await t.A.get("/me", as);
    const tok = await t.A.post("/mcp/tokens", { userId: me.body.user.id, label: "catalog test" }, t.owner);
    assert.equal(tok.status, 201, JSON.stringify(tok.body));
    const client = new Client({ name: "opensignoff-catalog-test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", t.k.url), { requestInit: { headers: { authorization: `Bearer ${tok.body.token}` } } }));
    clients.push(client);
    return client;
  }

  // One tool call; `value` is the parsed answer.
  async function tool(client: Client, toolName: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; value: any }> {
    const r = (await client.callTool({ name: toolName, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    return { isError: r.isError === true, value: JSON.parse(r.content.map((c) => c.text).join("")) };
  }

  // The bundle previewed as an AI client previews it (preview_plugin): a
  // throwaway sandbox with no real data and no sends.
  async function preview(client?: Client) {
    const c = client ?? (await mcp());
    const r = await tool(c, "preview_plugin", { bundle: t.bundle });
    assert.equal(r.isError, false, JSON.stringify(r.value));
    return r.value as { previewId: string; plugin: string; version: { text: string }; appliedMigrations: string[]; ui: { id: string; components: unknown[] }[]; components?: { id: string; type: string }[]; effects: unknown };
  }

  // A contact saved as an AI client saves one (save_contact, tags included,
  // which the app's own form does not take); `consent: true` records that
  // the person agreed to marketing email. Resolves with the contact's id.
  let saver: Client | null = null;
  async function saveContact(input: { email?: string; phone?: string; name?: string; tags?: string[]; consent?: boolean }): Promise<string> {
    saver ??= await mcp();
    const { consent, ...fields } = input;
    const r = await tool(saver, "save_contact", { ...fields, ...(consent ? { consent: { email: "agreed" } } : {}) });
    assert.equal(r.isError, false, JSON.stringify(r.value));
    const id = r.value.contact?.id ?? r.value.id;
    assert.equal(typeof id, "string", JSON.stringify(r.value));
    return id;
  }

  return {
    ...t,
    installFromCatalog,
    saveContact,
    mcp,
    tool,
    preview,
    stop: async () => {
      await Promise.all(clients.map((c) => c.close().catch(() => {})));
      await t.stop();
    },
  };
}

// Issue #428 (F-13): a plugin call may make 500 kernel calls on Cloudflare
// (PLUGIN_LIMITS.subRequests), and local workerd does not enforce it, so a
// test runs one action of a catalog plugin's worker.ts in plain Node against
// this context: each binding method is a fake the test gives, every call to
// one is counted, and the 501st throws, as Cloudflare would fail the call.
// ctx.sql is node:sqlite with the plugin's migrations applied. The worker is
// loaded with loadCatalogWorker (a dynamic import, so the type check of the
// tests does not pull in the worker's own types).
export const KERNEL_CALLS_PER_PLUGIN_CALL = 500;
type Fakes = Record<string, Record<string, (...args: any[]) => unknown>>;
export function countingCtx(name: string, fakes: Fakes, limit = KERNEL_CALLS_PER_PLUGIN_CALL) {
  let calls = 0;
  const db = new DatabaseSync(":memory:");
  const bundle = catalogBundle(name);
  for (const file of Object.keys(bundle).filter((f) => f.startsWith("migrations/")).sort()) db.exec(bundle[file]);
  const rows = (query: string, args: unknown[]) => {
    const st = db.prepare(query);
    return st.columns().length > 0 ? (st.all(...(args as never[])) as Record<string, unknown>[]) : (st.run(...(args as never[])), []);
  };
  const sql = {
    exec(query: string, ...args: unknown[]) {
      const out = rows(query, args);
      return {
        toArray: () => out,
        one: () => {
          if (out.length !== 1) throw new Error(`expected one row, got ${out.length}`);
          return out[0];
        },
        [Symbol.iterator]: () => out[Symbol.iterator](),
      };
    },
  };
  const env: Record<string, unknown> = {};
  for (const [binding, methods] of Object.entries(fakes)) {
    env[binding] = new Proxy(
      {},
      {
        get(_t, method) {
          if (method === "then" || typeof method !== "string") return undefined;
          const fn = methods[method];
          if (!fn) throw new Error(`${binding}.${method} has no fake in this test`);
          return async (...args: unknown[]) => {
            calls++;
            if (calls > limit) throw new Error(`more than ${limit} kernel calls in one plugin call`);
            return fn(...args);
          };
        },
      },
    );
  }
  return { ctx: { env, sql } as any, calls: () => calls, reset: () => void (calls = 0), db };
}

export async function loadCatalogWorker(name: string): Promise<{ actions: Record<string, (input: any, ctx: any) => Promise<any>> }> {
  const url = new URL(`../${CATALOG_DIR}/${name}/worker.ts`, import.meta.url).href;
  return (await import(url)).default;
}
