// Checks a plugin's ui.json against contract/v0/ui.schema.json before the
// shell renders anything. The kernel validated it at install, but the shell
// does not trust that: it renders only what passes here.
//
// The document envelope (contractVersion, pages) must be valid or nothing is
// rendered. Each component is checked on its own against its $defs entry, so
// one unknown or broken component becomes an error box and the rest of the
// page still works.
import uiSchema from "../../contract/v0/ui.schema.json" with { type: "json" };
import { validateSchema, type JsonSchema, type SchemaError } from "../../contract/v0/jsonschema.ts";

export const COMPONENT_TYPES = ["Form", "DataTable", "Kanban", "StatCard", "ApprovalCard", "View", "Summary", "Section"] as const;
export type ComponentType = (typeof COMPONENT_TYPES)[number];

type Format = "text" | "number" | "currency" | "date" | "datetime" | "badge";
export type FieldInput = "text" | "textarea" | "email" | "phone" | "number" | "date" | "select" | "checkbox" | "file";
export type FormField = { name: string; label: string; input: FieldInput; required?: boolean; placeholder?: string; options?: { value: string; label: string }[] };

// Issue #260: groups of fields, shown after the fields no group names.
export type FormGroup = { title: string; fields: string[]; open?: boolean };
export type FormDef = { type: "Form"; id: string; title?: string; action: string; submitLabel?: string; fields: FormField[]; groups?: FormGroup[] };
export type DataTableDef = { type: "DataTable"; id: string; title?: string; source: string; pageSize?: number; columns: { field: string; label: string; format?: Format }[] };
export type KanbanDef = {
  type: "Kanban";
  id: string;
  title?: string;
  source: string;
  groupBy: string;
  lanes: { value: string; label: string }[];
  card: { title: string; subtitle?: string };
  move?: string;
};
export type StatCardDef = { type: "StatCard"; id: string; label: string; source: string; field: string; format?: Format; home?: boolean };
export type ApprovalCardDef = { type: "ApprovalCard"; id: string; title?: string; status?: "pending" | "approved" | "rejected" | "changes_requested" | "expired" | "all" };
// Contract 0.5 (docs/store.md section 7).
export type ViewDef = { type: "View"; id: string; title: string; source: string; height?: number };
// Issue #260: key facts, and a panel that folds. A Section's components
// are checked one by one, as a page's are.
export type SummaryDef = { type: "Summary"; id: string; title?: string; source: string; items: { field: string; label: string; format?: Format }[] };
export type SectionDef = { type: "Section"; id: string; title: string; summary?: string; open?: boolean; components: CheckedComponent[] };
export type ComponentDef = FormDef | DataTableDef | KanbanDef | StatCardDef | ApprovalCardDef | ViewDef | SummaryDef | SectionDef;
export type { Format };

export type CheckedComponent =
  | { ok: true; def: ComponentDef }
  // `type` is the plugin's value, shown as text in the error box.
  | { ok: false; type: string; id: string; problems: string[] };

// `settings` also shows the page as an entry under Settings (issue #287).
// `menu` makes it a whole page of the app's menu instead.
export type CheckedPage = { id: string; title: string; settings?: boolean; menu?: { section: string; order?: number }; components: CheckedComponent[] };

// `components`: the top-level list (issue #467), shown only where a kind or
// an approval names them (a kind's stats, its list's empty state, a thing's
// main view, an approval's samples), never as a page.
export type CheckedUi = { ok: true; pages: CheckedPage[]; components: CheckedComponent[] } | { ok: false; problems: string[] };

const ROOT = uiSchema as unknown as JsonSchema;

// The envelope schema: the full schema with any component accepted, so a bad
// component does not fail the whole document.
const ENVELOPE: JsonSchema = (() => {
  const copy = JSON.parse(JSON.stringify(uiSchema)) as any;
  copy.properties.pages.items.properties.components.items = { type: "object" };
  copy.properties.components.items = { type: "object" };
  return copy;
})();

const KNOWN = new Set<string>(COMPONENT_TYPES);

export function checkUi(doc: unknown): CheckedUi {
  const envelopeErrors = validateSchema(ENVELOPE, doc, ENVELOPE);
  if (envelopeErrors.length) return { ok: false, problems: envelopeErrors.map(describe) };
  const { pages, components } = doc as { pages: { id: string; title: string; settings?: boolean; menu?: { section: string; order?: number }; components: Record<string, unknown>[] }[]; components?: Record<string, unknown>[] };
  return {
    ok: true,
    pages: pages.map((page) => ({ id: page.id, title: page.title, ...(page.settings === true ? { settings: true } : {}), ...(page.menu ? { menu: page.menu } : {}), components: page.components.map(checkComponent) })),
    // Only the types a kind can name (ui.schema.json); a Section here is an error box.
    components: (components ?? []).map((c) => (c.type === "StatCard" || c.type === "View" ? checkComponent(c) : { ok: false as const, type: typeof c.type === "string" ? c.type : "", id: typeof c.id === "string" ? c.id : "", problems: ["Only a StatCard or a View may be in the components list."] })),
  };
}

export function checkComponent(component: Record<string, unknown>): CheckedComponent {
  const type = typeof component.type === "string" ? component.type : JSON.stringify(component.type ?? null);
  const id = typeof component.id === "string" ? component.id : "";
  // Map lookup, not obj[type]: a type of "constructor" or "__proto__" must
  // not resolve to anything.
  if (!KNOWN.has(type)) return { ok: false, type, id, problems: [`Unknown component type "${type}". Known types: ${COMPONENT_TYPES.join(", ")}.`] };
  // A Section is checked with its components as plain objects, then each
  // of them on its own: one broken component does not hide the others.
  const section = type === "Section" && Array.isArray(component.components);
  const shape = section ? { ...component, components: (component.components as unknown[]).map(() => ({ type: "View", id: "x", title: "x", source: "x" })) } : component;
  const errors = validateSchema({ $ref: `#/$defs/${type}` }, shape, ROOT);
  if (errors.length) return { ok: false, type, id, problems: errors.map(describe) };
  if (section) {
    const inner = (component.components as Record<string, unknown>[]).map((c) => (!c || typeof c !== "object" ? { ok: false as const, type: "", id: "", problems: ["Not a component."] } : c.type === "Section" ? { ok: false as const, type: "Section", id: typeof c.id === "string" ? c.id : "", problems: ["A Section cannot hold another Section."] } : checkComponent(c)));
    return { ok: true, def: { ...(component as unknown as SectionDef), components: inner } };
  }
  return { ok: true, def: component as unknown as ComponentDef };
}

// A page's components with those inside its Sections (issue #260).
export function flatComponents(components: readonly CheckedComponent[]): CheckedComponent[] {
  return components.flatMap((c) => (c.ok && c.def.type === "Section" ? [c, ...c.def.components] : [c]));
}

// Every component of a checked ui.json: its pages' (with their Sections')
// and its components list's (issue #467). A kind's stats, and Home, look
// their StatCards up here.
export function allComponents(checked: { pages: readonly CheckedPage[]; components: readonly CheckedComponent[] }): CheckedComponent[] {
  return [...checked.pages.flatMap((p) => flatComponents(p.components)), ...checked.components];
}

function describe(e: SchemaError): string {
  return e.path ? `${e.path}: ${e.message}` : e.message;
}
