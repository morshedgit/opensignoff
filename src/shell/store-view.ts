// The store screens (docs/store.md): one list and one editor for every kind
// a plugin declares (named "<plugin>.<name>"), made from the kind's
// description. Anyone signed in reads; an Owner or a Marketer saves and
// deletes (the kernel enforces both). Nothing here sends or publishes: that
// goes through a plugin and a sign-off. Kind titles, names and values are
// plugins' or people's text: shown as text, hidden characters as markers.
import type { KernelClient, KindFieldInfo, KindInfo, ThingRead, WorkspaceUser } from "./client.ts";
import { errorBox, errorMessages } from "./common.ts";
import { h, hOn, isPreviewPath, previewFrame, type FormValues, type VNode } from "./vdom.ts";
import { reveal } from "./visible.ts";
import { refusal } from "./plugin-view.ts";

// Choices this browser remembers (the editor's Code or Preview, and the
// preview's shape). The shell works the same without them.
export type Prefs = { get(key: string): string | null; set(key: string, value: string): void };
export const browserPrefs: Prefs = {
  get(key) {
    try {
      return typeof window === "undefined" ? null : window.localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key, value) {
    try {
      if (typeof window !== "undefined") window.localStorage.setItem(key, value);
    } catch {
      // Storage refused (private mode, full): the choice lasts this page only.
    }
  },
};
export const MODE_KEY = "opensignoff.store.mode";
export const SHAPE_KEY = "opensignoff.store.shape";
type Mode = "code" | "preview";
type Shape = "landscape" | "portrait";

export type StoreOptions = {
  client: KernelClient;
  onChange: () => void;
  navigate: (hash: string) => void;
  prefs?: Prefs;
};
type Status = { kind: "ok" | "error"; messages: string[] };

// A wrapped value as plain text (the shell shows it as text, never markup).
export function plain(v: unknown): unknown {
  if (v && typeof v === "object" && (v as { kind?: unknown }).kind === "untrusted_text") return String((v as { text: unknown }).text);
  if (v && typeof v === "object" && (v as { kind?: unknown }).kind === "untrusted_data") return (v as { data?: unknown; value?: unknown }).data ?? (v as { value?: unknown }).value;
  return v;
}
// A frame, or a note when the address is not one a frame may show.
const frameOr = (src: string, title: string, cls: string): VNode => (isPreviewPath(src) ? previewFrame(src, title, cls) : h("p", { class: "muted small" }, "This preview cannot be shown."));
const one = (s: string) => reveal(s, { newlines: false });
const shown = (v: unknown) => one(typeof plain(v) === "string" ? (plain(v) as string) : JSON.stringify(plain(v) ?? ""));
const mayWrite = (me: WorkspaceUser) => me.role === "owner" || me.role === "marketer";
// A field's value in a list cell, as text.
export function cellText(f: KindFieldInfo, v: unknown): string {
  const x = plain(v);
  if (x === undefined || x === null) return "";
  if (f.type === "boolean") return x === true ? "Yes" : "No";
  return typeof x === "string" ? x : typeof x === "number" ? String(x) : JSON.stringify(x);
}
// What a row action returned, as text: a string as it is, anything else as
// JSON, cut to 300 characters.
export function resultText(result: unknown): string {
  const x = plain(result);
  if (x === undefined || x === null) return "Done.";
  const s = typeof x === "string" ? x : JSON.stringify(x, (_k, v) => plain(v));
  return one(s.length > 300 ? `${s.slice(0, 300)}...` : s);
}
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
  readonly #prefs: Prefs;
  // The editor: Code or Preview, and the preview's shape, as this browser
  // last chose them.
  #mode: Mode;
  #shape: Shape;
  // The thing being edited ("<kind>/<id>"), what its form held when the
  // person last switched (so a switch loses nothing typed), and the html
  // fields whose preview is their draft rather than the saved value (or the
  // reason it could not be kept).
  #editing = "";
  #keep: FormValues | null = null;
  #drafts = new Map<string, "draft" | string>();
  // A list's status tab per kind, and what each row's last action returned
  // ("<kind>/<id>").
  readonly #filter = new Map<string, string>();
  readonly #rowResults = new Map<string, { kind: "ok" | "error"; text: string }>();

  constructor(o: StoreOptions) {
    this.#o = o;
    this.#prefs = o.prefs ?? browserPrefs;
    this.#mode = this.#prefs.get(MODE_KEY) === "preview" ? "preview" : "code";
    this.#shape = this.#prefs.get(SHAPE_KEY) === "portrait" ? "portrait" : "landscape";
  }

  leave(route: string): void {
    if (route !== "store") {
      this.#status = undefined;
      this.#forgetEdits();
      this.#filter.clear();
      this.#rowResults.clear();
    }
  }

  #forgetEdits(): void {
    this.#editing = "";
    this.#keep = null;
    this.#drafts.clear();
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
    const k = kind;
    // The kind's list declaration: its columns (the status among them), the
    // status tabs, and the actions this person's role may run.
    const byName = new Map(k.fields.map((f) => [f.name, f]));
    const status = k.list?.status !== undefined ? byName.get(k.list.status) : undefined;
    const columns = [...(k.list?.columns ?? []), ...(status && !(k.list?.columns ?? []).includes(status.name) ? [status.name] : [])].flatMap((n) => (byName.has(n) ? [byName.get(n)!] : []));
    const actions = (k.list?.actions ?? []).filter((a) => !a.roles || a.roles.includes(me.role));
    const all = things.things;
    // Tabs: All, then each status value present on this page, in the order
    // first seen (a choice field's options first, in their order).
    const values: string[] = [];
    if (status) {
      const present = new Set(all.map((t) => cellText(status, t.data[status.name])));
      for (const v of [...(status.options ?? []), ...all.map((t) => cellText(status, t.data[status.name]))]) if (present.has(v) && !values.includes(v)) values.push(v);
    }
    const filter = status ? this.#filter.get(k.name) : undefined;
    const showing = filter !== undefined && values.includes(filter) ? filter : null;
    const list = status && showing !== null ? all.filter((t) => cellText(status, t.data[status.name]) === showing) : all;
    const tab = (id: string, label: string, value: string | null) =>
      hOn("button", { type: "button", id, class: showing === value ? "seg on" : "seg", "aria-pressed": showing === value ? "true" : "false" }, { click: () => this.#setFilter(k.name, value) }, label);
    const tabs = status && values.length
      ? h("div", { class: "segs status-tabs", id: "store-status", role: "group", "aria-label": `Show by ${one(status.title)}` }, tab("status-all", "All", null), values.map((v, i) => tab(`status-${i}`, v === "" ? "(none)" : one(v), v)))
      : null;
    const rows = list.map((t) => {
      const result = this.#rowResults.get(`${k.name}/${t.id}`);
      return h(
        "tr",
        { id: `row-${t.id}` },
        h("td", {}, h("a", { href: storeHref(kindName, t.id) }, shown(t.name))),
        columns.map((f) => h("td", {}, one(cellText(f, t.data[f.name])))),
        h("td", {}, t.owner === "core" ? "You" : one(t.owner)),
        h("td", {}, t.updatedAt.slice(0, 10)),
        actions.length
          ? h(
              "td",
              { class: "row-actions" },
              actions.map((a) => hOn("button", { type: "button", class: "small", id: `act-${a.name}-${t.id}` }, { click: () => this.runRowAction(k, a.name, t.id) }, one(a.title))),
              result ? h("div", { class: result.kind === "ok" ? "notice ok" : "notice error", id: `result-${t.id}`, role: result.kind === "ok" ? "status" : "alert" }, result.text) : null,
            )
          : null,
      );
    });
    return h(
      "section",
      { class: "store" },
      this.#heading(k, one(k.plural)),
      k.description ? h("p", { class: "muted" }, reveal(k.description)) : null,
      this.#statusBox(),
      mayWrite(me) ? h("p", {}, h("a", { href: storeHref(kindName, "new"), class: "button primary", id: "store-new" }, `New ${one(k.title).toLowerCase()}`)) : null,
      tabs,
      rows.length
        ? h(
            "table",
            { id: "store-list" },
            h("thead", {}, h("tr", {}, h("th", {}, "Name"), columns.map((f) => h("th", {}, one(f.title))), h("th", {}, "Made by"), h("th", {}, "Changed"), actions.length ? h("th", {}, "Actions") : null)),
            h("tbody", {}, rows),
          )
        : h("p", { class: "muted" }, "Nothing here yet."),
    );
  }

  #setFilter(kind: string, value: string | null): void {
    if (value === null) this.#filter.delete(kind);
    else this.#filter.set(kind, value);
    this.#o.onChange();
  }

  // A row's button: the plugin's action with { id }, run as the signed-in
  // person through the plugin action route. The row shows what it returned,
  // or why it failed. A send or a publish returns its sign-off ticket.
  // Public so tests can drive it the same way the DOM applier does.
  async runRowAction(kind: KindInfo, action: string, id: string): Promise<void> {
    const key = `${kind.name}/${id}`;
    try {
      const result = await this.#o.client.runAction(kind.owner, action, { id });
      const refused = refusal(result);
      this.#rowResults.set(key, refused ? { kind: "error", text: refused.join(" ") } : { kind: "ok", text: resultText(result) });
    } catch (err) {
      this.#rowResults.set(key, { kind: "error", text: errorMessages(err).join(" ") });
    }
    this.#o.onChange();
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
    if (this.#editing !== `${k.name}/${id}`) {
      this.#forgetEdits();
      this.#editing = `${k.name}/${id}`;
    }
    // A kind with an html field or a preview View gets Code and Preview,
    // each the full width of the page.
    const previews = k.preview !== undefined || k.fields.some((f) => f.type === "html");
    const mode: Mode = previews ? this.#mode : "code";
    const keep = this.#keep;
    const saved = (f: KindFieldInfo) => (t ? plain(t.data[f.name]) : undefined);
    const valueOf = (f: KindFieldInfo): unknown => (keep && `f:${f.name}` in keep ? (f.type === "boolean" ? keep[`f:${f.name}`] === true || keep[`f:${f.name}`] === "on" : keep[`f:${f.name}`]) : saved(f));
    const nameValue = keep && typeof keep.name === "string" ? keep.name : t ? String(plain(t.name)) : "";
    const toggle = (value: string, label: string, on: boolean) => h("button", { type: "submit", name: "do", value, class: on ? "seg on" : "seg", "aria-pressed": on ? "true" : "false", formnovalidate: true }, label);
    const toolbar = previews
      ? h(
          "div",
          { class: "store-toggles", id: "store-toggles" },
          h("div", { class: "segs", role: "group", "aria-label": "Show" }, toggle("mode:code", "Code", mode === "code"), toggle("mode:preview", "Preview", mode === "preview")),
          mode === "preview" ? h("div", { class: "segs", role: "group", "aria-label": "Shape" }, toggle("shape:landscape", "Landscape", this.#shape === "landscape"), toggle("shape:portrait", "Portrait", this.#shape === "portrait")) : null,
        )
      : null;
    const body =
      mode === "code"
        ? [h("label", {}, "Name", h("input", { name: "name", value: nameValue, required: true, disabled: !writable })), k.fields.map((f) => this.#field(f, valueOf(f), writable))]
        : [h("input", { type: "hidden", name: "name", value: nameValue }), k.fields.map((f) => this.#hidden(f, valueOf(f))), this.#previews(k, t?.id ?? null)];
    const form = hOn(
      "form",
      { class: "form store-form", id: "store-form" },
      { submit: (v) => (typeof v.do === "string" && v.do !== "save" ? this.#switch(k, t ? { id: t.id, data: t.data } : null, writable, v) : this.save(k, t ? { id: t.id, revision: t.revision } : null, v)) },
      toolbar,
      body,
      h(
        "div",
        { class: "actions" },
        writable ? h("button", { type: "submit", class: "primary", name: "do", value: "save" }, "Save") : null,
        writable && t ? hOn("button", { type: "button", class: "danger", id: "store-delete" }, { click: () => this.#delete(k, t.id) }, "Delete") : null,
      ),
    );
    return h(
      "section",
      { class: "store" },
      h("p", {}, h("a", { href: storeHref(kindName) }, one(k.plural))),
      this.#heading(k, t ? shown(t.name) : `New ${one(k.title).toLowerCase()}`),
      this.#statusBox(),
      form,
      read && read.links.length ? h("p", { class: "muted" }, "Uses: ", read.links.map((l, i) => [i ? ", " : "", h("a", { href: storeHref(l.kind, l.id) }, `${one(l.kind)} ${l.name ? shown(l.name) : "(gone)"}`)])) : null,
      read && read.linkedFrom.length ? h("p", { class: "muted" }, "Used by: ", read.linkedFrom.map((l, i) => [i ? ", " : "", h("a", { href: storeHref(l.kind, l.id) }, one(l.kind))])) : null,
    );
  }

  // Preview: each html field, then the kind's View, in sealed frames
  // (vdom.ts previewFrame) the full width of the page, or phone-wide.
  #previews(k: KindInfo, thingId: string | null): VNode {
    const cls = `preview-frame ${this.#shape}`;
    const box = (id: string, caption: string, inner: VNode) => h("figure", { class: "preview-box", id }, h("figcaption", {}, caption), inner);
    const note = (text: string) => h("p", { class: "muted" }, text);
    const fields = k.fields
      .filter((f) => f.type === "html")
      .map((f) => {
        const d = this.#drafts.get(f.name);
        const src = d === "draft" ? `/api/drafts/${k.name}/${f.name}` : thingId ? `/api/store/${k.name}/${thingId}/html/${f.name}` : null;
        const inner = d !== undefined && d !== "draft" ? note(`The preview could not be shown: ${d}`) : src ? frameOr(src, `Preview of ${f.title}`, cls) : note("Nothing to show yet: write it under Code.");
        return box(`preview-${f.name}`, `${one(f.title)}, as it shows`, inner);
      });
    const view = k.preview
      ? box("thing-preview", `Shown by the plugin ${one(k.owner)}${thingId ? ", for this thing as saved" : ""}`, thingId ? frameOr(`/api/store/${k.name}/${thingId}/view`, `Preview by the plugin ${k.owner}`, cls) : note("Save it to see the preview."))
      : null;
    return h("div", { class: "previews" }, fields, view);
  }

  // A Code, Preview, Landscape or Portrait button: keep what the form holds,
  // keep each changed html field as the person's draft for its frame, and
  // remember the choice in this browser.
  async #switch(k: KindInfo, t: { id: string; data: Record<string, unknown> } | null, writable: boolean, values: FormValues): Promise<void> {
    const [what, choice] = String(values.do).split(":");
    this.#keep = values;
    if (what === "mode" && (choice === "code" || choice === "preview")) {
      this.#mode = choice;
      this.#prefs.set(MODE_KEY, choice);
    }
    if (what === "shape" && (choice === "landscape" || choice === "portrait")) {
      this.#shape = choice;
      this.#prefs.set(SHAPE_KEY, choice);
    }
    if (this.#mode === "preview" && writable) {
      for (const f of k.fields.filter((x) => x.type === "html")) {
        const typed = values[`f:${f.name}`];
        if (typeof typed !== "string") continue;
        const before = t ? plain(t.data[f.name]) : undefined;
        if (typed === (typeof before === "string" ? before : "") && (t || typed === "")) {
          this.#drafts.delete(f.name);
          continue;
        }
        try {
          await this.#o.client.saveDraft(k.name, f.name, typed);
          this.#drafts.set(f.name, "draft");
        } catch (err) {
          this.#drafts.set(f.name, errorMessages(err).join(" "));
        }
      }
    }
    this.#o.onChange();
  }

  // In Preview, the fields stay in the form as they were, so Save keeps them.
  #hidden(f: KindFieldInfo, value: unknown): VNode {
    const text = f.type === "boolean" ? (value === true ? "on" : "") : value === undefined || value === null ? "" : typeof value === "string" ? value : f.type === "json" ? JSON.stringify(value, null, 2) : String(value);
    return h("input", { type: "hidden", name: `f:${f.name}`, value: text });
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
      case "html":
        return h("label", {}, label, h("textarea", { name, rows: 20, class: "code", disabled: !writable }, text));
      case "longtext":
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
      this.#keep = values;
      return this.#o.onChange();
    }
    try {
      const saved = await this.#o.client.saveThing(kind.name, { ...(before ? { id: before.id, revision: before.revision } : {}), name: String(values.name ?? ""), data });
      this.#status = { kind: "ok", messages: ["Saved."] };
      // The screen now shows the thing as saved.
      this.#keep = null;
      this.#drafts.clear();
      if (!before) this.#o.navigate(storeHref(kind.name, saved.thing.id));
    } catch (err) {
      this.#status = { kind: "error", messages: errorMessages(err) };
      this.#keep = values;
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
