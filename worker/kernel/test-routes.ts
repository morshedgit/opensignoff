// Test-only HTTP routes for the loader, mounted under /test. They have no
// authentication, so index.ts serves them only when SPIKE_ROUTES is "1" (set
// by scripts/harness.ts, never in wrangler.jsonc). The real kernel API (MCP
// server, shell, approver UI with auth) is later work; these routes call the
// same kernel functions it will call.
import { Hono } from "hono";
import { effectiveScopes, SCOPES, validateBundle, validateUpgrade, type Bundle, type Manifest } from "../../contract/v0/validate.ts";
import type { ApprovalItem } from "../../contract/v0/types.ts";
import { approvalQueue, decideApproval } from "./approvals.ts";
import { plugins, type KernelEnv, type Refusal } from "./env.ts";
import { fakeCore } from "./fake-core.ts";

const app = new Hono<{ Bindings: KernelEnv }>();

const refuse = (r: Refusal) => Response.json({ error: r.error, ...(r.errors ? { errors: r.errors } : {}) }, { status: r.status });

const isBundle = (b: unknown): b is Bundle => typeof b === "object" && b !== null && Object.values(b).every((v) => typeof v === "string");

// What the approver sees for an install or upgrade: the consent text of every
// scope, the hosts, and the real files (CLAUDE.md risk 3: the real diff).
function installItems(manifest: Manifest, bundle: Bundle): ApprovalItem[] {
  const items: ApprovalItem[] = effectiveScopes(manifest.scopes).map((name) => {
    const s = SCOPES.find((x) => x.name === name)!;
    return { kind: "text", label: `Permission: ${s.title}`, text: s.consent };
  });
  if (manifest.http) items.push({ kind: "text", label: "Websites", text: manifest.http.allowedHosts.join("\n") });
  for (const file of Object.keys(bundle).sort()) items.push({ kind: "text", label: file, text: bundle[file] });
  return items;
}

app.post("/plugins/install", async (c) => {
  const { bundle } = await c.req.json<{ bundle: unknown }>();
  if (!isBundle(bundle)) return c.json({ error: "bundle must map paths to file text" }, 400);
  // The contract validator, running in the kernel Worker.
  const report = validateBundle(bundle);
  if (!report.ok || !report.manifest) return c.json({ error: "bundle is not valid", errors: report.errors }, 422);
  const manifest = report.manifest as Manifest & { displayName?: string };
  if (await plugins(c.env, manifest.name).installed()) return c.json({ error: `plugin ${manifest.name} is already installed; send an upgrade` }, 409);
  // Nothing is compiled, loaded or migrated until the ticket is approved.
  const ticket = await approvalQueue(c.env).create({
    plugin: manifest.name,
    scope: "kernel.install",
    title: `Install ${manifest.displayName ?? manifest.name} ${manifest.version}`,
    request: { bundle, items: installItems(manifest, bundle) },
  });
  return c.json({ ticket }, 202);
});

app.post("/plugins/:name/upgrade", async (c) => {
  const { bundle } = await c.req.json<{ bundle: unknown }>();
  if (!isBundle(bundle)) return c.json({ error: "bundle must map paths to file text" }, 400);
  const current = await plugins(c.env, c.req.param("name")).installed();
  if (!current) return c.json({ error: "plugin is not installed" }, 404);
  const full = validateUpgrade(current.bundle, bundle);
  if (!full.ok || !full.manifest) return c.json({ error: "upgrade is not valid", errors: full.errors }, 422);
  const { ok: _ok, errors: _errors, manifest, ...report } = full;
  const ticket = await approvalQueue(c.env).create({
    plugin: current.name,
    scope: "kernel.upgrade",
    title: `Upgrade ${current.name} ${current.version} to ${manifest.version}${report.needsConsent ? " (new permissions)" : ""}`,
    request: { bundle, fromHash: current.hash, fromVersion: current.version, report, items: installItems(manifest, bundle) },
  });
  return c.json({ ticket, report }, 202);
});

// Calls the supervisor directly, skipping the queue, to test its own consent
// guard. Test-only.
app.post("/plugins/:name/swap", async (c) => {
  const { bundle, consent = false } = await c.req.json<{ bundle: Bundle; consent?: boolean }>();
  const r = await plugins(c.env, c.req.param("name")).install(bundle, { mode: "upgrade", consent });
  return r.ok ? c.json(r) : refuse(r);
});

app.post("/plugins/:name/actions/:action", async (c) => {
  const { input = {} } = await c.req.json<{ input?: unknown }>();
  const r = await plugins(c.env, c.req.param("name")).callAction(c.req.param("action"), input, { origin: "ui" });
  return r.ok ? c.json({ result: r.result ?? null }) : refuse(r);
});

app.post("/plugins/:name/credentials", async (c) => {
  const { name, secret } = await c.req.json<{ name: string; secret: string }>();
  if (typeof name !== "string" || typeof secret !== "string") return c.json({ error: "name and secret are required" }, 400);
  await plugins(c.env, c.req.param("name")).setCredential(name, secret);
  return c.json({ ok: true });
});

app.get("/plugins/:name/state", async (c) => c.json(await plugins(c.env, c.req.param("name")).state()));

app.get("/approvals", async (c) => {
  const plugin = c.req.query("plugin");
  return c.json({ approvals: await approvalQueue(c.env).list(plugin ? { plugin } : {}) });
});

app.get("/approvals/:id", async (c) => {
  const a = await approvalQueue(c.env).get(c.req.param("id"));
  return a ? c.json(a) : c.json({ error: "no such approval" }, 404);
});

for (const decision of ["approve", "reject"] as const) {
  app.post(`/approvals/:id/${decision}`, async (c) => {
    const { userId, comment } = await c.req.json<{ userId: string; comment?: string }>();
    if (typeof userId !== "string" || userId === "") return c.json({ error: "userId is required" }, 400);
    const r = await decideApproval(c.env, c.req.param("id"), decision === "approve" ? "approved" : "rejected", { userId }, comment);
    return c.json({ approval: r.approval }, r.status);
  });
}

app.get("/fake-core/log", async (c) => c.json({ entries: await fakeCore(c.env).log(c.req.query("plugin")) }));

export default app;
