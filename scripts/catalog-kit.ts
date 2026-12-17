// The kit a catalog plugin's own tests use (catalog/<name>/tests/*.test.ts,
// issue #343, docs/catalog.md). It is scripts/plugin-test-kit.ts with the
// bundle read from catalog/<name>/ the way the release reads it
// (scripts/catalog.ts), plus the catalog's own paths: the install an Owner
// asks for on the Catalog tab, approved in the inbox, and a preview over MCP
// as an AI client makes one. A catalog plugin is tested through the same
// kernel API as any plugin: it may use nothing a generated plugin couldn't.
import assert from "node:assert/strict";
import { join } from "node:path";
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

  // The install an Owner asks for from the Catalog tab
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
    return r.value as { previewId: string; plugin: string; version: { text: string }; appliedMigrations: string[]; ui: { id: string; components: unknown[] }[]; effects: unknown };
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
