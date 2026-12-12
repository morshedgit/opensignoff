// The store as the app, MCP and plugins use it (docs/store.md): every kind,
// built-in or from a plugin, gets the same create, read, change, list and
// delete. A kind's own meaning is one check below (kindProblems); the rest is
// the description in kinds.ts.
import { effectiveScopes, pagePathProblem, publicFormProblems, STORE_BUILT_IN_KINDS, type Manifest, type PublicForm } from "../../contract/v0/validate.ts";
import { parseTemplate, TemplateError } from "../../src/shell/template.ts";
import { CAMPAIGN_BLANKS } from "./campaign-rules.ts";
import { checkEmailHtml } from "./email-html.ts";
import type { KernelEnv } from "./env.ts";
import { BUILT_IN_KINDS, linksOf, mergeData, nameProblem, type FieldDecl, type Kind } from "./kinds.ts";
import { untrustedData, untrustedText } from "./mcp-shared.ts";
import { installedPlugins } from "./registry.ts";
import { checkSegmentRule, SegmentInputError } from "./segments.ts";
import { deleteThing, getThing, getThings, insertThing, linkedFrom, listThings, StoreChanged, StoreFull, updateThing, type ListOptions, type Thing } from "./store.ts";
import { parseDuration } from "./time.ts";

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
// Kinds, with what installed plugins add
// ---------------------------------------------------------------------------

const resolveTo = (plugin: string, to: string | undefined) => (to === undefined ? undefined : STORE_BUILT_IN_KINDS.includes(to) ? to : `${plugin}.${to}`);

// Every kind: the built-in ones with the fields installed plugins add, then
// the plugins' own kinds.
export async function allKinds(env: KernelEnv, plugins?: Awaited<ReturnType<typeof installedPlugins>>): Promise<Kind[]> {
  const list = plugins ?? (await installedPlugins(env));
  const kinds = BUILT_IN_KINDS.map((k) => ({ ...k, fields: [...k.fields] }));
  const extra: Kind[] = [];
  for (const p of list) {
    const store = p.manifest.store;
    if (!store || !effectiveScopes(p.manifest.scopes).includes("store.write")) continue;
    for (const f of store.fields ?? []) {
      const k = kinds.find((x) => x.name === f.kind);
      if (!k) continue;
      const { kind: _kind, ...decl } = f;
      k.fields.push({ ...decl, ...(decl.to ? { to: resolveTo(p.name, decl.to) } : {}), required: false, plugin: p.name } as FieldDecl);
    }
    for (const k of store.kinds ?? []) {
      extra.push({ name: `${p.name}.${k.name}`, title: k.title, plural: k.plural, owner: p.name, description: k.description ?? "", fields: k.fields.map((f) => ({ ...f, ...(f.to ? { to: resolveTo(p.name, f.to) } : {}) }) as FieldDecl) });
    }
  }
  return [...kinds, ...extra];
}

export async function kindNamed(env: KernelEnv, name: string, kinds?: Kind[]): Promise<Kind> {
  const k = (kinds ?? (await allKinds(env))).find((x) => x.name === name);
  if (!k) throw new ThingError(404, "kind.unknown", [`There is no kind ${name}. list_kinds lists them.`]);
  return k;
}

const fieldKey = (f: FieldDecl) => (f.plugin ? `${f.plugin}.${f.name}` : f.name);

// ---------------------------------------------------------------------------
// Each kind's own check
// ---------------------------------------------------------------------------

function blanksProblems(text: unknown, field: string): string[] {
  if (typeof text !== "string") return [];
  try {
    return parseTemplate(text, field).flatMap((p) => (p.kind === "tag" && !CAMPAIGN_BLANKS.includes(p.name) ? [`${field}: {{ ${p.name} }} is not a blank; use {{ contact.name }}, {{ contact.firstName }}, {{ business.name }} or {{ business.address }}`] : []));
  } catch (err) {
    if (err instanceof TemplateError) return [`${field}: ${err.message}`];
    throw err;
  }
}

export const FORM_ID = /^[a-z][a-z0-9-]{0,39}$/;

// A form thing as a public.forms entry (forms.ts and pages.ts read it so).
export function formOf(t: Thing): PublicForm {
  const d = t.data;
  return {
    id: d.formId as string,
    title: (d.title as string | undefined) ?? t.name,
    submitLabel: (d.submitLabel as string | undefined) ?? "Send",
    fields: d.fields as PublicForm["fields"],
    ...(d.consent !== undefined ? { consent: d.consent as NonNullable<PublicForm["consent"]> } : {}),
    ...(d.thanksPath !== undefined ? { thanksPath: d.thanksPath as string } : {}),
  };
}

const TRIGGER_EVENTS = ["crm.contact.created", "form.submitted"];

async function kindProblems(env: KernelEnv, kind: Kind, t: { id?: string; name: string; data: Record<string, unknown> }, actor: StoreActor): Promise<string[]> {
  const d = t.data;
  switch (kind.name) {
    case "template": {
      const out = [...blanksProblems(d.subject, "subject"), ...blanksProblems(d.text, "text"), ...blanksProblems(d.html, "html")];
      if (typeof d.html === "string") {
        const r = await checkEmailHtml(env, d.html);
        if (!r.ok) out.push(...r.problems.map((p) => `html: ${p}`));
        // Stored as the check wrote it out, so what is kept is what was checked.
        else d.html = r.html;
      }
      return out;
    }
    case "segment":
      try {
        d.rule = await checkSegmentRule(env, d.rule, actor.kind === "plugin" ? { kind: "plugin", manifest: actor.manifest } : { kind: "user", userId: actor.userId });
        return [];
      } catch (err) {
        if (err instanceof SegmentInputError) return err.problems.map((p) => `rule: ${p}`);
        throw err;
      }
    case "campaign": {
      const out: string[] = [];
      if (d.template !== undefined && d.body !== undefined) out.push("give a template or a body, not both");
      if (d.template === undefined && d.body === undefined) out.push("give a template or a body");
      if (d.template !== undefined && d.subject !== undefined) out.push("the subject comes from the template");
      if (d.channel === "sms" && d.subject !== undefined) out.push("a text message has no subject");
      if (d.openTracking === true && d.channel !== "email") out.push("open tracking is for email only");
      out.push(...blanksProblems(d.subject, "subject"), ...blanksProblems(d.body, "body"));
      return out;
    }
    case "form": {
      if (typeof d.formId !== "string" || !FORM_ID.test(d.formId)) return ["formId must be lowercase letters, digits and hyphens, starting with a letter, at most 40"];
      const same = (await listThings(env, "form")).things.find((x) => x.id !== t.id && x.data.formId === d.formId);
      if (same) return [`another form already has the formId ${d.formId}`];
      return publicFormProblems(formOf({ name: t.name, data: d } as Thing));
    }
    case "page": {
      const p = pagePathProblem(String(d.path));
      return p ? [`path: ${p}`] : [];
    }
    case "automation": {
      const out: string[] = [];
      const tr = d.trigger as Record<string, unknown> | null;
      if (typeof tr !== "object" || tr === null || !TRIGGER_EVENTS.includes(tr.event as string)) out.push(`trigger must be { "event": ${TRIGGER_EVENTS.map((e) => `"${e}"`).join(" or ")} }`);
      else if (tr.event === "form.submitted" && (typeof tr.form !== "string" || !FORM_ID.test(tr.form))) out.push('a form.submitted trigger names its form: { "event": "form.submitted", "form": "<formId>" }');
      const steps = d.steps;
      if (!Array.isArray(steps) || steps.length < 1 || steps.length > 10) return [...out, "steps must be a list of 1 to 10 steps"];
      const templates = new Set((await getThings(env, steps.flatMap((s) => (typeof s?.send === "string" ? [s.send] : [])))).filter((x) => x.kind === "template").map((x) => x.id));
      steps.forEach((s: Record<string, unknown>, i: number) => {
        if (typeof s === "object" && s !== null && Object.keys(s).length === 1 && "sleep" in s) {
          if (parseDuration(s.sleep) === null) out.push(`step ${i + 1}: sleep takes a duration such as "2 days"`);
        } else if (typeof s === "object" && s !== null && typeof s.send === "string") {
          if (!templates.has(s.send)) out.push(`step ${i + 1}: send names a template that does not exist`);
          if (s.channel !== "email" && s.channel !== "sms") out.push(`step ${i + 1}: channel must be email or sms`);
        } else out.push(`step ${i + 1}: a step is { "sleep": "<duration>" } or { "send": "<template id>", "channel": "email" }`);
      });
      return out;
    }
    default:
      return [];
  }
}

// ---------------------------------------------------------------------------
// Create, change, delete
// ---------------------------------------------------------------------------

function mayWrite(actor: StoreActor, kind: Kind, thing: Thing | null, patch: Record<string, unknown>): string | null {
  if (actor.kind === "user") return actor.role === "staff" ? "Only an Owner or a Marketer changes things in the store." : null;
  const m = actor.manifest;
  if (kind.name === "segment") return "a plugin keeps segments through CRM.saveSegment (crm.segments.write)";
  if (!effectiveScopes(m.scopes).includes("store.write")) return `plugin ${m.name} does not hold store.write`;
  // Another plugin's kind, or another plugin's fields, on any thing.
  if (kind.name.includes(".") && !kind.name.startsWith(`${m.name}.`)) return `plugin ${m.name} may not write things of another plugin's kind`;
  const foreign = Object.keys(patch).find((k) => k.includes(".") && !k.startsWith(`${m.name}.`));
  if (foreign) return `plugin ${m.name} may not set ${foreign}, another plugin's field`;
  if (!thing) return null;
  if (thing.owner === m.name) return null;
  // Its own fields on another owner's thing.
  return Object.keys(patch).every((k) => k.startsWith(`${m.name}.`)) ? null : `plugin ${m.name} may change only its own fields on a ${kind.name} it did not make`;
}

export type SaveInput = { id?: unknown; name?: unknown; data?: unknown; revision?: unknown };

export async function saveThing(env: KernelEnv, kindName: string, input: SaveInput, actor: StoreActor): Promise<Thing> {
  if (typeof input !== "object" || input === null) throw new ThingError(400, "input.invalid", ["give { name, data } (and id to change a thing)"]);
  const kind = await kindNamed(env, kindName);
  const before = input.id !== undefined ? await getThing(env, input.id, kind.name) : null;
  if (input.id !== undefined && !before) throw new ThingError(404, "thing.unknown", [`No ${kind.name} has that id.`]);
  const patch = (input.data ?? {}) as Record<string, unknown>;
  let refused = mayWrite(actor, kind, before, typeof patch === "object" && patch !== null ? patch : {});
  if (!refused && actor.kind === "plugin" && before && before.owner !== actor.manifest.name && input.name !== undefined && input.name !== before.name) refused = `plugin ${actor.manifest.name} may not rename a ${kind.name} it did not make`;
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
  if (problems.length === 0) problems.push(...(await kindProblems(env, kind, { ...(before ? { id: before.id } : {}), name: name as string, data: merged.data }, actor)));
  if (problems.length) throw new ThingError(422, "thing.invalid", problems);
  if (input.revision !== undefined && typeof input.revision !== "number") throw new ThingError(400, "input.invalid", ["revision must be a number"]);
  const by = actor.kind === "user" ? actor.userId : null;
  const links = linksOf(kind, merged.data);
  try {
    if (before) return await updateThing(env, before.id, { name: name as string, data: merged.data, by, links, ...(typeof input.revision === "number" ? { revision: input.revision } : {}) });
    const owner = actor.kind === "plugin" ? actor.manifest.name : "core";
    return await insertThing(env, { kind: kind.name, owner, name: name as string, data: merged.data, by, links }, owner !== "core" ? { ownerCap: 50 } : {});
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
  if (actor.kind === "plugin" && t.owner !== actor.manifest.name) throw new ThingError(403, "store.forbidden", [`plugin ${actor.manifest.name} deletes only what it made`]);
  // What linked to it keeps the link; reading it shows the target as gone,
  // and a campaign whose template or segment is gone is refused when it is
  // asked for.
  await deleteThing(env, id);
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

// A thing as it leaves the kernel: only the fields its kind declares now (a
// plugin field is read only while the plugin declares it), text wrapped as
// data written by a person (source "user") or a plugin.
export function thingView(t: Thing, kind: Kind) {
  const source = t.owner === "core" ? ("user" as const) : ("plugin" as const);
  const data: Record<string, unknown> = {};
  for (const f of kind.fields) {
    const k = fieldKey(f);
    const v = t.data[k];
    if (v === undefined) continue;
    const s = f.plugin ? ("plugin" as const) : source;
    data[k] = typeof v === "string" && f.type !== "link" && f.type !== "choice" && f.type !== "date" ? untrustedText(v, s) : f.type === "json" ? untrustedData(v, s) : v;
  }
  return { id: t.id, kind: t.kind, owner: t.owner, name: untrustedText(t.name, source), data, createdBy: t.createdBy, createdAt: t.createdAt, updatedBy: t.updatedBy, updatedAt: t.updatedAt, revision: t.revision };
}

// The plain values of a thing for the kernel's own use (the gate, forms):
// the declared fields only.
export function plainData(t: Thing, kind: Kind): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of kind.fields) if (t.data[fieldKey(f)] !== undefined) out[fieldKey(f)] = t.data[fieldKey(f)];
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
  return { name: k.name, title: k.title, plural: k.plural, owner: k.owner, description: k.description, fields: k.fields.map((f) => ({ ...f, key: fieldKey(f) })) };
}

// ---------------------------------------------------------------------------
// Core pages and forms (docs/store.md section 3)
// ---------------------------------------------------------------------------

// The forms and pages the workspace makes itself belong to "core". Its
// "manifest" is made from the form things, so the page check, the card and
// the form endpoint read core forms the way they read a plugin's.
export async function coreManifest(env: KernelEnv): Promise<Manifest> {
  const forms = (await listThings(env, "form", { owner: "core", limit: 1000 })).things.map(formOf);
  return { contractVersion: "0.5", name: "core", version: "1.0.0", author: "core", scopes: ["forms.collect"], public: { forms } } as unknown as Manifest;
}

export type PagePublishAsk = { ok: true; ticket: { status: "pending_approval"; approvalId: string } } | { ok: false; status: 404 | 409 | 422; code: string; problems: string[] };

// Asks for sign-off to publish a page thing: the page check runs on its
// path, title, HTML and CSS (forms placed with <os-form ref="..."> are core
// forms), and one pages.publish ticket holds the exact document.
export async function requestPagePublish(env: KernelEnv, id: string, by: { userId: string; via: "shell" | "mcp" }): Promise<PagePublishAsk> {
  const t = await getThing(env, id, "page");
  if (!t) return { ok: false, status: 404, code: "page.unknown", problems: ["No page has that id."] };
  if (t.owner !== "core") return { ok: false, status: 409, code: "page.owner", problems: ["This page belongs to a plugin; the plugin asks to publish it."] };
  const { preparePage, PUBLISH_SCOPE, MAX_PENDING_PUBLISH } = await import("./pages.ts");
  const { PENDING_LIMIT_ERROR } = await import("./approvals.ts");
  const d = t.data;
  const r = await preparePage(env, "core", { path: d.path, title: d.title ?? t.name, ...(d.description !== undefined ? { description: d.description } : {}), html: d.html ?? "", ...(d.css !== undefined ? { css: d.css } : {}) } as never);
  if (!r.ok) return { ok: false, status: 422, code: "page.invalid", problems: r.problems.map((p) => p.message) };
  const { approvalQueue } = await import("./approvals.ts");
  try {
    const ticket = await approvalQueue(env).create({
      plugin: "core",
      scope: PUBLISH_SCOPE,
      title: `Publish ${r.page.path}`,
      request: { page: r.page, thingId: t.id },
      ...(by.via === "mcp" ? { requestedBy: by.userId } : { runBy: by.userId }),
      maxPending: MAX_PENDING_PUBLISH,
    } as never);
    return { ok: true, ticket: ticket as never };
  } catch (err) {
    if (!(err instanceof Error) || !err.message.includes(PENDING_LIMIT_ERROR)) throw err;
    return { ok: false, status: 409, code: "page.too-many-pending", problems: [`${MAX_PENDING_PUBLISH} pages already wait for sign-off. Decide some first.`] };
  }
}
