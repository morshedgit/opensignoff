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
import { bindingsFor, effectiveScopes, experienceFile, KIT_FILE, KIT_PARTS_FILE, migrationFiles, roleMayRun, validateBundle, validateUpgrade, type Bundle, type ExperienceDecl, type Manifest, type UpgradeReport } from "../../contract/v0/validate.ts";
import { CallWindow, channelRefusal, EXPERIENCE_OPS, fileSaveRefusal, readOnlyBindings, type ChannelCall } from "./experience.ts";
import { contactInputOf, saveContactByUser } from "./contact-save.ts";
import { AddressKept, ContactUnknown } from "./crm.ts";
import type { Role } from "./identity.ts";
import { bundleIcon } from "../../contract/v0/icon.ts";
import { compilePlugin, type Compiled } from "./compile.ts";
import { errorMessage, publicOrigin, sha256, type KernelEnv, type Refusal } from "./env.ts";
import { causeForHandler, mayReceiveNow, pluginLog, type Cause, type StoredEvent } from "./events.ts";
import { forgetKeptData, KEEP_DATA_DAYS, register } from "./registry.ts";
import { activateOnInstall } from "./appearance.ts";
import { clearLeftoverFields, declaredFields, deleteFieldValuesOf } from "./contact-fields.ts";
import { clearLeftoverFileFields, declaredFileFields, deleteFileFieldValuesOf } from "./file-fields.ts";
import { deletePluginThings, getThings } from "./store.ts";
import { actionInputProblems, withoutEmptyInputs } from "./kinds.ts";
import { getFile, notRasterImages, notRasterMessage } from "./media.ts";
import { mountsOf } from "./mounts.ts";
import { getContact } from "./crm.ts";
import { answerOf, type InboundOutcome } from "./inbound-answer.ts";
import type { InboundRequest } from "../../contract/v0/types.ts";
import { callLimitMs, consentCallerOf, refusedCallError, STUB_CLASSES, type CallState, type ConsentCaller, type StubProps } from "./stubs.ts";
import { releasePreview } from "./preview-cap.ts";
import { migrateDurable, rebuildTable, tableColumns, type DurableMigration } from "./durable-schema.ts";
import { PREVIEW_MADE_ID, PREVIEW_STUB_CLASSES, previewContactExists, previewFileExists, PREVIEW_TTL_MS, previewEffects, previewName, previewOp, previewTables, type PreviewEffect } from "./preview.ts";
import { DESCRIBE_ENTRYPOINT, FACET_CLASS, WRAPPER_MODULE, WRAPPER_VERSION, wrapperSource, type ActionMeta, type DumpPage, type FacetApi, type PluginShape, type SchemaRow } from "./wrapper.ts";

const FACET = "app";
// Issue #351: the handlers of a backup destination, sorted.
export const BACKUP_HANDLERS = ["delete", "get", "list", "put"] as const;

// What a backup keeps of a supervisor: its install, kept versions, applied
// migrations and the record of an uninstall that keeps the data. Never the
// compiled code (a restore compiles again) or a preview.
export type SupervisorState = {
  install: { name: string; version: string; bundle: string; hash: string; installed_at: string } | null;
  versions: { hash: string; version: string; bundle: string; installed_at: string; code_migrations: string | null }[];
  migrations: { name: string; sha256: string; applied_at: string }[];
  uninstalled: { name: string; version: string; hash: string; uninstalled_at: string; delete_after: string } | null;
};
export const COMPAT_DATE = "2026-11-25";

// Issue #425: why a plugin's state from a backup may not be put back, or
// null. Each bundle it holds (the install and every kept version) must pass
// the validator an install uses, name this plugin, have the version its
// record says, and hash to the hash it is kept under; the install's hash
// must be one of the versions. The dry run asks the same, so a restore over
// this workspace never empties it for a bundle it would refuse.
export async function restoredPluginProblem(name: string, state: SupervisorState): Promise<string | null> {
  const records: { what: string; version: string; bundle: string; hash: string }[] = [...(state.install ? [{ what: "its installed version", ...state.install }] : []), ...state.versions.map((v) => ({ what: `its kept version ${v.version}`, ...v }))];
  for (const r of records) {
    let bundle: unknown;
    try {
      bundle = JSON.parse(r.bundle);
    } catch {
      return `${r.what} is not a plugin bundle`;
    }
    if (!bundle || typeof bundle !== "object" || Array.isArray(bundle) || !Object.values(bundle).every((v) => typeof v === "string")) return `${r.what} is not a plugin bundle`;
    const report = validateBundle(bundle as Bundle);
    if (!report.ok || !report.manifest) return `${r.what} does not pass the checks an install makes: ${report.errors.slice(0, 3).map((e) => `${e.file ? `${e.file}: ` : ""}${e.message}`).join("; ")}`;
    if (report.manifest.name !== name) return `${r.what} is a bundle of another plugin (${report.manifest.name})`;
    if (report.manifest.version !== r.version) return `${r.what} says version ${r.version}, and its bundle is version ${report.manifest.version}`;
    if ((await bundleHash(bundle as Bundle)) !== r.hash) return `${r.what} is not the bundle its record names (its hash differs)`;
  }
  if (state.install && !state.versions.some((v) => v.hash === state.install!.hash)) return "its installed version is not among its kept versions";
  if (state.install && state.install.name !== name) return `its install record names another plugin (${state.install.name})`;
  if (state.uninstalled && state.uninstalled.name !== name) return `its kept data names another plugin (${state.uninstalled.name})`;
  return null;
}

// Issue #394: the supervisor's own tables, versioned (durable-schema.ts).
// Migration 1 brings any older shape to this one, by name (#27's
// code_migrations among what an older one may lack). A later change is a new
// migration at the end, never an ALTER when a column is missing.
//   _os_versions (issue #7): every version that was installed, so a rollback
//     can restore its code; backfilled from the current install.
//     code_migrations (#27): the migrations its code was written for; NULL
//     means the version's own list.
//   _os_preview (issue #7): set only on a preview supervisor (preview.ts).
//   _os_uninstalled (issue #166): set while an uninstalled plugin's database
//     is kept; never while _os_install has a row.
//   _os_code (issue #266): the installed version's compiled worker.ts.
const SUPERVISOR_TABLES: [string, string][] = [
  ["_os_install", "id INTEGER PRIMARY KEY CHECK (id = 1), name TEXT NOT NULL, version TEXT NOT NULL, bundle TEXT NOT NULL, hash TEXT NOT NULL, installed_at TEXT NOT NULL"],
  ["_os_migrations", "name TEXT PRIMARY KEY, sha256 TEXT NOT NULL, applied_at TEXT NOT NULL"],
  ["_os_versions", "hash TEXT PRIMARY KEY, version TEXT NOT NULL, bundle TEXT NOT NULL, installed_at TEXT NOT NULL, code_migrations TEXT"],
  ["_os_preview", "id INTEGER PRIMARY KEY CHECK (id = 1), preview_id TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL"],
  ["_os_code", "id INTEGER PRIMARY KEY CHECK (id = 1), hash TEXT NOT NULL, code TEXT NOT NULL"],
  ["_os_uninstalled", "id INTEGER PRIMARY KEY CHECK (id = 1), name TEXT NOT NULL, version TEXT NOT NULL, hash TEXT NOT NULL, uninstalled_at TEXT NOT NULL, delete_after TEXT NOT NULL"],
];
const SUPERVISOR_MIGRATIONS: readonly DurableMigration[] = [
  (sql) => {
    for (const [table, columns] of SUPERVISOR_TABLES) rebuildTable(sql, table, columns);
  },
];
export const SUPERVISOR_SCHEMA_VERSION = SUPERVISOR_MIGRATIONS.length;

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
  // A new install over the kept database of an uninstalled plugin of the
  // same name (issue #166): take that data over, or delete it and start
  // with an empty database. Required when there is kept data.
  keptData?: "restore" | "clean";
};

// The database an uninstalled plugin left behind (issue #166).
export type KeptData = { name: string; version: string; hash: string; uninstalledAt: string; deleteAfter: string };

// One plugin call's time inside the supervisor, in milliseconds (issue #266):
// reading the installed row and manifest, minting the stubs, and the facet
// call (starting the sandbox when cold, then the handler). `handler` is read
// inside the sandbox; `cold` says this call started the sandbox. `compile` is
// set only when this call compiled code: the first start of a version
// installed before compiled code was stored with it (#facet).
export type CallTiming = { supervisor: number; read: number; stubs: number; facet: number; handler: number; cold: boolean; compile?: number };

// A query that threw is status 500, with the error's message.
export type QueryResult = { ok: true; result: unknown; timing: CallTiming } | Refusal | { ok: false; status: 500; error: string; errors?: undefined };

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
  // Server timing (issue #266): how many times the facet was started, so a
  // call can tell whether it started the sandbox. And how many times this
  // supervisor compiled code and for how long: an install, or the first
  // start of a version stored without its code (a test reads the count).
  // In memory only.
  #starts = 0;
  #compiles = 0;
  #compileMs = 0;

  // Test-only (issue #266): forgets the stored compiled code, as for a
  // version installed before it was kept, and makes the next call cold.
  dropCodeForTest(): void {
    this.ctx.storage.sql.exec("DELETE FROM _os_code");
    this.coolForTest();
  }

  compilesForTest(): number {
    return this.#compiles;
  }

  // Test-only (issue #166): registers a call that never settles and returns
  // its id, so a test can read its state across an uninstall.
  openCallForTest(): string {
    const call = crypto.randomUUID();
    this.#calls.set(call, Date.now() + callLimitMs(this.env));
    return call;
  }

  // Test-only (issue #266): the next call starts cold, as after Cloudflare
  // evicted the sandbox. The facet is stopped and the loader id gets a salt,
  // so the loader has no isolate for it and runs its code callback again.
  #salt = "";
  coolForTest(): void {
    this.#salt = `:${crypto.randomUUID()}`;
    this.ctx.facets.abort(FACET, new Error("cooled for a test"));
  }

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
    migrateDurable(this.ctx.storage, SUPERVISOR_MIGRATIONS);
    // Issue #7: the current install among the versions, on every start.
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO _os_versions (hash, version, bundle, installed_at) SELECT hash, version, bundle, installed_at FROM _os_install");
  }

  // Test-only (issue #394): the tables as a supervisor before #394 may have
  // them (no schema version, _os_versions without #27's code_migrations),
  // then a restart, so the constructor migrates them with the data in them.
  oldShapeForTest(): void {
    this.ctx.storage.sql.exec("DROP TABLE _os_schema");
    this.ctx.storage.sql.exec("ALTER TABLE _os_versions DROP COLUMN code_migrations");
    this.ctx.abort("restart for test");
  }
  durableSchemaForTest(): { version: number; versionsCols: string[] } {
    const sql = this.ctx.storage.sql;
    return { version: sql.exec<{ version: number }>("SELECT version FROM _os_schema WHERE id = 1").one().version, versionsCols: tableColumns(sql, "_os_versions") };
  }

  // The installed version's parsed manifest and the parts of every stub's
  // props that come from it, kept in memory per version (issue #266), so a
  // call reads only the small head of the install row (which is what makes
  // an uninstall or an upgrade take effect) and parses nothing.
  #loaded: Loaded | null = null;

  #current(): Loaded | null {
    const head = this.ctx.storage.sql.exec<{ hash: string }>("SELECT hash FROM _os_install WHERE id = 1").toArray()[0];
    if (!head) return null;
    if (this.#loaded?.hash === head.hash) return this.#loaded;
    const row = this.#row()!;
    const bundle = JSON.parse(row.bundle) as Bundle;
    const manifest = JSON.parse(bundle["manifest.json"]) as Manifest;
    this.#loaded = {
      hash: row.hash,
      manifest,
      base: stubBase(manifest),
      bindings: new Map(),
      page: { name: row.name, version: row.version, displayName: (manifest as { displayName?: string }).displayName ?? row.name, scopes: manifest.scopes, icon: bundleIcon(bundle)?.contentType ?? null, ui: JSON.parse(bundle["ui.json"]) },
      kit: manifest.kit !== undefined && typeof bundle[KIT_FILE] === "string" ? { css: bundle[KIT_FILE], parts: bundle[KIT_PARTS_FILE] ?? null } : null,
    };
    return this.#loaded;
  }

  #row(): InstalledRow | null {
    return this.ctx.storage.sql.exec<InstalledRow>("SELECT * FROM _os_install WHERE id = 1").toArray()[0] ?? null;
  }

  // The kept version of an uninstalled plugin, as an install row, for the
  // facet's code only (issue #351).
  #keptRow(): InstalledRow | null {
    const k = this.#kept();
    if (!k) return null;
    const v = this.ctx.storage.sql.exec<{ bundle: string; installed_at: string }>("SELECT bundle, installed_at FROM _os_versions WHERE hash = ?", k.hash).toArray()[0];
    return v ? { name: k.name, version: k.version, bundle: v.bundle, hash: k.hash, installed_at: v.installed_at } : null;
  }

  #kept(): KeptData | null {
    const r = this.ctx.storage.sql
      .exec<{ name: string; version: string; hash: string; uninstalled_at: string; delete_after: string }>("SELECT * FROM _os_uninstalled WHERE id = 1")
      .toArray()[0];
    return r ? { name: r.name, version: r.version, hash: r.hash, uninstalledAt: r.uninstalled_at, deleteAfter: r.delete_after } : null;
  }

  // Deletes the plugin's database (the facet), its migration record and its
  // kept versions: everything this supervisor holds.
  // `name`: the plugin whose data this is. Its contact field values (issue
  // #168) are kept and deleted with its database; a failure there leaves
  // values no one reads (contact-fields.ts) and the next install of the name
  // deletes them.
  async #purge(name: string): Promise<void> {
    try {
      await deleteFieldValuesOf(this.env, name);
    } catch (err) {
      console.error(`could not delete the contact field values of ${name}: ${errorMessage(err)}`);
    }
    // Its file field values too (issue #295).
    try {
      await deleteFileFieldValuesOf(this.env, name);
    } catch (err) {
      console.error(`could not delete the file field values of ${name}: ${errorMessage(err)}`);
    }
    // The things of its kinds in the store go with its data.
    try {
      await deletePluginThings(this.env, name);
    } catch (err) {
      console.error(`could not delete the things of ${name}: ${errorMessage(err)}`);
    }
    this.ctx.facets.delete(FACET);
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.#schema();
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
    const m = this.#current()?.manifest;
    if (!p || !m) throw new Error("not a preview");
    const state = this.callState(call);
    if (state !== "running") throw refusedCallError(state, { plugin: m.name }, binding, method);
    return previewOp(this.ctx.storage.sql, m.name, binding, method, args, declaredFields(m), m.scopes, declaredFileFields(m));
  }

  previewEffects(afterSeq = 0): PreviewEffect[] {
    if (!this.#preview()) return [];
    return previewEffects(this.ctx.storage.sql, afterSeq);
  }

  // A preview deletes itself: the facet (its SQLite) and every table. An
  // uninstalled plugin's kept database is deleted once its time is up
  // (issue #166); the checks are made again here, so a stale alarm after a
  // reinstall deletes nothing.
  async alarm(): Promise<void> {
    if (this.#preview()) return this.disposePreview();
    const kept = this.#kept();
    if (!kept || this.#row()) return;
    if (Date.parse(kept.deleteAfter) > Date.now()) {
      await this.ctx.storage.setAlarm(Date.parse(kept.deleteAfter));
      return;
    }
    await this.#purge(kept.name);
    try {
      await forgetKeptData(this.env, kept.name);
      await pluginLog(this.env, kept.name, "plugin.data-deleted", `The kept database of plugin ${kept.name} ${kept.version} was deleted: it had been kept for ${KEEP_DATA_DAYS} days after the uninstall.`, { version: kept.version });
    } catch (err) {
      console.error(`could not record the deletion of the kept data of ${kept.name}: ${errorMessage(err)}`);
    }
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
  // Uninstall (issue #166)
  // ---------------------------------------------------------------------------

  // The kept database of an uninstalled plugin, or null.
  keptData(): KeptData | null {
    return this.#row() ? null : this.#kept();
  }

  // Applied migrations whose file the bundle lacks or changed: a restore of
  // the kept database under this bundle would run code against tables it was
  // not written for. Empty means the bundle can take the kept data over.
  async restoreProblems(bundle: Bundle): Promise<string[]> {
    const applied = this.ctx.storage.sql.exec<{ name: string; sha256: string }>("SELECT name, sha256 FROM _os_migrations ORDER BY name").toArray();
    const out: string[] = [];
    for (const m of applied) {
      const text = bundle[m.name];
      if (text === undefined) out.push(`${m.name} was applied to the kept database and is missing from this bundle`);
      else if ((await sha256(normalize(text))) !== m.sha256) out.push(`${m.name} differs from the migration applied to the kept database`);
    }
    return out;
  }

  // Stops the plugin: removes the install row, so no action, event handler,
  // cron, approvalDecided call or workflow step reaches its code again, ends
  // every running call (their stubs are refused from now on) and unloads the
  // code. Its database is kept until `keepUntil` (the alarm deletes it then)
  // or deleted now. Called only by the performer of an approved
  // kernel.uninstall ticket (uninstall.ts). `fromHash`: the version the
  // ticket was made against; if another version was installed since, refused.
  async uninstall(opts: { fromHash: string; deleteData: boolean; keepUntil: string }): Promise<{ ok: true; name: string; version: string; dataKeptUntil: string | null } | Refusal> {
    let result: { ok: true; name: string; version: string; dataKeptUntil: string | null } | Refusal = { ok: false, status: 409, error: "plugin is not installed" };
    await this.ctx.blockConcurrencyWhile(async () => {
      if (this.#preview()) {
        result = { ok: false, status: 409, error: "a preview cannot be uninstalled" };
        return;
      }
      const row = this.#row();
      if (!row) return;
      if (row.hash !== opts.fromHash) {
        result = { ok: false, status: 409, error: "the installed version changed after this uninstall was requested; request it again" };
        return;
      }
      this.#calls.clear();
      this.ctx.facets.abort(FACET, new Error("plugin uninstalled"));
      if (opts.deleteData) {
        await this.#purge(row.name);
        result = { ok: true, name: row.name, version: row.version, dataKeptUntil: null };
        return;
      }
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec("DELETE FROM _os_install WHERE id = 1");
        this.ctx.storage.sql.exec("DELETE FROM _os_code");
        this.ctx.storage.sql.exec(
          "INSERT OR REPLACE INTO _os_uninstalled (id, name, version, hash, uninstalled_at, delete_after) VALUES (1, ?, ?, ?, ?, ?)",
          row.name,
          row.version,
          row.hash,
          new Date().toISOString(),
          opts.keepUntil,
        );
      });
      await this.ctx.storage.setAlarm(Date.parse(opts.keepUntil));
      result = { ok: true, name: row.name, version: row.version, dataKeptUntil: opts.keepUntil };
    });
    return result;
  }

  // Deletes a kept database now (an Owner's request, issue #166). Refused
  // while the plugin is installed.
  async deleteKeptData(): Promise<KeptData | null> {
    let kept: KeptData | null = null;
    await this.ctx.blockConcurrencyWhile(async () => {
      kept = this.#row() ? null : this.#kept();
      if (kept) await this.#purge(kept.name);
    });
    return kept;
  }

  // Test routes only: moves the kept data's delete time to now and runs the
  // alarm, as Cloudflare would at that time.
  async expireKeptDataForTest(): Promise<void> {
    this.ctx.storage.sql.exec("UPDATE _os_uninstalled SET delete_after = ?", new Date(Date.now() - 1000).toISOString());
    await this.alarm();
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
    return this.#current()?.manifest ?? null;
  }

  // The installed version's ui.json and the facts the app shows with it,
  // parsed once per version (issue #266), without sending the bundle.
  page(): PluginPage | null {
    return this.#current()?.page ?? null;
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
    // Compiled once, here, and stored with the version (issue #266): a call
    // that starts the sandbox loads this code and never runs the compiler.
    const code = await this.#compile(bundle["worker.ts"]);
    const worker = this.#worker(manifest, hash, code);
    // Compiles and loads the code; a syntax error or a bad default export
    // stops here, before anything changes.
    const shape = (await (worker.getEntrypoint(DESCRIBE_ENTRYPOINT) as unknown as { describe(): Promise<PluginShape> }).describe()) as PluginShape;
    const mismatch = shapeProblem(manifest, shape);
    if (mismatch) return { ok: false, status: 422, error: mismatch };

    // A reinstall over a kept database (issue #166): restore takes the kept
    // data over, after the same migration check the request made; clean
    // deletes it, only now that the new code is known to load.
    const kept = current ? null : this.#kept();
    if (kept && opts.keptData === undefined) return { ok: false, status: 409, error: `the database of the uninstalled ${kept.name} ${kept.version} is kept; ask again and choose to restore it or start clean` };
    if (!kept && opts.keptData === "restore") return { ok: false, status: 409, error: "there is no kept database to restore any more; ask again for a clean install" };
    if (kept && opts.keptData === "restore") {
      const problems = await this.restoreProblems(bundle);
      if (problems.length) return { ok: false, status: 409, error: `the kept database cannot be restored with this bundle: ${problems.join("; ")}` };
    }
    // Contact field values (issue #168): a first install, or a reinstall that
    // does not restore kept data, starts with none. Values an earlier plugin
    // of this name left (a failed delete) go first; if they cannot, nothing
    // changes and the install fails, so the new plugin never reads them. A
    // preview keeps its own values and never touches these. Things of its
    // kinds in the store go the same way.
    if (!current && opts.keptData !== "restore" && !this.#preview()) {
      try {
        await clearLeftoverFields(this.env, manifest.name);
        await clearLeftoverFileFields(this.env, manifest.name);
        await deletePluginThings(this.env, manifest.name);
      } catch (err) {
        return { ok: false, status: 409, error: `could not delete the contact field values, file field values or things an earlier ${manifest.name} left: ${errorMessage(err)}. Nothing was installed; try again.` };
      }
    }
    if (kept && opts.keptData === "clean") {
      this.ctx.facets.delete(FACET);
      this.ctx.storage.sql.exec("DELETE FROM _os_migrations");
      this.ctx.storage.sql.exec("DELETE FROM _os_versions");
      // Gone even if the migrations below fail: nothing is kept any more.
      this.ctx.storage.sql.exec("DELETE FROM _os_uninstalled");
      await this.ctx.storage.deleteAlarm();
    }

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
      // A reinstall over kept data starts a new version history: rollback
      // never reaches the uninstalled plugin's code (manager decision,
      // issue #166). Clean already removed it; restore removes it here.
      if (kept) this.ctx.storage.sql.exec("DELETE FROM _os_versions");
      this.ctx.storage.sql.exec("INSERT OR REPLACE INTO _os_code (id, hash, code) VALUES (1, ?, ?)", hash, JSON.stringify(code));
      pending.forEach((f, i) => this.ctx.storage.sql.exec("INSERT INTO _os_migrations (name, sha256, applied_at) VALUES (?, ?, ?)", f, hashes[i], now));
      this.ctx.storage.sql.exec(
        "INSERT OR IGNORE INTO _os_versions (hash, version, bundle, installed_at, code_migrations) VALUES (?, ?, ?, ?, ?)",
        hash,
        manifest.version,
        JSON.stringify(bundle),
        now,
        opts.codeMigrations ? JSON.stringify(opts.codeMigrations) : null,
      );
      this.ctx.storage.sql.exec("DELETE FROM _os_uninstalled");
    });
    if (kept) {
      await this.ctx.storage.deleteAlarm();
      try {
        await forgetKeptData(this.env, manifest.name);
      } catch (err) {
        console.error(`could not update the kept data list for ${manifest.name}: ${errorMessage(err)}`);
      }
    }
    // A preview is never registered: it is not installed, gets no events or
    // crons, and is not listed (preview.ts).
    if (this.#preview()) return { ok: true, name: manifest.name, version: manifest.version, hash, appliedMigrations: pending };
    // The D1 read copy. If this write fails the install stands (the
    // supervisor is the source of truth); the next install or upgrade
    // rewrites the entry.
    try {
      await register(this.env, manifest, now, bundleIcon(bundle)?.contentType ?? null);
      // Issue #259: a first install of a theme or a layout makes it the
      // active one (an Owner approved it).
      if (!current) await activateOnInstall(this.env, manifest);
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
  // `readOnly`: the action gets only read stubs (experience.ts
  // readOnlyBindings: the read scopes, and of GATE only `GATE.status`; no
  // writes, no emits, no network, since a GET can carry data out), for a
  // View the kernel shows on a card or in a display slot.
  // `personRun` (issue #342): the person asked for this run themselves (the
  // app's Run, call_plugin_action, preview_call_action), as opposed to a
  // call made because a page, a View, a sample or a frame was opened.
  // What every plugin call's context carries besides its origin: the plugin
  // itself, and the public host's origin for ctx.publicUrl (issue #374).
  #who(m: { name: string; version: string }): { plugin: { name: string; version: string }; publicOrigin: string | null } {
    return { plugin: { name: m.name, version: m.version }, publicOrigin: publicOrigin(this.env) };
  }

  async callAction(action: string, input: unknown, meta: Omit<ActionMeta, "plugin">, cause: Cause | null = null, startedBy: string | null = null, readOnly = false, personRun = false): Promise<{ ok: true; result: unknown; timing: CallTiming } | Refusal> {
    const t0 = Date.now();
    const manifest = this.#current()?.manifest;
    if (!manifest) return { ok: false, status: 409, error: "plugin is not installed" };
    const t1 = Date.now();
    const def = manifest.actions.find((a) => a.name === action);
    if (!def) return { ok: false, status: 404, error: `plugin ${manifest.name} has no action ${action}` };
    // Issue #341: the inbound action answers only calls from outside, which
    // the kernel checked (inbound.ts); and a call from outside runs only it.
    // Otherwise anyone who may run actions could hand it a made-up `auth`.
    const inbound = manifest.inbound?.action === action;
    if (inbound !== (meta.origin === "inbound")) {
      return { ok: false, status: 403, error: inbound ? `action ${action} of plugin ${manifest.name} answers only calls from outside (manifest inbound); it cannot be run from the app, an AI client or a workflow` : `action ${action} of plugin ${manifest.name} is not its inbound action` };
    }
    // Contract 0.3 per-action roles (issue #22) govern people: a run from the
    // shell or an AI client needs a signed-in user whose role the action
    // lists. Workflow steps, events, crons and approvals run no person's
    // command, so roles do not apply to them.
    if ((meta.origin === "ui" || meta.origin === "mcp") && def.roles !== undefined && !(meta.actor && roleMayRun(def, meta.actor.role))) {
      return { ok: false, status: 403, error: `action ${action} of plugin ${manifest.name} may be run only by: ${def.roles.join(", ")}` };
    }
    // Issue #289: inputs declared as fields are checked by their field type,
    // and an empty optional one ("" or null) is left out, from every caller,
    // before the inputSchema sees the input.
    if (def.input) {
      const fields = def.input.map((f) => ({ ...f, ...(f.to ? { to: f.to.includes(".") ? f.to : `${manifest.name}.${f.to}` } : {}) }));
      const problems = actionInputProblems(fields, input);
      if (problems.length > 0) return { ok: false, status: 400, error: "input does not match the action's input fields", errors: problems };
      input = withoutEmptyInputs(fields, input);
    }
    const errors = validateSchema(def.inputSchema as JsonSchema, input);
    if (errors.length > 0) return { ok: false, status: 400, error: "input does not match the action's inputSchema", errors };
    // A link input names a thing of its kind that exists. A preview reads
    // nothing real: there only an id the preview's store gave
    // ("preview-<uuid>") is one.
    if (def.input) {
      const values = input as Record<string, unknown>;
      const links = def.input.filter((f) => f.type === "link" && typeof values[f.name] === "string").map((f) => ({ name: f.name, id: values[f.name] as string, to: f.to!.includes(".") ? f.to! : `${manifest.name}.${f.to}` }));
      const problems: { path: string; message: string }[] = [];
      if (links.length && this.#preview()) {
        for (const l of links) if (!PREVIEW_MADE_ID.test(l.id)) problems.push({ path: `/${l.name}`, message: `${l.name} must be the id of a ${l.to} made in this preview` });
      } else if (links.length) {
        const found = new Map((await getThings(this.env, links.map((l) => l.id))).map((t) => [t.id, t.kind]));
        for (const l of links) if (found.get(l.id) !== l.to) problems.push({ path: `/${l.name}`, message: `${l.name} must be the id of a ${l.to} that exists` });
      }
      // Issue #288: an image input is a raster image the workspace keeps, the
      // check of a thing's image field. A preview reads no real file: there
      // only a file the preview imported (MEDIA.import) is one.
      const images = def.input.filter((f) => f.type === "image" && typeof values[f.name] === "string").map((f) => ({ field: f.name, id: values[f.name] as string }));
      if (this.#preview()) {
        for (const i of images) if (!previewFileExists(this.ctx.storage.sql, i.id)) problems.push({ path: `/${i.field}`, message: `${i.field} must be the id of an image imported in this preview` });
      } else for (const field of await notRasterImages(this.env, images)) problems.push({ path: `/${field}`, message: notRasterMessage(field) });
      if (problems.length > 0) return { ok: false, status: 400, error: "input does not match the action's input fields", errors: problems };
    }
    // Issue #295: an action on a file or a contact (manifest media.actions,
    // contacts.actions) gets the id of one that exists, from every caller.
    // A preview reads no real table: there a file is one the preview
    // imported and a contact one the preview's store made.
    const ids = input as Record<string, unknown>;
    const preview = this.#preview();
    for (const key of mountsOf(manifest, action)) {
      const v = ids[key];
      if (v === undefined) continue;
      const file = key === "fileId";
      const found = typeof v === "string" && (preview ? (file ? previewFileExists : previewContactExists)(this.ctx.storage.sql, v) : file ? (await getFile(this.env, v)) !== null : (await getContact(this.env, v)) !== null);
      const what = file ? (preview ? "file imported in this preview" : "file that exists") : preview ? "contact made in this preview" : "contact that exists";
      if (!found) return { ok: false, status: 400, error: "input does not match the action's input fields", errors: [{ path: `/${key}`, message: `${key} must be the id of a ${what}` }] };
    }
    // An action a person runs gets stubs that know who ran it, so a sign-off
    // the action asks for records that person as requester (issue #27).
    // Kernel-known, never from the input. It does not decide who may approve.
    const actor = meta.actor?.userId ?? null;
    // Issue #342: whether this call may record consent (stubs.ts): only a
    // command a person ran themselves, never a query or a read-only View.
    // Issue #341: a call from outside to the inbound action may record
    // consent too. meta.origin "inbound" is set only by callInbound, and the
    // check above refuses it for any other action.
    const consentCaller = readOnly ? undefined : meta.origin === "inbound" ? consentCallerOf(meta) : personRun && def.kind === "command" ? consentCallerOf(meta) : undefined;
    const starts = this.#starts;
    const compiles = this.#compiles;
    const compileMs = this.#compileMs;
    let t2 = 0;
    const { result, ms } = await this.#call((call) => {
      const env = this.#stubs(manifest, call, cause, actor, startedBy, readOnly, consentCaller, meta.origin === "inbound" ? { auth: meta.inbound ?? "public", ...(meta.via ? { via: meta.via } : {}) } : null);
      t2 = Date.now();
      return this.#facet().osAction(action, input, { ...meta, ...this.#who(manifest) }, env);
    });
    const t3 = Date.now();
    const timing: CallTiming = {
      supervisor: t3 - t0,
      read: t1 - t0,
      stubs: t2 - t1,
      facet: t3 - t2,
      handler: ms,
      cold: this.#starts !== starts,
      ...(this.#compiles !== compiles ? { compile: this.#compileMs - compileMs } : {}),
    };
    console.log(JSON.stringify({ event: "plugin.call", plugin: manifest.name, action, origin: meta.origin, ...timing }));
    return { ok: true, result, timing };
  }

  // A page's queries in one supervisor call (issue #266): each named query
  // action runs with `input` (`{}` for a page; `{ id }` for a thing's related
  // records, issue #289), side by side, each as its own call
  // with its own stubs and the same checks as callAction. Only actions of
  // kind "query" are run; a command is refused for that item alone, and one
  // item failing leaves the others. `supervisor` is the whole batch's time.
  async callQueries(names: string[], meta: Omit<ActionMeta, "plugin">, input: Record<string, unknown> = {}): Promise<{ ok: true; results: QueryResult[]; supervisor: number } | Refusal> {
    const t0 = Date.now();
    const manifest = this.#current()?.manifest;
    if (!manifest) return { ok: false, status: 409, error: "plugin is not installed" };
    const results = await Promise.all(
      names.map(async (name): Promise<QueryResult> => {
        const def = manifest.actions.find((a) => a.name === name);
        if (def && def.kind !== "query") return { ok: false, status: 422, error: `action ${name} of plugin ${manifest.name} is not a query` };
        try {
          return await this.callAction(name, input, meta);
        } catch (err) {
          return { ok: false, status: 500, error: errorMessage(err) };
        }
      }),
    );
    return { ok: true, results, supervisor: Date.now() - t0 };
  }

  // Issue #341: one call from outside, already let in by inbound.ts (or
  // simulated by preview_plugin), to the manifest's inbound action. Checked
  // against the installed manifest: inbound declared with inbound.receive
  // held, and for a public call `public: true`. The answer is checked here
  // (inbound.ts answerOf); `ms` is the plugin's time. Never throws: a
  // refusal, a throw or a timeout comes back as a reason, with the detail
  // for the plugin log only. `via` "site-worker" (issue #361): inbound.ts
  // let in a call from a site Worker through Hooks; the request says key.
  async callInbound(request: InboundRequest, timeoutMs: number, via?: "site-worker"): Promise<InboundOutcome> {
    const manifest = this.#current()?.manifest;
    const decl = manifest?.inbound;
    if (!manifest || !decl || !effectiveScopes(manifest.scopes).includes("inbound.receive")) return { ok: false, reason: "unreachable", detail: "the plugin declares no inbound action, or does not hold inbound.receive" };
    if (request.auth.kind === "public" && decl.public !== true) return { ok: false, reason: "unreachable", detail: "the plugin does not allow calls without a key (inbound.public)" };
    const t0 = Date.now();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<"timeout">((resolve) => (timer = setTimeout(() => resolve("timeout"), timeoutMs)));
    try {
      const r = await Promise.race([this.callAction(decl.action, request, { origin: "inbound", inbound: request.auth.kind, ...(via ? { via } : {}) }), timeout]);
      const ms = Date.now() - t0;
      if (r === "timeout") return { ok: false, reason: "timeout", detail: `the action ${decl.action} did not answer within ${timeoutMs} ms`, ms };
      if (!r.ok) return { ok: false, reason: r.status === 400 ? "input" : "failed", detail: r.errors ? `${r.error}: ${JSON.stringify(r.errors).slice(0, 1000)}` : r.error, ms };
      const answer = answerOf(r.result);
      return "problem" in answer ? { ok: false, reason: "failed", detail: answer.problem, ms } : { ok: true, ...answer, ms };
    } catch (err) {
      return { ok: false, reason: "failed", detail: errorMessage(err), ms: Date.now() - t0 };
    } finally {
      clearTimeout(timer);
    }
  }

  // ---------------------------------------------------------------------
  // Backups (issue #351, backups.ts). The kernel reads and restores this
  // supervisor's records and the plugin's database page by page; a
  // destination plugin's handlers run with stubs that may transfer.
  // ---------------------------------------------------------------------

  backupState(): SupervisorState {
    const sql = this.ctx.storage.sql;
    if (this.#preview()) return { install: null, versions: [], migrations: [], uninstalled: null };
    return {
      install: sql.exec<NonNullable<SupervisorState["install"]>>("SELECT name, version, bundle, hash, installed_at FROM _os_install WHERE id = 1").toArray()[0] ?? null,
      versions: sql.exec<SupervisorState["versions"][number]>("SELECT hash, version, bundle, installed_at, code_migrations FROM _os_versions ORDER BY installed_at, hash").toArray(),
      migrations: sql.exec<SupervisorState["migrations"][number]>("SELECT name, sha256, applied_at FROM _os_migrations ORDER BY name").toArray(),
      uninstalled: sql.exec<NonNullable<SupervisorState["uninstalled"]>>("SELECT name, version, hash, uninstalled_at, delete_after FROM _os_uninstalled WHERE id = 1").toArray()[0] ?? null,
    };
  }

  // The plugin's database: its schema, and one page of a table. Null when
  // there is no database to read (no install and nothing kept).
  async backupSchema(): Promise<SchemaRow[] | null> {
    if (!this.#row() && !this.#keptRow()) return null;
    return this.#facet().osDumpSchema();
  }
  async backupDump(table: string, after: number, limit: number, maxBytes: number): Promise<DumpPage> {
    return this.#facet().osDump(table, after, limit, maxBytes);
  }

  // A restore into a workspace where this plugin has nothing: the records
  // first, then the schema of its database. Refused when anything else is
  // here; the same state already here (the part replayed after an
  // interruption) counts as done, with the schema made if it is missing.
  async restoreState(state: SupervisorState, schema: string[]): Promise<{ ok: true } | { ok: false; error: string }> {
    let out: { ok: true } | { ok: false; error: string } = { ok: true };
    // Issue #425: nothing from a backup becomes live code without the checks
    // an install makes.
    const name = state.install?.name ?? state.uninstalled?.name;
    const problem = name ? await restoredPluginProblem(name, state) : null;
    if (problem) return { ok: false, error: problem };
    await this.ctx.blockConcurrencyWhile(async () => {
      const sql = this.ctx.storage.sql;
      const here = this.backupState();
      const same = JSON.stringify(here.install) === JSON.stringify(state.install) && JSON.stringify(here.uninstalled) === JSON.stringify(state.uninstalled) && here.versions.length === state.versions.length && here.migrations.length === state.migrations.length;
      if (same && (here.install || here.uninstalled)) {
        try {
          if (schema.length && (await this.#facet().osTables()).length === 0) await this.#facet().osLoad(schema, null, [], []);
        } catch (err) {
          out = { ok: false, error: `its database schema could not be created: ${errorMessage(err)}` };
        }
        return;
      }
      const busy = sql.exec<{ n: number }>("SELECT (SELECT COUNT(*) FROM _os_install) + (SELECT COUNT(*) FROM _os_uninstalled) + (SELECT COUNT(*) FROM _os_preview) AS n").one().n;
      if (busy > 0) {
        out = { ok: false, error: "this plugin already has an install or kept data here" };
        return;
      }
      this.ctx.facets.delete(FACET);
      this.ctx.storage.transactionSync(() => {
        sql.exec("DELETE FROM _os_migrations");
        sql.exec("DELETE FROM _os_versions");
        sql.exec("DELETE FROM _os_code");
        for (const v of state.versions) sql.exec("INSERT INTO _os_versions (hash, version, bundle, installed_at, code_migrations) VALUES (?, ?, ?, ?, ?)", v.hash, v.version, v.bundle, v.installed_at, v.code_migrations);
        for (const m of state.migrations) sql.exec("INSERT INTO _os_migrations (name, sha256, applied_at) VALUES (?, ?, ?)", m.name, m.sha256, m.applied_at);
        const i = state.install;
        if (i) sql.exec("INSERT INTO _os_install (id, name, version, bundle, hash, installed_at) VALUES (1, ?, ?, ?, ?, ?)", i.name, i.version, i.bundle, i.hash, i.installed_at);
        const u = state.uninstalled;
        if (u) sql.exec("INSERT INTO _os_uninstalled (id, name, version, hash, uninstalled_at, delete_after) VALUES (1, ?, ?, ?, ?, ?)", u.name, u.version, u.hash, u.uninstalled_at, u.delete_after);
      });
      this.#loaded = null;
      if (state.uninstalled) await this.ctx.storage.setAlarm(Math.max(Date.parse(state.uninstalled.delete_after), Date.now() + 1000));
      try {
        if (schema.length) await this.#facet().osLoad(schema, null, [], []);
      } catch (err) {
        out = { ok: false, error: `its database schema could not be created: ${errorMessage(err)}` };
      }
    });
    return out;
  }
  // Issue #400: a restore over the workspace removes this plugin before the
  // load: its calls end, and its install, versions, kept data and database
  // go, as if it had never been here. The restore puts back what the backup
  // holds of it.
  async clearForRestore(): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      this.#calls.clear();
      this.ctx.facets.abort(FACET, new Error("replaced by a restore"));
      this.ctx.facets.delete(FACET);
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      this.#schema();
      this.#loaded = null;
    });
  }
  // `marker` names the record: one already loaded is not loaded again.
  async restoreRows(table: string, cols: string[], rows: unknown[][], marker: string): Promise<void> {
    await this.#facet().osLoad(null, table, cols, rows, marker);
  }
  // The restore ended: the markers go.
  async restoreDone(): Promise<void> {
    if (!this.#row() && !this.#keptRow()) return;
    await this.#facet().osRestoreDone();
  }

  // One backup handler of a destination plugin (put, get, list, delete),
  // with stubs whose HTTP.transfer works for this call alone. `check`
  // (issue #353): the connection check before a place is approved, whose
  // transfer may only read (GET or HEAD).
  async callBackup(op: (typeof BACKUP_HANDLERS)[number], input: unknown, opts: { check?: boolean } = {}): Promise<unknown> {
    const m = this.#current()?.manifest;
    if (!m || !effectiveScopes(m.scopes).includes("backup.destination")) throw new Error("the plugin is not installed or does not hold backup.destination");
    if (!BACKUP_HANDLERS.includes(op)) throw new Error(`no backup handler ${op}`);
    return this.#call((call) => this.#facet().osBackup(op, input, { origin: "backup", ...this.#who(m) }, this.#stubs(m, call, null, null, null, false, undefined, null, opts.check ? "check" : "backup")));
  }

  // Issue #296: an experience frame's code, with the facts the frame needs.
  // Null when the plugin or the experience is not installed.
  experience(id: string): { name: string; displayName: string; decl: ExperienceDecl; code: string } | null {
    const loaded = this.#current();
    const decl = loaded?.manifest.experiences?.find((e) => e.id === id);
    if (!loaded || !decl) return null;
    const code = (JSON.parse(this.#row()!.bundle) as Bundle)[experienceFile(id)];
    return typeof code === "string" ? { name: loaded.manifest.name, displayName: loaded.page.displayName, decl, code } : null;
  }

  // A design kit's files, or null.
  kitFiles(): KitFiles | null {
    return this.#current()?.kit ?? null;
  }

  // Issue #296: one call from an experience frame, as the signed-in person.
  // Checked here, against the installed manifest: the experience, the
  // allow-list, the plugin's scopes, the person's role (experience.ts
  // channelRefusal), then the person's call budget for this plugin. A read
  // runs through this plugin's own read stubs, minted for this call alone,
  // so it gets exactly what worker.ts would; an action runs as callAction
  // with the person as actor, so its roles and inputs are checked as for
  // every action.
  #frameCalls = new CallWindow();
  // At most 5 failure lines a minute per person and experience, so a page
  // that reports failures in a loop cannot flood the log.
  #frameFailures = new CallWindow(5, 60_000);
  experienceFailureAdmit(userId: string, experience: string): boolean {
    return this.#frameFailures.admit(`${userId}/${experience}`);
  }
  // Issue #297: an editor's file save, checked here against the installed
  // manifest (the mount, media.write, the person's role) and counted in the
  // same budget as the frame's calls. Null when it may go ahead.
  experienceSaveRefusal(experience: string, actor: { userId: string; role: Role }): { status: number; code: string; error: string } | null {
    const manifest = this.#current()?.manifest;
    if (!manifest) return { status: 404, code: "plugin.unknown", error: "This plugin is not installed." };
    const known = (manifest.experiences ?? []).some((e) => e.id === experience);
    if (!this.#frameCalls.admit(`${actor.userId}/${known ? experience : "?"}`)) return { status: 429, code: "experience.rate", error: `Too many calls from this plugin's frames: at most ${this.#frameCalls.limit} a minute.` };
    const refused = fileSaveRefusal(manifest, experience, actor.role);
    return refused ? { status: refused.status, code: refused.code, error: refused.message } : null;
  }
  async experienceCall(experience: string, call: ChannelCall, actor: { userId: string; role: Role }): Promise<{ ok: true; result: unknown } | { ok: false; status: number; code: string; error: string }> {
    const manifest = this.#current()?.manifest;
    if (!manifest) return { ok: false, status: 404, code: "plugin.unknown", error: "This plugin is not installed." };
    // Counted first, so refused calls use up the budget too and cannot
    // flood the plugin log.
    // Calls naming an experience the plugin does not have share one budget.
    const known = (manifest.experiences ?? []).some((e) => e.id === experience);
    if (!this.#frameCalls.admit(`${actor.userId}/${known ? experience : "?"}`)) return { ok: false, status: 429, code: "experience.rate", error: `Too many calls from this plugin's frames: at most ${this.#frameCalls.limit} a minute.` };
    const refused = channelRefusal(manifest, experience, call, actor.role);
    if (refused) return { ok: false, status: refused.status, code: refused.code, error: refused.message };
    if (call.kind === "write") {
      // Issue #297: a contact editor changes the contact it was opened on, as
      // the person, through the app's own contact save (its checks, and a
      // timeline entry naming the person and this plugin).
      try {
        const saved = await saveContactByUser(this.env, contactInputOf(call.input), { userId: actor.userId, role: actor.role, via: "editor", plugin: manifest.name }, { id: call.target });
        return { ok: true, result: { contact: saved.contact, changed: saved.changed } as unknown };
      } catch (err) {
        if (err instanceof AddressKept) return { ok: false, status: 409, code: "contact.stop-kept", error: "This contact asked to stop getting marketing email, and that is kept with the contact. Only an Owner, on the contact's page, can change their email address. Nothing was saved." };
        if (err instanceof ContactUnknown) return { ok: false, status: 404, code: "contact.unknown", error: "No such contact." };
        return { ok: false, status: 400, code: "input.invalid", error: errorMessage(err) };
      }
    }
    if (call.kind === "action") {
      const r = await this.callAction(call.name, call.input, { origin: "ui", actor });
      return r.ok ? { ok: true, result: r.result } : { ok: false, status: r.status, code: r.status === 403 ? "action.forbidden" : r.status === 400 ? "input.invalid" : "action.refused", error: r.error };
    }
    const op = EXPERIENCE_OPS[call.op];
    try {
      const result = await this.#call(async (id) => {
        const env = this.#stubs(manifest, id, null, actor.userId, null, true);
        const stub = env[op.binding] as Record<string, (...args: unknown[]) => Promise<unknown>> | undefined;
        if (!stub) throw new Error(`${call.op} is not granted to plugin ${manifest.name}`);
        return await stub[op.method](...call.args);
      });
      return { ok: true, result };
    } catch (err) {
      return { ok: false, status: 400, code: "experience.failed", error: errorMessage(err) };
    }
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
    // Scopes again at delivery (issue #177): an upgrade since the find step.
    if (!(await mayReceiveNow(this.env, m, event.type, stored.causedBy))) return { delivered: false };
    await this.#call((call) => this.#facet().osEvent(event.type, event, { origin: "event", ...this.#who(m) }, this.#stubs(m, call, causeForHandler(stored, m.name))));
    return { delivered: true };
  }

  // Runs one manifest cron. Called by the Worker's scheduled handler.
  async runCron(name: string): Promise<void> {
    const m = this.manifest();
    if (!m) throw new Error("plugin is not installed");
    if (!(m.crons ?? []).some((c) => c.name === name)) throw new Error(`plugin ${m.name} has no cron ${name}`);
    await this.#call((call) => this.#facet().osCron(name, { origin: "cron", ...this.#who(m) }, this.#stubs(m, call)));
  }

  // Tells the plugin a ticket it caused was decided or expired. Returns
  // false when the plugin has no approvalDecided handler.
  async approvalDecided(status: ApprovalStatus): Promise<boolean> {
    const m = this.manifest();
    if (!m) return false;
    return this.#call((call) => this.#facet().osApprovalDecided(status, { origin: "approval", ...this.#who(m) }, this.#stubs(m, call)));
  }

  #facet(): FacetApi {
    return this.ctx.facets.get(FACET, async () => {
      let worker = this.#next;
      if (!worker) {
        // Issue #351: a backup reads the kept database of an uninstalled
        // plugin with the code of the version it was uninstalled at. Nothing
        // else reaches the facet without an install (every call checks it).
        const row = this.#row() ?? this.#keptRow();
        if (!row) throw new Error("plugin is not installed");
        const bundle = JSON.parse(row.bundle) as Bundle;
        const stored = this.ctx.storage.sql.exec<{ code: string }>("SELECT code FROM _os_code WHERE hash = ?", row.hash).toArray()[0];
        let code: Compiled;
        if (stored) code = JSON.parse(stored.code) as Compiled;
        else {
          // A version installed before compiled code was stored with it:
          // compiled once here and stored, so every later start loads it.
          const start = Date.now();
          code = await this.#compile(bundle["worker.ts"]);
          this.#compileMs += Date.now() - start;
          // Stored only if that version is still the installed one: an
          // install during the compile writes its own code.
          this.ctx.storage.sql.exec("INSERT OR REPLACE INTO _os_code (id, hash, code) SELECT 1, ?, ? WHERE EXISTS (SELECT 1 FROM _os_install WHERE id = 1 AND hash = ?)", row.hash, JSON.stringify(code), row.hash);
        }
        worker = this.#worker(JSON.parse(bundle["manifest.json"]) as Manifest, row.hash, code);
      }
      this.#starts++;
      return { class: worker.getDurableObjectClass(FACET_CLASS, { limits: { ...PLUGIN_LIMITS } }) };
    }) as unknown as FacetApi;
  }

  // The Dynamic Worker for one bundle version: compiled worker.ts plus the
  // kernel wrapper, and no network. Its own env is empty: the stubs are
  // minted per call and passed with the call (issue #23), so there is no
  // long-lived stub in the plugin's isolate to keep or to reach with
  // `import { env } from "cloudflare:workers"`.
  #worker(manifest: Manifest, hash: string, code: Compiled): WorkerStub {
    // A preview has its own loader id namespace, so a real install of the
    // same bundle never reuses the preview's Worker and its preview stubs.
    const p = this.#preview();
    // WRAPPER_VERSION changes with the wrapper's code, so the loader never
    // reuses an isolate holding an older wrapper for the same bundle.
    const id = (p ? `${previewName(p.previewId)}:${hash}` : `plugin:${manifest.name}:${hash}`) + `:${WRAPPER_VERSION}` + this.#salt;
    const { mainModule, modules } = code;
    return this.env.LOADER.get(id, async () => {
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

  // Compiles worker.ts for an install. The output is stored as JSON, so
  // every module must be text the loader takes (a string, or { js }, { cjs },
  // { text } or { json }); anything else refuses the install.
  async #compile(source: string): Promise<Compiled> {
    this.#compiles++;
    const code = await compilePlugin(source);
    if (Object.hasOwn(code.modules, WRAPPER_MODULE)) throw new Error(`module name ${WRAPPER_MODULE} is reserved`);
    for (const [name, m] of Object.entries(code.modules)) {
      if (typeof m === "string") continue;
      const keys = Object.keys(m);
      if (keys.length !== 1 || !["js", "cjs", "text", "json"].includes(keys[0]) || (keys[0] !== "json" && typeof (m as Record<string, unknown>)[keys[0]] !== "string")) {
        throw new Error(`the compiled module ${name} cannot be stored`);
      }
    }
    return code;
  }

  // One stub per granted binding, carrying the methods of the granted scopes
  // in its props. Props are set here and never visible to the plugin. `call`
  // is the running call the stubs belong to (see #calls).
  // `inbound` (issue #341): the call is a call from outside to the inbound
  // action, let in by a key or as a public call; the stubs carry
  // invokedBy "inbound" and inboundAuth, and via "site-worker" for a call
  // from a site Worker through Hooks (issues #361, #374).
  #stubs(manifest: Manifest, call: string, cause: Cause | null = null, actor: string | null = null, startedBy: string | null = null, readOnly = false, consentCaller?: ConsentCaller, inbound: { auth: "key" | "public"; via?: "site-worker" } | null = null, backup: "backup" | "check" | null = null): Record<string, unknown> {
    const loopback = this.ctx.exports as unknown as Record<string, (opts: { props: StubProps & { preview?: string } }) => unknown>;
    const env: Record<string, unknown> = {};
    // A preview gets the preview stubs, which only touch its own store.
    const p = this.#preview();
    const classes = p ? PREVIEW_STUB_CLASSES : STUB_CLASSES;
    // The bindings and the props from the manifest are worked out once per
    // version (#current); only the call's own parts are added here.
    const loaded = this.#current();
    const fromCache = loaded?.manifest === manifest;
    const base = fromCache ? loaded.base : stubBase(manifest);
    let bindings = fromCache ? loaded.bindings.get(readOnly) : undefined;
    if (!bindings) {
      bindings = readOnly ? readOnlyBindings(manifest.scopes) : bindingsFor(manifest.scopes);
      if (fromCache) loaded.bindings.set(readOnly, bindings);
    }
    // Issue #351: a backup call carries the sealed archive and nothing else,
    // so it gets HTTP.transfer alone: none of the plugin's other stubs.
    if (backup) bindings = bindings.HTTP?.includes("transfer") ? { HTTP: ["transfer"] } : {};
    for (const [binding, methods] of Object.entries(bindings)) {
      const cls = classes[binding];
      if (!cls) throw new Error(`no kernel stub for binding ${binding}`);
      env[binding] = loopback[cls]({
        props: {
          ...base,
          methods,
          cause,
          actor,
          ...(startedBy ? { startedBy } : {}),
          ...(inbound ? { invokedBy: "inbound" as const, inboundAuth: inbound.auth, ...(inbound.via ? { via: inbound.via } : {}) } : {}),
          ...(consentCaller ? { consentCaller } : {}),
          ...(backup ? { backupCall: backup === "check" ? ("check" as const) : (true as const) } : {}),
          call,
          ...(p ? { preview: previewName(p.previewId) } : {}),
        },
      });
    }
    return env;
  }
}

type Loaded = { hash: string; manifest: Manifest; base: StubBase; bindings: Map<boolean, Record<string, string[]>>; page: PluginPage; kit: KitFiles | null };
export type KitFiles = { css: string; parts: string | null };

// What the app needs to draw a plugin's pages, from the cached version.
export type PluginPage = { name: string; version: string; displayName: string; scopes: string[]; icon: string | null; ui: unknown };

// The parts of a stub's props that come from the manifest alone.
type StubBase = Pick<StubProps, "plugin" | "http" | "emits" | "workflows" | "emitSchemas" | "emitData">;
function stubBase(manifest: Manifest): StubBase {
  return {
    plugin: manifest.name,
    http: manifest.http ?? null,
    emits: (manifest.events?.emits ?? []).map((e) => e.type),
    workflows: (manifest.workflows ?? []) as StubProps["workflows"],
    emitSchemas: Object.fromEntries((manifest.events?.emits ?? []).filter((e) => e.payloadSchema !== undefined).map((e) => [e.type, e.payloadSchema])),
    emitData: Object.fromEntries((manifest.events?.emits ?? []).filter((e) => e.data !== undefined).map((e) => [e.type, e.data!])),
  };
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
  // Issue #351: a backup destination has exactly put, get, list and delete.
  const backup = [...(shape.backup ?? [])].sort().join(",");
  if (effectiveScopes(manifest.scopes).includes("backup.destination")) {
    if (backup !== BACKUP_HANDLERS.join(",")) return `worker.ts must export backup handlers ${BACKUP_HANDLERS.join(", ")} for the scope backup.destination (it has: ${backup || "none"})`;
  } else if (backup !== "") return "worker.ts exports backup handlers but the manifest does not hold backup.destination";
  return null;
}
