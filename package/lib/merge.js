// The site config edits of `add` and `sync` (docs/embed.md sections 4.1,
// 4.3 and 8): what opensignoff needs in the site's wrangler.jsonc or
// wrangler.json, from the package's config/required.json, as insertions into
// the site's own text. Nothing is renamed or overwritten; the one replacement
// is `main` when it names the adapter's default entry.
import { appendEntries, applyInsertions, inline, lineEnding, nodeAt, parseJsonc, parseTree, plain, pretty } from "./jsonc.js";

export const ENTRY = "./src/worker.ts";
export const KERNEL_CRON = "* * * * *";
export const INSTANCE_PATTERN = /^[a-z](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

// Issue #147 (owner, 2026-12-10: "the instance name and app name and
// subdomain all should be one thing"): every account-wide name of an
// embedded install comes from the admin hostname. Lower case, a trailing
// dot dropped, each character other than a-z, 0-9 and "-" becomes "-",
// leading and trailing "-" trimmed: app.example.com -> app-example-com. A
// name that starts with a digit gets "h-" in front. A name longer than the
// instance rule allows is cut and ends in "-" plus the FNV-1a hash of the
// whole host in base 36 (7 characters), so two long hosts stay apart. Hosts
// that differ only in "." against "-" (a-b.example.com, a.b-example.com)
// give the same name; add's account check catches that on one account.
// Returns null for an empty host.
export const INSTANCE_MAX = 40;
export function instanceFromHost(host) {
  const h = String(host ?? "").trim().toLowerCase().replace(/\.+$/, "");
  let s = h.replace(/[^a-z0-9-]/g, "-").replace(/^-+|-+$/g, "");
  if (!s) return null;
  if (!/^[a-z]/.test(s)) s = `h-${s}`;
  if (s.length > INSTANCE_MAX) {
    let x = 0x811c9dc5;
    for (const c of new TextEncoder().encode(h)) x = Math.imul(x ^ c, 0x01000193) >>> 0;
    const hash = x.toString(36).padStart(7, "0");
    s = `${s.slice(0, INSTANCE_MAX - hash.length - 1).replace(/-+$/, "")}-${hash}`;
  }
  return s;
}

// The account-wide names of an instance, from config/required.json: the
// database, the Workflows and the rate-limit namespace ids.
export function accountNames(required, instance) {
  return {
    database: fill(required.d1_databases[0].database_name, instance),
    workflows: required.workflows.map((w) => fill(w.name, instance)),
    ratelimits: required.ratelimits.map((l) => fill(l.namespace_id, instance)),
  };
}

// The same hash and block as scripts/predeploy-check.ts instanceRateLimitBase.
export function instanceRateLimitBase(instance) {
  let h = 0x811c9dc5;
  for (const c of new TextEncoder().encode(instance)) h = Math.imul(h ^ c, 0x01000193) >>> 0;
  return 100000 + 10 * (h % 90000);
}

// Fills config/required.json's templates for an instance.
export function fill(value, instance) {
  const base = instanceRateLimitBase(instance);
  return value.replace("{instance}", instance).replace(/^\{ratelimit\+(\d+)\}$/, (_, n) => String(base + Number(n)));
}

// The adapter's own entry: no main, or main inside @astrojs/cloudflare.
export const adapterDefaultMain = (main) => main === undefined || /^@astrojs\/cloudflare\b/.test(String(main));

// Every key and string value in a config, to find clashes.
function words(v, out = new Set()) {
  if (typeof v === "string") out.add(v);
  else if (Array.isArray(v)) for (const x of v) words(x, out);
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) out.add(k), words(x, out);
  return out;
}

// The names `add` refuses to find in the site's config (section 4.1).
export function ourNames(required, instance, appHost) {
  return [
    ...required.worker_loaders.map((l) => l.binding),
    ...required.d1_databases.map((d) => d.binding),
    ...required.d1_databases.map((d) => fill(d.database_name, instance)),
    ...(required.r2_buckets ?? []).flatMap((b) => [b.binding, fill(b.bucket_name, instance)]),
    ...required.durable_objects.bindings.map((b) => b.name),
    ...required.workflows.flatMap((w) => [w.binding, fill(w.name, instance)]),
    ...required.ratelimits.map((l) => l.name),
    ...(required.send_email ?? []).map((b) => b.name),
    ...(required.backup_bucket ?? []).flatMap((b) => [b.binding, fill(b.bucket_name, instance)]),
    ...required.secrets.required,
    ...required.vars.required,
    ...required.vars.optional,
    ...required.classes,
    ...required.migrations.map((m) => m.tag),
    ...(appHost ? [appHost] : []),
  ];
}

// Plans the edits. `mode` "add" puts in everything (after clash checks);
// "sync" adds only what is missing. With "add", `o.keepDomains` lists the
// site's own hosts to write as custom domains before the admin host. Returns { text, changes, problems,
// warnings, form, config } where `text` is the new file text.
export function mergeConfig(text, required, o) {
  const nl = lineEnding(text);
  let root;
  try {
    root = parseTree(text);
  } catch (err) {
    return { problems: [`The Wrangler config is not valid JSON or JSONC: ${err.message}.`], warnings: [], changes: [] };
  }
  if (root.type !== "object") return { problems: ["The Wrangler config is not an object."], warnings: [], changes: [] };
  const cfg = plain(root);
  const problems = [];
  const warnings = [];
  const changes = [];
  // Lines the plan shows that are not changes (issue #156).
  const notes = [];
  const add = o.mode === "add";

  if (add) {
    const have = words(cfg);
    const clashes = ourNames(required, o.instance, o.appHost).filter((n) => have.has(n));
    for (const n of [...new Set(clashes)]) problems.push(`The config already has "${n}", a name opensignoff needs. Nothing is renamed or overwritten; remove or rename the site's own first.`);
    if ((cfg.compatibility_date ?? "") < required.compatibility_date) problems.push(`compatibility_date is ${cfg.compatibility_date ?? "not set"}; opensignoff needs ${required.compatibility_date} or later. add does not raise it, because a newer date can change the site's own behaviour.`);
    const envs = Object.entries(cfg.env ?? {}).filter(([, e]) => e && typeof e === "object" && Object.keys(e).length).map(([k]) => k);
    if (envs.length) warnings.push(`The environments ${envs.join(", ")} will lack opensignoff: add writes only top-level config.`);
  }
  const assets = cfg.assets;
  if (assets && assets.binding !== undefined && assets.binding !== "ASSETS") problems.push(`assets.binding is "${assets.binding}"; opensignoff serves the shell through ASSETS. Rename it to ASSETS first.`);
  if (assets && assets.run_worker_first !== undefined && assets.run_worker_first !== true) problems.push(`assets.run_worker_first is ${JSON.stringify(assets.run_worker_first)}; opensignoff needs exactly true (docs/embed.md section 6). add does not overwrite it.`);
  if (problems.length) return { problems, warnings, changes, config: cfg };

  const insertions = [];
  const rootEntries = [];
  // Entries for the container at `path`, or a new key holding them on the
  // deepest container that exists.
  const put = (path, entries, kind) => {
    if (!entries.length) return;
    const node = nodeAt(root, path);
    if (node) {
      insertions.push(...appendEntries(text, node, entries.map((e) => (kind === "object" ? `${JSON.stringify(e[0])}: ${inline(e[1])}` : inline(e))), nl));
      return;
    }
    let value = kind === "object" ? Object.fromEntries(entries) : entries;
    let depth = path.length - 1;
    while (depth > 0 && !nodeAt(root, path.slice(0, depth))) value = { [path[depth]]: value }, depth--;
    const parent = depth === 0 ? root : nodeAt(root, path.slice(0, depth));
    const member = `${JSON.stringify(path[depth])}: ${pretty(value)}`;
    if (parent === root) rootEntries.push(member);
    else insertions.push(...appendEntries(text, parent, [member], nl));
  };
  const missing = (list, have, key) => list.filter((x) => !(have ?? []).some((h) => h?.[key] === x[key]));

  if (add && adapterDefaultMain(cfg.main)) {
    const main = nodeAt(root, ["main"]);
    if (main) insertions.push({ at: main.start, del: main.end - main.start, text: JSON.stringify(ENTRY) });
    else rootEntries.push(`"main": ${JSON.stringify(ENTRY)}`);
    changes.push(`main: ${ENTRY}`);
  }
  if (!assets) {
    rootEntries.push(`"assets": ${inline({ binding: "ASSETS", run_worker_first: true })}`);
    changes.push("assets: ASSETS with run_worker_first true");
  } else {
    const e = [];
    if (assets.binding === undefined) e.push(["binding", "ASSETS"]);
    if (assets.run_worker_first === undefined) e.push(["run_worker_first", true]);
    put(["assets"], e, "object");
    if (e.length) changes.push(`assets: ${e.map(([k]) => k).join(" and ")}`);
  }
  const named = (label, list) => list.length && changes.push(`${label}: ${list.join(", ")}`);
  const loaders = missing(required.worker_loaders, cfg.worker_loaders, "binding");
  put(["worker_loaders"], loaders);
  named("worker_loaders", loaders.map((l) => l.binding));
  const dbs = missing(required.d1_databases, cfg.d1_databases, "binding").map((d) => ({ ...d, database_name: fill(d.database_name, o.instance) }));
  put(["d1_databases"], dbs);
  named("d1_databases", dbs.map((d) => `${d.binding} (${d.database_name})`));
  // Issue #262: the file store. Like the database, a deploy creates the
  // bucket when it is missing (R2 must be enabled on the account).
  // Issue #351: the backup bucket only with --backup-bucket (optional; the
  // kernel's backups can go to a plugin instead).
  const backupBuckets = missing(required.backup_bucket ?? [], cfg.r2_buckets, "binding").map((b) => ({ ...b, bucket_name: fill(b.bucket_name, o.instance) }));
  const buckets = [...missing(required.r2_buckets ?? [], cfg.r2_buckets, "binding").map((b) => ({ ...b, bucket_name: fill(b.bucket_name, o.instance) })), ...(o.backupBucket ? backupBuckets : [])];
  if (!o.backupBucket && backupBuckets.length) notes.push(`r2_buckets: the backup bucket was not added (optional; rerun with --backup-bucket to keep backups in R2)`);
  put(["r2_buckets"], buckets);
  named("r2_buckets", buckets.map((b) => `${b.binding} (${b.bucket_name})`));
  const dos = missing(required.durable_objects.bindings, cfg.durable_objects?.bindings, "name");
  put(["durable_objects", "bindings"], dos);
  named("durable_objects", dos.map((b) => `${b.name} (${b.class_name})`));

  // Durable Object lifecycle: the form the site already uses (section 4.3).
  const siteMigrations = cfg.migrations ?? [];
  const siteExports = cfg.exports ?? {};
  const form = siteMigrations.length ? "migrations" : "exports";
  if (form === "migrations") {
    const tags = new Set(siteMigrations.map((m) => m.tag));
    const ms = required.migrations.filter((m) => !tags.has(m.tag));
    put(["migrations"], ms);
    named("migrations", ms.map((m) => `${m.tag} (${m.new_sqlite_classes.join(", ")})`));
  } else {
    const ex = Object.entries(required.exports).filter(([c]) => !(c in siteExports));
    put(["exports"], ex, "object");
    named("exports", ex.map(([c]) => c));
    if (add && !Object.values(siteExports).some((e) => e?.type === "durable-object")) warnings.push("The site declares no Durable Object lifecycle, so opensignoff's classes go in exports, the form Cloudflare recommends. A Worker deployed with exports cannot go back to migrations.");
  }
  const wfs = missing(required.workflows, cfg.workflows, "binding").map((w) => ({ ...w, name: fill(w.name, o.instance) }));
  put(["workflows"], wfs);
  named("workflows", wfs.map((w) => w.name));
  const rls = missing(required.ratelimits, cfg.ratelimits, "name").map((l) => ({ ...l, namespace_id: fill(l.namespace_id, o.instance) }));
  put(["ratelimits"], rls);
  named("ratelimits", rls.map((l) => `${l.name} (${l.namespace_id})`));
  // Issue #156: the email channel (Cloudflare Email Service), only with
  // --email. Cloudflare's Wrangler docs: "Before you can bind an email
  // address to your Worker, you need to enable Email Routing and have at
  // least one verified email address." A deploy of a live site must not
  // depend on that unasked, so without the flag the plan says it was left out.
  const mail = missing(required.send_email ?? [], cfg.send_email, "name");
  if (o.email) {
    put(["send_email"], mail);
    named("send_email", mail.map((b) => `${b.name} (Cloudflare Email Service)`));
  } else if (mail.length) notes.push(`send_email: not added (needs Email Routing enabled and a verified address; rerun with --email)`);
  const crons = required.triggers.crons.filter((c) => !(cfg.triggers?.crons ?? []).includes(c));
  put(["triggers", "crons"], crons);
  named("triggers.crons", crons);
  if (add) {
    const vars = [["OS_APP_HOST", o.appHost], ["OS_PUBLIC_ORIGIN", o.publicOrigin]];
    put(["vars"], vars, "object");
    named("vars", vars.map(([k, v]) => `${k} = ${v}`));
    // Issue #151: the site's own domains go in first (keepDomains), because
    // once routes hold a custom domain, a deploy removes every custom domain
    // of the Worker that is not in them.
    const keep = (o.keepDomains ?? []).filter((h) => h !== o.appHost).map((h) => ({ pattern: h, custom_domain: true }));
    if (cfg.route !== undefined) problems.push(`The config uses "route"; add appends to "routes". Move the site's route into a "routes" list first.`);
    put(["routes"], [...keep, { pattern: o.appHost, custom_domain: true }]);
    if (keep.length) changes.push(`routes: ${keep.map((r) => r.pattern).join(", ")} (the site's custom domain${keep.length > 1 ? "s" : ""}, kept)`);
    changes.push(`routes: ${o.appHost} (custom domain)`);
  }
  const required2 = required.secrets.required;
  if (Array.isArray(cfg.secrets?.required)) {
    const s = required2.filter((n) => !cfg.secrets.required.includes(n));
    put(["secrets", "required"], s);
    named("secrets.required", s);
  } else if (o.declareSecrets) {
    const s = [...required2, ...(o.devVarsKeys ?? []).filter((k) => !required2.includes(k))];
    put(["secrets", "required"], s);
    named("secrets.required", s);
  }
  if (problems.length) return { problems, warnings, changes, config: cfg, form };

  if (rootEntries.length) insertions.push(...appendEntries(text, root, rootEntries, nl));
  const out = applyEdits(text, insertions);
  // A safety net for the editor: the new text must parse, and every value the
  // site had must still be there (lists may only grow at the end). Otherwise
  // nothing is written.
  let after;
  try {
    after = parseJsonc(out);
  } catch {
    after = undefined;
  }
  const replaced = add && adapterDefaultMain(cfg.main) ? ["main"] : [];
  if (after === undefined || !preserved(cfg, after, replaced)) {
    return { problems: ["opensignoff could not edit the Wrangler config safely (an editor fault), so nothing was written. Please report it with the config."], warnings, changes, config: cfg, form };
  }
  return { text: out, problems, warnings, changes, notes, form, config: cfg };
}

// Whether `after` keeps every value of `before`: objects keep each key,
// lists keep their entries as a prefix, other values are equal. `skip` names
// top-level keys that may change.
export function preserved(before, after, skip = []) {
  if (Array.isArray(before)) return Array.isArray(after) && after.length >= before.length && before.every((v, i) => preserved(v, after[i]));
  if (before && typeof before === "object") {
    return Boolean(after) && typeof after === "object" && !Array.isArray(after) && Object.keys(before).every((k) => skip.includes(k) || (k in after && preserved(before[k], after[k])));
  }
  return before === after;
}

// Insertions plus the one replacement (`del` characters at `at`).
function applyEdits(text, edits) {
  const del = edits.filter((e) => e.del);
  let out = applyInsertions(text, edits.filter((e) => !e.del).map((e) => ({ at: e.at, text: e.text })));
  for (const d of del) {
    // Insertions before the replaced span shift it.
    const shift = edits.filter((e) => !e.del && e.at <= d.at).reduce((n, e) => n + e.text.length, 0);
    out = out.slice(0, d.at + shift) + d.text + out.slice(d.at + shift + d.del);
  }
  return out;
}
