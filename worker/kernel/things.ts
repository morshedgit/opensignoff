// The store as the app, MCP and plugins use it (docs/store.md): every kind
// comes from a plugin and gets the same create, read, change, list and
// delete. The kernel gives no kind a meaning of its own.
import { effectiveScopes, type Manifest } from "../../contract/v0/validate.ts";
import type { KernelEnv } from "./env.ts";
import { fieldProblem, linksOf, mergeData, nameProblem, type FieldDecl, type Kind } from "./kinds.ts";
import { database } from "./schema.ts";
import { untrustedData, untrustedText } from "./mcp-shared.ts";
import { installedPlugins } from "./registry.ts";
import { deleteThing, getThing, getThings, insertThing, linkedFrom, listThings, StoreChanged, StoreFull, updateThing, type ListOptions, type Thing } from "./store.ts";

export class ThingError extends Error {
  readonly status: 400 | 403 | 404 | 409 | 422;
  readonly code: string;
  readonly problems: string[];
  constructor(status: 400 | 403 | 404 | 409 | 422, code: string, problems: string[]) {
    super(problems.join(" "));
    this.status = status;
    this.code = code;
    this.problems = problems;
  }
}

// Who acts on the store: a workspace user, or a plugin through its STORE stub.
export type StoreActor = { kind: "user"; userId: string; role: "owner" | "marketer" | "staff" } | { kind: "plugin"; manifest: Manifest };

// ---------------------------------------------------------------------------
// Kinds: every one from an installed plugin's manifest
// ---------------------------------------------------------------------------

// A link field's `to` names a kind of the same plugin by its short name, or
// any plugin's kind by its full name.
const resolveTo = (plugin: string, to: string | undefined) => (to === undefined ? undefined : to.includes(".") ? to : `${plugin}.${to}`);

export async function allKinds(env: KernelEnv, plugins?: Awaited<ReturnType<typeof installedPlugins>>): Promise<Kind[]> {
  const out: Kind[] = [];
  for (const p of plugins ?? (await installedPlugins(env))) {
    if (!effectiveScopes(p.manifest.scopes).includes("store.write")) continue;
    const actions = new Map((p.manifest.actions as { name: string; title?: string; roles?: string[] }[]).map((a) => [a.name, a]));
    for (const k of p.manifest.store?.kinds ?? []) {
      const list: Kind["list"] = k.list
        ? {
            columns: k.list.columns ?? [],
            ...(k.list.status ? { status: k.list.status } : {}),
            actions: (k.list.actions ?? []).flatMap((n) => {
              const a = actions.get(n);
              return a ? [{ name: a.name, title: a.title ?? a.name, ...(a.roles ? { roles: a.roles } : {}) }] : [];
            }),
          }
        : undefined;
      out.push({
        name: `${p.name}.${k.name}`,
        title: k.title,
        plural: k.plural,
        owner: p.name,
        description: k.description ?? "",
        ...(k.preview ? { preview: k.preview } : {}),
        ...(k.menu ? { menu: { section: k.menu.section, ...(k.menu.order !== undefined ? { order: k.menu.order } : {}) } } : {}),
        ...(list ? { list } : {}),
        fields: k.fields.map((f) => ({ ...f, ...(f.to ? { to: resolveTo(p.name, f.to) } : {}) }) as FieldDecl),
      });
    }
  }
  return out;
}

export async function kindNamed(env: KernelEnv, name: string, kinds?: Kind[]): Promise<Kind> {
  const k = (kinds ?? (await allKinds(env))).find((x) => x.name === name);
  if (!k) throw new ThingError(404, "kind.unknown", [`There is no kind ${name}. list_kinds lists them.`]);
  return k;
}

// ---------------------------------------------------------------------------
// Create, change, delete
// ---------------------------------------------------------------------------

// A workspace user (Owner or Marketer) writes things of every kind; a plugin
// with store.write only things of its own kinds.
function mayWrite(actor: StoreActor, kind: Kind): string | null {
  if (actor.kind === "user") return actor.role === "staff" ? "Only an Owner or a Marketer changes things in the store." : null;
  const m = actor.manifest;
  if (!effectiveScopes(m.scopes).includes("store.write")) return `plugin ${m.name} does not hold store.write`;
  return kind.owner === m.name ? null : `plugin ${m.name} may not write things of another plugin's kind`;
}

export type SaveInput = { id?: unknown; name?: unknown; data?: unknown; revision?: unknown };

export async function saveThing(env: KernelEnv, kindName: string, input: SaveInput, actor: StoreActor): Promise<Thing> {
  if (typeof input !== "object" || input === null) throw new ThingError(400, "input.invalid", ["give { name, data } (and id to change a thing)"]);
  const kind = await kindNamed(env, kindName);
  const before = input.id !== undefined ? await getThing(env, input.id, kind.name) : null;
  if (input.id !== undefined && !before) throw new ThingError(404, "thing.unknown", [`No ${kind.name} has that id.`]);
  const patch = (input.data ?? {}) as Record<string, unknown>;
  const refused = mayWrite(actor, kind);
  if (refused) throw new ThingError(403, "store.forbidden", [refused]);
  const name = input.name ?? before?.name;
  const problems: string[] = [];
  const np = nameProblem(name);
  if (np) problems.push(np);
  const merged = mergeData(kind, before?.data ?? {}, patch);
  problems.push(...merged.problems);
  if (problems.length === 0) {
    // Links point at things of the right kind that exist.
    const links = linksOf(kind, merged.data);
    const found = new Map((await getThings(env, links.map((l) => l.to))).map((x) => [x.id, x]));
    for (const l of links) if (found.get(l.to)?.kind !== l.kind) problems.push(`${l.field} must be the id of a ${l.kind} that exists`);
  }
  if (problems.length) throw new ThingError(422, "thing.invalid", problems);
  if (input.revision !== undefined && typeof input.revision !== "number") throw new ThingError(400, "input.invalid", ["revision must be a number"]);
  const by = actor.kind === "user" ? actor.userId : null;
  const links = linksOf(kind, merged.data);
  try {
    if (before) return await updateThing(env, before.id, { name: name as string, data: merged.data, by, links, ...(typeof input.revision === "number" ? { revision: input.revision } : {}) });
    const owner = actor.kind === "plugin" ? actor.manifest.name : "core";
    return await insertThing(env, { kind: kind.name, owner, name: name as string, data: merged.data, by, links });
  } catch (err) {
    if (err instanceof StoreChanged) throw new ThingError(409, "thing.changed", [err.message]);
    if (err instanceof StoreFull) throw new ThingError(409, "store.full", [`There is no room for another ${kind.name}. Delete one first.`]);
    throw err;
  }
}

export async function removeThing(env: KernelEnv, kindName: string, id: string, actor: StoreActor): Promise<void> {
  const kind = await kindNamed(env, kindName);
  const t = await getThing(env, id, kind.name);
  if (!t) throw new ThingError(404, "thing.unknown", [`No ${kind.name} has that id.`]);
  if (actor.kind === "user" && actor.role === "staff") throw new ThingError(403, "store.forbidden", ["Only an Owner or a Marketer deletes things in the store."]);
  if (actor.kind === "plugin" && kind.owner !== actor.manifest.name) throw new ThingError(403, "store.forbidden", [`plugin ${actor.manifest.name} deletes only things of its own kinds`]);
  // What linked to it keeps the link; reading it shows the target as gone.
  await deleteThing(env, id);
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

// A thing as it leaves the kernel: only the fields its kind declares now,
// text wrapped as data written by a person (source "user") or a plugin.
export function thingView(t: Thing, kind: Kind) {
  const source = t.owner === "core" ? ("user" as const) : ("plugin" as const);
  const data: Record<string, unknown> = {};
  for (const f of kind.fields) {
    const v = t.data[f.name];
    if (v === undefined) continue;
    data[f.name] = typeof v === "string" && f.type !== "link" && f.type !== "choice" && f.type !== "date" ? untrustedText(v, source) : f.type === "json" ? untrustedData(v, source) : v;
  }
  return { id: t.id, kind: t.kind, owner: t.owner, name: untrustedText(t.name, source), data, createdBy: t.createdBy, createdAt: t.createdAt, updatedBy: t.updatedBy, updatedAt: t.updatedAt, revision: t.revision };
}

// The plain values of a thing, for a plugin's STORE stub: the declared
// fields only.
export function plainData(t: Pick<Thing, "data">, kind: Kind): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of kind.fields) if (t.data[f.name] !== undefined) out[f.name] = t.data[f.name];
  return out;
}

export async function readThing(env: KernelEnv, kindName: string, id: string) {
  const kind = await kindNamed(env, kindName);
  const t = await getThing(env, id, kind.name);
  if (!t) throw new ThingError(404, "thing.unknown", [`No ${kind.name} has that id.`]);
  const links = linksOf(kind, t.data);
  const targets = new Map((await getThings(env, links.map((l) => l.to))).map((x) => [x.id, x]));
  return {
    thing: thingView(t, kind),
    links: links.map((l) => ({ field: l.field, id: l.to, kind: l.kind, name: targets.get(l.to) ? untrustedText(targets.get(l.to)!.name, targets.get(l.to)!.owner === "core" ? "user" : "plugin") : null })),
    linkedFrom: (await linkedFrom(env, t.id)).map((l) => ({ id: l.id, kind: l.kind, field: l.field })),
  };
}

export async function listThingViews(env: KernelEnv, kindName: string, o: ListOptions = {}) {
  const kind = await kindNamed(env, kindName);
  const r = await listThings(env, kind.name, { order: "updated", ...o, limit: Math.min(o.limit ?? 50, 100) });
  return { things: r.things.map((t) => thingView(t, kind)), next: r.next };
}

export function kindView(k: Kind) {
  return { name: k.name, title: k.title, plural: k.plural, owner: k.owner, description: k.description, ...(k.preview ? { preview: k.preview } : {}), ...(k.menu ? { menu: k.menu } : {}), ...(k.list ? { list: k.list } : {}), fields: k.fields };
}

// ---------------------------------------------------------------------------
// Previews (docs/store.md section 8)
// ---------------------------------------------------------------------------

// An html field of a kind, or a 404.
async function htmlField(env: KernelEnv, kindName: string, field: string): Promise<{ kind: Kind; field: FieldDecl }> {
  const kind = await kindNamed(env, kindName);
  const f = kind.fields.find((x) => x.name === field && x.type === "html");
  if (!f) throw new ThingError(404, "field.unknown", [`${kind.name} has no html field ${field}.`]);
  return { kind, field: f };
}

// The saved value of a thing's html field, as written ("" when empty).
export async function savedHtml(env: KernelEnv, kindName: string, id: string, field: string): Promise<string> {
  const { kind } = await htmlField(env, kindName, field);
  const t = await getThing(env, id, kind.name);
  if (!t) throw new ThingError(404, "thing.unknown", [`No ${kind.name} has that id.`]);
  return typeof t.data[field] === "string" ? (t.data[field] as string) : "";
}

// What a person is typing in an html field, before they save it: one draft
// per person, kind and field, kept for a day and shown only to them.
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
export async function saveDraft(env: KernelEnv, userId: string, kindName: string, field: string, html: unknown): Promise<void> {
  const { kind, field: f } = await htmlField(env, kindName, field);
  const problem = typeof html === "string" && html === "" ? null : fieldProblem(f, html);
  if (problem) throw new ThingError(422, "thing.invalid", [problem]);
  const db = await database(env);
  const now = new Date();
  await db.batch([
    db.prepare("DELETE FROM thing_drafts WHERE updated_at <= ?").bind(new Date(now.getTime() - DRAFT_TTL_MS).toISOString()),
    db
      .prepare("INSERT INTO thing_drafts (user_id, kind, field, html, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (user_id, kind, field) DO UPDATE SET html = excluded.html, updated_at = excluded.updated_at")
      .bind(userId, kind.name, field, html as string, now.toISOString()),
  ]);
}

export async function readDraft(env: KernelEnv, userId: string, kindName: string, field: string): Promise<string> {
  const { kind } = await htmlField(env, kindName, field);
  const db = await database(env);
  const row = await db
    .prepare("SELECT html FROM thing_drafts WHERE user_id = ? AND kind = ? AND field = ? AND updated_at > ?")
    .bind(userId, kind.name, field, new Date(Date.now() - DRAFT_TTL_MS).toISOString())
    .first<{ html: string }>();
  if (!row) throw new ThingError(404, "draft.unknown", ["Nothing has been typed in this field yet."]);
  return row.html;
}
