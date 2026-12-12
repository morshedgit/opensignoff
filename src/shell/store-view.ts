// The store screens (docs/store.md): one list and one editor for every kind,
// built-in or added by a plugin, made from the kind's description. Anyone
// signed in reads; an Owner or a Marketer saves and deletes (the kernel
// enforces both). A campaign is sent, and a page published, only through a
// sign-off. Names and values are people's or plugins' text: shown as text,
// hidden characters as markers.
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
const shown = (v: unknown) => reveal(typeof plain(v) === "string" ? (plain(v) as string) : JSON.stringify(plain(v) ?? ""), { newlines: false });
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

  async index(): Promise<VNode> {
    let kinds: readonly KindInfo[];
    try {
      kinds = await this.#o.client.listKinds();
    } catch (err) {
      return h("section", { class: "store" }, h("h1", {}, "Library"), errorBox("Could not load the kinds.", errorMessages(err)));
    }
    return h(
      "section",
      { class: "store" },
      h("h1", {}, "Library"),
      h("p", { class: "muted" }, "Everything you make for marketing, in one place. Your AI client reaches the same things over MCP."),
      h("ul", { id: "store-kinds" }, kinds.map((k) => h("li", {}, h("a", { href: storeHref(k.name) }, reveal(k.plural, { newlines: false })), k.owner && k.owner !== "core" ? h("small", { class: "muted" }, ` (added by ${reveal(k.owner, { newlines: false })})`) : null))),
    );
  }

  async list(me: WorkspaceUser, kindName: string): Promise<VNode> {
    let kind: KindInfo | undefined;
    let things;
    try {
      kind = (await this.#o.client.listKinds()).find((k) => k.name === kindName);
      if (!kind) return h("section", { class: "store" }, h("h1", {}, "Not found"), h("p", {}, "There is no such kind."));
      things = await this.#o.client.listThings(kindName);
    } catch (err) {
      return h("section", { class: "store" }, h("h1", {}, kindName), errorBox("Could not load the list.", errorMessages(err)));
    }
    const rows = things.things.map((t) => h("tr", {}, h("td", {}, h("a", { href: storeHref(kindName, t.id) }, shown(t.name))), h("td", {}, t.owner === "core" ? "You" : reveal(t.owner, { newlines: false })), h("td", {}, t.updatedAt.slice(0, 10))));
    return h(
      "section",
      { class: "store" },
      h("p", {}, h("a", { href: "#/store" }, "Library")),
      h("h1", {}, reveal(kind.plural, { newlines: false })),
      kind.description ? h("p", { class: "muted" }, reveal(kind.description)) : null,
      this.#statusBox(),
      mayWrite(me) ? h("p", {}, h("a", { href: storeHref(kindName, "new"), class: "button primary", id: "store-new" }, `New ${kind.title.toLowerCase()}`)) : null,
      rows.length ? h("table", { id: "store-list" }, h("thead", {}, h("tr", {}, h("th", {}, "Name"), h("th", {}, "Made by"), h("th", {}, "Changed"))), h("tbody", {}, rows)) : h("p", { class: "muted" }, "Nothing here yet."),
    );
  }

  async edit(me: WorkspaceUser, kindName: string, id: string): Promise<VNode> {
    let kind: KindInfo | undefined;
    let read: ThingRead | null = null;
    try {
      kind = (await this.#o.client.listKinds()).find((k) => k.name === kindName);
      if (!kind) return h("section", { class: "store" }, h("h1", {}, "Not found"), h("p", {}, "There is no such kind."));
      if (id !== "new") read = await this.#o.client.getThing(kindName, id);
    } catch (err) {
      return h("section", { class: "store" }, h("h1", {}, kindName), errorBox("Could not load it.", errorMessages(err)));
    }
    const k = kind;
    const t = read?.thing;
    const writable = mayWrite(me);
    const fields = k.fields.map((f) => this.#field(f, t ? plain(t.data[f.key]) : undefined, writable));
    const actions: VNode[] = [];
    if (writable) actions.push(h("button", { type: "submit", class: "primary", name: "do", value: "save" }, "Save"));
    if (writable && t && kindName === "campaign") actions.push(hOn("button", { type: "button", id: "store-send" }, { click: () => this.#ask(() => this.#o.client.sendCampaignThing(t.id), "The campaign waits for sign-off in Approvals. Nothing was sent.") }, "Ask for sign-off to send"));
    if (writable && t && kindName === "page") actions.push(hOn("button", { type: "button", id: "store-publish" }, { click: () => this.#ask(() => this.#o.client.publishPageThing(t.id), "The page waits for sign-off in Approvals. Nothing was published.") }, "Ask for sign-off to publish"));
    if (writable && t) actions.push(hOn("button", { type: "button", class: "danger", id: "store-delete" }, { click: () => this.#delete(k, t.id) }, "Delete"));
    return h(
      "section",
      { class: "store" },
      h("p", {}, h("a", { href: storeHref(kindName) }, reveal(k.plural, { newlines: false }))),
      h("h1", {}, t ? shown(t.name) : `New ${k.title.toLowerCase()}`),
      kindName === "automation" ? h("p", { class: "notice", id: "store-not-running" }, "Saved, not running yet: an automation kept here does not run so far.") : null,
      this.#statusBox(),
      hOn(
        "form",
        { class: "form", id: "store-form" },
        { submit: (v) => this.save(k, t ? { id: t.id, revision: t.revision } : null, v) },
        h("label", {}, "Name", h("input", { name: "name", value: t ? String(plain(t.name)) : "", required: true, disabled: !writable })),
        fields,
        h("div", { class: "actions" }, actions),
      ),
      read && read.links.length ? h("p", { class: "muted" }, "Uses: ", read.links.map((l, i) => [i ? ", " : "", h("a", { href: storeHref(l.kind, l.id) }, `${l.kind} ${l.name ? shown(l.name) : "(gone)"}`)])) : null,
      read && read.linkedFrom.length ? h("p", { class: "muted" }, "Used by: ", read.linkedFrom.map((l, i) => [i ? ", " : "", h("a", { href: storeHref(l.kind, l.id) }, l.kind)])) : null,
    );
  }

  #field(f: KindFieldInfo, value: unknown, writable: boolean): VNode {
    const label = [reveal(f.title, { newlines: false }), f.plugin ? h("small", { class: "muted" }, ` (from ${reveal(f.plugin, { newlines: false })})`) : null, f.required ? " *" : null];
    const name = `f:${f.key}`;
    const text = value === undefined || value === null ? "" : typeof value === "string" ? value : f.type === "json" ? JSON.stringify(value, null, 2) : String(value);
    switch (f.type) {
      case "boolean":
        return h("label", { class: "check" }, h("input", { type: "checkbox", name, checked: value === true, disabled: !writable }), label);
      case "choice":
        return h("label", {}, label, h("select", { name, disabled: !writable }, h("option", { value: "" }, "(none)"), (f.options ?? []).map((o) => h("option", { value: o, selected: o === text }, reveal(o, { newlines: false })))));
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
      const r = fieldValue(f, values[`f:${f.key}`]);
      if (r.problem) problems.push(r.problem);
      else if (!(before === null && r.value === null)) data[f.key] = r.value;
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

  async #ask(fn: () => Promise<unknown>, done: string): Promise<void> {
    try {
      await fn();
      this.#status = { kind: "ok", messages: [done] };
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
