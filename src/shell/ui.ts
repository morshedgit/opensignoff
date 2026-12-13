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

export const COMPONENT_TYPES = ["Form", "DataTable", "Kanban", "StatCard", "ApprovalCard", "View"] as const;
export type ComponentType = (typeof COMPONENT_TYPES)[number];

type Format = "text" | "number" | "currency" | "date" | "datetime" | "badge";
export type FieldInput = "text" | "textarea" | "email" | "phone" | "number" | "date" | "select" | "checkbox" | "file";
export type FormField = { name: string; label: string; input: FieldInput; required?: boolean; placeholder?: string; options?: { value: string; label: string }[] };

export type FormDef = { type: "Form"; id: string; title?: string; action: string; submitLabel?: string; fields: FormField[] };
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
export type ComponentDef = FormDef | DataTableDef | KanbanDef | StatCardDef | ApprovalCardDef | ViewDef;
export type { Format };

export type CheckedComponent =
  | { ok: true; def: ComponentDef }
  // `type` is the plugin's value, shown as text in the error box.
  | { ok: false; type: string; id: string; problems: string[] };

// `menu` places the page in a top-level menu section (docs/shell.md section 1).
export type CheckedPage = { id: string; title: string; menu?: { section: string; order?: number }; components: CheckedComponent[] };

export type CheckedUi = { ok: true; pages: CheckedPage[] } | { ok: false; problems: string[] };

const ROOT = uiSchema as unknown as JsonSchema;

// The envelope schema: the full schema with any component accepted, so a bad
// component does not fail the whole document.
const ENVELOPE: JsonSchema = (() => {
  const copy = JSON.parse(JSON.stringify(uiSchema)) as any;
  copy.properties.pages.items.properties.components.items = { type: "object" };
  return copy;
})();

const KNOWN = new Set<string>(COMPONENT_TYPES);

export function checkUi(doc: unknown): CheckedUi {
  const envelopeErrors = validateSchema(ENVELOPE, doc, ENVELOPE);
  if (envelopeErrors.length) return { ok: false, problems: envelopeErrors.map(describe) };
  const pages = (doc as { pages: { id: string; title: string; menu?: { section: string; order?: number }; components: Record<string, unknown>[] }[] }).pages;
  return {
    ok: true,
    pages: pages.map((page) => ({ id: page.id, title: page.title, ...(page.menu ? { menu: page.menu } : {}), components: page.components.map(checkComponent) })),
  };
}

export function checkComponent(component: Record<string, unknown>): CheckedComponent {
  const type = typeof component.type === "string" ? component.type : JSON.stringify(component.type ?? null);
  const id = typeof component.id === "string" ? component.id : "";
  // Map lookup, not obj[type]: a type of "constructor" or "__proto__" must
  // not resolve to anything.
  if (!KNOWN.has(type)) return { ok: false, type, id, problems: [`Unknown component type "${type}". Known types: ${COMPONENT_TYPES.join(", ")}.`] };
  const errors = validateSchema({ $ref: `#/$defs/${type}` }, component, ROOT);
  if (errors.length) return { ok: false, type, id, problems: errors.map(describe) };
  return { ok: true, def: component as unknown as ComponentDef };
}

function describe(e: SchemaError): string {
  return e.path ? `${e.path}: ${e.message}` : e.message;
}
