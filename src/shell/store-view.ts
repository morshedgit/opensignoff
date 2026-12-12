// The store screens (docs/store.md): one list and one editor for every kind
// a plugin declares (named "<plugin>.<name>"), made from the kind's
// description. Anyone signed in reads; an Owner or a Marketer saves and
// deletes (the kernel enforces both). Nothing here sends or publishes: that
// goes through a plugin and a sign-off. Kind titles, names and values are
// plugins' or people's text: shown as text, hidden characters as markers.
import type { KernelClient, KindFieldInfo, KindInfo, ThingRead, WorkspaceUser } from "./client.ts";
import { errorBox, errorMessages } from "./common.ts";
import { h, hOn, type FormValues, type VNode } from "./vdom.ts";
import { reveal } from "./visible.ts";

export type StoreOptions = { client: KernelClient; onChange: () => void; navigate: (hash: string) => void };
type Status = { kind: "ok" | "error"; messages: string[] };

// A wrapped value as plain text (the shell shows it as text, never markup).
export function plain(v: unknown): unknown {
  if (v && typeof v === "object" && (v as { kind?: unknown }).kind === "untrusted_text") return String((v as { text: unknown }).text);
  if (v && typeof v === "object" && (v as { kind?: unknown }).kind === "untrusted_data") return (v as { data?: unknown; value?: unknown }).data ?? (v as { value?: unknown }).value;
  return v;
}
const one = (s: string) => reveal(s, { newlines: false });
const shown = (v: unknown) => one(typeof plain(v) === "string" ? (plain(v) as string) : JSON.stringify(plain(v) ?? ""));
const mayWrite = (me: WorkspaceUser) => me.role === "owner" || me.role === "marketer";
export const storeHref = (kind: string, id?: string) => `#/store/${encodeURIComponent(kind)}${id ? `/${encodeURIComponent(id)}` : ""}`;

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

export class StoreView {
  readonly #o: StoreOptions;
  #status: Status | undefined;

  constructor(o: StoreOptions) {
    this.#o = o;
  }

  leave(route: string): void {
    if (route !== "store") this.#status = undefined;
  }

  #statusBox(): VNode | null {
    const s = this.#status;
    return s ? h("div", { class: s.kind === "ok" ? "notice ok" : "notice error", role: s.kind === "ok" ? "status" : "alert" }, s.messages.length === 1 ? s.messages[0] : h("ul", {}, s.messages.map((m) => h("li", {}, m)))) : null;
  }

  // The kind's heading, with the plugin that declares it.
  #heading(k: KindInfo, title: string): VNode[] {
    return [h("h1", {}, title), h("p", { class: "muted small" }, `Kept by the plugin ${one(k.owner)}.`)];
  }

  async list(me: WorkspaceUser, kindName: string): Promise<VNode> {
    let kind: KindInfo | undefined;
    let things;
    try {
      kind = (await this.#o.client.listKinds()).find((k) => k.name === kindName);
      if (!kind) return h("section", { class: "store" }, h("h1", {}, "Not found"), h("p", {}, "No installed plugin keeps this kind of thing."));
      things = await this.#o.client.listThings(kindName);
    } catch (err) {
      return h("section", { class: "store" }, h("h1", {}, one(kindName)), errorBox("Could not load the list.", errorMessages(err)));
    }
    const rows = things.things.map((t) => h("tr", {}, h("td", {}, h("a", { href: storeHref(kindName, t.id) }, shown(t.name))), h("td", {}, t.owner === "core" ? "You" : one(t.owner)), h("td", {}, t.updatedAt.slice(0, 10))));
    return h(
      "section",
      { class: "store" },
      this.#heading(kind, one(kind.plural)),
      kind.description ? h("p", { class: "muted" }, reveal(kind.description)) : null,
      this.#statusBox(),
      mayWrite(me) ? h("p", {}, h("a", { href: storeHref(kindName, "new"), class: "button primary", id: "store-new" }, `New ${one(kind.title).toLowerCase()}`)) : null,
      rows.length ? h("table", { id: "store-list" }, h("thead", {}, h("tr", {}, h("th", {}, "Name"), h("th", {}, "Made by"), h("th", {}, "Changed"))), h("tbody", {}, rows)) : h("p", { class: "muted" }, "Nothing here yet."),
    );
  }

  async edit(me: WorkspaceUser, kindName: string, id: string): Promise<VNode> {
    let kind: KindInfo | undefined;
    let read: ThingRead | null = null;
    try {
      kind = (await this.#o.client.listKinds()).find((k) => k.name === kindName);
      if (!kind) return h("section", { class: "store" }, h("h1", {}, "Not found"), h("p", {}, "No installed plugin keeps this kind of thing."));
      if (id !== "new") read = await this.#o.client.getThing(kindName, id);
    } catch (err) {
      return h("section", { class: "store" }, h("h1", {}, one(kindName)), errorBox("Could not load it.", errorMessages(err)));
    }
    const k = kind;
    const t = read?.thing;
    const writable = mayWrite(me);
    const fields = k.fields.map((f) => this.#field(f, t ? plain(t.data[f.name]) : undefined, writable));
    return h(
      "section",
      { class: "store" },
      h("p", {}, h("a", { href: storeHref(kindName) }, one(k.plural))),
      this.#heading(k, t ? shown(t.name) : `New ${one(k.title).toLowerCase()}`),
      this.#statusBox(),
      hOn(
        "form",
        { class: "form", id: "store-form" },
        { submit: (v) => this.save(k, t ? { id: t.id, revision: t.revision } : null, v) },
        h("label", {}, "Name", h("input", { name: "name", value: t ? String(plain(t.name)) : "", required: true, disabled: !writable })),
        fields,
        h(
          "div",
          { class: "actions" },
          writable ? h("button", { type: "submit", class: "primary", name: "do", value: "save" }, "Save") : null,
          writable && t ? hOn("button", { type: "button", class: "danger", id: "store-delete" }, { click: () => this.#delete(k, t.id) }, "Delete") : null,
        ),
      ),
      read && read.links.length ? h("p", { class: "muted" }, "Uses: ", read.links.map((l, i) => [i ? ", " : "", h("a", { href: storeHref(l.kind, l.id) }, `${one(l.kind)} ${l.name ? shown(l.name) : "(gone)"}`)])) : null,
      read && read.linkedFrom.length ? h("p", { class: "muted" }, "Used by: ", read.linkedFrom.map((l, i) => [i ? ", " : "", h("a", { href: storeHref(l.kind, l.id) }, one(l.kind))])) : null,
    );
  }

  #field(f: KindFieldInfo, value: unknown, writable: boolean): VNode {
    const label = [one(f.title), f.required ? " *" : null];
    const name = `f:${f.name}`;
    const text = value === undefined || value === null ? "" : typeof value === "string" ? value : f.type === "json" ? JSON.stringify(value, null, 2) : String(value);
    switch (f.type) {
      case "boolean":
        return h("label", { class: "check" }, h("input", { type: "checkbox", name, checked: value === true, disabled: !writable }), label);
      case "choice":
        return h("label", {}, label, h("select", { name, disabled: !writable }, h("option", { value: "" }, "(none)"), (f.options ?? []).map((o) => h("option", { value: o, selected: o === text }, one(o)))));
      case "longtext":
      case "html":
      case "json":
        return h("label", {}, label, h("textarea", { name, rows: f.type === "longtext" ? 6 : 10, disabled: !writable }, text));
      default:
        return h("label", {}, label, h("input", { name, type: f.type === "number" ? "number" : f.type === "date" ? "date" : "text", value: text, disabled: !writable, placeholder: f.type === "link" ? `the id of a ${f.to ?? "thing"}` : null }));
    }
  }

  // Public so tests can drive it the same way the DOM applier does.
  async save(kind: KindInfo, before: { id: string; revision: number } | null, values: FormValues): Promise<void> {
    const data: Record<string, unknown> = {};
    const problems: string[] = [];
    for (const f of kind.fields) {
      const r = fieldValue(f, values[`f:${f.name}`]);
      if (r.problem) problems.push(r.problem);
      else if (!(before === null && r.value === null)) data[f.name] = r.value;
    }
    if (problems.length) {
      this.#status = { kind: "error", messages: problems };
      return this.#o.onChange();
    }
    try {
      const saved = await this.#o.client.saveThing(kind.name, { ...(before ? { id: before.id, revision: before.revision } : {}), name: String(values.name ?? ""), data });
      this.#status = { kind: "ok", messages: ["Saved."] };
      if (!before) this.#o.navigate(storeHref(kind.name, saved.thing.id));
    } catch (err) {
      this.#status = { kind: "error", messages: errorMessages(err) };
    }
    this.#o.onChange();
  }

  async #delete(kind: KindInfo, id: string): Promise<void> {
    try {
      await this.#o.client.deleteThing(kind.name, id);
      this.#status = { kind: "ok", messages: ["Deleted."] };
      this.#o.navigate(storeHref(kind.name));
    } catch (err) {
      this.#status = { kind: "error", messages: errorMessages(err) };
    }
    this.#o.onChange();
  }
}
