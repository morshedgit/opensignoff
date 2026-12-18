import {
  ActivityStub,
  AddressKept,
  ApprovalQueue,
  ApprovalsStub,
  CallWindow,
  ContactUnknown,
  CrmStub,
  EXPERIENCE_OPS,
  EventWorkflow,
  EventsStub,
  GateStub,
  HttpStub,
  KEEP_DATA_DAYS,
  MediaStub,
  PREVIEW_MADE_ID,
  PREVIEW_STUB_CLASSES,
  PREVIEW_TTL_MS,
  PluginWorkflow,
  PreviewActivityStub,
  PreviewApprovalsStub,
  PreviewCrmStub,
  PreviewEventsStub,
  PreviewGateStub,
  PreviewHttpStub,
  PreviewMediaStub,
  PreviewStoreStub,
  PreviewWorkflowsStub,
  STUB_CLASSES,
  StoreStub,
  TicketWorkflow,
  WorkflowsStub,
  actionInputProblems,
  activateOnInstall,
  bindingsFor,
  bundleIcon,
  callLimitMs,
  causeForHandler,
  channelRefusal,
  clearLeftoverFields,
  clearLeftoverFileFields,
  compilePlugin,
  consentCallerOf,
  contactInputOf,
  declaredFields,
  declaredFileFields,
  deleteFieldValuesOf,
  deleteFileFieldValuesOf,
  deletePluginThings,
  effectiveScopes,
  embeddedKernelEnv,
  errorMessage,
  experienceFile,
  fileSaveRefusal,
  forgetKeptData,
  getContact,
  getFile,
  getThings,
  mayReceiveNow,
  migrationFiles,
  mountsOf,
  notRasterImages,
  notRasterMessage,
  pluginLog,
  previewContactExists,
  previewEffects,
  previewFileExists,
  previewName,
  previewOp,
  previewTables,
  publicOrigin,
  readOnlyBindings,
  refusedCallError,
  register,
  releasePreview,
  roleMayRun,
  saveContactByUser,
  sha256,
  validateBundle,
  validateSchema,
  validateUpgrade,
  withoutEmptyInputs
} from "./shared-EDG6KILL.js";

// worker/kernel/plugin-limits.ts
var PLUGIN_LIMITS = { cpuMs: 5e3, subRequests: 500 };

// worker/kernel/supervisor.ts
import { DurableObject } from "cloudflare:workers";

// worker/kernel/inbound-answer.ts
var ANSWER_MAX_BYTES = 16 * 1024;
function answerOf(result) {
  if (result === void 0 || result === null) return { status: 200, body: "null" };
  if (typeof result !== "object" || Array.isArray(result)) return { problem: "the inbound action must return { status?, body? } or nothing" };
  const r = result;
  const extra = Object.keys(r).filter((k) => k !== "status" && k !== "body");
  if (extra.length) return { problem: `the inbound action returned keys other than status and body: ${extra.slice(0, 5).join(", ")}` };
  const status = r.status ?? 200;
  if (typeof status !== "number" || !Number.isInteger(status) || status < 200 || status > 499) return { problem: "the inbound action's status must be a whole number from 200 to 499" };
  let body;
  try {
    body = JSON.stringify(r.body ?? null);
  } catch {
    return { problem: "the inbound action's body is not JSON" };
  }
  if (body === void 0) return { problem: "the inbound action's body is not JSON" };
  if (new TextEncoder().encode(body).byteLength > ANSWER_MAX_BYTES) return { problem: `the inbound action's body is larger than ${ANSWER_MAX_BYTES} bytes as JSON` };
  return { status, body };
}

// worker/kernel/wrapper.ts
var WRAPPER_MODULE = "_os_host.js";
var WRAPPER_VERSION = "w4";
var FACET_CLASS = "PluginFacet";
var DESCRIBE_ENTRYPOINT = "Describe";
function wrapperSource(pluginModule) {
  return `import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import plugin from ${JSON.stringify(`./${pluginModule}`)};

const keys = (o) => (o !== null && typeof o === "object" ? Object.keys(o).sort() : null);

export class ${DESCRIBE_ENTRYPOINT} extends WorkerEntrypoint {
  describe() {
    return {
      isObject: plugin !== null && typeof plugin === "object",
      actions: keys(plugin?.actions),
      events: keys(plugin?.events),
      crons: keys(plugin?.crons),
      backup: keys(plugin?.backup),
    };
  }
}

export class ${FACET_CLASS} extends DurableObject {
  // All pending migrations in one transaction: a failure leaves the database
  // exactly as it was.
  osMigrate(statements) {
    const storage = this.ctx.storage;
    storage.transactionSync(() => {
      for (const sql of statements) storage.sql.exec(sql);
    });
  }

  osTables() {
    return this.ctx.storage.sql
      .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%' AND name <> '_os_restore' ORDER BY name")
      .toArray()
      .map((r) => r.name);
  }

  osDumpSchema() {
    return this.ctx.storage.sql
      .exec("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%' AND tbl_name NOT LIKE '_cf_%' AND tbl_name <> '_os_restore' ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 WHEN 'view' THEN 2 ELSE 3 END, name")
      .toArray();
  }

  // A page of one table, cut at limit rows or about maxBytes, by rowid; a
  // table WITHOUT ROWID is read by offset.
  osDump(table, after, limit, maxBytes) {
    const sql = this.ctx.storage.sql;
    const q = '"' + String(table).replace(/"/g, '""') + '"';
    let cursor;
    let byRowid = true;
    try {
      cursor = sql.exec("SELECT rowid AS _os_rowid, * FROM " + q + " WHERE rowid > ? ORDER BY rowid LIMIT ?", after, limit);
    } catch {
      byRowid = false;
      cursor = sql.exec("SELECT * FROM " + q + " LIMIT ? OFFSET ?", limit, after);
    }
    const cols = cursor.columnNames.filter((c, i) => !(byRowid && i === 0));
    const rows = [];
    let size = 0;
    let last = after;
    for (const raw of cursor.raw()) {
      const row = byRowid ? raw.slice(1) : raw;
      for (const v of row) size += typeof v === "string" ? v.length * 2 : v instanceof ArrayBuffer ? v.byteLength : 8;
      rows.push(row);
      last = byRowid ? raw[0] : last + 1;
      if (size >= maxBytes) break;
    }
    const done = rows.length < limit && size < maxBytes;
    return { cols, rows, next: done ? null : last };
  }

  // A restore: the schema (into an empty database), then rows, in one
  // transaction. "marker" names one record of one part: a record already
  // loaded (the part replayed after an interruption) is not loaded twice.
  // The markers are in _os_restore, which the dump leaves out and
  // osRestoreDone drops when the restore ends.
  osLoad(schema, table, cols, rows, marker) {
    const storage = this.ctx.storage;
    storage.transactionSync(() => {
      for (const s of schema ?? []) storage.sql.exec(s);
      if (table === null || rows.length === 0) return;
      if (marker) {
        storage.sql.exec("CREATE TABLE IF NOT EXISTS _os_restore (k TEXT PRIMARY KEY)");
        if (storage.sql.exec("SELECT 1 FROM _os_restore WHERE k = ?", marker).toArray().length) return;
        storage.sql.exec("INSERT INTO _os_restore (k) VALUES (?)", marker);
      }
      const q = '"' + String(table).replace(/"/g, '""') + '"';
      const names = cols.map((c) => '"' + String(c).replace(/"/g, '""') + '"').join(", ");
      const stmt = "INSERT INTO " + q + " (" + names + ") VALUES (" + cols.map(() => "?").join(", ") + ")";
      for (const r of rows) storage.sql.exec(stmt, ...r);
    });
  }

  osRestoreDone() {
    this.ctx.storage.sql.exec("DROP TABLE IF EXISTS _os_restore");
  }

  async osBackup(op, input, meta, env) {
    const handlers = plugin.backup ?? {};
    if (!Object.hasOwn(handlers, op) || typeof handlers[op] !== "function") throw new Error("no backup handler " + op);
    return await handlers[op](input, this.osContext(meta, env));
  }

  osContext(meta, env) {
    const sql = this.ctx.storage.sql;
    return Object.freeze({
      env: env ?? {},
      sql: Object.freeze({ exec: (query, ...bindings) => sql.exec(query, ...bindings) }),
      plugin: Object.freeze({ ...meta.plugin }),
      origin: meta.origin,
      ...(meta.actor ? { actor: Object.freeze({ ...meta.actor }) } : {}),
      publicUrl: (path) => (typeof meta.publicOrigin === "string" && typeof path === "string" && path.startsWith("/") && !path.startsWith("//") ? meta.publicOrigin + path : null),
    });
  }

  async osAction(name, input, meta, env) {
    const actions = plugin.actions;
    if (!Object.hasOwn(actions, name) || typeof actions[name] !== "function") throw new Error("no handler for action " + name);
    const start = Date.now();
    const result = await actions[name](input, this.osContext(meta, env));
    return { result, ms: Date.now() - start };
  }

  async osEvent(type, event, meta, env) {
    const events = plugin.events ?? {};
    if (!Object.hasOwn(events, type) || typeof events[type] !== "function") throw new Error("no handler for event " + type);
    await events[type](event, this.osContext(meta, env));
  }

  async osCron(name, meta, env) {
    const crons = plugin.crons ?? {};
    if (!Object.hasOwn(crons, name) || typeof crons[name] !== "function") throw new Error("no handler for cron " + name);
    await crons[name](this.osContext(meta, env));
  }

  async osApprovalDecided(status, meta, env) {
    if (typeof plugin.approvalDecided !== "function") return false;
    await plugin.approvalDecided(status, this.osContext(meta, env));
    return true;
  }
}
`;
}

// worker/kernel/supervisor.ts
var FACET = "app";
var BACKUP_HANDLERS = ["delete", "get", "list", "put"];
var COMPAT_DATE = "2026-11-25";
async function bundleHash(bundle) {
  const entries = Object.keys(bundle).sort().map((k) => [k, bundle[k]]);
  return sha256(JSON.stringify(entries));
}
var normalize = (s) => s.replace(/\r\n/g, "\n");
var PluginSupervisor = class extends DurableObject {
  // Set only while install() runs, so the facet callback loads the new code.
  #next = null;
  // Calls into the plugin that are running now, by call id, with the time
  // each one's stubs stop working (issue #23, #46). Every call (action, event
  // handler, cron, approvalDecided) gets stubs minted for it alone, carrying
  // its id; `stubs.ts admit` asks `callState` on every stub method, so a stub
  // the plugin kept after its call ended is refused, and so is any stub of a
  // call that has run past the call time limit (`callLimitMs`), even though
  // the call has not returned. The call itself is not aborted: it keeps
  // running until it settles, but can no longer reach the kernel.
  // In memory only: a restarted supervisor has no running calls.
  #calls = /* @__PURE__ */ new Map();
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
  dropCodeForTest() {
    this.ctx.storage.sql.exec("DELETE FROM _os_code");
    this.coolForTest();
  }
  compilesForTest() {
    return this.#compiles;
  }
  // Test-only (issue #166): registers a call that never settles and returns
  // its id, so a test can read its state across an uninstall.
  openCallForTest() {
    const call = crypto.randomUUID();
    this.#calls.set(call, Date.now() + callLimitMs(this.env));
    return call;
  }
  // Test-only (issue #266): the next call starts cold, as after Cloudflare
  // evicted the sandbox. The facet is stopped and the loader id gets a salt,
  // so the loader has no isolate for it and runs its code callback again.
  #salt = "";
  coolForTest() {
    this.#salt = `:${crypto.randomUUID()}`;
    this.ctx.facets.abort(FACET, new Error("cooled for a test"));
  }
  callState(call) {
    const deadline = this.#calls.get(call);
    if (deadline === void 0) return "ended";
    return Date.now() > deadline ? "overtime" : "running";
  }
  // A call that never settles would keep its entry until the supervisor
  // restarts (issue #48). Entries well past their deadline are dropped when a
  // new call starts; a dropped id reads "ended" and its stubs are still
  // refused, only the reason in the message changes from "run longer than the
  // limit" to "ended". The grace is the call limit itself, so an entry is
  // dropped only after it has been "overtime" for that long.
  #prune() {
    const cutoff = Date.now() - callLimitMs(this.env);
    for (const [id, deadline] of this.#calls) if (deadline < cutoff) this.#calls.delete(id);
  }
  // Runs `fn` as one call: its id is running from now until `fn` settles,
  // and its stubs work until the call time limit.
  async #call(fn) {
    const call = crypto.randomUUID();
    this.#prune();
    this.#calls.set(call, Date.now() + callLimitMs(this.env));
    try {
      return await fn(call);
    } finally {
      this.#calls.delete(call);
    }
  }
  constructor(ctx, env) {
    super(ctx, env);
    this.#schema();
  }
  #schema() {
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
      -- Issue #166: set while an uninstalled plugin's database is kept. The
      -- facet, _os_migrations and _os_versions stay; the alarm deletes them
      -- at delete_after. Never set while _os_install has a row.
      -- Issue #266: the installed version's compiled worker.ts (a Compiled,
      -- as JSON), written with _os_install, so no call runs the compiler.
      CREATE TABLE IF NOT EXISTS _os_code (id INTEGER PRIMARY KEY CHECK (id = 1), hash TEXT NOT NULL, code TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS _os_uninstalled (id INTEGER PRIMARY KEY CHECK (id = 1), name TEXT NOT NULL, version TEXT NOT NULL, hash TEXT NOT NULL, uninstalled_at TEXT NOT NULL, delete_after TEXT NOT NULL);
    `);
    const cols = new Set(this.ctx.storage.sql.exec("PRAGMA table_info(_os_versions)").toArray().map((c) => c.name));
    if (!cols.has("code_migrations")) this.ctx.storage.sql.exec("ALTER TABLE _os_versions ADD COLUMN code_migrations TEXT");
  }
  // The installed version's parsed manifest and the parts of every stub's
  // props that come from it, kept in memory per version (issue #266), so a
  // call reads only the small head of the install row (which is what makes
  // an uninstall or an upgrade take effect) and parses nothing.
  #loaded = null;
  #current() {
    const head = this.ctx.storage.sql.exec("SELECT hash FROM _os_install WHERE id = 1").toArray()[0];
    if (!head) return null;
    if (this.#loaded?.hash === head.hash) return this.#loaded;
    const row = this.#row();
    const bundle = JSON.parse(row.bundle);
    const manifest = JSON.parse(bundle["manifest.json"]);
    this.#loaded = {
      hash: row.hash,
      manifest,
      base: stubBase(manifest),
      bindings: /* @__PURE__ */ new Map(),
      page: { name: row.name, version: row.version, displayName: manifest.displayName ?? row.name, scopes: manifest.scopes, icon: bundleIcon(bundle)?.contentType ?? null, ui: JSON.parse(bundle["ui.json"]) }
    };
    return this.#loaded;
  }
  #row() {
    return this.ctx.storage.sql.exec("SELECT * FROM _os_install WHERE id = 1").toArray()[0] ?? null;
  }
  // The kept version of an uninstalled plugin, as an install row, for the
  // facet's code only (issue #351).
  #keptRow() {
    const k = this.#kept();
    if (!k) return null;
    const v = this.ctx.storage.sql.exec("SELECT bundle, installed_at FROM _os_versions WHERE hash = ?", k.hash).toArray()[0];
    return v ? { name: k.name, version: k.version, bundle: v.bundle, hash: k.hash, installed_at: v.installed_at } : null;
  }
  #kept() {
    const r = this.ctx.storage.sql.exec("SELECT * FROM _os_uninstalled WHERE id = 1").toArray()[0];
    return r ? { name: r.name, version: r.version, hash: r.hash, uninstalledAt: r.uninstalled_at, deleteAfter: r.delete_after } : null;
  }
  // Deletes the plugin's database (the facet), its migration record and its
  // kept versions: everything this supervisor holds.
  // `name`: the plugin whose data this is. Its contact field values (issue
  // #168) are kept and deleted with its database; a failure there leaves
  // values no one reads (contact-fields.ts) and the next install of the name
  // deletes them.
  async #purge(name) {
    try {
      await deleteFieldValuesOf(this.env, name);
    } catch (err) {
      console.error(`could not delete the contact field values of ${name}: ${errorMessage(err)}`);
    }
    try {
      await deleteFileFieldValuesOf(this.env, name);
    } catch (err) {
      console.error(`could not delete the file field values of ${name}: ${errorMessage(err)}`);
    }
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
  #preview() {
    const r = this.ctx.storage.sql.exec("SELECT * FROM _os_preview WHERE id = 1").toArray()[0];
    return r ? { previewId: r.preview_id, createdBy: r.created_by, createdAt: r.created_at, expiresAt: r.expires_at } : null;
  }
  // ---------------------------------------------------------------------------
  // Previews (preview.ts). Called on a supervisor named preview:<uuid> only.
  // ---------------------------------------------------------------------------
  // Marks this supervisor as a preview, then installs the bundle with the
  // preview stubs. Refused on a supervisor that already holds anything.
  async preview(bundle, meta) {
    if (this.#row() || this.#preview()) return { ok: false, status: 409, error: "this supervisor is not empty; previews are single-use" };
    const now = Date.now();
    const expiresAt = new Date(now + PREVIEW_TTL_MS).toISOString();
    this.ctx.storage.sql.exec("INSERT INTO _os_preview (id, preview_id, created_by, created_at, expires_at) VALUES (1, ?, ?, ?, ?)", meta.previewId, meta.createdBy, new Date(now).toISOString(), expiresAt);
    previewTables(this.ctx.storage.sql);
    await this.ctx.storage.setAlarm(now + PREVIEW_TTL_MS);
    const r = await this.install(bundle, { mode: "install", consent: true });
    return r.ok ? { ...r, expiresAt } : r;
  }
  previewInfo() {
    return this.#preview();
  }
  // A preview stub's call, answered from the preview's own store. `call` is
  // the id of the call the stub was minted for; once it ended or ran past the
  // call time limit, refused.
  previewCall(binding, method, args, call) {
    const p = this.#preview();
    const m = this.#current()?.manifest;
    if (!p || !m) throw new Error("not a preview");
    const state = this.callState(call);
    if (state !== "running") throw refusedCallError(state, { plugin: m.name }, binding, method);
    return previewOp(this.ctx.storage.sql, m.name, binding, method, args, declaredFields(m), m.scopes, declaredFileFields(m));
  }
  previewEffects(afterSeq = 0) {
    if (!this.#preview()) return [];
    return previewEffects(this.ctx.storage.sql, afterSeq);
  }
  // A preview deletes itself: the facet (its SQLite) and every table. An
  // uninstalled plugin's kept database is deleted once its time is up
  // (issue #166); the checks are made again here, so a stale alarm after a
  // reinstall deletes nothing.
  async alarm() {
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
  async disposePreview() {
    const p = this.#preview();
    if (!p) return;
    await releasePreview(this.env, p.previewId);
    this.ctx.facets.delete(FACET);
    await this.ctx.storage.deleteAll();
    this.#schema();
  }
  // ---------------------------------------------------------------------------
  // Uninstall (issue #166)
  // ---------------------------------------------------------------------------
  // The kept database of an uninstalled plugin, or null.
  keptData() {
    return this.#row() ? null : this.#kept();
  }
  // Applied migrations whose file the bundle lacks or changed: a restore of
  // the kept database under this bundle would run code against tables it was
  // not written for. Empty means the bundle can take the kept data over.
  async restoreProblems(bundle) {
    const applied = this.ctx.storage.sql.exec("SELECT name, sha256 FROM _os_migrations ORDER BY name").toArray();
    const out = [];
    for (const m of applied) {
      const text = bundle[m.name];
      if (text === void 0) out.push(`${m.name} was applied to the kept database and is missing from this bundle`);
      else if (await sha256(normalize(text)) !== m.sha256) out.push(`${m.name} differs from the migration applied to the kept database`);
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
  async uninstall(opts) {
    let result = { ok: false, status: 409, error: "plugin is not installed" };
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
          (/* @__PURE__ */ new Date()).toISOString(),
          opts.keepUntil
        );
      });
      await this.ctx.storage.setAlarm(Date.parse(opts.keepUntil));
      result = { ok: true, name: row.name, version: row.version, dataKeptUntil: opts.keepUntil };
    });
    return result;
  }
  // Deletes a kept database now (an Owner's request, issue #166). Refused
  // while the plugin is installed.
  async deleteKeptData() {
    let kept = null;
    await this.ctx.blockConcurrencyWhile(async () => {
      kept = this.#row() ? null : this.#kept();
      if (kept) await this.#purge(kept.name);
    });
    return kept;
  }
  // Test routes only: moves the kept data's delete time to now and runs the
  // alarm, as Cloudflare would at that time.
  async expireKeptDataForTest() {
    this.ctx.storage.sql.exec("UPDATE _os_uninstalled SET delete_after = ?", new Date(Date.now() - 1e3).toISOString());
    await this.alarm();
  }
  // ---------------------------------------------------------------------------
  // Kept versions (rollback, issue #7)
  // ---------------------------------------------------------------------------
  versions() {
    const current = this.#row()?.hash;
    return this.ctx.storage.sql.exec("SELECT hash, version, installed_at FROM _os_versions ORDER BY installed_at DESC, hash").toArray().map((r) => ({ version: r.version, hash: r.hash, installedAt: r.installed_at, current: r.hash === current }));
  }
  // The migrations a kept version's code was written for (issue #27).
  codeMigrations(hash) {
    const r = this.ctx.storage.sql.exec("SELECT bundle, code_migrations FROM _os_versions WHERE hash = ?", hash).toArray()[0];
    if (!r) return null;
    return r.code_migrations !== null ? JSON.parse(r.code_migrations) : migrationFiles(JSON.parse(r.bundle));
  }
  // Every migration applied to the plugin's database, in order.
  appliedMigrations() {
    return this.ctx.storage.sql.exec("SELECT name FROM _os_migrations ORDER BY name").toArray().map((r) => r.name);
  }
  versionBundle(hash) {
    const r = this.ctx.storage.sql.exec("SELECT bundle FROM _os_versions WHERE hash = ?", hash).toArray()[0];
    return r ? JSON.parse(r.bundle) : null;
  }
  installed() {
    const row = this.#row();
    if (!row) return null;
    return { name: row.name, version: row.version, hash: row.hash, installedAt: row.installed_at, bundle: JSON.parse(row.bundle) };
  }
  manifest() {
    return this.#current()?.manifest ?? null;
  }
  // The installed version's ui.json and the facts the app shows with it,
  // parsed once per version (issue #266), without sending the bundle.
  page() {
    return this.#current()?.page ?? null;
  }
  async state() {
    const row = this.#row();
    const migrations = this.ctx.storage.sql.exec("SELECT * FROM _os_migrations ORDER BY name").toArray().map((m) => ({ name: m.name, sha256: m.sha256, appliedAt: m.applied_at }));
    return {
      installed: row ? { name: row.name, version: row.version, hash: row.hash, installedAt: row.installed_at } : null,
      migrations,
      facetTables: row ? await this.#facet().osTables() : null
    };
  }
  // Installs or upgrades. Callers outside tests reach this only through an
  // approved kernel.install or kernel.upgrade ticket (approvals.ts).
  async install(bundle, opts) {
    let result;
    await this.ctx.blockConcurrencyWhile(async () => {
      try {
        result = await this.#install(bundle, opts);
      } catch (err) {
        result = { ok: false, status: 422, error: errorMessage(err) };
      }
    });
    return result;
  }
  async #install(bundle, opts) {
    const current = this.#row();
    if (opts.mode === "install" && current) return { ok: false, status: 409, error: `plugin ${current.name} is already installed; send an upgrade` };
    if (opts.mode === "upgrade" && !current) return { ok: false, status: 409, error: "plugin is not installed" };
    if (current && opts.fromHash !== void 0 && opts.fromHash !== current.hash) {
      return { ok: false, status: 409, error: "the installed version changed after this upgrade was requested; request it again" };
    }
    const report = current ? validateUpgrade(JSON.parse(current.bundle), bundle) : validateBundle(bundle);
    if (!report.ok || !report.manifest) return { ok: false, status: 422, error: "bundle is not valid", errors: report.errors };
    if (current && report.needsConsent && !opts.consent) {
      return { ok: false, status: 409, error: "this upgrade adds scopes, hosts, credentials or subscriptions and needs the owner's consent" };
    }
    const manifest = report.manifest;
    const hash = await bundleHash(bundle);
    const code = await this.#compile(bundle["worker.ts"]);
    const worker = this.#worker(manifest, hash, code);
    const shape = await worker.getEntrypoint(DESCRIBE_ENTRYPOINT).describe();
    const mismatch = shapeProblem(manifest, shape);
    if (mismatch) return { ok: false, status: 422, error: mismatch };
    const kept = current ? null : this.#kept();
    if (kept && opts.keptData === void 0) return { ok: false, status: 409, error: `the database of the uninstalled ${kept.name} ${kept.version} is kept; ask again and choose to restore it or start clean` };
    if (!kept && opts.keptData === "restore") return { ok: false, status: 409, error: "there is no kept database to restore any more; ask again for a clean install" };
    if (kept && opts.keptData === "restore") {
      const problems = await this.restoreProblems(bundle);
      if (problems.length) return { ok: false, status: 409, error: `the kept database cannot be restored with this bundle: ${problems.join("; ")}` };
    }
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
      this.ctx.storage.sql.exec("DELETE FROM _os_uninstalled");
      await this.ctx.storage.deleteAlarm();
    }
    const applied = new Set(this.ctx.storage.sql.exec("SELECT name FROM _os_migrations").toArray().map((r) => r.name));
    const pending = migrationFiles(bundle).filter((f) => !applied.has(f));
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
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const hashes = await Promise.all(pending.map((f) => sha256(normalize(bundle[f]))));
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO _os_install (id, name, version, bundle, hash, installed_at) VALUES (1, ?, ?, ?, ?, ?)",
        manifest.name,
        manifest.version,
        JSON.stringify(bundle),
        hash,
        now
      );
      if (kept) this.ctx.storage.sql.exec("DELETE FROM _os_versions");
      this.ctx.storage.sql.exec("INSERT OR REPLACE INTO _os_code (id, hash, code) VALUES (1, ?, ?)", hash, JSON.stringify(code));
      pending.forEach((f, i) => this.ctx.storage.sql.exec("INSERT INTO _os_migrations (name, sha256, applied_at) VALUES (?, ?, ?)", f, hashes[i], now));
      this.ctx.storage.sql.exec(
        "INSERT OR IGNORE INTO _os_versions (hash, version, bundle, installed_at, code_migrations) VALUES (?, ?, ?, ?, ?)",
        hash,
        manifest.version,
        JSON.stringify(bundle),
        now,
        opts.codeMigrations ? JSON.stringify(opts.codeMigrations) : null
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
    if (this.#preview()) return { ok: true, name: manifest.name, version: manifest.version, hash, appliedMigrations: pending };
    try {
      await register(this.env, manifest, now, bundleIcon(bundle)?.contentType ?? null);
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
  #who(m) {
    return { plugin: { name: m.name, version: m.version }, publicOrigin: publicOrigin(this.env) };
  }
  async callAction(action, input, meta, cause = null, startedBy = null, readOnly = false, personRun = false) {
    const t0 = Date.now();
    const manifest = this.#current()?.manifest;
    if (!manifest) return { ok: false, status: 409, error: "plugin is not installed" };
    const t1 = Date.now();
    const def = manifest.actions.find((a) => a.name === action);
    if (!def) return { ok: false, status: 404, error: `plugin ${manifest.name} has no action ${action}` };
    const inbound = manifest.inbound?.action === action;
    if (inbound !== (meta.origin === "inbound")) {
      return { ok: false, status: 403, error: inbound ? `action ${action} of plugin ${manifest.name} answers only calls from outside (manifest inbound); it cannot be run from the app, an AI client or a workflow` : `action ${action} of plugin ${manifest.name} is not its inbound action` };
    }
    if ((meta.origin === "ui" || meta.origin === "mcp") && def.roles !== void 0 && !(meta.actor && roleMayRun(def, meta.actor.role))) {
      return { ok: false, status: 403, error: `action ${action} of plugin ${manifest.name} may be run only by: ${def.roles.join(", ")}` };
    }
    if (def.input) {
      const fields = def.input.map((f) => ({ ...f, ...f.to ? { to: f.to.includes(".") ? f.to : `${manifest.name}.${f.to}` } : {} }));
      const problems = actionInputProblems(fields, input);
      if (problems.length > 0) return { ok: false, status: 400, error: "input does not match the action's input fields", errors: problems };
      input = withoutEmptyInputs(fields, input);
    }
    const errors = validateSchema(def.inputSchema, input);
    if (errors.length > 0) return { ok: false, status: 400, error: "input does not match the action's inputSchema", errors };
    if (def.input) {
      const values = input;
      const links = def.input.filter((f) => f.type === "link" && typeof values[f.name] === "string").map((f) => ({ name: f.name, id: values[f.name], to: f.to.includes(".") ? f.to : `${manifest.name}.${f.to}` }));
      const problems = [];
      if (links.length && this.#preview()) {
        for (const l of links) if (!PREVIEW_MADE_ID.test(l.id)) problems.push({ path: `/${l.name}`, message: `${l.name} must be the id of a ${l.to} made in this preview` });
      } else if (links.length) {
        const found = new Map((await getThings(this.env, links.map((l) => l.id))).map((t) => [t.id, t.kind]));
        for (const l of links) if (found.get(l.id) !== l.to) problems.push({ path: `/${l.name}`, message: `${l.name} must be the id of a ${l.to} that exists` });
      }
      const images = def.input.filter((f) => f.type === "image" && typeof values[f.name] === "string").map((f) => ({ field: f.name, id: values[f.name] }));
      if (this.#preview()) {
        for (const i of images) if (!previewFileExists(this.ctx.storage.sql, i.id)) problems.push({ path: `/${i.field}`, message: `${i.field} must be the id of an image imported in this preview` });
      } else for (const field of await notRasterImages(this.env, images)) problems.push({ path: `/${field}`, message: notRasterMessage(field) });
      if (problems.length > 0) return { ok: false, status: 400, error: "input does not match the action's input fields", errors: problems };
    }
    const ids = input;
    const preview = this.#preview();
    for (const key of mountsOf(manifest, action)) {
      const v = ids[key];
      if (v === void 0) continue;
      const file = key === "fileId";
      const found = typeof v === "string" && (preview ? (file ? previewFileExists : previewContactExists)(this.ctx.storage.sql, v) : file ? await getFile(this.env, v) !== null : await getContact(this.env, v) !== null);
      const what = file ? preview ? "file imported in this preview" : "file that exists" : preview ? "contact made in this preview" : "contact that exists";
      if (!found) return { ok: false, status: 400, error: "input does not match the action's input fields", errors: [{ path: `/${key}`, message: `${key} must be the id of a ${what}` }] };
    }
    const actor = meta.actor?.userId ?? null;
    const consentCaller = readOnly ? void 0 : meta.origin === "inbound" ? consentCallerOf(meta) : personRun && def.kind === "command" ? consentCallerOf(meta) : void 0;
    const starts = this.#starts;
    const compiles = this.#compiles;
    const compileMs = this.#compileMs;
    let t2 = 0;
    const { result, ms } = await this.#call((call) => {
      const env = this.#stubs(manifest, call, cause, actor, startedBy, readOnly, consentCaller, meta.origin === "inbound" ? { auth: meta.inbound ?? "public", ...meta.via ? { via: meta.via } : {} } : null);
      t2 = Date.now();
      return this.#facet().osAction(action, input, { ...meta, ...this.#who(manifest) }, env);
    });
    const t3 = Date.now();
    const timing = {
      supervisor: t3 - t0,
      read: t1 - t0,
      stubs: t2 - t1,
      facet: t3 - t2,
      handler: ms,
      cold: this.#starts !== starts,
      ...this.#compiles !== compiles ? { compile: this.#compileMs - compileMs } : {}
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
  async callQueries(names, meta, input = {}) {
    const t0 = Date.now();
    const manifest = this.#current()?.manifest;
    if (!manifest) return { ok: false, status: 409, error: "plugin is not installed" };
    const results = await Promise.all(
      names.map(async (name) => {
        const def = manifest.actions.find((a) => a.name === name);
        if (def && def.kind !== "query") return { ok: false, status: 422, error: `action ${name} of plugin ${manifest.name} is not a query` };
        try {
          return await this.callAction(name, input, meta);
        } catch (err) {
          return { ok: false, status: 500, error: errorMessage(err) };
        }
      })
    );
    return { ok: true, results, supervisor: Date.now() - t0 };
  }
  // Issue #341: one call from outside, already let in by inbound.ts (or
  // simulated by preview_plugin), to the manifest's inbound action. Checked
  // against the installed manifest: inbound declared with inbound.receive
  // held, and for a public call `public: true`. The answer is checked here
  // (inbound.ts answerOf); `ms` is the plugin's time. Never throws: a
  // refusal, a throw or a timeout comes back as a reason, with the detail
  // for the plugin log only. `via` "same-deploy" (issue #361): inbound.ts
  // let in a call from code in the same deploy; the request says key.
  async callInbound(request, timeoutMs, via) {
    const manifest = this.#current()?.manifest;
    const decl = manifest?.inbound;
    if (!manifest || !decl || !effectiveScopes(manifest.scopes).includes("inbound.receive")) return { ok: false, reason: "unreachable", detail: "the plugin declares no inbound action, or does not hold inbound.receive" };
    if (request.auth.kind === "public" && decl.public !== true) return { ok: false, reason: "unreachable", detail: "the plugin does not allow calls without a key (inbound.public)" };
    const t0 = Date.now();
    let timer;
    const timeout = new Promise((resolve) => timer = setTimeout(() => resolve("timeout"), timeoutMs));
    try {
      const r = await Promise.race([this.callAction(decl.action, request, { origin: "inbound", inbound: request.auth.kind, ...via ? { via } : {} }), timeout]);
      const ms = Date.now() - t0;
      if (r === "timeout") return { ok: false, reason: "timeout", detail: `the action ${decl.action} did not answer within ${timeoutMs} ms`, ms };
      if (!r.ok) return { ok: false, reason: r.status === 400 ? "input" : "failed", detail: r.errors ? `${r.error}: ${JSON.stringify(r.errors).slice(0, 1e3)}` : r.error, ms };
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
  backupState() {
    const sql = this.ctx.storage.sql;
    if (this.#preview()) return { install: null, versions: [], migrations: [], uninstalled: null };
    return {
      install: sql.exec("SELECT name, version, bundle, hash, installed_at FROM _os_install WHERE id = 1").toArray()[0] ?? null,
      versions: sql.exec("SELECT hash, version, bundle, installed_at, code_migrations FROM _os_versions ORDER BY installed_at, hash").toArray(),
      migrations: sql.exec("SELECT name, sha256, applied_at FROM _os_migrations ORDER BY name").toArray(),
      uninstalled: sql.exec("SELECT name, version, hash, uninstalled_at, delete_after FROM _os_uninstalled WHERE id = 1").toArray()[0] ?? null
    };
  }
  // The plugin's database: its schema, and one page of a table. Null when
  // there is no database to read (no install and nothing kept).
  async backupSchema() {
    if (!this.#row() && !this.#keptRow()) return null;
    return this.#facet().osDumpSchema();
  }
  async backupDump(table, after, limit, maxBytes) {
    return this.#facet().osDump(table, after, limit, maxBytes);
  }
  // A restore into a workspace where this plugin has nothing: the records
  // first, then the schema of its database. Refused when anything else is
  // here; the same state already here (the part replayed after an
  // interruption) counts as done, with the schema made if it is missing.
  async restoreState(state, schema) {
    let out = { ok: true };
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
      const busy = sql.exec("SELECT (SELECT COUNT(*) FROM _os_install) + (SELECT COUNT(*) FROM _os_uninstalled) + (SELECT COUNT(*) FROM _os_preview) AS n").one().n;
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
      if (state.uninstalled) await this.ctx.storage.setAlarm(Math.max(Date.parse(state.uninstalled.delete_after), Date.now() + 1e3));
      try {
        if (schema.length) await this.#facet().osLoad(schema, null, [], []);
      } catch (err) {
        out = { ok: false, error: `its database schema could not be created: ${errorMessage(err)}` };
      }
    });
    return out;
  }
  // `marker` names the record: one already loaded is not loaded again.
  async restoreRows(table, cols, rows, marker) {
    await this.#facet().osLoad(null, table, cols, rows, marker);
  }
  // The restore ended: the markers go.
  async restoreDone() {
    if (!this.#row() && !this.#keptRow()) return;
    await this.#facet().osRestoreDone();
  }
  // One backup handler of a destination plugin (put, get, list, delete),
  // with stubs whose HTTP.transfer works for this call alone. `check`
  // (issue #353): the connection check before a place is approved, whose
  // transfer may only read (GET or HEAD).
  async callBackup(op, input, opts = {}) {
    const m = this.#current()?.manifest;
    if (!m || !effectiveScopes(m.scopes).includes("backup.destination")) throw new Error("the plugin is not installed or does not hold backup.destination");
    if (!BACKUP_HANDLERS.includes(op)) throw new Error(`no backup handler ${op}`);
    return this.#call((call) => this.#facet().osBackup(op, input, { origin: "backup", ...this.#who(m) }, this.#stubs(m, call, null, null, null, false, void 0, null, opts.check ? "check" : "backup")));
  }
  // Issue #296: an experience frame's code, with the facts the frame needs.
  // Null when the plugin or the experience is not installed.
  experience(id) {
    const loaded = this.#current();
    const decl = loaded?.manifest.experiences?.find((e) => e.id === id);
    if (!loaded || !decl) return null;
    const code = JSON.parse(this.#row().bundle)[experienceFile(id)];
    return typeof code === "string" ? { name: loaded.manifest.name, displayName: loaded.page.displayName, decl, code } : null;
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
  #frameFailures = new CallWindow(5, 6e4);
  experienceFailureAdmit(userId, experience) {
    return this.#frameFailures.admit(`${userId}/${experience}`);
  }
  // Issue #297: an editor's file save, checked here against the installed
  // manifest (the mount, media.write, the person's role) and counted in the
  // same budget as the frame's calls. Null when it may go ahead.
  experienceSaveRefusal(experience, actor) {
    const manifest = this.#current()?.manifest;
    if (!manifest) return { status: 404, code: "plugin.unknown", error: "This plugin is not installed." };
    const known = (manifest.experiences ?? []).some((e) => e.id === experience);
    if (!this.#frameCalls.admit(`${actor.userId}/${known ? experience : "?"}`)) return { status: 429, code: "experience.rate", error: `Too many calls from this plugin's frames: at most ${this.#frameCalls.limit} a minute.` };
    const refused = fileSaveRefusal(manifest, experience, actor.role);
    return refused ? { status: refused.status, code: refused.code, error: refused.message } : null;
  }
  async experienceCall(experience, call, actor) {
    const manifest = this.#current()?.manifest;
    if (!manifest) return { ok: false, status: 404, code: "plugin.unknown", error: "This plugin is not installed." };
    const known = (manifest.experiences ?? []).some((e) => e.id === experience);
    if (!this.#frameCalls.admit(`${actor.userId}/${known ? experience : "?"}`)) return { ok: false, status: 429, code: "experience.rate", error: `Too many calls from this plugin's frames: at most ${this.#frameCalls.limit} a minute.` };
    const refused = channelRefusal(manifest, experience, call, actor.role);
    if (refused) return { ok: false, status: refused.status, code: refused.code, error: refused.message };
    if (call.kind === "write") {
      try {
        const saved = await saveContactByUser(this.env, contactInputOf(call.input), { userId: actor.userId, role: actor.role, via: "editor", plugin: manifest.name }, { id: call.target });
        return { ok: true, result: { contact: saved.contact, changed: saved.changed } };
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
        const stub = env[op.binding];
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
  async deliverEvent(stored) {
    const m = this.manifest();
    const event = stored.event;
    if (!m || !(m.events?.subscribes ?? []).includes(event.type)) return { delivered: false };
    if (stored.chain.includes(m.name)) return { delivered: false };
    if (!await mayReceiveNow(this.env, m, event.type, stored.causedBy)) return { delivered: false };
    await this.#call((call) => this.#facet().osEvent(event.type, event, { origin: "event", ...this.#who(m) }, this.#stubs(m, call, causeForHandler(stored, m.name))));
    return { delivered: true };
  }
  // Runs one manifest cron. Called by the Worker's scheduled handler.
  async runCron(name) {
    const m = this.manifest();
    if (!m) throw new Error("plugin is not installed");
    if (!(m.crons ?? []).some((c) => c.name === name)) throw new Error(`plugin ${m.name} has no cron ${name}`);
    await this.#call((call) => this.#facet().osCron(name, { origin: "cron", ...this.#who(m) }, this.#stubs(m, call)));
  }
  // Tells the plugin a ticket it caused was decided or expired. Returns
  // false when the plugin has no approvalDecided handler.
  async approvalDecided(status) {
    const m = this.manifest();
    if (!m) return false;
    return this.#call((call) => this.#facet().osApprovalDecided(status, { origin: "approval", ...this.#who(m) }, this.#stubs(m, call)));
  }
  #facet() {
    return this.ctx.facets.get(FACET, async () => {
      let worker = this.#next;
      if (!worker) {
        const row = this.#row() ?? this.#keptRow();
        if (!row) throw new Error("plugin is not installed");
        const bundle = JSON.parse(row.bundle);
        const stored = this.ctx.storage.sql.exec("SELECT code FROM _os_code WHERE hash = ?", row.hash).toArray()[0];
        let code;
        if (stored) code = JSON.parse(stored.code);
        else {
          const start = Date.now();
          code = await this.#compile(bundle["worker.ts"]);
          this.#compileMs += Date.now() - start;
          this.ctx.storage.sql.exec("INSERT OR REPLACE INTO _os_code (id, hash, code) SELECT 1, ?, ? WHERE EXISTS (SELECT 1 FROM _os_install WHERE id = 1 AND hash = ?)", row.hash, JSON.stringify(code), row.hash);
        }
        worker = this.#worker(JSON.parse(bundle["manifest.json"]), row.hash, code);
      }
      this.#starts++;
      return { class: worker.getDurableObjectClass(FACET_CLASS, { limits: { ...PLUGIN_LIMITS } }) };
    });
  }
  // The Dynamic Worker for one bundle version: compiled worker.ts plus the
  // kernel wrapper, and no network. Its own env is empty: the stubs are
  // minted per call and passed with the call (issue #23), so there is no
  // long-lived stub in the plugin's isolate to keep or to reach with
  // `import { env } from "cloudflare:workers"`.
  #worker(manifest, hash, code) {
    const p = this.#preview();
    const id = (p ? `${previewName(p.previewId)}:${hash}` : `plugin:${manifest.name}:${hash}`) + `:${WRAPPER_VERSION}` + this.#salt;
    const { mainModule, modules } = code;
    return this.env.LOADER.get(id, async () => {
      return {
        compatibilityDate: COMPAT_DATE,
        mainModule: WRAPPER_MODULE,
        modules: { ...modules, [WRAPPER_MODULE]: wrapperSource(mainModule) },
        env: {},
        globalOutbound: null,
        limits: { ...PLUGIN_LIMITS }
      };
    });
  }
  // Compiles worker.ts for an install. The output is stored as JSON, so
  // every module must be text the loader takes (a string, or { js }, { cjs },
  // { text } or { json }); anything else refuses the install.
  async #compile(source) {
    this.#compiles++;
    const code = await compilePlugin(source);
    if (Object.hasOwn(code.modules, WRAPPER_MODULE)) throw new Error(`module name ${WRAPPER_MODULE} is reserved`);
    for (const [name, m] of Object.entries(code.modules)) {
      if (typeof m === "string") continue;
      const keys = Object.keys(m);
      if (keys.length !== 1 || !["js", "cjs", "text", "json"].includes(keys[0]) || keys[0] !== "json" && typeof m[keys[0]] !== "string") {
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
  // invokedBy "inbound" and inboundAuth, and via "same-deploy" for a call
  // from code in the same deploy (issue #361).
  #stubs(manifest, call, cause = null, actor = null, startedBy = null, readOnly = false, consentCaller, inbound = null, backup = null) {
    const loopback = this.ctx.exports;
    const env = {};
    const p = this.#preview();
    const classes = p ? PREVIEW_STUB_CLASSES : STUB_CLASSES;
    const loaded = this.#current();
    const fromCache = loaded?.manifest === manifest;
    const base = fromCache ? loaded.base : stubBase(manifest);
    let bindings = fromCache ? loaded.bindings.get(readOnly) : void 0;
    if (!bindings) {
      bindings = readOnly ? readOnlyBindings(manifest.scopes) : bindingsFor(manifest.scopes);
      if (fromCache) loaded.bindings.set(readOnly, bindings);
    }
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
          ...startedBy ? { startedBy } : {},
          ...inbound ? { invokedBy: "inbound", inboundAuth: inbound.auth, ...inbound.via ? { via: inbound.via } : {} } : {},
          ...consentCaller ? { consentCaller } : {},
          ...backup ? { backupCall: backup === "check" ? "check" : true } : {},
          call,
          ...p ? { preview: previewName(p.previewId) } : {}
        }
      });
    }
    return env;
  }
};
function stubBase(manifest) {
  return {
    plugin: manifest.name,
    http: manifest.http ?? null,
    emits: (manifest.events?.emits ?? []).map((e) => e.type),
    workflows: manifest.workflows ?? [],
    emitSchemas: Object.fromEntries((manifest.events?.emits ?? []).filter((e) => e.payloadSchema !== void 0).map((e) => [e.type, e.payloadSchema]))
  };
}
function shapeProblem(manifest, shape) {
  if (!shape.isObject || shape.actions === null) return "worker.ts must default-export an object with an `actions` object";
  const declared = manifest.actions.map((a) => a.name).sort();
  const missing = declared.filter((a) => !shape.actions.includes(a));
  const extra = shape.actions.filter((a) => !declared.includes(a));
  if (missing.length > 0) return `worker.ts has no handler for manifest actions: ${missing.join(", ")}`;
  if (extra.length > 0) return `worker.ts has handlers the manifest does not declare: ${extra.join(", ")}`;
  const subs = [...manifest.events?.subscribes ?? []].sort();
  const events = shape.events ?? [];
  if (subs.join(",") !== [...events].sort().join(",")) return `worker.ts events handlers (${events.join(", ")}) do not match events.subscribes (${subs.join(", ")})`;
  const crons = (manifest.crons ?? []).map((c) => c.name).sort();
  const cronHandlers = shape.crons ?? [];
  if (crons.join(",") !== [...cronHandlers].sort().join(",")) return `worker.ts crons handlers (${cronHandlers.join(", ")}) do not match manifest crons (${crons.join(", ")})`;
  const backup = [...shape.backup ?? []].sort().join(",");
  if (effectiveScopes(manifest.scopes).includes("backup.destination")) {
    if (backup !== BACKUP_HANDLERS.join(",")) return `worker.ts must export backup handlers ${BACKUP_HANDLERS.join(", ")} for the scope backup.destination (it has: ${backup || "none"})`;
  } else if (backup !== "") return "worker.ts exports backup handlers but the manifest does not hold backup.destination";
  return null;
}

// worker/embed-classes.ts
var PluginSupervisor2 = class extends PluginSupervisor {
  constructor(ctx, env) {
    super(ctx, embeddedKernelEnv(env));
  }
};
var ApprovalQueue2 = class extends ApprovalQueue {
  constructor(ctx, env) {
    super(ctx, embeddedKernelEnv(env));
  }
};
var TicketWorkflow2 = class extends TicketWorkflow {
  constructor(ctx, env) {
    super(ctx, embeddedKernelEnv(env));
  }
};
var PluginWorkflow2 = class extends PluginWorkflow {
  constructor(ctx, env) {
    super(ctx, embeddedKernelEnv(env));
  }
};
var EventWorkflow2 = class extends EventWorkflow {
  constructor(ctx, env) {
    super(ctx, embeddedKernelEnv(env));
  }
};
var CrmStub2 = class extends CrmStub {
  constructor(ctx, env) {
    super(ctx, embeddedKernelEnv(env));
  }
};
var EventsStub2 = class extends EventsStub {
  constructor(ctx, env) {
    super(ctx, embeddedKernelEnv(env));
  }
};
var WorkflowsStub2 = class extends WorkflowsStub {
  constructor(ctx, env) {
    super(ctx, embeddedKernelEnv(env));
  }
};
var ApprovalsStub2 = class extends ApprovalsStub {
  constructor(ctx, env) {
    super(ctx, embeddedKernelEnv(env));
  }
};
var GateStub2 = class extends GateStub {
  constructor(ctx, env) {
    super(ctx, embeddedKernelEnv(env));
  }
};
var HttpStub2 = class extends HttpStub {
  constructor(ctx, env) {
    super(ctx, embeddedKernelEnv(env));
  }
};
var StoreStub2 = class extends StoreStub {
  constructor(ctx, env) {
    super(ctx, embeddedKernelEnv(env));
  }
};
var ActivityStub2 = class extends ActivityStub {
  constructor(ctx, env) {
    super(ctx, embeddedKernelEnv(env));
  }
};
var MediaStub2 = class extends MediaStub {
  constructor(ctx, env) {
    super(ctx, embeddedKernelEnv(env));
  }
};
var PreviewCrmStub2 = class extends PreviewCrmStub {
  constructor(ctx, env) {
    super(ctx, embeddedKernelEnv(env));
  }
};
var PreviewEventsStub2 = class extends PreviewEventsStub {
  constructor(ctx, env) {
    super(ctx, embeddedKernelEnv(env));
  }
};
var PreviewWorkflowsStub2 = class extends PreviewWorkflowsStub {
  constructor(ctx, env) {
    super(ctx, embeddedKernelEnv(env));
  }
};
var PreviewApprovalsStub2 = class extends PreviewApprovalsStub {
  constructor(ctx, env) {
    super(ctx, embeddedKernelEnv(env));
  }
};
var PreviewGateStub2 = class extends PreviewGateStub {
  constructor(ctx, env) {
    super(ctx, embeddedKernelEnv(env));
  }
};
var PreviewHttpStub2 = class extends PreviewHttpStub {
  constructor(ctx, env) {
    super(ctx, embeddedKernelEnv(env));
  }
};
var PreviewStoreStub2 = class extends PreviewStoreStub {
  constructor(ctx, env) {
    super(ctx, embeddedKernelEnv(env));
  }
};
var PreviewActivityStub2 = class extends PreviewActivityStub {
  constructor(ctx, env) {
    super(ctx, embeddedKernelEnv(env));
  }
};
var PreviewMediaStub2 = class extends PreviewMediaStub {
  constructor(ctx, env) {
    super(ctx, embeddedKernelEnv(env));
  }
};
export {
  ActivityStub2 as ActivityStub,
  ApprovalQueue2 as ApprovalQueue,
  ApprovalsStub2 as ApprovalsStub,
  CrmStub2 as CrmStub,
  EventWorkflow2 as EventWorkflow,
  EventsStub2 as EventsStub,
  GateStub2 as GateStub,
  HttpStub2 as HttpStub,
  MediaStub2 as MediaStub,
  PluginSupervisor2 as PluginSupervisor,
  PluginWorkflow2 as PluginWorkflow,
  PreviewActivityStub2 as PreviewActivityStub,
  PreviewApprovalsStub2 as PreviewApprovalsStub,
  PreviewCrmStub2 as PreviewCrmStub,
  PreviewEventsStub2 as PreviewEventsStub,
  PreviewGateStub2 as PreviewGateStub,
  PreviewHttpStub2 as PreviewHttpStub,
  PreviewMediaStub2 as PreviewMediaStub,
  PreviewStoreStub2 as PreviewStoreStub,
  PreviewWorkflowsStub2 as PreviewWorkflowsStub,
  StoreStub2 as StoreStub,
  TicketWorkflow2 as TicketWorkflow,
  WorkflowsStub2 as WorkflowsStub
};
