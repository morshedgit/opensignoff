// The store screens (docs/store.md): one list and one editor for every kind
// a plugin declares (named "<plugin>.<name>"), made from the kind's
// description. Anyone signed in reads; an Owner or a Marketer saves and
// deletes (the kernel enforces both). Nothing here sends or publishes: that
// goes through a plugin and a sign-off. Kind titles, names and values are
// plugins' or people's text: shown as text, hidden characters as markers.
import { type ActivityInfo, type CardContent, type KernelClient, type KindFieldInfo, type KindInfo, type KindListAction, type KindRelated, type QueryOutcome, type RelatedOutcome, type SenderIdentity, type ThingApproval, type ThingInfo, type ThingList, type ThingRead, type ThingRefs, type WorkspaceUser } from "./client.ts";
import { rowActivity } from "./activity-view.ts";
import { errorBox, errorMessage, errorMessages, noted, statNote, timeNode } from "./common.ts";
import type { DialogHost } from "./dialog.ts";
import { formatValue, type FormatOptions } from "./format.ts";
import { allComponents, checkUi, type StatCardDef } from "./ui.ts";
import { h, hOn, isPreviewPath, pluginCard, previewFrame, type Child, type FormFiles, type FormValues, type VElement, type VNode } from "./vdom.ts";
import { lines, screen, type Line } from "./arrange.ts";
import type { Copy } from "./clipboard.ts";
import { ImageFields, uploadName } from "./image-field.ts";
import { ActionDialog } from "./action-dialog.ts";
import { fieldControl, fieldValue } from "./field-input.ts";

export { fieldValue };
import { coverNode, metaChips, peopleNode, placeholder, refsOr, thumb } from "./media-parts.ts";
import { reveal } from "./visible.ts";
import { refusal } from "./plugin-view.ts";
import { pluginLabel } from "./names.ts";
import { kindTabs } from "./kinds.ts";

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
  // Issue #289: puts a part that waited for data (a kind's stats, a thing's
  // related records) in place of its busy stand-in, by id, once the page is
  // shown; it never draws the page again. Without it the page waits for
  // that data.
  fill?: (node: VNode) => void;
  // Issue #289: the modal dialog an action with input opens. Without it
  // (the tests) the dialog is only kept, for dialogNode().
  dialog?: DialogHost;
  format?: FormatOptions;
  // Issue #301: copies a thing's id or a link's id from the Code panel,
  // inside the click (clipboard.ts). Without it the ids are shown to copy
  // by hand.
  copy?: Copy;
};
// Issue #301: the plugin's cards, kept by kind, thing, revision and plugin
// install, at most this many; the oldest used goes first. A card the kernel
// refused is kept as null (the text card), so it is not asked for again.
export const CARD_CACHE_MAX = 500;
// The most ids one card call takes (the kernel's CARD_IDS_MAX).
export const CARD_BATCH = 50;
// An action's dialog (issue #289, action-dialog.ts): which thing, from a
// row or the detail screen.
type DialogFor = { kind: KindInfo; id: string; where: "row" | "detail" };
// The rows a related table shows at a time.
const RELATED_PAGE = 10;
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

// Issue #324: where an approvable item's latest approval stands, in the
// app's own words, in the header of its screen, linking to the approvals
// (those waiting for a decision, or all of them).
const APPROVAL_WORDS: Record<ThingApproval["state"], [string, string]> = {
  pending: ["Waiting for sign-off", "state-pending"],
  active: ["Approved", "state-approved"],
  rejected: ["Rejected", "state-rejected"],
  expired: ["Approval expired", "state-expired"],
  withdrawn: ["Approval withdrawn", "state-expired"],
  changed: ["Changed since approval", "state-changes_requested"],
  replaced: ["Asked again", "state-changes_requested"],
};
export function approvalBadge(a: ThingApproval | null): VNode {
  if (!a) return h("span", { class: "badge", id: "thing-approval" }, "Not asked for sign-off");
  const [words, cls] = APPROVAL_WORDS[a.state] ?? [String(a.state), ""];
  return h("a", { class: `badge ${cls}`, id: "thing-approval", href: a.approvalId ? `#/approvals/t/${encodeURIComponent(a.approvalId)}` : a.state === "pending" ? "#/approvals" : "#/approvals/all" }, words);
}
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
// A query's { rows }, each an object (issue #289's related tables).
function rowsOf(result: unknown): Record<string, unknown>[] {
  const rows = result && typeof result === "object" ? (result as { rows?: unknown }).rows : undefined;
  return Array.isArray(rows) ? rows.filter((r): r is Record<string, unknown> => !!r && typeof r === "object" && !Array.isArray(r)) : [];
}
export const storeHref = (kind: string, id?: string) => `#/store/${encodeURIComponent(kind)}${id ? `/${encodeURIComponent(id)}` : ""}`;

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
  // Issue #289: the open action dialog; what a detail screen's last action
  // returned ("<kind>/<id>"); each related table's page and the related
  // records last loaded, by "<kind>/<id>"; and the number of the newest
  // render, so data for a page the person left is not filled in.
  readonly #dialog: ActionDialog<DialogFor>;
  // The role of the person a detail screen was last drawn for.
  #role: WorkspaceUser["role"] | null = null;
  readonly #detailResults = new Map<string, { kind: "ok" | "error"; text: string }>();
  readonly #relatedPage = new Map<string, number>();
  #related: { key: string; kind: KindInfo; got: RelatedOutcome | Error } | null = null;
  #gen = 0;
  // Issue #331: the things of the list shown last, reused when only its
  // status tab changes.
  #things: { kind: string; list: ThingList } | null = null;
  #reuseThings = false;
  // Issue #301: the plugin cards shown in lists (CARD_CACHE_MAX).
  readonly #cards = new Map<string, CardContent | null>();
  // The id the Code panel's last copy was of, and how it went.
  #copied: { id: string; outcome: "copied" | "selected" | "by-hand" } | null = null;

  // Issue #288: the image fields of the form on the page.
  readonly #images: ImageFields;

  constructor(o: StoreOptions) {
    this.#o = o;
    this.#images = new ImageFields({ client: o.client, replace: o.replace, redraw: o.onChange, focus: o.focus });
    // Issue #289: an action's image input, in its dialog: the same picker,
    // with ids of its own and no upload.
    this.#dialog = new ActionDialog<DialogFor>({
      client: o.client,
      dialog: o.dialog,
      focus: o.focus,
      done: (d, result) => {
        this.#setResult(d.kind, d.id, d.where, result);
        this.#o.started?.();
        this.#drawResult(d.kind, d.id, d.where);
      },
    });
  }

  // The image fields' picker, for tests (they drive it as the DOM would).
  get images(): ImageFields {
    return this.#images;
  }
  get dialogImages(): ImageFields {
    return this.#dialog.images;
  }

  leave(route: string): void {
    this.#gen++;
    this.#shown = null;
    this.#related = null;
    if (route !== "store") {
      this.#dialog.forget();
      this.#status = undefined;
      this.#forgetEdits();
      this.#filter.clear();
      this.#rowResults.clear();
      this.#detailResults.clear();
      this.#relatedPage.clear();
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
  #header(title: string, action: Child): VNode {
    return h("header", { class: "page-head" }, h("h1", {}, title), Array.isArray(action) ? h("div", { class: "head-actions" }, action) : action);
  }

  async list(me: WorkspaceUser, kindName: string): Promise<VNode> {
    const gen = ++this.#gen;
    let kind: KindInfo | undefined;
    let tabs: readonly KindInfo[] = [];
    try {
      const kinds = await this.#o.client.listKinds();
      kind = kinds.find((k) => k.name === kindName);
      tabs = kindTabs(kinds, kindName);
    } catch (err) {
      return h("section", { class: "store" }, h("h1", {}, "This list"), errorBox("Could not load the list.", errorMessages(err)));
    }
    if (!kind) return h("section", { class: "store" }, h("h1", {}, "Not found"), h("p", {}, "No installed plugin keeps this kind of thing."));
    const k = kind;
    // Issue #331: the frame first (the header, the kind's stat cards), the
    // list once its things, their activity and their cards are in.
    return screen("list", { class: "store" }, {
      title: this.#header(one(k.plural), mayWrite(me) ? h("a", { href: storeHref(kindName, "new"), class: "button primary", id: "store-new" }, `New ${one(k.title).toLowerCase()}`) : null),
      tabs: tabs.length ? h("nav", { class: "tabs", id: "store-kinds", "aria-label": one(tabs[0].plural) }, tabs.map((t) => h("a", { href: storeHref(t.name), class: t === kind ? "tab active" : "tab", "aria-current": t === kind ? "page" : null }, one(t.plural)))) : null,
      // Issue #289: the kind's stat cards, above its list.
      numbers: k.stats?.length ? await this.#later(gen, this.#statsBusy(k), () => this.#kindStats(k)) : null,
      items: await this.#later(gen, h("div", { id: "store-body", "aria-busy": "true" }, h("p", { class: "muted" }, "Loading…")), () => this.#listBody(gen, me, k)),
    });
  }

  // The list part of a kind's screen: its things (kept from the last read
  // when only the status tab changed), then their activity and the plugin's
  // cards for them, side by side.
  async #listBody(gen: number, me: WorkspaceUser, k: KindInfo): Promise<VNode> {
    const kindName = k.name;
    let things: ThingList;
    try {
      const kept = this.#things;
      this.#things = null;
      things = kept && kept.kind === kindName && this.#reuseThings ? kept.list : await this.#o.client.listThings(kindName);
      this.#things = { kind: kindName, list: things };
    } catch (err) {
      return h("div", { id: "store-body" }, errorBox("Could not load the list.", errorMessages(err)));
    } finally {
      this.#reuseThings = false;
    }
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
    // Only the list still shown is the one the activity poll asks about.
    if (gen === this.#gen) this.#shown = { kind: k, actions, ids: list.map((t) => t.id), tag: view === "table" ? "td" : "div" };
    // The work going on for these things (issue #261), asked for by their
    // ids (a list without it still shows), and the plugin's cards for the
    // things on the page, in one call per 50 not already kept (issue #301),
    // side by side.
    const [activity, cards] = await Promise.all([
      list.length
        ? this.#o.client
            .listActivity(list.map((t) => t.id))
            .then((r) => r.activity)
            .catch(() => null)
        : [],
      k.list?.card && view !== "table" && list.length ? this.loadCards(k, list) : null,
    ]);
    const rows = list.map((t) =>
      h(
        "tr",
        { id: `row-${t.id}` },
        h("td", {}, h("a", { href: storeHref(kindName, t.id) }, shown(t.name)), rowActivity(t.id, activity)),
        columns.map((f) => h("td", {}, f.type === "image" || f.type === "file" ? this.#imageCell(f, t.data[f.name], refs) : one(cellText(f, t.data[f.name])))),
        h("td", {}, madeBy(t.owner)),
        h("td", {}, t.updatedAt.slice(0, 10)),
        actions.length ? this.#actionsCell(k, actions, t.id) : null,
      ),
    );
    return h(
      "div",
      { id: "store-body" },
      // What the kind is for, only while there is nothing in it yet.
      k.description && !all.length ? h("p", { class: "muted" }, reveal(k.description)) : null,
      this.#statusBox(),
      tabs,
      // Issue #301: the plugin's own empty state, while there is nothing in
      // the kind, in a sealed frame.
      !all.length && k.list?.empty
        ? h("figure", { class: "kind-empty", id: "kind-empty" }, frameOr(`/api/plugins/${k.owner}/views/${k.list.empty}`, `Nothing here yet, from the plugin ${pluginLabel(k.owner) ?? k.owner}`, "empty-frame"))
        : // A board keeps its lanes when empty: each shows only its header.
          (rows.length && view !== "table") || (view === "board" && status)
        ? this.#cardsOrBoard(k, view, list, columns, status, values, actions, activity, refs, mayWrite(me), cards)
        : rows.length
        ? lines("list", "items", list.map((t) => this.#thingLine(k, t, columns, status, activity, refs, actions, true)), h(
            "table",
            { id: "store-list" },
            h("thead", {}, h("tr", {}, h("th", {}, "Name"), columns.map((f) => h("th", {}, one(f.title))), h("th", {}, "Made by"), h("th", {}, "Changed"), actions.length ? h("th", {}, "Actions") : null)),
            h("tbody", {}, rows),
          ))
        : h("p", { class: "muted" }, "Nothing here yet."),
    );
  }

  // A part of the page that waits for data (issue #289): with `fill`, its
  // busy stand-in now and the part once loaded, unless the person has moved
  // on; without it, the part once loaded.
  async #later(gen: number, busy: VNode, load: () => Promise<VNode>): Promise<VNode> {
    const fill = this.#o.fill;
    if (!fill) return load();
    void load().then((node) => {
      if (gen === this.#gen) fill(node);
    });
    return busy;
  }

  #statsBusy(k: KindInfo): VNode {
    return h("div", { class: "card-grid kind-stats", id: "kind-stats", "aria-busy": "true" }, (k.stats ?? []).map(() => h("div", { class: "card stat busy" }, h("p", { class: "muted" }, "Loading…"))));
  }

  // Issue #289: the kind's StatCards from the plugin's ui.json, in the
  // order the kind names them, each the `field` of its query's result, the
  // queries in one request. Each card shows its own error; a ui.json that
  // cannot be read is one error for all.
  async #kindStats(k: KindInfo): Promise<VNode> {
    const grid = (...body: Child[]) => h("div", { class: "card-grid kind-stats", id: "kind-stats" }, body);
    const { client } = this.#o;
    let defs: StatCardDef[];
    try {
      const checked = checkUi((await client.getPluginUi(k.owner)).ui);
      const cards = checked.ok ? allComponents(checked).flatMap((c) => (c.ok && c.def.type === "StatCard" ? [c.def] : [])) : [];
      defs = (k.stats ?? []).flatMap((id) => cards.filter((c) => c.id === id).slice(0, 1));
    } catch (err) {
      return grid(h("div", { class: "card" }, errorBox("Could not load these figures.", errorMessages(err))));
    }
    if (!defs.length) return grid(h("div", { class: "card" }, errorBox("Could not load these figures.", ["The plugin's ui.json does not hold these cards."])));
    const sources = [...new Set(defs.map((d) => d.source))];
    let got: Record<string, QueryOutcome>;
    try {
      got = client.runQueries
        ? await client.runQueries(k.owner, sources)
        : Object.fromEntries(await Promise.all(sources.map(async (s) => [s, await client.runAction(k.owner, s, {}).then((result): QueryOutcome => ({ ok: true, result }), (error): QueryOutcome => ({ ok: false, error }))] as const)));
    } catch (err) {
      return grid(h("div", { class: "card" }, errorBox("Could not load these figures.", errorMessages(err))));
    }
    const own = grid(
      defs.map((d) => {
        const o = got[d.source];
        const label = h("small", { class: "muted" }, one(d.label));
        if (!o || !o.ok) return h("div", { class: "card stat", id: `kind-stat-${d.id}` }, label, errorBox("Could not load this figure.", [o ? errorMessage(o.error) : "The kernel gave no answer."]));
        const obj = o.result && typeof o.result === "object" ? (o.result as Record<string, unknown>) : {};
        return h("div", { class: "card stat", id: `kind-stat-${d.id}` }, label, h("p", { class: "stat-value" }, one(formatValue(obj[d.field], d.format, this.#o.format))), statNote(obj));
      }),
    );
    // One that failed says so only in the app's own drawing.
    if (!defs.every((d) => got[d.source]?.ok)) return own;
    return lines("list", "numbers", defs.map((d) => {
      const o = got[d.source] as { result?: unknown };
      const obj = o.result && typeof o.result === "object" ? (o.result as Record<string, unknown>) : {};
      return { title: one(d.label), text: [one(formatValue(obj[d.field], d.format, this.#o.format)), noted(obj)] };
    }), own);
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
  //
  // Issue #301: a kind with `list.card` shows the plugin's card in place of
  // the cover, chips and columns, in a shadow root (vdom.ts pluginCard); the
  // name stays the link that opens the thing (read by screen readers, shown
  // by the card itself), and the status line, who made it and the buttons
  // stay the app's, under the card. A card the kernel refused, or a failed
  // call, shows the text card as before.
  #cardsOrBoard(k: KindInfo, view: "board" | "cards", things: readonly ThingInfo[], columns: readonly KindFieldInfo[], status: KindFieldInfo | undefined, values: readonly string[], actions: readonly KindListAction[], activity: readonly ActivityInfo[] | null, refs: ThingRefs, writable = false, cards: ReadonlyMap<string, CardContent | null> | null = null): VNode {
    const shownColumns = (view === "board" ? columns.filter((f) => f.name !== status?.name) : columns).filter((f) => f.type !== "image");
    const icon = this.#o.iconOf?.(k.name) ?? "layers";
    const card = (t: ThingInfo) => {
      const people = peopleNode(k, t, refs);
      const meta = metaChips(k, t, refs);
      const textCard = [
        coverNode(k, t, refs, icon, view === "board"),
        meta || people ? h("div", { class: "card-facts" }, meta, people) : null,
        shownColumns.length ? h("dl", { class: "meta" }, shownColumns.map((f) => [h("dt", {}, one(f.title)), h("dd", {}, one(cellText(f, t.data[f.name])))])) : null,
      ];
      const drawn = cards?.get(t.id);
      const link = h("a", { class: "card-link", href: storeHref(k.name, t.id) }, shown(t.name));
      return h(
        "article",
        { class: drawn ? "kanban-card thing-card has-plugin-card" : k.list?.cover ? "kanban-card thing-card has-cover" : "kanban-card thing-card", id: `row-${t.id}` },
        drawn ? [pluginCard(drawn, storeHref(k.name, t.id), [h("strong", {}, link), textCard]), h("span", { class: "sr-only" }, link)] : [textCard[0], h("strong", {}, link), textCard.slice(1)],
        rowActivity(t.id, activity),
        h("small", { class: "muted" }, `${madeBy(t.owner)}, ${t.updatedAt.slice(0, 10)}`),
        actions.length ? this.#actionsCell(k, actions, t.id, "div") : null,
      );
    };
    // A plugin that draws its own card says there what matters, which the app
    // can't put in words: that card stays, in the kit's style.
    const drawable = (all: readonly ThingInfo[], node: VElement) => (k.list?.card ? node : lines("list", "items", all.map(line), node));
    const line = (t: ThingInfo) => this.#thingLine(k, t, shownColumns, status, activity, refs, actions, false);
    if (view === "cards" || !status) return drawable(things, h("div", { class: "thing-cards", id: "store-cards" }, things.map(card)));
    return h(
      "div",
      { class: "kanban", id: "store-board", role: "group", "aria-label": `By ${one(status.title)}` },
      [...(status.options ?? []), ...values.filter((v) => !(status.options ?? []).includes(v))].map((v, i) => {
          const inLane = things.filter((t) => cellText(status, t.data[status.name]) === v);
          return h(
            "section",
            { class: inLane.length ? "lane" : "lane empty", id: `lane-${i}` },
            h("h4", { class: "lane-head" }, h("span", { class: "dot", "aria-hidden": "true" }), h("span", { class: "lab" }, v === "" ? "(none)" : one(v)), " ", h("span", { class: "n" }, String(inLane.length))),
            inLane.length ? drawable(inLane, h("ul", {}, inLane.map((t) => h("li", {}, card(t))))) : null,
            i === 0 && writable ? h("a", { class: "lane-new", href: storeHref(k.name, "new"), id: "lane-new" }, `+ New ${one(k.title).toLowerCase()}`) : null,
          );
        }),
    );
  }

  // One thing as a component of the kit may draw it: the columns in words,
  // its cover, and what the app itself draws of it: chips, people, files, its
  // running work and its actions.
  #thingLine(k: KindInfo, t: ThingInfo, columns: readonly KindFieldInfo[], status: KindFieldInfo | undefined, activity: readonly ActivityInfo[] | null, refs: ThingRefs, actions: readonly KindListAction[], table: boolean): Line {
    const isFile = (f: KindFieldInfo) => f.type === "image" || f.type === "file";
    const said = columns.filter((f) => !isFile(f)).flatMap((f) => {
      const v = cellText(f, t.data[f.name]);
      return v === "" ? [] : [f.name === status?.name ? one(v) : `${one(f.title)}: ${one(v)}`];
    });
    return {
      title: shown(t.name),
      text: said.join(", "),
      when: `${madeBy(t.owner)}, ${t.updatedAt.slice(0, 10)}`,
      href: storeHref(k.name, t.id),
      id: `row-${t.id}`,
      picture: table ? null : coverNode(k, t, refs, this.#o.iconOf?.(k.name) ?? "layers", false),
      actions: [table ? columns.filter(isFile).map((f) => this.#imageCell(f, t.data[f.name], refs)) : [metaChips(k, t, refs), peopleNode(k, t, refs)], rowActivity(t.id, activity), actions.length ? this.#actionsCell(k, actions, t.id, "div") : null],
    };
  }

  // Issue #301: the plugin's cards for these things, from what is kept
  // (by kind, thing, revision and plugin install) and one card call per 50
  // things not kept. A card the kernel refused, or one the plugin did not
  // draw, is null (the text card) and kept so; a call that failed keeps
  // nothing, so the next visit asks again. Public so tests can count calls.
  async loadCards(k: KindInfo, things: readonly ThingInfo[]): Promise<Map<string, CardContent | null>> {
    const keyOf = (t: ThingInfo) => `${k.name}\n${t.id}\n${t.revision}\n${k.build ?? ""}`;
    const out = new Map<string, CardContent | null>();
    const missing: ThingInfo[] = [];
    for (const t of things) {
      const key = keyOf(t);
      if (this.#cards.has(key)) {
        const c = this.#cards.get(key)!;
        // Used again: it moves to the end, the last to go.
        this.#cards.delete(key);
        this.#cards.set(key, c);
        out.set(t.id, c);
      } else missing.push(t);
    }
    for (let i = 0; i < missing.length; i += CARD_BATCH) {
      const batch = missing.slice(i, i + CARD_BATCH);
      let got;
      try {
        got = await this.#o.client.getCards(k.name, batch.map((t) => t.id));
      } catch {
        got = null;
      }
      for (const t of batch) {
        const c = got && !got.error ? (Object.hasOwn(got.cards, t.id) ? { ...got.cards[t.id], ...(got.kit ? { kit: got.kit } : {}) } : null) : null;
        out.set(t.id, c);
        if (!got || got.error || got.build !== (k.build ?? got.build)) continue;
        this.#cards.set(keyOf(t), c);
        while (this.#cards.size > CARD_CACHE_MAX) this.#cards.delete(this.#cards.keys().next().value!);
      }
    }
    return out;
  }

  // An image column: a small thumbnail, or a note when the file is gone.
  #imageCell(f: KindFieldInfo, v: unknown, refs: ThingRefs): Child {
    const id = plain(v);
    if (typeof id !== "string" || id === "") return "";
    const known = refs.files[id];
    if (!known) return h("span", { class: "muted small" }, "(gone)");
    // Issue #350: a file field's file shows by name unless it is a raster image.
    return f.type === "file" && !/^image\/(png|jpeg|gif|webp|avif)$/.test(known.contentType) ? one(known.name) : thumb(id, one(f.title), "cell-thumb");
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

  // An action with input (issue #289) opens its dialog first; its label
  // ends in "…", as a button that asks for more does.
  #actionButton(k: KindInfo, a: KindListAction, id: string, where: "row" | "detail" = "row"): VNode {
    const bid = where === "row" ? `act-${a.name}-${id}` : `detail-act-${a.name}`;
    if (a.input?.length) return hOn("button", { type: "button", class: "small", id: bid, "aria-haspopup": "dialog" }, { click: () => this.openDialog(k, a, id, where) }, `${one(a.title)}…`);
    return hOn("button", { type: "button", class: "small", id: bid }, { click: () => (where === "row" ? this.runRowAction(k, a.name, id) : this.runDetailAction(k, a, id, {})), busy: "Working…" }, one(a.title));
  }

  // ---------------------------------------------------------------- dialog

  // Opens the dialog of an action with input, for one thing. Public so
  // tests can drive it the same way the DOM applier does.
  openDialog(kind: KindInfo, action: KindListAction, id: string, where: "row" | "detail"): void {
    this.#dialog.open({ kind, id, where }, kind.owner, action, { id }, where === "row" ? `act-${action.name}-${id}` : `detail-act-${action.name}`);
  }

  // The open dialog (null when none).
  dialogNode(): VNode | null {
    return this.#dialog.node();
  }

  closeDialog(): void {
    this.#dialog.close();
  }

  // The dialog's form (action-dialog.ts): the action gets { id, ...input }.
  submitDialog(values: FormValues): Promise<void> {
    return this.#dialog.submit(values);
  }

  #setResult(kind: KindInfo, id: string, where: "row" | "detail", result: unknown): void {
    const refused = refusal(result);
    (where === "row" ? this.#rowResults : this.#detailResults).set(`${kind.name}/${id}`, refused ? { kind: "error", text: refused.join(" ") } : { kind: "ok", text: resultText(result) });
  }

  // What an action returned, in its place: a row's actions cell, or the
  // detail screen's actions.
  #drawResult(kind: KindInfo, id: string, where: "row" | "detail"): void {
    const replace = this.#o.replace;
    const shown = this.#shown;
    if (where === "row" && replace && shown && shown.kind.name === kind.name && shown.ids.includes(id)) return replace(this.#actionsCell(shown.kind, shown.actions, id, shown.tag));
    if (where === "detail" && replace && this.#editing === `${kind.name}/${id}`) return replace(this.#detailActions(kind, id));
    this.#o.onChange();
  }

  // A detail screen's buttons (issue #289) and what the last one returned.
  #detailActions(k: KindInfo, id: string): VNode {
    const role = this.#role;
    const actions = (k.detail?.actions ?? []).filter((a) => !a.roles || (role !== null && a.roles.includes(role)));
    const result = this.#detailResults.get(`${k.name}/${id}`);
    return h(
      "div",
      { class: "row-actions detail-actions", id: "detail-actions" },
      actions.map((a) => this.#actionButton(k, a, id, "detail")),
      result ? h("div", { class: result.kind === "ok" ? "notice ok" : "notice error", id: "detail-result", role: result.kind === "ok" ? "status" : "alert" }, result.text) : null,
    );
  }

  // A detail screen's button for an action without input. Public so tests
  // can drive it the same way the DOM applier does.
  async runDetailAction(kind: KindInfo, action: KindListAction, id: string, input: Record<string, unknown>): Promise<void> {
    try {
      this.#setResult(kind, id, "detail", await this.#o.client.runAction(kind.owner, action.name, { id, ...input }));
    } catch (err) {
      this.#detailResults.set(`${kind.name}/${id}`, { kind: "error", text: errorMessages(err).join(" ") });
    }
    this.#o.started?.();
    this.#drawResult(kind, id, "detail");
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
    // The things are already here: only the tab changed.
    this.#reuseThings = true;
    this.#o.onChange();
  }

  // A row's button: the plugin's action with { id }, run as the signed-in
  // person through the plugin action route. The row shows what it returned,
  // or why it failed, in place: only its actions cell changes (issue #261).
  // A send or a publish returns its sign-off ticket; longer work returns
  // { started }, and its progress then shows on the row.
  // Public so tests can drive it the same way the DOM applier does.
  async runRowAction(kind: KindInfo, action: string, id: string): Promise<void> {
    try {
      this.#setResult(kind, id, "row", await this.#o.client.runAction(kind.owner, action, { id }));
    } catch (err) {
      this.#rowResults.set(`${kind.name}/${id}`, { kind: "error", text: errorMessages(err).join(" ") });
    }
    // Anything the action started or asked for shows on the row soon.
    this.#o.started?.();
    this.#drawResult(kind, id, "row");
  }

  // `panels` (issue #324): the tabs of the plugin panels on this thing and,
  // when one is chosen, its frame (experience.ts). The app's own header
  // stays above the tabs either way: the name, where the item's approval
  // stands, Save and Delete. With a frame shown, the fields fold behind
  // Edit, in the same form, so Save keeps them.
  async edit(me: WorkspaceUser, kindName: string, id: string, panels?: { tabs: Child; frame: VNode | null }): Promise<VNode> {
    const gen = ++this.#gen;
    this.#role = me.role;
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
      f.type === "image" || f.type === "file" ? this.#images.node(f, valueOf(f), writable) : senders && f.name === k.approval?.sender ? this.#senderField(f, valueOf(f), writable, senders) : fieldControl(f, valueOf(f), writable);
    const empty = (f: KindFieldInfo) => cellText(f, valueOf(f)) === "";
    const nameField = h("label", {}, "Name", h("input", { name: "name", value: nameValue, required: true, disabled: !writable }));
    // A kind's title as the person reads it, for a link to another thing.
    const kindTitle = (name: string) => {
      const x = kinds.find((y) => y.name === name);
      return x ? one(x.title) : "Item";
    };
    // Issue #301: the fields behind the Code button, out of the layout.
    const code = new Set(k.detail?.code ?? []);
    const fields = this.#laidOut(k, input, nameField, t ? empty : null, nameValue.trim() === "", code);
    // Issue #301: with a main view, a saved thing's fields fold behind
    // Edit, open while something needs the person: a required field left
    // empty, or what a failed save kept.
    const view = t && k.detail?.view ? k.detail.view : null;
    const framed = t && panels?.frame ? panels.frame : null;
    const editFold = (fields: Child[]): Child => {
      if (!view && !framed) return fields;
      const key = `${k.name}/edit`;
      const needed = nameValue.trim() === "" || k.fields.some((f) => !code.has(f.name) && f.required === true && empty(f)) || keep !== null;
      return hOn("details", { class: "group edit-fold", id: "detail-edit", open: needed || (this.#folds.get(key) ?? false) }, { toggle: (o) => void this.#folds.set(key, o) }, h("summary", {}, "Edit"), fields);
    };
    // Issue #280: a detail screen is its header (the title and Save on the
    // right), the summary as a row of read-only facts, then the groups. The
    // form holds the header, so Save is its submit button.
    const deleteButton = () => hOn("button", { type: "button", class: "danger", id: "store-delete" }, { click: () => this.#delete(k, t!.id) }, "Delete");
    const form = hOn(
      "form",
      { class: "form store-form", id: "store-form" },
      { submit: (v, files) => this.save(k, t ? { id: t.id, revision: t.revision } : null, v, files) },
      this.#header(t ? shown(t.name) : `New ${one(k.title).toLowerCase()}`, [
        t && k.approval ? approvalBadge(read?.approval ?? null) : null,
        writable ? h("button", { type: "submit", class: "primary", id: "store-save" }, "Save") : null,
        t && writable ? deleteButton() : null,
      ]),
      this.#statusBox(),
      // Issue #324: the plugins' panels go right under the app's header.
      t && panels ? panels.tabs : null,
      framed,
      !framed && t && k.detail?.summary?.length ? this.#stats(k, saved, read?.refs) : null,
      // Issue #289: the kind's actions for this thing, under its facts.
      !framed && t && k.detail?.actions?.length ? this.#detailActions(k, t.id) : null,
      // Issue #301: the plugin's main view, right under the title and the
      // actions, then the form behind Edit.
      !framed && t && view ? this.#mainView(k, t.id) : null,
      editFold(fields),
      code.size ? this.#codePanel(k, valueOf, writable, empty, t ? { id: t.id, links: read?.links ?? [] } : null) : null,
    );
    return screen("item", { class: "store detail" }, {
      main: form,
      // Issue #289: related records, under the detail groups.
      related: t && k.detail?.related?.length ? await this.#later(gen, this.#relatedBusy(k), () => this.#loadRelated(k, t.id)) : null,
      uses: read && read.links.length ? h("p", { class: "muted" }, "Uses: ", lines("item", "uses", read.links.map((l) => ({ title: l.name ? shown(l.name) : "(gone)", text: kindTitle(l.kind), href: storeHref(l.kind, l.id) })), h("span", {}, read.links.map((l, i) => [i ? ", " : "", h("a", { href: storeHref(l.kind, l.id) }, `${kindTitle(l.kind)} ${l.name ? shown(l.name) : "(gone)"}`)])))) : null,
      usedby: read && read.linkedFrom.length ? h("p", { class: "muted" }, "Used by: ", lines("item", "usedby", read.linkedFrom.map((l) => ({ title: kindTitle(l.kind), href: storeHref(l.kind, l.id) })), h("span", {}, read.linkedFrom.map((l, i) => [i ? ", " : "", h("a", { href: storeHref(l.kind, l.id) }, kindTitle(l.kind))])))) : null,
    });
  }

  // ---------------------------------------------------------------- related

  #relatedBusy(k: KindInfo): VNode {
    return h("div", { class: "related", id: "related", "aria-busy": "true" }, (k.detail?.related ?? []).map((r) => h("section", { class: "card related-table busy" }, h("h2", {}, one(r.title)), h("p", { class: "muted" }, "Loading…"))));
  }

  // Issue #289: the kind's related queries for this thing, in one request
  // with { id }, run as the signed-in person with the plugin's own scopes.
  async #loadRelated(k: KindInfo, id: string): Promise<VNode> {
    const sources = [...new Set((k.detail?.related ?? []).map((r) => r.source))];
    let got: RelatedOutcome | Error;
    try {
      got = await this.#o.client.runRelated(k.owner, sources, id);
    } catch (err) {
      got = err instanceof Error ? err : new Error(errorMessage(err));
    }
    this.#related = { key: `${k.name}/${id}`, kind: k, got };
    return this.#relatedNode(k, id);
  }

  // Each related table under its title, RELATED_PAGE rows a page, or its
  // `empty` text. A row whose contactId the kernel found to be a contact
  // links to that contact from its first cell; any other row links nowhere.
  #relatedNode(k: KindInfo, id: string): VNode {
    const key = `${k.name}/${id}`;
    const got = this.#related?.key === key ? this.#related.got : new Error("The related records are not loaded.");
    const contacts = new Set(got instanceof Error ? [] : got.contacts);
    return h(
      "div",
      { class: "related", id: "related" },
      (k.detail?.related ?? []).map((r, i) => {
        const head = h("h2", {}, one(r.title));
        if (got instanceof Error) return h("section", { class: "card related-table", id: `related-${i}` }, head, errorBox("Could not load these records.", errorMessages(got)));
        const o = got.outcomes[r.source];
        if (!o || !o.ok) return h("section", { class: "card related-table", id: `related-${i}` }, head, errorBox("Could not load these records.", [o ? errorMessage(o.error) : "The kernel gave no answer."]));
        return this.#relatedTable(k, id, r, i, rowsOf(o.result), contacts);
      }),
    );
  }

  #relatedTable(k: KindInfo, id: string, r: KindRelated, i: number, rows: Record<string, unknown>[], contacts: ReadonlySet<string>): VNode {
    const pkey = `${k.name}/${id}/${i}`;
    const pages = Math.max(1, Math.ceil(rows.length / RELATED_PAGE));
    const page = Math.min(this.#relatedPage.get(pkey) ?? 0, pages - 1);
    const visible = rows.slice(page * RELATED_PAGE, (page + 1) * RELATED_PAGE);
    const go = (n: number) => {
      this.#relatedPage.set(pkey, n);
      if (this.#o.replace) this.#o.replace(this.#relatedNode(k, id));
      else this.#o.onChange();
    };
    const cellOf = (row: Record<string, unknown>, c: KindRelated["columns"][number], first: boolean): Child => {
      const v = c.format === "date" || c.format === "datetime" ? timeNode(row[c.field], c.format, this.#o.format) : one(formatValue(row[c.field], c.format, this.#o.format));
      const contact = typeof row.contactId === "string" && contacts.has(row.contactId) ? row.contactId : null;
      return first && contact ? h("a", { href: `#/contacts/${encodeURIComponent(contact)}` }, v === "" ? "Open the contact" : v) : v;
    };
    return h(
      "section",
      { class: "card related-table", id: `related-${i}` },
      h("h2", {}, one(r.title)),
      rows.length
        ? lines("item", "related", visible.map((row) => {
            const [title, ...more] = r.columns;
            const contact = typeof row.contactId === "string" && contacts.has(row.contactId) ? row.contactId : null;
            return { title: title ? one(formatValue(row[title.field], title.format, this.#o.format)) || (contact ? "Open the contact" : "") : "", text: more.map((c) => `${one(c.label)}: ${one(formatValue(row[c.field], c.format, this.#o.format))}`).join(", "), href: contact ? `#/contacts/${encodeURIComponent(contact)}` : null };
          }), h(
            "table",
            { class: "table", id: `related-table-${i}` },
            h("thead", {}, h("tr", {}, r.columns.map((c) => h("th", { scope: "col" }, one(c.label))))),
            h("tbody", {}, visible.map((row) => h("tr", {}, r.columns.map((c, j) => h("td", {}, cellOf(row, c, j === 0)))))),
          ))
        : h("p", { class: "muted" }, r.empty ? one(r.empty) : "Nothing here yet."),
      pages > 1
        ? h(
            "div",
            { class: "pager" },
            hOn("button", { type: "button", id: `related-prev-${i}`, disabled: page === 0 }, { click: () => go(page - 1) }, "Previous"),
            h("span", {}, `Page ${page + 1} of ${pages}`),
            hOn("button", { type: "button", id: `related-next-${i}`, disabled: page >= pages - 1 }, { click: () => go(page + 1) }, "Next"),
          )
        : null,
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
  //
  // Issue #301: the kind's code fields are left out here (the Code panel
  // holds them).
  #laidOut(k: KindInfo, input: (f: KindFieldInfo) => VNode, nameField: VNode, empty: ((f: KindFieldInfo) => boolean) | null, nameEmpty = false, code: ReadonlySet<string> = new Set()): Child[] {
    const d = k.detail;
    if (!d) return [nameField, k.fields.map(input)];
    const byName = new Map(k.fields.map((f) => [f.name, f]));
    const pick = (names: readonly string[]) => names.flatMap((n) => (byName.has(n) ? [byName.get(n)!] : []));
    const named = new Set([...(d.summary ?? []), ...(d.groups ?? []).flatMap((g) => g.fields)]);
    const rest = k.fields.filter((f) => !named.has(f.name) && !code.has(f.name));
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
      // Issue #350: a file shows by its name.
      if (f.type === "file") {
        const id = value(f);
        const known = typeof id === "string" ? refsOr(refs).files[id] : undefined;
        return h("div", {}, h("dt", {}, one(f.title)), h("dd", {}, known ? one(known.name) : typeof id === "string" && id ? "The file is gone" : "None"));
      }
      const v = cellText(f, value(f));
      return h("div", {}, h("dt", {}, one(f.title)), h("dd", {}, v === "" ? "None" : one(v)));
    }));
  }

  // Issue #301: the kind's main View (detail.view) for the thing as saved,
  // under its title and actions, in one sealed frame (vdom.ts previewFrame)
  // the full width of the content. The plugin decides everything inside it;
  // the core adds no toggles or modes. A new thing has no view: its form is
  // the screen.
  #mainView(k: KindInfo, thingId: string): VNode {
    return h(
      "figure",
      { class: "thing-preview", id: "thing-view" },
      h("figcaption", { class: "muted small" }, `Shown by ${pluginLabel(k.owner) === null ? "a plugin" : `the plugin ${pluginLabel(k.owner)}`}, as saved`),
      frameOr(`/api/store/${k.name}/${thingId}/view`, `The view by the plugin ${k.owner}`, "preview-frame"),
    );
  }

  // Issue #301: the kind's code fields behind the </> Code button: a
  // monospace editor for each (html and json, or any field the kind names),
  // in the form, so Save keeps them while the panel is closed; open while a
  // required one is empty. A saved thing's id and the ids it links to, each
  // with a copy button.
  #codePanel(k: KindInfo, valueOf: (f: KindFieldInfo) => unknown, writable: boolean, empty: (f: KindFieldInfo) => boolean, saved: { id: string; links: readonly { field: string; id: string; kind: string }[] } | null): VNode {
    const fields = (k.detail?.code ?? []).flatMap((n) => k.fields.filter((f) => f.name === n));
    const key = `${k.name}/code`;
    const editor = (f: KindFieldInfo) => {
      const v = valueOf(f);
      const text = v === undefined || v === null ? "" : typeof v === "string" ? v : JSON.stringify(v, null, 2);
      return h("label", {}, [one(f.title), f.required ? " *" : null], h("textarea", { name: `f:${f.name}`, rows: f.type === "html" || f.type === "json" ? 16 : 4, class: "code", spellcheck: "false", disabled: !writable }, text));
    };
    const ids = saved ? [{ label: "This item's id", id: saved.id }, ...saved.links.map((l) => ({ label: `${one(l.field)} links to`, id: l.id }))] : [];
    return hOn(
      "details",
      { class: "group code-panel", id: "detail-code", open: fields.some((f) => f.required === true && empty(f)) || (this.#folds.get(key) ?? false) },
      { toggle: (o) => void this.#folds.set(key, o) },
      h("summary", {}, h("span", { "aria-hidden": "true" }, "</> "), "Code", h("small", { class: "muted" }, ` ${fields.length} field${fields.length === 1 ? "" : "s"}`)),
      fields.map((f) => (f.type === "image" || f.type === "file" ? this.#images.node(f, valueOf(f), writable) : ["text", "longtext", "html", "json"].includes(f.type) ? editor(f) : fieldControl(f, valueOf(f), writable))),
      ids.length ? h("dl", { class: "code-ids", id: "code-ids" }, ids.map((x, i) => this.#idRow(x.label, x.id, `code-id-${i}`))) : null,
    );
  }

  // One id with its copy button. The copy runs inside the click; when the
  // browser refuses, the id is selected to copy by hand (clipboard.ts).
  #idRow(label: string, id: string, elId: string): Child {
    const note = this.#copied?.id === elId ? this.#copied.outcome : null;
    const copy = this.#o.copy;
    return [
      h("dt", {}, label),
      h(
        "dd",
        {},
        h("code", { id: elId }, one(id)),
        " ",
        copy
          ? hOn("button", { type: "button", class: "small", id: `${elId}-copy`, "aria-label": `Copy ${label.toLowerCase()}` }, { click: async () => {
              const outcome = await copy(id, elId);
              this.#copied = { id: elId, outcome };
              this.#o.onChange();
            } }, "Copy")
          : null,
        note === "copied" ? h("span", { class: "muted small", role: "status" }, " Copied.") : note === "selected" ? h("span", { class: "muted small", role: "status" }, " Selected: copy it with your keyboard.") : null,
      ),
    ];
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

  // Public so tests can drive it the same way the DOM applier does.
  // Issue #288: an image chosen to upload (`files`) is uploaded first, and
  // its id saved in the field.
  async save(kind: KindInfo, before: { id: string; revision: number } | null, values: FormValues, files: FormFiles = {}): Promise<void> {
    const data: Record<string, unknown> = {};
    const problems: string[] = [];
    values = { ...values };
    for (const f of kind.fields) {
      const file = f.type === "image" || f.type === "file" ? files[uploadName(f.name)] : undefined;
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
