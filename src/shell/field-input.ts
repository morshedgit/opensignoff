// One field of a form made from a field declaration (a kind's field, or an
// action's input, issue #289): the control, and the value read back from
// what the form holds. The store's editor and the action dialog
// (action-dialog.ts) both use these. Titles and options are plugin text:
// shown as text, hidden characters as markers.
import type { KindFieldInfo } from "./client.ts";
import { h, type VNode } from "./vdom.ts";
import { reveal } from "./visible.ts";

const one = (s: string) => reveal(s, { newlines: false });

// The form value of one field, from what the editor holds.
export function fieldValue(f: KindFieldInfo, raw: string | boolean | undefined): { value?: unknown; problem?: string } {
  if (f.type === "boolean") return { value: raw === true || raw === "on" };
  const s = typeof raw === "string" ? raw : "";
  if (s.trim() === "") return { value: null };
  switch (f.type) {
    case "number": {
      const n = Number(s);
      return Number.isFinite(n) ? { value: n } : { problem: `${f.title}: not a number` };
    }
    case "json":
      try {
        return { value: JSON.parse(s) };
      } catch {
        return { problem: `${f.title}: not valid JSON` };
      }
    default:
      return { value: s };
  }
}

// The control of one field, named "f:<name>" in its form.
export function fieldControl(f: KindFieldInfo, value: unknown, writable: boolean, invalid = false): VNode {
  const bad = invalid ? "true" : null;
  const label = [one(f.title), f.required ? " *" : null];
  const name = `f:${f.name}`;
  const text = value === undefined || value === null ? "" : typeof value === "string" ? value : f.type === "json" ? JSON.stringify(value, null, 2) : String(value);
  switch (f.type) {
    case "boolean":
      return h("label", { class: "check" }, h("input", { type: "checkbox", name, checked: value === true, disabled: !writable, "aria-invalid": bad }), label);
    case "choice":
      return h("label", {}, label, h("select", { name, disabled: !writable, "aria-invalid": bad }, h("option", { value: "" }, "(none)"), (f.options ?? []).map((o) => h("option", { value: o, selected: o === text }, one(o)))));
    case "html":
      return h("label", {}, label, h("textarea", { name, rows: 20, class: "code", disabled: !writable, "aria-invalid": bad }, text));
    case "longtext":
    case "json":
      return h("label", {}, label, h("textarea", { name, rows: f.type === "longtext" ? 6 : 10, disabled: !writable, "aria-invalid": bad }, text));
    default:
      return h("label", {}, label, h("input", { name, type: f.type === "number" ? "number" : f.type === "date" ? "date" : "text", value: text, disabled: !writable, "aria-invalid": bad, placeholder: f.type === "link" ? `the id of a ${f.to ?? "thing"}` : null }));
  }
}
