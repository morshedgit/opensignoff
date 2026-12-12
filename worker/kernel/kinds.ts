// The kinds of thing the store keeps (docs/store.md section 1). A kind is a
// description: its fields, each with a type the store knows how to check.
// Pure: the kernel, the preview and the tests load it without a runtime.

export type FieldType = "text" | "longtext" | "html" | "number" | "boolean" | "choice" | "date" | "link" | "json";
export const FIELD_TYPES: readonly FieldType[] = ["text", "longtext", "html", "number", "boolean", "choice", "date", "link", "json"];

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
  // Set for a field a plugin added to a kind: stored as "<plugin>.<name>".
  plugin?: string;
};

export type Kind = {
  name: string;
  title: string;
  plural: string;
  owner: string;
  description: string;
  fields: FieldDecl[];
};

export const NAME_MAX = 120;
export const DATA_MAX_BYTES = 64 * 1024;
export const JSON_MAX_BYTES = 16 * 1024;
export const MAX_PER_KIND = 1000;

const DEFAULT_MAX: Partial<Record<FieldType, number>> = { text: 200, longtext: 10_000, html: 100_000 };

export const BUILT_IN_KINDS: readonly Kind[] = [
  {
    name: "template",
    title: "Template",
    plural: "Templates",
    owner: "core",
    description:
      "An email or text message to reuse. `text` is the plain-text version (and the whole of a text message); `html` is the email's HTML version. Blanks: {{ contact.name }}, {{ contact.firstName }}, {{ business.name }}, {{ business.address }}, each with an optional default ({{ contact.firstName | there }}). HTML may use the usual text, heading, list, table and link elements, inline style=\"...\" (colours, backgrounds without url(), fonts, sizes, spacing, borders, radius, widths, alignment, display; no negative values, no display:none or zero sizes, height only on tables, cells and images), bgcolor, align, valign, border, cellpadding, cellspacing and width/height on tables and cells, <font color>, and images as <img src=\"asset:<assetId>\"> of an uploaded PNG, JPEG, GIF, WebP or AVIF; no <style> element, script or form, and no outside image; links are absolute https: or mailto:.",
    fields: [
      { name: "subject", title: "Subject", type: "text", max: 200 },
      { name: "text", title: "Text version", type: "longtext", required: true, max: 10_000 },
      { name: "html", title: "HTML version", type: "html", max: 100_000 },
    ],
  },
  {
    name: "segment",
    title: "Segment",
    plural: "Segments",
    owner: "core",
    description: "A saved rule that picks contacts (tags, plugin contact fields, timeline entries, consent). It holds the rule, never a list of people.",
    fields: [{ name: "rule", title: "Rule", type: "json", required: true }],
  },
  {
    name: "campaign",
    title: "Campaign",
    plural: "Campaigns",
    owner: "core",
    description: "One marketing message to a segment, sent with one sign-off. Point it at a template, or write the subject and body here. Saving sends nothing; send_campaign asks for the sign-off.",
    fields: [
      { name: "channel", title: "Channel", type: "choice", options: ["email", "sms"], required: true },
      { name: "segment", title: "Segment", type: "link", to: "segment", required: true },
      { name: "template", title: "Template", type: "link", to: "template" },
      { name: "subject", title: "Subject", type: "text", max: 200 },
      { name: "body", title: "Body", type: "longtext", max: 10_000 },
      { name: "openTracking", title: "Open tracking", type: "boolean" },
    ],
  },
  {
    name: "form",
    title: "Form",
    plural: "Forms",
    owner: "core",
    description: 'A form a page places with <os-form ref="<formId>">. `fields` and `consent` have the shape of a plugin\'s public.forms entry (get_contract).',
    fields: [
      { name: "formId", title: "Form id", type: "text", max: 40, required: true },
      { name: "title", title: "Title", type: "text", max: 80 },
      { name: "fields", title: "Fields", type: "json", required: true },
      { name: "submitLabel", title: "Submit label", type: "text", max: 40 },
      { name: "consent", title: "Consent", type: "json" },
      { name: "thanksPath", title: "Thank-you page", type: "text", max: 100 },
    ],
  },
  {
    name: "page",
    title: "Page",
    plural: "Pages",
    owner: "core",
    description: "A public page: its path, title and HTML body (the page safe list), with optional CSS. Saving publishes nothing; publish_page asks for the sign-off.",
    fields: [
      { name: "path", title: "Path", type: "text", max: 100, required: true },
      { name: "title", title: "Title", type: "text", max: 200, required: true },
      { name: "description", title: "Description", type: "text", max: 500 },
      { name: "html", title: "HTML", type: "longtext", max: 200_000, required: true },
      { name: "css", title: "CSS", type: "longtext", max: 50_000 },
    ],
  },
  {
    name: "automation",
    title: "Automation",
    plural: "Automations",
    owner: "core",
    description:
      'A follow-up: a trigger ({ "event": "crm.contact.created" } or { "event": "form.submitted", "form": "<formId>" }) and steps ({ "sleep": "2 days" } or { "send": "<template id>", "channel": "email" }). Saved, not running yet: nothing runs it so far.',
    fields: [
      { name: "trigger", title: "Trigger", type: "json", required: true },
      { name: "steps", title: "Steps", type: "json", required: true },
      { name: "dailyCap", title: "Daily cap", type: "number", min: 1, max: 100_000 },
      { name: "endsAt", title: "Ends on", type: "date" },
    ],
  },
];

export const builtInKind = (name: string): Kind | null => BUILT_IN_KINDS.find((k) => k.name === name) ?? null;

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
// Values of plugin fields (keys with a dot) are kept as they are when the
// patch does not name them.
export function mergeData(kind: Kind, before: Record<string, unknown>, patch: unknown): { data: Record<string, unknown>; problems: string[] } {
  const problems: string[] = [];
  if (typeof patch !== "object" || patch === null || Array.isArray(patch)) return { data: before, problems: ["data must be an object"] };
  const byName = new Map(kind.fields.map((f) => [f.plugin ? `${f.plugin}.${f.name}` : f.name, f]));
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

// The link fields of a thing and the ids they hold.
export function linksOf(kind: Kind, data: Record<string, unknown>): { field: string; to: string; kind: string }[] {
  const out: { field: string; to: string; kind: string }[] = [];
  for (const f of kind.fields) {
    const key = f.plugin ? `${f.plugin}.${f.name}` : f.name;
    if (f.type === "link" && typeof data[key] === "string") out.push({ field: key, to: data[key] as string, kind: f.to ?? "" });
  }
  return out;
}
