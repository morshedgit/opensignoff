// The store as the app, MCP and plugins use it (docs/store.md): every kind
// comes from a plugin and gets the same create, read, change, list and
// delete. The kernel gives no kind a meaning of its own.
import { effectiveScopes, type Manifest } from "../../contract/v0/validate.ts";
import type { KernelEnv } from "./env.ts";
import { getContacts } from "./crm.ts";
import { filesOf, imagesOf, linksOf, mergeData, nameProblem, type FieldDecl, type Kind } from "./kinds.ts";
import { getFiles, notRasterImages, notRasterMessage, RASTER_TYPES } from "./media.ts";
import { untrustedData, untrustedText } from "./mcp-shared.ts";
import { installedPlugins } from "./registry.ts";
import { database } from "./schema.ts";
import { itemSaved } from "./sends.ts";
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
    const actions = new Map((p.manifest.actions as { name: string; title?: string; roles?: string[]; input?: FieldDecl[] }[]).map((a) => [a.name, a]));
    // A row's or a detail screen's buttons: each action's title, roles and
    // input fields (issue #289), a link input's kind by its full name.
    const resolve = (names: readonly string[]) =>
      names.flatMap((n) => {
        const a = actions.get(n);
        return a ? [{ name: a.name, title: a.title ?? a.name, ...(a.roles ? { roles: a.roles } : {}), ...(a.input ? { input: a.input.map((f) => ({ ...f, ...(f.to ? { to: resolveTo(p.name, f.to) } : {}) })) } : {}) }] : [];
      });
    for (const k of p.manifest.store?.kinds ?? []) {
      const list: Kind["list"] = k.list
        ? {
            columns: k.list.columns ?? [],
            ...(k.list.status ? { status: k.list.status } : {}),
            ...(k.list.view ? { view: k.list.view } : {}),
            ...(k.list.cover ? { cover: k.list.cover } : {}),
            ...(k.list.meta ? { meta: k.list.meta } : {}),
            ...(k.list.people ? { people: k.list.people } : {}),
            ...(k.list.card ? { card: k.list.card } : {}),
            ...(k.list.empty ? { empty: k.list.empty } : {}),
            actions: resolve(k.list.actions ?? []),
          }
        : undefined;
      const { actions: detailActions, ...layout } = k.detail ?? {};
      const detail: Kind["detail"] = k.detail ? { ...layout, ...(detailActions ? { actions: resolve(detailActions) } : {}) } : undefined;
      out.push({
        name: `${p.name}.${k.name}`,
        title: k.title,
        plural: k.plural,
        owner: p.name,
        description: k.description ?? "",
        build: `${p.version} ${p.installedAt}`,
        ...(k.menu ? { menu: { section: k.menu.section, ...(k.menu.order !== undefined ? { order: k.menu.order } : {}), ...(k.menu.under !== undefined ? { under: k.menu.under } : {}) } } : {}),
        ...(list ? { list } : {}),
        ...(detail ? { detail } : {}),
        ...(k.stats ? { stats: k.stats } : {}),
        // Issue #350: a share kind is approvable while the plugin holds
        // gate.share; any other approvable kind while it holds gate.send.
        ...(k.approval && effectiveScopes(p.manifest.scopes).includes(k.approval.share ? "gate.share" : "gate.send") ? { approval: { ...k.approval, purpose: k.approval.purpose ?? "marketing" } } : {}),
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
    // Issue #288: an image field holds a raster image the workspace keeps.
    // Only a value this save sets is checked, so a thing whose image was
    // deleted from Media can still be saved (the app shows it as gone).
    const images = imagesOf(kind, merged.data).filter((i) => before?.data[i.field] !== i.id);
    for (const field of await notRasterImages(env, images)) problems.push(notRasterMessage(field));
    // Issue #350: a file field holds a file the workspace keeps, of any type.
    const files = filesOf(kind, merged.data).filter((i) => before?.data[i.field] !== i.id);
    if (files.length) {
      const kept = new Set((await getFiles(env, files.map((f) => f.id))).map((f) => f.id));
      for (const f of files) if (!kept.has(f.id)) problems.push(`${f.field} must be the id of a file in the workspace's files`);
    }
  }
  if (problems.length) throw new ThingError(422, "thing.invalid", problems);
  if (input.revision !== undefined && typeof input.revision !== "number") throw new ThingError(400, "input.invalid", ["revision must be a number"]);
  const by = actor.kind === "user" ? actor.userId : null;
  const links = linksOf(kind, merged.data);
  try {
    if (before) {
      const saved = await updateThing(env, before.id, { name: name as string, data: merged.data, by, links, ...(typeof input.revision === "number" ? { revision: input.revision } : {}) });
      // A change to an approvable item ends its approval (sends.ts).
      if (kind.approval) await itemSaved(env, saved);
      return saved;
    }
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
  if (kind.approval) await itemSaved(env, null, id);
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
    data[f.name] = typeof v === "string" && f.type !== "link" && f.type !== "choice" && f.type !== "date" && f.type !== "image" && f.type !== "file" ? untrustedText(v, source) : f.type === "json" ? untrustedData(v, source) : v;
  }
  return { id: t.id, kind: t.kind, owner: t.owner, name: untrustedText(t.name, source), data, createdBy: t.createdBy, createdAt: t.createdAt, updatedBy: t.updatedBy, updatedAt: t.updatedAt, revision: t.revision };
}

// The plain values of a thing, for a plugin's STORE stub: the declared
// fields only. Issue #288: a plugin reads image fields only on its own
// kinds (`reader`); the file behind one is MEDIA.get's, with media.read.
export function plainData(t: Pick<Thing, "data">, kind: Kind, reader?: string, canReadMedia = false): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of kind.fields) if (t.data[f.name] !== undefined && !((f.type === "image" || f.type === "file") && reader !== undefined && reader !== kind.owner && !canReadMedia)) out[f.name] = t.data[f.name];
  return out;
}

// What the app shows with things (issue #288), so it needs no request per
// card: each image's file (only raster images still kept; a missing one
// shows as a placeholder), the names of the things the list's meta links
// point at, and the people of `list.people` (the first 3 of each thing's
// contact ids, by name).
export type ShownFile = { id: string; name: string; contentType: string; size: number };
export type ThingRefs = {
  files: Record<string, ShownFile>;
  things: Record<string, ReturnType<typeof untrustedText>>;
  contacts: Record<string, { name: unknown }>;
};
export const PEOPLE_SHOWN = 3;
async function refsFor(env: KernelEnv, kind: Kind, list: readonly Thing[]): Promise<ThingRefs> {
  const fileIds = list.flatMap((t) => [...imagesOf(kind, t.data), ...filesOf(kind, t.data)].map((i) => i.id));
  const metaLinks = kind.fields.filter((f) => f.type === "link" && (kind.list?.meta ?? []).includes(f.name));
  const thingIds = list.flatMap((t) => metaLinks.flatMap((f) => (typeof t.data[f.name] === "string" ? [t.data[f.name] as string] : [])));
  const people = kind.fields.find((f) => f.name === kind.list?.people && f.type === "json");
  const contactIds = people ? list.flatMap((t) => (Array.isArray(t.data[people.name]) ? (t.data[people.name] as unknown[]).filter((x): x is string => typeof x === "string").slice(0, PEOPLE_SHOWN) : [])) : [];
  const [files, targets, contacts] = await Promise.all([getFiles(env, fileIds), getThings(env, [...new Set(thingIds)]), getContacts(env, [...new Set(contactIds)])]);
  const refs: ThingRefs = { files: {}, things: {}, contacts: {} };
  // A file field's file may be of any type; an image field's only raster.
  const anyType = new Set(list.flatMap((t) => filesOf(kind, t.data).map((i) => i.id)));
  for (const f of files) if (RASTER_TYPES.includes(f.contentType) || anyType.has(f.id)) refs.files[f.id] = { id: f.id, name: f.name, contentType: f.contentType, size: f.size };
  for (const x of targets) refs.things[x.id] = untrustedText(x.name, x.owner === "core" ? "user" : "plugin");
  for (const c of contacts) refs.contacts[c.id] = { name: c.name };
  return refs;
}

// Issue #324: where an approvable item's latest approval stands, for the
// app's header on its screen; null when it was never asked. The state, and
// the ticket's id while it waits or stands (issue #447), so the badge opens it.
export type ThingApproval = { state: "pending" | "active" | "rejected" | "expired" | "withdrawn" | "changed" | "replaced"; approvalId?: string };
export async function approvalOfThing(env: KernelEnv, id: string): Promise<ThingApproval | null> {
  const db = await database(env);
  const row = await db.prepare("SELECT id, state FROM item_approvals WHERE item_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").bind(id).first<{ id: string; state: ThingApproval["state"] }>();
  if (!row) return null;
  return row.state === "pending" || row.state === "active" ? { state: row.state, approvalId: row.id } : { state: row.state };
}

// `withApproval` (issue #324): the app's screen also gets the item's latest
// approval when the kind declares one.
export async function readThing(env: KernelEnv, kindName: string, id: string, o: { withApproval?: boolean } = {}) {
  const kind = await kindNamed(env, kindName);
  const t = await getThing(env, id, kind.name);
  if (!t) throw new ThingError(404, "thing.unknown", [`No ${kind.name} has that id.`]);
  const links = linksOf(kind, t.data);
  const targets = new Map((await getThings(env, links.map((l) => l.to))).map((x) => [x.id, x]));
  return {
    thing: thingView(t, kind),
    refs: await refsFor(env, kind, [t]),
    links: links.map((l) => ({ field: l.field, id: l.to, kind: l.kind, name: targets.get(l.to) ? untrustedText(targets.get(l.to)!.name, targets.get(l.to)!.owner === "core" ? "user" : "plugin") : null })),
    linkedFrom: (await linkedFrom(env, t.id)).map((l) => ({ id: l.id, kind: l.kind, field: l.field })),
    ...(o.withApproval && kind.approval ? { approval: await approvalOfThing(env, t.id) } : {}),
  };
}

export async function listThingViews(env: KernelEnv, kindName: string, o: ListOptions = {}) {
  const kind = await kindNamed(env, kindName);
  const r = await listThings(env, kind.name, { order: "updated", ...o, limit: Math.min(o.limit ?? 50, 100) });
  return { things: r.things.map((t) => thingView(t, kind)), next: r.next, refs: await refsFor(env, kind, r.things) };
}

export function kindView(k: Kind) {
  return { name: k.name, title: k.title, plural: k.plural, owner: k.owner, description: k.description, build: k.build, ...(k.menu ? { menu: k.menu } : {}), ...(k.list ? { list: k.list } : {}), ...(k.approval ? { approval: k.approval } : {}), ...(k.detail ? { detail: k.detail } : {}), ...(k.stats ? { stats: k.stats } : {}), fields: k.fields };
}
