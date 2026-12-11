// The plugin supervisor: one SQLite Durable Object per installed plugin,
// addressed by plugin name. It holds the installed bundle and the record of
// applied migrations in its own database, which the plugin cannot read
// (spike point 3). Connected credentials are in the vault (vault.ts). It
// runs the plugin as facet "app" with only the stubs the plugin's scopes
// grant.
import { PLUGIN_LIMITS } from "./plugin-limits.ts";
import { DurableObject } from "cloudflare:workers";
import type { ApprovalStatus } from "../../contract/v0/types.ts";
import { validateSchema, type JsonSchema } from "../../contract/v0/jsonschema.ts";
import { bindingsFor, migrationFiles, roleMayRun, validateBundle, validateUpgrade, type Bundle, type Manifest, type UpgradeReport } from "../../contract/v0/validate.ts";
import { compilePlugin } from "./compile.ts";
import { errorMessage, sha256, type KernelEnv, type Refusal } from "./env.ts";
import { causeForHandler, type Cause, type StoredEvent } from "./events.ts";
import { register } from "./registry.ts";
import { callLimitMs, refusedCallError, STUB_CLASSES, type CallState, type StubProps } from "./stubs.ts";
import { releasePreview } from "./preview-cap.ts";
import { PREVIEW_STUB_CLASSES, PREVIEW_TTL_MS, previewEffects, previewName, previewOp, previewTables, type PreviewEffect } from "./preview.ts";
import { DESCRIBE_ENTRYPOINT, FACET_CLASS, WRAPPER_MODULE, wrapperSource, type ActionMeta, type FacetApi, type PluginShape } from "./wrapper.ts";

const FACET = "app";
export const COMPAT_DATE = "2026-11-25";

type InstalledRow = { name: string; version: string; bundle: string; hash: string; installed_at: string };

export type InstalledInfo = { name: string; version: string; hash: string; installedAt: string };

export type PreviewInfo = { previewId: string; createdBy: string; createdAt: string; expiresAt: string };

export type InstallOptions = {
  mode: "install" | "upgrade";
  // The owner agreed to what the upgrade report lists. Approving a
  // kernel.upgrade ticket is that consent.
  consent: boolean;
  // For an upgrade: the installed bundle hash the report was made against.
  // If another version was installed since, the consent does not cover it.
  fromHash?: string;
  // The migrations the bundle's code was written for, when that is not its
  // own migration list: a rollback keeps every applied migration but runs
  // older code (issue #27). Kept with the version for later rollbacks.
  codeMigrations?: string[];
};

export type InstallResult = { ok: true; name: string; version: string; hash: string; appliedMigrations: string[] } | Refusal;

// Order-independent hash of the whole bundle. The Worker Loader id uses it,
// so a change to the manifest alone (for example a dropped scope) also gets
// new code with a new env.
export async function bundleHash(bundle: Bundle): Promise<string> {
  const entries = Object.keys(bundle)
    .sort()
    .map((k) => [k, bundle[k]]);
  return sha256(JSON.stringify(entries));
}

const normalize = (s: string) => s.replace(/\r\n/g, "\n");

export class PluginSupervisor extends DurableObject<KernelEnv> {
  // Set only while install() runs, so the facet callback loads the new code.
  #next: WorkerStub | null = null;
  // Calls into the plugin that are running now, by call id, with the time
  // each one's stubs stop working (issue #23, #46). Every call (action, event
  // handler, cron, approvalDecided) gets stubs minted for it alone, carrying
  // its id; `stubs.ts admit` asks `callState` on every stub method, so a stub
  // the plugin kept after its call ended is refused, and so is any stub of a
  // call that has run past the call time limit (`callLimitMs`), even though
  // the call has not returned. The call itself is not aborted: it keeps
  // running until it settles, but can no longer reach the kernel.
  // In memory only: a restarted supervisor has no running calls.
  #calls = new Map<string, number>();

  callState(call: string): CallState {
    const deadline = this.#calls.get(call);
    if (deadline === undefined) return "ended";
    return Date.now() > deadline ? "overtime" : "running";
  }

  // A call that never settles would keep its entry until the supervisor
  // restarts (issue #48). Entries well past their deadline are dropped when a
  // new call starts; a dropped id reads "ended" and its stubs are still
  // refused, only the reason in the message changes from "run longer than the
  // limit" to "ended". The grace is the call limit itself, so an entry is
  // dropped only after it has been "overtime" for that long.
  #prune(): void {
    const cutoff = Date.now() - callLimitMs(this.env);
    for (const [id, deadline] of this.#calls) if (deadline < cutoff) this.#calls.delete(id);
  }

  // Runs `fn` as one call: its id is running from now until `fn` settles,
  // and its stubs work until the call time limit.
  async #call<T>(fn: (call: string) => Promise<T>): Promise<T> {
    const call = crypto.randomUUID();
    this.#prune();
    this.#calls.set(call, Date.now() + callLimitMs(this.env));
    try {
      return await fn(call);
    } finally {
      this.#calls.delete(call);
    }
  }

  constructor(ctx: DurableObjectState, env: KernelEnv) {
    super(ctx, env);
    this.#schema();
  }

  #schema(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS _os_install (id INTEGER PRIMARY KEY CHECK (id = 1), name TEXT NOT NULL, version TEXT NOT NULL, bundle TEXT NOT NULL, hash TEXT NOT NULL, installed_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS _os_migrations (name TEXT PRIMARY KEY, sha256 TEXT NOT NULL, applied_at TEXT NOT NULL);
      -- Issue #7: every version that was installed, so a rollback can restore
      -- its code. Backfilled from the current install.
      CREATE TABLE IF NOT EXISTS _os_versions (hash TEXT PRIMARY KEY, version TEXT NOT NULL, bundle TEXT NOT NULL, installed_at TEXT NOT NULL);
      INSERT OR IGNORE INTO _os_versions (hash, version, bundle, installed_at) SELECT hash, version, bundle, installed_at FROM _os_install;
      -- Issue #7: set only on a preview supervisor (preview.ts), before any
      -- code is loaded. Never set on a supervisor that holds an install.
      CREATE TABLE IF NOT EXISTS _os_preview (id INTEGER PRIMARY KEY CHECK (id = 1), preview_id TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
    `);
    // Issue #27: the migrations each kept version's code was written for.
    // NULL means the version's own migration list.
    const cols = new Set(this.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(_os_versions)").toArray().map((c) => c.name));
    if (!cols.has("code_migrations")) this.ctx.storage.sql.exec("ALTER TABLE _os_versions ADD COLUMN code_migrations TEXT");
  }

  #row(): InstalledRow | null {
    return this.ctx.storage.sql.exec<InstalledRow>("SELECT * FROM _os_install WHERE id = 1").toArray()[0] ?? null;
  }

  #preview(): PreviewInfo | null {
    const r = this.ctx.storage.sql.exec<{ preview_id: string; created_by: string; created_at: string; expires_at: string }>("SELECT * FROM _os_preview WHERE id = 1").toArray()[0];
    return r ? { previewId: r.preview_id, createdBy: r.created_by, createdAt: r.created_at, expiresAt: r.expires_at } : null;
  }

  // ---------------------------------------------------------------------------
  // Previews (preview.ts). Called on a supervisor named preview:<uuid> only.
  // ---------------------------------------------------------------------------

  // Marks this supervisor as a preview, then installs the bundle with the
  // preview stubs. Refused on a supervisor that already holds anything.
  async preview(bundle: Bundle, meta: { previewId: string; createdBy: string }): Promise<InstallResult & { expiresAt?: string }> {
    if (this.#row() || this.#preview()) return { ok: false, status: 409, error: "this supervisor is not empty; previews are single-use" };
    const now = Date.now();
    const expiresAt = new Date(now + PREVIEW_TTL_MS).toISOString();
    this.ctx.storage.sql.exec("INSERT INTO _os_preview (id, preview_id, created_by, created_at, expires_at) VALUES (1, ?, ?, ?, ?)", meta.previewId, meta.createdBy, new Date(now).toISOString(), expiresAt);
    previewTables(this.ctx.storage.sql);
    await this.ctx.storage.setAlarm(now + PREVIEW_TTL_MS);
    const r = await this.install(bundle, { mode: "install", consent: true });
    return r.ok ? { ...r, expiresAt } : r;
  }

  previewInfo(): PreviewInfo | null {
    return this.#preview();
  }

  // A preview stub's call, answered from the preview's own store. `call` is
  // the id of the call the stub was minted for; once it ended or ran past the
  // call time limit, refused.
  previewCall(binding: string, method: string, args: unknown[], call: string): unknown {
    const p = this.#preview();
    const row = this.#row();
    if (!p || !row) throw new Error("not a preview");
    const state = this.callState(call);
    if (state !== "running") throw refusedCallError(state, { plugin: row.name }, binding, method);
    return previewOp(this.ctx.storage.sql, row.name, binding, method, args);
  }

  previewEffects(afterSeq = 0): PreviewEffect[] {
    if (!this.#preview()) return [];
    return previewEffects(this.ctx.storage.sql, afterSeq);
  }

  // A preview deletes itself: the facet (its SQLite) and every table.
  async alarm(): Promise<void> {
    await this.disposePreview();
  }

  // `alarm` cannot be called over RPC, so the test route calls this.
  async disposePreview(): Promise<void> {
    const p = this.#preview();
    if (!p) return;
    // Frees the user's preview slot (preview-cap.ts).
    await releasePreview(this.env, p.previewId);
    this.ctx.facets.delete(FACET);
    await this.ctx.storage.deleteAll();
    this.#schema();
  }

  // ---------------------------------------------------------------------------
  // Kept versions (rollback, issue #7)
  // ---------------------------------------------------------------------------

  versions(): { version: string; hash: string; installedAt: string; current: boolean }[] {
    const current = this.#row()?.hash;
    return this.ctx.storage.sql
      .exec<{ hash: string; version: string; installed_at: string }>("SELECT hash, version, installed_at FROM _os_versions ORDER BY installed_at DESC, hash")
      .toArray()
      .map((r) => ({ version: r.version, hash: r.hash, installedAt: r.installed_at, current: r.hash === current }));
  }

  // The migrations a kept version's code was written for (issue #27).
  codeMigrations(hash: string): string[] | null {
    const r = this.ctx.storage.sql.exec<{ bundle: string; code_migrations: string | null }>("SELECT bundle, code_migrations FROM _os_versions WHERE hash = ?", hash).toArray()[0];
    if (!r) return null;
    return r.code_migrations !== null ? (JSON.parse(r.code_migrations) as string[]) : migrationFiles(JSON.parse(r.bundle) as Bundle);
  }

  // Every migration applied to the plugin's database, in order.
  appliedMigrations(): string[] {
    return this.ctx.storage.sql.exec<{ name: string }>("SELECT name FROM _os_migrations ORDER BY name").toArray().map((r) => r.name);
  }

  versionBundle(hash: string): Bundle | null {
    const r = this.ctx.storage.sql.exec<{ bundle: string }>("SELECT bundle FROM _os_versions WHERE hash = ?", hash).toArray()[0];
    return r ? (JSON.parse(r.bundle) as Bundle) : null;
  }

  installed(): (InstalledInfo & { bundle: Bundle }) | null {
    const row = this.#row();
    if (!row) return null;
    return { name: row.name, version: row.version, hash: row.hash, installedAt: row.installed_at, bundle: JSON.parse(row.bundle) as Bundle };
  }

  manifest(): Manifest | null {
    const row = this.#row();
    return row ? (JSON.parse((JSON.parse(row.bundle) as Bundle)["manifest.json"]) as Manifest) : null;
  }

  async state(): Promise<{ installed: InstalledInfo | null; migrations: { name: string; sha256: string; appliedAt: string }[]; facetTables: string[] | null }> {
    const row = this.#row();
    const migrations = this.ctx.storage.sql
      .exec<{ name: string; sha256: string; applied_at: string }>("SELECT * FROM _os_migrations ORDER BY name")
      .toArray()
      .map((m) => ({ name: m.name, sha256: m.sha256, appliedAt: m.applied_at }));
    return {
      installed: row ? { name: row.name, version: row.version, hash: row.hash, installedAt: row.installed_at } : null,
      migrations,
      facetTables: row ? await this.#facet().osTables() : null,
    };
  }

  // Installs or upgrades. Callers outside tests reach this only through an
  // approved kernel.install or kernel.upgrade ticket (approvals.ts).
  async install(bundle: Bundle, opts: InstallOptions): Promise<InstallResult> {
    let result: InstallResult | undefined;
    // No action runs while the code is being swapped.
    await this.ctx.blockConcurrencyWhile(async () => {
      try {
        result = await this.#install(bundle, opts);
      } catch (err) {
        result = { ok: false, status: 422, error: errorMessage(err) };
      }
    });
    return result!;
  }

  async #install(bundle: Bundle, opts: InstallOptions): Promise<InstallResult> {
    const current = this.#row();
    if (opts.mode === "install" && current) return { ok: false, status: 409, error: `plugin ${current.name} is already installed; send an upgrade` };
    if (opts.mode === "upgrade" && !current) return { ok: false, status: 409, error: "plugin is not installed" };
    if (current && opts.fromHash !== undefined && opts.fromHash !== current.hash) {
      return { ok: false, status: 409, error: "the installed version changed after this upgrade was requested; request it again" };
    }

    const report = current ? validateUpgrade(JSON.parse(current.bundle) as Bundle, bundle) : validateBundle(bundle);
    if (!report.ok || !report.manifest) return { ok: false, status: 422, error: "bundle is not valid", errors: report.errors };
    if (current && (report as UpgradeReport).needsConsent && !opts.consent) {
      return { ok: false, status: 409, error: "this upgrade adds scopes, hosts, credentials or subscriptions and needs the owner's consent" };
    }
    const manifest = report.manifest;

    const hash = await bundleHash(bundle);
    const worker = this.#worker(manifest, hash, bundle["worker.ts"]);
    // Compiles and loads the code; a syntax error or a bad default export
    // stops here, before anything changes.
    const shape = (await (worker.getEntrypoint(DESCRIBE_ENTRYPOINT) as unknown as { describe(): Promise<PluginShape> }).describe()) as PluginShape;
    const mismatch = shapeProblem(manifest, shape);
    if (mismatch) return { ok: false, status: 422, error: mismatch };

    const applied = new Set(this.ctx.storage.sql.exec<{ name: string }>("SELECT name FROM _os_migrations").toArray().map((r) => r.name));
    const pending = migrationFiles(bundle).filter((f) => !applied.has(f));

    // Swap the facet's code, migrate, and only then record the new version.
    // On failure the facet is aborted again so the next call loads the
    // installed (old) code; the migration transaction left the data as it was.
    this.ctx.facets.abort(FACET, new Error("plugin code replaced"));
    this.#next = worker;
    try {
      if (pending.length > 0) await this.#facet().osMigrate(pending.map((f) => bundle[f]));
    } catch (err) {
      this.#next = null;
      this.ctx.facets.abort(FACET, new Error("install failed"));
      return { ok: false, status: 422, error: `migration failed: ${errorMessage(err)}` };
    }
    this.#next = null;

    const now = new Date().toISOString();
    const hashes = await Promise.all(pending.map((f) => sha256(normalize(bundle[f]))));
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO _os_install (id, name, version, bundle, hash, installed_at) VALUES (1, ?, ?, ?, ?, ?)",
        manifest.name,
        manifest.version,
        JSON.stringify(bundle),
        hash,
        now,
      );
      pending.forEach((f, i) => this.ctx.storage.sql.exec("INSERT INTO _os_migrations (name, sha256, applied_at) VALUES (?, ?, ?)", f, hashes[i], now));
      this.ctx.storage.sql.exec(
        "INSERT OR IGNORE INTO _os_versions (hash, version, bundle, installed_at, code_migrations) VALUES (?, ?, ?, ?, ?)",
        hash,
        manifest.version,
        JSON.stringify(bundle),
        now,
        opts.codeMigrations ? JSON.stringify(opts.codeMigrations) : null,
      );
    });
    // A preview is never registered: it is not installed, gets no events or
    // crons, and is not listed (preview.ts).
    if (this.#preview()) return { ok: true, name: manifest.name, version: manifest.version, hash, appliedMigrations: pending };
    // The D1 read copy. If this write fails the install stands (the
    // supervisor is the source of truth); the next install or upgrade
    // rewrites the entry.
    try {
      await register(this.env, manifest, now);
    } catch (err) {
      console.error(`plugin registry update failed for ${manifest.name}: ${errorMessage(err)}`);
    }
    return { ok: true, name: manifest.name, version: manifest.version, hash, appliedMigrations: pending };
  }

  // Runs one manifest action. Only names listed in the manifest reach the
  // facet, and the input is checked against the action's inputSchema here,
  // in the kernel, before plugin code sees it.
  // `cause` is set for a workflow step whose run an event handler started: the
  // action then gets stubs that carry the causation chain (events.ts).
  // `startedBy` (workflow steps only, issue #165): the user whose action
  // started the run; it fills run_by on gated sends and nothing else.
  async callAction(action: string, input: unknown, meta: Omit<ActionMeta, "plugin">, cause: Cause | null = null, startedBy: string | null = null): Promise<{ ok: true; result: unknown } | Refusal> {
    const row = this.#row();
    if (!row) return { ok: false, status: 409, error: "plugin is not installed" };
    const manifest = JSON.parse((JSON.parse(row.bundle) as Bundle)["manifest.json"]) as Manifest;
    const def = manifest.actions.find((a) => a.name === action);
    if (!def) return { ok: false, status: 404, error: `plugin ${manifest.name} has no action ${action}` };
    // Contract 0.3 per-action roles (issue #22) govern people: a run from the
    // shell or an AI client needs a signed-in user whose role the action
    // lists. Workflow steps, events, crons and approvals run no person's
    // command, so roles do not apply to them.
    if ((meta.origin === "ui" || meta.origin === "mcp") && def.roles !== undefined && !(meta.actor && roleMayRun(def, meta.actor.role))) {
      return { ok: false, status: 403, error: `action ${action} of plugin ${manifest.name} may be run only by: ${def.roles.join(", ")}` };
    }
    const errors = validateSchema(def.inputSchema as JsonSchema, input);
    if (errors.length > 0) return { ok: false, status: 400, error: "input does not match the action's inputSchema", errors };
    // An action a person runs gets stubs that know who ran it, so a sign-off
    // the action asks for records that person as requester and they cannot
    // approve it themselves (issue #27). Kernel-known, never from the input.
    const actor = meta.actor?.userId ?? null;
    const result = await this.#call((call) => this.#facet().osAction(action, input, { ...meta, plugin: { name: manifest.name, version: manifest.version } }, this.#stubs(manifest, call, cause, actor, startedBy)));
    return { ok: true, result };
  }

  // Delivers one event to the plugin's `events` handler, if the installed
  // manifest still subscribes to it. Called by EventWorkflow.
  // The handler gets stubs that carry the event's chain plus this plugin, so
  // whatever it emits or writes is one hop further (events.ts).
  async deliverEvent(stored: StoredEvent): Promise<{ delivered: boolean }> {
    const m = this.manifest();
    const event = stored.event;
    if (!m || !(m.events?.subscribes ?? []).includes(event.type)) return { delivered: false };
    if (stored.chain.includes(m.name)) return { delivered: false };
    await this.#call((call) => this.#facet().osEvent(event.type, event, { origin: "event", plugin: { name: m.name, version: m.version } }, this.#stubs(m, call, causeForHandler(stored, m.name))));
    return { delivered: true };
  }

  // Runs one manifest cron. Called by the Worker's scheduled handler.
  async runCron(name: string): Promise<void> {
    const m = this.manifest();
    if (!m) throw new Error("plugin is not installed");
    if (!(m.crons ?? []).some((c) => c.name === name)) throw new Error(`plugin ${m.name} has no cron ${name}`);
    await this.#call((call) => this.#facet().osCron(name, { origin: "cron", plugin: { name: m.name, version: m.version } }, this.#stubs(m, call)));
  }

  // Tells the plugin a ticket it caused was decided or expired. Returns
  // false when the plugin has no approvalDecided handler.
  async approvalDecided(status: ApprovalStatus): Promise<boolean> {
    const m = this.manifest();
    if (!m) return false;
    return this.#call((call) => this.#facet().osApprovalDecided(status, { origin: "approval", plugin: { name: m.name, version: m.version } }, this.#stubs(m, call)));
  }

  #facet(): FacetApi {
    return this.ctx.facets.get(FACET, async () => {
      let worker = this.#next;
      if (!worker) {
        const row = this.#row();
        if (!row) throw new Error("plugin is not installed");
        const bundle = JSON.parse(row.bundle) as Bundle;
        worker = this.#worker(JSON.parse(bundle["manifest.json"]) as Manifest, row.hash, bundle["worker.ts"]);
      }
      return { class: worker.getDurableObjectClass(FACET_CLASS, { limits: { ...PLUGIN_LIMITS } }) };
    }) as unknown as FacetApi;
  }

  // The Dynamic Worker for one bundle version: compiled worker.ts plus the
  // kernel wrapper, and no network. Its own env is empty: the stubs are
  // minted per call and passed with the call (issue #23), so there is no
  // long-lived stub in the plugin's isolate to keep or to reach with
  // `import { env } from "cloudflare:workers"`.
  #worker(manifest: Manifest, hash: string, source: string): WorkerStub {
    // A preview has its own loader id namespace, so a real install of the
    // same bundle never reuses the preview's Worker and its preview stubs.
    const p = this.#preview();
    const id = p ? `${previewName(p.previewId)}:${hash}` : `plugin:${manifest.name}:${hash}`;
    return this.env.LOADER.get(id, async () => {
      const { mainModule, modules } = await compilePlugin(source);
      if (Object.hasOwn(modules, WRAPPER_MODULE)) throw new Error(`module name ${WRAPPER_MODULE} is reserved`);
      return {
        compatibilityDate: COMPAT_DATE,
        mainModule: WRAPPER_MODULE,
        modules: { ...modules, [WRAPPER_MODULE]: wrapperSource(mainModule) },
        env: {},
        globalOutbound: null,
        limits: { ...PLUGIN_LIMITS },
      };
    });
  }

  // One stub per granted binding, carrying the methods of the granted scopes
  // in its props. Props are set here and never visible to the plugin. `call`
  // is the running call the stubs belong to (see #calls).
  #stubs(manifest: Manifest, call: string, cause: Cause | null = null, actor: string | null = null, startedBy: string | null = null): Record<string, unknown> {
    const loopback = this.ctx.exports as unknown as Record<string, (opts: { props: StubProps & { preview?: string } }) => unknown>;
    const env: Record<string, unknown> = {};
    // A preview gets the preview stubs, which only touch its own store.
    const p = this.#preview();
    const classes = p ? PREVIEW_STUB_CLASSES : STUB_CLASSES;
    for (const [binding, methods] of Object.entries(bindingsFor(manifest.scopes))) {
      const cls = classes[binding];
      if (!cls) throw new Error(`no kernel stub for binding ${binding}`);
      env[binding] = loopback[cls]({
        props: {
          plugin: manifest.name,
          methods,
          http: manifest.http ?? null,
          emits: (manifest.events?.emits ?? []).map((e) => e.type),
          workflows: (manifest.workflows ?? []) as StubProps["workflows"],
          emitSchemas: Object.fromEntries((manifest.events?.emits ?? []).filter((e) => e.payloadSchema !== undefined).map((e) => [e.type, e.payloadSchema])),
          cause,
          actor,
          ...(startedBy ? { startedBy } : {}),
          call,
          ...(p ? { preview: previewName(p.previewId) } : {}),
        },
      });
    }
    return env;
  }
}

// The validator cannot see the compiled module, so the loader checks that
// worker.ts handles exactly the manifest's actions (contract section 12).
function shapeProblem(manifest: Manifest, shape: PluginShape): string | null {
  if (!shape.isObject || shape.actions === null) return "worker.ts must default-export an object with an `actions` object";
  const declared = manifest.actions.map((a) => a.name).sort();
  const missing = declared.filter((a) => !shape.actions!.includes(a));
  const extra = shape.actions.filter((a) => !declared.includes(a));
  if (missing.length > 0) return `worker.ts has no handler for manifest actions: ${missing.join(", ")}`;
  if (extra.length > 0) return `worker.ts has handlers the manifest does not declare: ${extra.join(", ")}`;
  const subs = [...(manifest.events?.subscribes ?? [])].sort();
  const events = shape.events ?? [];
  if (subs.join(",") !== [...events].sort().join(",")) return `worker.ts events handlers (${events.join(", ")}) do not match events.subscribes (${subs.join(", ")})`;
  const crons = (manifest.crons ?? []).map((c) => c.name).sort();
  const cronHandlers = shape.crons ?? [];
  if (crons.join(",") !== [...cronHandlers].sort().join(",")) return `worker.ts crons handlers (${cronHandlers.join(", ")}) do not match manifest crons (${crons.join(", ")})`;
  return null;
}
