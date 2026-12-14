// The store screens (docs/store.md): one list and one editor for every kind
// a plugin declares (named "<plugin>.<name>"), made from the kind's
// description. Anyone signed in reads; an Owner or a Marketer saves and
// deletes (the kernel enforces both). Nothing here sends or publishes: that
// goes through a plugin and a sign-off. Kind titles, names and values are
// plugins' or people's text: shown as text, hidden characters as markers.
import type { ActivityInfo, KernelClient, KindFieldInfo, KindInfo, KindListAction, SenderIdentity, ThingInfo, ThingRead, ThingRefs, WorkspaceUser } from "./client.ts";
import { rowActivity } from "./activity-view.ts";
import { errorBox, errorMessages } from "./common.ts";
import { h, hOn, isPreviewPath, previewFrame, type Child, type FormFiles, type FormValues, type VNode } from "./vdom.ts";
import { ImageFields, uploadName } from "./image-field.ts";
import { coverNode, metaChips, peopleNode, placeholder, refsOr, thumb } from "./media-parts.ts";
import { reveal } from "./visible.ts";
import { refusal } from "./plugin-view.ts";
import { pluginLabel } from "./names.ts";

export type StoreOptions = {
  client: KernelClient;
  onChange: () => void;
  navigate: (hash: string) => void;
  // Puts a node in the place of the element with its id, leaving the rest
  // of the page as it is (issue #261): a row's answer shows in its row.
  // Without it the page is drawn again.
  replace?: (node: VNode) => void;
  // Moves focus to an element by id once it is shown (routes.ts).
  focus?: (id: string) => void;
  // Something may have started: ask the kernel for activity soon.
  started?: () => void;
  // Issue #288: the icon of the menu area a kind sits in, for a card with
  // no cover image. Without it, a generic one.
  iconOf?: (kind: string) => string;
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
// Who made a thing: the person ("You" for the kernel's own form) or the
// plugin by the name it shows, never its id (issue #280), always said to be
// a plugin, so one that calls itself "You" cannot pass as the person.
const madeBy = (owner: string) => {
  if (owner === "core") return "You";
  const label = pluginLabel(owner);
  return label === null ? "A plugin" : `The plugin ${label}`;
};
// A field's value in a list cell, as text.
export function cellText(f: KindFieldInfo, v: unknown): string {
  const x = plain(v);
  if (x === undefined || x === null) return "";
  if (f.type === "boolean") return x === true ? "Yes" : "No";
  return typeof x === "string" ? x : typeof x === "number" ? String(x) : JSON.stringify(x);
}
// What a row action returned, as text: started work and a sign-off asked for
// in plain words (issue #261), a string as it is, anything else as JSON, cut
// to 300 characters.
export function resultText(result: unknown): string {
  const x = plain(result);
  if (x === undefined || x === null) return "Done.";
  if (typeof x === "object" && typeof (x as { started?: unknown }).started === "string") return "Started. Its progress shows on this row and in Activity.";
  if (typeof x === "object" && (x as { status?: unknown }).status === "pending_approval" && typeof (x as { approvalId?: unknown }).approvalId === "string") return "Asked for approval. It waits in Approvals.";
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
  // The thing being edited ("<kind>/<id>"), and what its form held when a
  // save failed, so the person loses nothing they typed.
  #editing = "";
  #keep: FormValues | null = null;
  // A list's status tab per kind, and what each row's last action returned
  // ("<kind>/<id>").
  readonly #filter = new Map<string, string>();
  readonly #rowResults = new Map<string, { kind: "ok" | "error"; text: string }>();
  // The list on the page: its kind, the actions this person may run, and
  // the things shown, so a row's answer and a poll change only their rows.
  #shown: { kind: KindInfo; actions: readonly KindListAction[]; ids: readonly string[]; tag: "td" | "div" } | null = null;
  // The detail groups the person opened or closed (issue #260), by
  // "<kind>/<group>", so a save that draws the page again keeps them.
  readonly #folds = new Map<string, boolean>();

  // Issue #288: the image fields of the form on the page.
  readonly #images: ImageFields;

  constructor(o: StoreOptions) {
    this.#o = o;
    this.#images = new ImageFields({ client: o.client, replace: o.replace, redraw: o.onChange, focus: o.focus });
  }

  // The image fields' picker, for tests (they drive it as the DOM would).
  get images(): ImageFields {
    return this.#images;
  }

  leave(route: string): void {
    this.#shown = null;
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
    this.#images.reset();
  }

  #statusBox(): VNode | null {
    const s = this.#status;
    return s ? h("div", { class: s.kind === "ok" ? "notice ok" : "notice error", role: s.kind === "ok" ? "status" : "alert" }, s.messages.length === 1 ? s.messages[0] : h("ul", {}, s.messages.map((m) => h("li", {}, m)))) : null;
  }

  // A screen's header (issue #280): the title and one primary action on
  // the right. The breadcrumb above it says where it is.
  #header(title: string, action: VNode | null): VNode {
    return h("header", { class: "page-head" }, h("h1", {}, title), action);
  }

  async list(me: WorkspaceUser, kindName: string): Promise<VNode> {
    let kind: KindInfo | undefined;
    let things;
    try {
      kind = (await this.#o.client.listKinds()).find((k) => k.name === kindName);
      if (!kind) return h("section", { class: "store" }, h("h1", {}, "Not found"), h("p", {}, "No installed plugin keeps this kind of thing."));
      things = await this.#o.client.listThings(kindName);
    } catch (err) {
      return h("section", { class: "store" }, h("h1", {}, "This list"), errorBox("Could not load the list.", errorMessages(err)));
    }
    const k = kind;
    // The kind's list declaration: its columns (the status among them), the
    // status tabs, and the actions this person's role may run.
    const byName = new Map(k.fields.map((f) => [f.name, f]));
    const status = k.list?.status !== undefined ? byName.get(k.list.status) : undefined;
    const columns = [...(k.list?.columns ?? []), ...(status && !(k.list?.columns ?? []).includes(status.name) ? [status.name] : [])].flatMap((n) => (byName.has(n) ? [byName.get(n)!] : []));
    const actions = (k.list?.actions ?? []).filter((a) => !a.roles || a.roles.includes(me.role));
    const all = things.things;
    const refs = refsOr(things.refs);
    // Tabs: All, then each status value present on this page, in the order
    // first seen (a choice field's options first, in their order).
    const values: string[] = [];
    if (status) {
      const present = new Set(all.map((t) => cellText(status, t.data[status.name])));
      for (const v of [...(status.options ?? []), ...all.map((t) => cellText(status, t.data[status.name]))]) if (present.has(v) && !values.includes(v)) values.push(v);
    }
    // Issue #259: a table, a board with a lane per status value (the
    // lanes take the tabs' place), or cards.
    const view = k.list?.view === "board" && status ? "board" : k.list?.view === "cards" ? "cards" : "table";
    const filter = status && view !== "board" ? this.#filter.get(k.name) : undefined;
    const showing = filter !== undefined && values.includes(filter) ? filter : null;
    const list = status && showing !== null ? all.filter((t) => cellText(status, t.data[status.name]) === showing) : all;
    const tab = (id: string, label: string, value: string | null) =>
      hOn("button", { type: "button", id, class: showing === value ? "seg on" : "seg", "aria-pressed": showing === value ? "true" : "false" }, { click: () => this.#setFilter(k.name, value) }, label);
    const tabs = status && values.length && view !== "board"
      ? h("div", { class: "segs status-tabs", id: "store-status", role: "group", "aria-label": `Show by ${one(status.title)}` }, tab("status-all", "All", null), values.map((v, i) => tab(`status-${i}`, v === "" ? "(none)" : one(v), v)))
      : null;
    this.#shown = { kind: k, actions, ids: list.map((t) => t.id), tag: view === "table" ? "td" : "div" };
    // The work going on for these things (issue #261), asked for by their
    // ids; a list without it still shows.
    const activity = list.length
      ? await this.#o.client
          .listActivity(this.#shown.ids)
          .then((r) => r.activity)
          .catch(() => null)
      : [];
    const rows = list.map((t) =>
      h(
        "tr",
        { id: `row-${t.id}` },
        h("td", {}, h("a", { href: storeHref(kindName, t.id) }, shown(t.name)), rowActivity(t.id, activity)),
        columns.map((f) => h("td", {}, f.type === "image" ? this.#imageCell(f, t.data[f.name], refs) : one(cellText(f, t.data[f.name])))),
        h("td", {}, madeBy(t.owner)),
        h("td", {}, t.updatedAt.slice(0, 10)),
        actions.length ? this.#actionsCell(k, actions, t.id) : null,
      ),
    );
    return h(
      "section",
      { class: "store" },
      this.#header(one(k.plural), mayWrite(me) ? h("a", { href: storeHref(kindName, "new"), class: "button primary", id: "store-new" }, `New ${one(k.title).toLowerCase()}`) : null),
      // What the kind is for, only while there is nothing in it yet.
      k.description && !all.length ? h("p", { class: "muted" }, reveal(k.description)) : null,
      this.#statusBox(),
      tabs,
      // A board keeps its lanes when empty: each shows only its header.
      (rows.length && view !== "table") || (view === "board" && status)
        ? this.#cardsOrBoard(k, view, list, columns, status, values, actions, activity, refs, mayWrite(me))
        : rows.length
        ? h(
            "table",
            { id: "store-list" },
            h("thead", {}, h("tr", {}, h("th", {}, "Name"), columns.map((f) => h("th", {}, one(f.title))), h("th", {}, "Made by"), h("th", {}, "Changed"), actions.length ? h("th", {}, "Actions") : null)),
            h("tbody", {}, rows),
          )
        : h("p", { class: "muted" }, "Nothing here yet."),
    );
  }

  // Issue #259: the list as cards, or as a board with one lane per status
  // value (a choice field's options in their order, then the values
  // present). Each card shows the same as a row: the name, the columns,
  // who made it and when it changed, its status line and its buttons.
  //
  // Issue #280: the whole card opens the thing (its name's link covers the
  // card; the buttons sit above it). A lane is its header (a dot, the
  // value and the count) and its cards; an empty lane is its header only,
  // and the first lane offers "+ New" to those who may write.
  //
  // Issue #288: a card may start with its cover image (smaller on a board),
  // and show up to 3 meta chips and the people of `list.people`.
  #cardsOrBoard(k: KindInfo, view: "board" | "cards", things: readonly ThingInfo[], columns: readonly KindFieldInfo[], status: KindFieldInfo | undefined, values: readonly string[], actions: readonly KindListAction[], activity: readonly ActivityInfo[] | null, refs: ThingRefs, writable = false): VNode {
    const shownColumns = (view === "board" ? columns.filter((f) => f.name !== status?.name) : columns).filter((f) => f.type !== "image");
    const icon = this.#o.iconOf?.(k.name) ?? "layers";
    const card = (t: ThingInfo) => {
      const people = peopleNode(k, t, refs);
      const meta = metaChips(k, t, refs);
      return h(
        "article",
        { class: k.list?.cover ? "kanban-card thing-card has-cover" : "kanban-card thing-card", id: `row-${t.id}` },
        coverNode(k, t, refs, icon, view === "board"),
        h("strong", {}, h("a", { class: "card-link", href: storeHref(k.name, t.id) }, shown(t.name))),
        rowActivity(t.id, activity),
        meta || people ? h("div", { class: "card-facts" }, meta, people) : null,
        shownColumns.length ? h("dl", { class: "meta" }, shownColumns.map((f) => [h("dt", {}, one(f.title)), h("dd", {}, one(cellText(f, t.data[f.name])))])) : null,
        h("small", { class: "muted" }, `${madeBy(t.owner)}, ${t.updatedAt.slice(0, 10)}`),
        actions.length ? this.#actionsCell(k, actions, t.id, "div") : null,
      );
    };
    if (view === "cards" || !status) return h("div", { class: "thing-cards", id: "store-cards" }, things.map(card));
    return h(
      "div",
      { class: "kanban", id: "store-board", role: "group", "aria-label": `By ${one(status.title)}` },
      [...(status.options ?? []), ...values.filter((v) => !(status.options ?? []).includes(v))].map((v, i) => {
          const inLane = things.filter((t) => cellText(status, t.data[status.name]) === v);
          return h(
            "section",
            { class: inLane.length ? "lane" : "lane empty", id: `lane-${i}` },
            h("h4", { class: "lane-head" }, h("span", { class: "dot", "aria-hidden": "true" }), h("span", { class: "lab" }, v === "" ? "(none)" : one(v)), " ", h("span", { class: "n" }, String(inLane.length))),
            inLane.length ? h("ul", {}, inLane.map((t) => h("li", {}, card(t)))) : null,
            i === 0 && writable ? h("a", { class: "lane-new", href: storeHref(k.name, "new"), id: "lane-new" }, `+ New ${one(k.title).toLowerCase()}`) : null,
          );
        }),
    );
  }

  // An image column: a small thumbnail, or a note when the file is gone.
  #imageCell(f: KindFieldInfo, v: unknown, refs: ThingRefs): Child {
    const id = plain(v);
    if (typeof id !== "string" || id === "") return "";
    return refs.files[id] ? thumb(id, one(f.title), "cell-thumb") : h("span", { class: "muted small" }, "(gone)");
  }

  // A row's buttons and what the last one returned. Each button says it is
  // working while its action runs, and takes no second press (issue #261).
  #actionsCell(k: KindInfo, actions: readonly KindListAction[], id: string, tag: "td" | "div" = "td"): VNode {
    const result = this.#rowResults.get(`${k.name}/${id}`);
    return h(
      tag,
      { class: "row-actions", id: `actions-${id}` },
      // Issue #280: the first action as a button, the others under "…".
      actions.slice(0, 1).map((a) => this.#actionButton(k, a, id)),
      actions.length > 1
        ? h("details", { class: "more", id: `more-${id}` }, h("summary", { "aria-label": "More actions", title: "More actions" }, "…"), h("div", { class: "more-menu" }, actions.slice(1).map((a) => this.#actionButton(k, a, id))))
        : null,
      result ? h("div", { class: result.kind === "ok" ? "notice ok" : "notice error", id: `result-${id}`, role: result.kind === "ok" ? "status" : "alert" }, result.text) : null,
    );
  }

  #actionButton(k: KindInfo, a: KindListAction, id: string): VNode {
    return hOn("button", { type: "button", class: "small", id: `act-${a.name}-${id}` }, { click: () => this.runRowAction(k, a.name, id), busy: "Working…" }, one(a.title));
  }

  // A poll's news for the list on the page: each row's status line, put in
  // its place by id. Nothing else on the page changes.
  activityNodes(entries: readonly ActivityInfo[]): VNode[] {
    return this.#shown ? this.#shown.ids.map((id) => rowActivity(id, entries)) : [];
  }

  // The things on the page, whose status a poll asks for; null without a list.
  get shownIds(): readonly string[] | null {
    return this.#shown ? this.#shown.ids : null;
  }

  #setFilter(kind: string, value: string | null): void {
    if (value === null) this.#filter.delete(kind);
    else this.#filter.set(kind, value);
    this.#o.onChange();
  }

  // A row's button: the plugin's action with { id }, run as the signed-in
  // person through the plugin action route. The row shows what it returned,
  // or why it failed, in place: only its actions cell changes (issue #261).
  // A send or a publish returns its sign-off ticket; longer work returns
  // { started }, and its progress then shows on the row.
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
    // Anything the action started or asked for shows on the row soon.
    this.#o.started?.();
    const shown = this.#shown;
    if (this.#o.replace && shown && shown.kind.name === kind.name && shown.ids.includes(id)) this.#o.replace(this.#actionsCell(shown.kind, shown.actions, id, shown.tag));
    else this.#o.onChange();
  }

  async edit(me: WorkspaceUser, kindName: string, id: string): Promise<VNode> {
    let kind: KindInfo | undefined;
    let kinds: readonly KindInfo[] = [];
    let read: ThingRead | null = null;
    try {
      kinds = await this.#o.client.listKinds();
      kind = kinds.find((k) => k.name === kindName);
      if (!kind) return h("section", { class: "store" }, h("h1", {}, "Not found"), h("p", {}, "No installed plugin keeps this kind of thing."));
      if (id !== "new") read = await this.#o.client.getThing(kindName, id);
    } catch (err) {
      return h("section", { class: "store" }, h("h1", {}, "This item"), errorBox("Could not load it.", errorMessages(err)));
    }
    const k = kind;
    const t = read?.thing;
    const writable = mayWrite(me);
    // Issue #258: the field holding an approvable item's sender offers the
    // sender identities this user may use (an Owner is answered all of them,
    // so the limited ones are filtered here). A list that does not load
    // leaves the field as plain text.
    let senders: readonly SenderIdentity[] | null = null;
    if (k.approval?.sender !== undefined) senders = (await this.#o.client.listSenders().catch(() => null))?.filter((s) => s.users === null || s.users.includes(me.id)) ?? null;
    if (this.#editing !== `${k.name}/${id}`) {
      this.#forgetEdits();
      this.#editing = `${k.name}/${id}`;
    }
    const keep = this.#keep;
    if (read?.refs) this.#images.remember(read.refs.files);
    const saved = (f: KindFieldInfo) => (t ? plain(t.data[f.name]) : undefined);
    const valueOf = (f: KindFieldInfo): unknown => (keep && `f:${f.name}` in keep ? (f.type === "boolean" ? keep[`f:${f.name}`] === true || keep[`f:${f.name}`] === "on" : keep[`f:${f.name}`]) : saved(f));
    const nameValue = keep && typeof keep.name === "string" ? keep.name : t ? String(plain(t.name)) : "";
    const input = (f: KindFieldInfo) =>
      f.type === "image" ? this.#images.node(f, valueOf(f), writable) : senders && f.name === k.approval?.sender ? this.#senderField(f, valueOf(f), writable, senders) : this.#field(f, valueOf(f), writable);
    const empty = (f: KindFieldInfo) => cellText(f, valueOf(f)) === "";
    const nameField = h("label", {}, "Name", h("input", { name: "name", value: nameValue, required: true, disabled: !writable }));
    // A kind's title as the person reads it, for a link to another thing.
    const kindTitle = (name: string) => {
      const x = kinds.find((y) => y.name === name);
      return x ? one(x.title) : "Item";
    };
    // Issue #280: a detail screen is its header (the title and Save on the
    // right), the summary as a row of read-only facts, then the groups. The
    // form holds the header, so Save is its submit button.
    const form = hOn(
      "form",
      { class: "form store-form", id: "store-form" },
      { submit: (v, files) => this.save(k, t ? { id: t.id, revision: t.revision } : null, v, files) },
      this.#header(t ? shown(t.name) : `New ${one(k.title).toLowerCase()}`, writable ? h("button", { type: "submit", class: "primary", id: "store-save" }, "Save") : null),
      this.#statusBox(),
      t && k.detail?.summary?.length ? this.#stats(k, saved, read?.refs) : null,
      this.#laidOut(k, input, nameField, t ? empty : null, nameValue.trim() === ""),
      writable && t ? h("div", { class: "actions" }, hOn("button", { type: "button", class: "danger", id: "store-delete" }, { click: () => this.#delete(k, t.id) }, "Delete")) : null,
    );
    return h(
      "section",
      { class: "store detail" },
      form,
      k.preview ? this.#preview(k, t?.id ?? null) : null,
      read && read.links.length ? h("p", { class: "muted" }, "Uses: ", read.links.map((l, i) => [i ? ", " : "", h("a", { href: storeHref(l.kind, l.id) }, `${kindTitle(l.kind)} ${l.name ? shown(l.name) : "(gone)"}`)])) : null,
      read && read.linkedFrom.length ? h("p", { class: "muted" }, "Used by: ", read.linkedFrom.map((l, i) => [i ? ", " : "", h("a", { href: storeHref(l.kind, l.id) }, kindTitle(l.kind))])) : null,
    );
  }

  // The kind's fields in its detail layout (issue #260, docs/store.md
  // section 1): the summary fields first, then each group as a panel that
  // folds (closed unless the kind opens it), then the fields named nowhere
  // under "More", closed. A panel holding a required field is shown open,
  // so nothing a save needs is hidden. A kind without one lists every field. A closed
  // panel still holds its inputs, so Save keeps what is in it.
  //
  // Issue #280: for a saved thing (`empty` given) the summary shows as a row
  // of facts above (#detail-stats), and its inputs, with the name, fold into
  // the first panel (#detail-summary), closed unless one of them is
  // required and empty. A new thing shows them open, first.
  #laidOut(k: KindInfo, input: (f: KindFieldInfo) => VNode, nameField: VNode, empty: ((f: KindFieldInfo) => boolean) | null, nameEmpty = false): Child[] {
    const d = k.detail;
    if (!d) return [nameField, k.fields.map(input)];
    const byName = new Map(k.fields.map((f) => [f.name, f]));
    const pick = (names: readonly string[]) => names.flatMap((n) => (byName.has(n) ? [byName.get(n)!] : []));
    const named = new Set([...(d.summary ?? []), ...(d.groups ?? []).flatMap((g) => g.fields)]);
    const rest = k.fields.filter((f) => !named.has(f.name));
    const fold = (key: string, title: string, initial: boolean, fields: readonly KindFieldInfo[]) => {
      const id = `${k.name}/${key}`;
      return hOn("details", { class: "group", id: `detail-${key}`, open: fields.some((f) => f.required === true) || (this.#folds.get(id) ?? initial) }, { toggle: (o) => void this.#folds.set(id, o) }, h("summary", {}, one(title), h("small", { class: "muted" }, ` ${fields.length} field${fields.length === 1 ? "" : "s"}`)), fields.map(input));
    };
    const summary = pick(d.summary ?? []);
    const sid = `${k.name}/summary`;
    const summaryNode = !summary.length
      ? nameField
      : empty
        ? hOn(
            "details",
            // The name is required too: an empty one keeps the panel open.
            { class: "group", id: "detail-summary", open: nameEmpty || summary.some((f) => f.required === true && empty(f)) || (this.#folds.get(sid) ?? false) },
            { toggle: (o) => void this.#folds.set(sid, o) },
            h("summary", {}, "Edit the summary", h("small", { class: "muted" }, ` ${summary.length + 1} fields`)),
            nameField,
            summary.map(input),
          )
        : h("div", { class: "detail-summary", id: "detail-summary" }, nameField, summary.map(input));
    return [
      summaryNode,
      (d.groups ?? []).map((g, i) => fold(String(i), g.title, g.open === true, pick(g.fields))),
      rest.length ? fold("more", "More", false, rest) : null,
    ];
  }

  // The summary fields of a saved thing as a row of facts: each value over
  // its label, read only (issue #280).
  #stats(k: KindInfo, value: (f: KindFieldInfo) => unknown, refs?: ThingRefs): VNode {
    const byName = new Map(k.fields.map((f) => [f.name, f]));
    const fields = (k.detail?.summary ?? []).flatMap((n) => (byName.has(n) ? [byName.get(n)!] : []));
    return h("dl", { class: "stats", id: "detail-stats" }, fields.map((f) => {
      // Issue #288: an image shows as itself.
      if (f.type === "image") {
        const id = value(f);
        return h("div", {}, h("dt", {}, one(f.title)), h("dd", {}, typeof id === "string" && refsOr(refs).files[id] ? thumb(id, one(f.title), "stat-thumb") : placeholder("image", typeof id === "string" && id ? "The image is gone" : "No image", "stat-thumb empty")));
      }
      const v = cellText(f, value(f));
      return h("div", {}, h("dt", {}, one(f.title)), h("dd", {}, v === "" ? "None" : one(v)));
    }));
  }

  // The kind's preview View for the thing as saved, below the form, in one
  // sealed frame (vdom.ts previewFrame) the full width of the content. The
  // plugin decides everything inside it; the core adds no toggles or modes.
  #preview(k: KindInfo, thingId: string | null): VNode {
    return h(
      "figure",
      { class: "thing-preview", id: "thing-preview" },
      h("figcaption", {}, `Preview from ${pluginLabel(k.owner) ?? "the plugin"}${thingId ? ", as saved" : ""}`),
      thingId ? frameOr(`/api/store/${k.name}/${thingId}/view`, `Preview by the plugin ${k.owner}`, "preview-frame") : h("p", { class: "muted" }, "Save it to see the preview."),
    );
  }

  // The sender field: the channel's default (empty) or one of the identities
  // this user may use. A saved value not among them stays shown.
  #senderField(f: KindFieldInfo, value: unknown, writable: boolean, senders: readonly SenderIdentity[]): VNode {
    const text = typeof value === "string" ? value : "";
    const d = senders.find((s) => s.default);
    const others = senders.filter((s) => !s.default);
    const known = text === "" || others.some((s) => s.address.toLowerCase() === text.toLowerCase());
    return h(
      "label",
      {},
      [one(f.title), f.required ? " *" : null],
      h(
        "select",
        { name: `f:${f.name}`, id: "store-sender", disabled: !writable },
        h("option", { value: "", selected: text === "" }, d ? `The default sender, ${one(d.address)}` : "The default sender (not set yet)"),
        others.map((s) => h("option", { value: s.address, selected: s.address.toLowerCase() === text.toLowerCase() }, s.name === null ? one(s.address) : `${one(s.name)} <${one(s.address)}>`)),
        known ? null : h("option", { value: text, selected: true }, `${one(text)} (not a sender you may use)`),
      ),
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
  // Issue #288: an image chosen to upload (`files`) is uploaded first, and
  // its id saved in the field.
  async save(kind: KindInfo, before: { id: string; revision: number } | null, values: FormValues, files: FormFiles = {}): Promise<void> {
    const data: Record<string, unknown> = {};
    const problems: string[] = [];
    values = { ...values };
    for (const f of kind.fields) {
      const file = f.type === "image" ? files[uploadName(f.name)] : undefined;
      if (!file || file.size === 0) continue;
      try {
        const up = await this.#o.client.uploadFile(file, typeof (file as { name?: unknown }).name === "string" && (file as File).name ? (file as File).name : "image");
        this.#images.uploaded(f.name, up);
        values[`f:${f.name}`] = up.id;
      } catch (err) {
        problems.push(...((err as { status?: unknown }).status === 403 ? [`${f.title}: only an Owner or a Marketer can upload files.`] : errorMessages(err).map((m) => `${f.title}: ${m}`)));
      }
    }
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
      this.#images.reset();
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
