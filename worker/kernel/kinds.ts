// The kinds of thing the store keeps (docs/store.md). Every kind comes from
// a plugin's manifest (`store.kinds`) and is named "<plugin>.<name>". A kind
// is a description: its fields, each with a type the store knows how to
// check. Pure: the kernel, the preview and the tests load it without a
// runtime.
import type { RelatedDecl, TriggerDecl } from "../../contract/v0/validate.ts";

// `image` (issue #288): the id of a raster image in the workspace's files
// (media.ts); the app shows it, MEDIA.get resolves it. `file` (issue #350):
// the id of any file in the workspace's files.
export type FieldType = "text" | "longtext" | "html" | "number" | "boolean" | "choice" | "date" | "link" | "json" | "image" | "file";
export const FIELD_TYPES: readonly FieldType[] = ["text", "longtext", "html", "number", "boolean", "choice", "date", "link", "json", "image", "file"];
// A file's id, as media.ts writes it (FILE_ID there; kept here so this
// module stays pure).
export const IMAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type FieldDecl = {
  name: string;
  title: string;
  type: FieldType;
  required?: boolean;
  max?: number;
  min?: number;
  options?: string[];
  to?: string;
  description?: string;
};

export type Kind = {
  name: string;
  title: string;
  plural: string;
  owner: string;
  description: string;
  // The installed plugin's version and when it was installed (issue #301):
  // the app keeps a kind's cards for this exact install.
  build: string;
  // Where the app's menu lists it (docs/shell.md section 1).
  menu?: { section: string; order?: number; under?: string };
  // What its list shows besides the name: the plugin's actions resolved to
  // their titles and the roles that may run them (docs/store.md section 1).
  // Issue #288: `cover` (an image field shown at the top of each card),
  // `meta` (up to 3 fields shown as chips) and `people` (a json field of
  // contact ids shown as avatars, or a number shown as a count).
  // Issue #301: `card`, the query action that draws each thing's card
  // (sanitized by the kernel, card-sanitizer.ts); `empty`, the View shown
  // when the list has no things.
  list?: { columns: string[]; status?: string; actions: KindAction[]; view?: "table" | "board" | "cards"; cover?: string; meta?: string[]; people?: string; card?: string; empty?: string };
  // Its items need a sign-off before anything is sent under them
  // (docs/store.md section 9, sends.ts).
  approval?: KindApproval;
  // How the app lays out one thing's screen (issue #260, docs/store.md
  // section 1): summary fields first, then groups that fold.
  // Issue #289: `related` tables and `actions` buttons on that screen (the
  // actions resolved as the list's are).
  // Issue #301: `view`, the View that is a saved thing's main content (the
  // form behind Edit); `code`, fields edited only behind the Code button.
  detail?: { summary?: string[]; groups?: { title: string; fields: string[]; open?: boolean }[]; related?: RelatedDecl[]; actions?: KindAction[]; view?: string; panel?: string; code?: string[] };
  // Issue #289: StatCard ids of the plugin's ui.json, shown above the list.
  stats?: string[];
  fields: FieldDecl[];
};
// `share` (issue #350): the file and image fields whose files an approved
// item may hand out links to; such a kind sends nothing (`purpose` is unused).
// `team` and purpose "internal" (issue #367): the json field naming who on
// the team is told; the kernel sends it (internal.ts).
export type KindApproval = { purpose: "marketing" | "transactional" | "internal"; card: { fields: string[]; samples?: string }; audience?: string; on?: TriggerDecl; flow?: string; sender?: string; share?: string[]; shareMinutes?: number | string; team?: string };
// `input` (issue #289): what a person gives when they run it, as fields.
export type KindAction = { name: string; title: string; roles?: string[]; input?: FieldDecl[] };

export const NAME_MAX = 120;
export const DATA_MAX_BYTES = 64 * 1024;
export const JSON_MAX_BYTES = 16 * 1024;
export const MAX_PER_KIND = 1000;

const DEFAULT_MAX: Partial<Record<FieldType, number>> = { text: 200, longtext: 10_000, html: 100_000 };

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

export function nameProblem(v: unknown): string | null {
  if (typeof v !== "string" || v.trim() === "" || v.trim().length > NAME_MAX || /[\r\n]/.test(v) || CONTROL.test(v)) return `name must be one line of 1 to ${NAME_MAX} characters`;
  return null;
}

// One field's value against its declaration. `undefined` and null clear a
// field; whether it may be cleared is the caller's (required) check.
export function fieldProblem(f: FieldDecl, v: unknown): string | null {
  const max = f.max ?? DEFAULT_MAX[f.type];
  switch (f.type) {
    case "text":
      if (typeof v !== "string") return `${f.name} must be text`;
      if (/[\r\n]/.test(v) || CONTROL.test(v)) return `${f.name} must be one line`;
      if (v.length > (max ?? 200)) return `${f.name} must be at most ${max ?? 200} characters`;
      return null;
    case "longtext":
    case "html":
      if (typeof v !== "string") return `${f.name} must be text`;
      if (CONTROL.test(v.replace(/\t/g, ""))) return `${f.name} has a control character`;
      if (v.length > (max ?? 10_000)) return `${f.name} must be at most ${max ?? 10_000} characters`;
      return null;
    case "number":
      if (typeof v !== "number" || !Number.isFinite(v)) return `${f.name} must be a number`;
      if (f.min !== undefined && v < f.min) return `${f.name} must be at least ${f.min}`;
      if (f.max !== undefined && v > f.max) return `${f.name} must be at most ${f.max}`;
      return null;
    case "boolean":
      return typeof v === "boolean" ? null : `${f.name} must be true or false`;
    case "choice":
      return typeof v === "string" && (f.options ?? []).includes(v) ? null : `${f.name} must be one of ${(f.options ?? []).join(", ")}`;
    case "date":
      return typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) ? null : `${f.name} must be a date, YYYY-MM-DD`;
    case "link":
      return typeof v === "string" && v.length > 0 && v.length <= 100 ? null : `${f.name} must be the id of a ${f.to ?? "thing"}`;
    case "image":
      return typeof v === "string" && IMAGE_ID.test(v) ? null : `${f.name} must be the id of an image in the workspace's files`;
    case "file":
      return typeof v === "string" && IMAGE_ID.test(v) ? null : `${f.name} must be the id of a file in the workspace's files`;
    case "json":
      try {
        return new TextEncoder().encode(JSON.stringify(v)).length <= JSON_MAX_BYTES ? null : `${f.name} must be at most ${JSON_MAX_BYTES} bytes as JSON`;
      } catch {
        return `${f.name} must be JSON`;
      }
  }
}

// The data of a thing after a change: `patch` replaces the fields it names
// (null or undefined clears one) and keeps the rest. Unknown keys and values
// that fail their type are problems; so is a required field left empty.
export function mergeData(kind: Kind, before: Record<string, unknown>, patch: unknown): { data: Record<string, unknown>; problems: string[] } {
  const problems: string[] = [];
  if (typeof patch !== "object" || patch === null || Array.isArray(patch)) return { data: before, problems: ["data must be an object"] };
  const byName = new Map(kind.fields.map((f) => [f.name, f]));
  const data: Record<string, unknown> = { ...before };
  for (const [k, v] of Object.entries(patch as Record<string, unknown>)) {
    const f = byName.get(k);
    if (!f) {
      problems.push(`${kind.name} has no field ${k}`);
      continue;
    }
    if (v === null || v === undefined || v === "") {
      delete data[k];
      continue;
    }
    const p = fieldProblem(f, v);
    if (p) problems.push(p);
    else data[k] = v;
  }
  for (const f of kind.fields) if (f.required && (data[f.name] === undefined || data[f.name] === null)) problems.push(`${f.name} is required`);
  if (problems.length === 0 && new TextEncoder().encode(JSON.stringify(data)).length > DATA_MAX_BYTES) problems.push(`a ${kind.name} may hold at most ${DATA_MAX_BYTES} bytes`);
  return { data, problems };
}

// Issue #289: an action's input against the fields it declares, before the
// plugin is called. Each value is checked as a store field of its type; an
// empty value ("", null or missing) is a problem only for a required field.
// Link fields are only shaped here: the caller checks that each exists.
export function actionInputProblems(fields: readonly FieldDecl[], input: unknown): { path: string; message: string }[] {
  const out: { path: string; message: string }[] = [];
  const obj = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  for (const f of fields) {
    const v = obj[f.name];
    if (v === undefined || v === null || v === "") {
      if (f.required) out.push({ path: `/${f.name}`, message: `${f.name} is required` });
      continue;
    }
    const p = fieldProblem(f, v);
    if (p) out.push({ path: `/${f.name}`, message: p });
  }
  return out;
}

// The input without its empty optional fields ("" or null), so every
// caller hands the plugin what the app's dialog does. Call it after
// actionInputProblems, which refuses an empty required one.
export function withoutEmptyInputs(fields: readonly FieldDecl[], input: unknown): unknown {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const out = { ...(input as Record<string, unknown>) };
  for (const f of fields) if (out[f.name] === "" || out[f.name] === null) delete out[f.name];
  return out;
}

// The image fields of a thing and the file ids they hold (issue #288).
export function imagesOf(kind: Pick<Kind, "fields">, data: Record<string, unknown>): { field: string; id: string }[] {
  return kind.fields.flatMap((f) => (f.type === "image" && typeof data[f.name] === "string" ? [{ field: f.name, id: data[f.name] as string }] : []));
}

// Issue #350: the file fields of a thing (any file) and the ids they hold.
export function filesOf(kind: Pick<Kind, "fields">, data: Record<string, unknown>): { field: string; id: string }[] {
  return kind.fields.flatMap((f) => (f.type === "file" && typeof data[f.name] === "string" ? [{ field: f.name, id: data[f.name] as string }] : []));
}

// The link fields of a thing and the ids they hold.
export function linksOf(kind: Kind, data: Record<string, unknown>): { field: string; to: string; kind: string }[] {
  const out: { field: string; to: string; kind: string }[] = [];
  for (const f of kind.fields) if (f.type === "link" && typeof data[f.name] === "string") out.push({ field: f.name, to: data[f.name] as string, kind: f.to ?? "" });
  return out;
}
