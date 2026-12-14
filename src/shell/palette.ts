// The command palette (issue #280): Ctrl+K (⌘K on a Mac) or the top bar's
// Search button opens it. It finds the menu's entries, things in the store
// by name, the forms on plugin pages (a plugin's actions a person runs) and
// "New <kind>" for each kind the person may write. Choosing one opens its
// page; nothing runs from here.
//
// Keyboard and screen readers: a modal dialog holding a combobox (the text
// box) that controls a listbox; the active option is the box's
// aria-activedescendant. Up and Down move (and wrap), Home and End jump,
// Enter opens, Escape closes and gives focus back. The page behind it is
// inert while it is open.
//
// The search, the keys and the drawing are plain functions over a state, so
// the tests drive them without a browser; installPalette is the glue to the
// page, as menu.ts is for the menu. Every label is text (plugin text with
// hidden characters as markers), never markup.
import { mount, replaceById, type DocLike } from "./dom.ts";
import { h, type VNode } from "./vdom.ts";

export type PaletteGroup = "Go to" | "Items" | "Actions" | "Create";
export type PaletteItem = { readonly group: PaletteGroup; readonly label: string; readonly hint?: string; readonly href: string };

export type PaletteState = { readonly open: boolean; readonly query: string; readonly active: number; readonly items: readonly PaletteItem[]; readonly results: readonly PaletteItem[]; readonly loading?: boolean };

export const PALETTE_LIMIT = 50;
export const CLOSED: PaletteState = { open: false, query: "", active: 0, items: [], results: [] };

// The items that match `query`, every word of it, ignoring case, in the
// label or the hint: labels that start with the query first, then the
// groups in their order. An empty query lists all but the store's things.
export function searchPalette(items: readonly PaletteItem[], query: string, limit = PALETTE_LIMIT): PaletteItem[] {
  const q = query.trim().toLowerCase();
  const order: PaletteGroup[] = ["Go to", "Actions", "Create", "Items"];
  const rank = (i: PaletteItem) => order.indexOf(i.group);
  if (!q) return items.filter((i) => i.group !== "Items").sort((a, b) => rank(a) - rank(b)).slice(0, limit);
  const words = q.split(/\s+/);
  const hay = (i: PaletteItem) => `${i.label} ${i.hint ?? ""}`.toLowerCase();
  return items
    .filter((i) => words.every((w) => hay(i).includes(w)))
    .map((i, n) => ({ i, n, starts: i.label.toLowerCase().startsWith(q) ? 0 : 1 }))
    .sort((a, b) => a.starts - b.starts || rank(a.i) - rank(b.i) || a.n - b.n)
    .slice(0, limit)
    .map((x) => x.i);
}

export function openPalette(items: readonly PaletteItem[], loading = false): PaletteState {
  return { open: true, query: "", active: 0, items, results: searchPalette(items, ""), loading };
}

export function typePalette(s: PaletteState, query: string): PaletteState {
  return { ...s, query, active: 0, results: searchPalette(s.items, query) };
}

// What a key does: the next state, and the address to open when one is
// chosen. A key it does not use returns null, so the browser keeps it.
export function paletteKey(s: PaletteState, key: string): { state: PaletteState; go?: string } | null {
  const n = s.results.length;
  switch (key) {
    case "ArrowDown":
      return { state: { ...s, active: n ? (s.active + 1) % n : 0 } };
    case "ArrowUp":
      return { state: { ...s, active: n ? (s.active - 1 + n) % n : 0 } };
    case "Home":
      return { state: { ...s, active: 0 } };
    case "End":
      return { state: { ...s, active: Math.max(0, n - 1) } };
    case "Enter": {
      const chosen = s.results[s.active];
      return chosen ? { state: CLOSED, go: chosen.href } : { state: s };
    }
    case "Escape":
      return { state: CLOSED };
    default:
      return null;
  }
}

const optionId = (i: number) => `palette-opt-${i}`;

// The list of results, by itself: it is what changes as the person types.
export function paletteList(s: PaletteState): VNode {
  if (!s.results.length) {
    return h("ul", { class: "palette-list", id: "palette-list", role: "listbox", "aria-label": "Results" }, h("li", { class: "palette-empty", role: "presentation" }, s.loading ? "Loading…" : "Nothing matches."));
  }
  let last: PaletteGroup | null = null;
  return h(
    "ul",
    { class: "palette-list", id: "palette-list", role: "listbox", "aria-label": "Results" },
    s.results.map((item, i) => {
      const head = item.group !== last ? h("li", { class: "palette-group", role: "presentation", "aria-hidden": "true" }, item.group) : null;
      last = item.group;
      return [
        head,
        h(
          "li",
          { class: i === s.active ? "palette-opt active" : "palette-opt", id: optionId(i), role: "option", "aria-selected": i === s.active ? "true" : "false" },
          h("span", { class: "lab" }, item.label),
          item.hint ? h("small", { class: "muted" }, item.hint) : null,
        ),
      ];
    }),
  );
}

// The open palette: a dialog over a dimmed page.
export function paletteView(s: PaletteState, mac = false): VNode {
  return h(
    "div",
    { class: "palette-wrap", id: "palette" },
    h("button", { type: "button", class: "palette-scrim", id: "palette-scrim", tabindex: "-1", "aria-label": "Close the search" }),
    h(
      "div",
      { class: "palette", role: "dialog", "aria-modal": "true", "aria-label": "Search and go" },
      h(
        "div",
        { class: "palette-box" },
        h("span", { class: "ic ic-search", "aria-hidden": "true" }),
        h("input", {
          id: "palette-input",
          type: "text",
          role: "combobox",
          "aria-label": "Search pages, items and actions",
          "aria-expanded": "true",
          "aria-controls": "palette-list",
          "aria-autocomplete": "list",
          "aria-activedescendant": s.results.length ? optionId(s.active) : null,
          autocomplete: "off",
          placeholder: "Search pages, items and actions",
          value: s.query,
        }),
        h("kbd", {}, "Esc"),
      ),
      paletteList(s),
      h("p", { class: "palette-help muted small" }, h("kbd", {}, "↑"), h("kbd", {}, "↓"), " to move, ", h("kbd", {}, "Enter"), " to open, ", h("kbd", {}, "Esc"), " to close. ", h("kbd", {}, mac ? "⌘K" : "Ctrl K"), " opens this anywhere."),
    ),
  );
}

// ---------------------------------------------------------------- the page

// The palette in the browser. `load` gives the items for the signed-in
// person (null when nobody is signed in: then it does not open).
export function installPalette(doc: Document, win: Window, o: { load: () => Promise<readonly PaletteItem[] | null>; navigate: (href: string) => void; mac: boolean }): void {
  const host = doc.createElement("div");
  host.id = "palette-host";
  doc.body.appendChild(host);
  let state = CLOSED;
  let back: HTMLElement | null = null;
  let asked = 0;
  const app = () => doc.getElementById("app");
  const input = () => doc.getElementById("palette-input") as HTMLInputElement | null;

  function showList(): void {
    replaceById(host, paletteList(state), doc as DocLike);
    const box = input();
    if (!box) return;
    if (state.results.length) box.setAttribute("aria-activedescendant", optionId(state.active));
    else box.removeAttribute("aria-activedescendant");
    doc.getElementById(optionId(state.active))?.scrollIntoView?.({ block: "nearest" });
  }

  function close(): void {
    if (!state.open) return;
    state = CLOSED;
    asked++;
    while (host.firstChild) host.removeChild(host.firstChild);
    const a = app();
    if (a) a.inert = false;
    back?.focus();
    back = null;
  }

  function go(href: string): void {
    close();
    o.navigate(href);
  }

  async function open(): Promise<void> {
    if (state.open) return;
    const ask = ++asked;
    back = doc.activeElement instanceof HTMLElement ? doc.activeElement : null;
    state = openPalette([], true);
    mount(host, paletteView(state, o.mac), doc as DocLike);
    const a = app();
    if (a) a.inert = true;
    input()?.focus();
    let items: readonly PaletteItem[] | null = null;
    try {
      items = await o.load();
    } catch {
      items = [];
    }
    if (ask !== asked || !state.open) return;
    if (items === null) return close();
    // What was typed while the items loaded stays.
    state = typePalette({ ...state, items, loading: false }, input()?.value ?? "");
    showList();
  }

  doc.addEventListener("keydown", (event) => {
    if ((event.key === "k" || event.key === "K") && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
      event.preventDefault();
      if (state.open) close();
      else void open();
      return;
    }
    if (!state.open) return;
    const r = paletteKey(state, event.key);
    if (!r) return;
    event.preventDefault();
    if (r.go) return go(r.go);
    if (!r.state.open) return close();
    state = r.state;
    showList();
  });
  doc.addEventListener("input", (event) => {
    if (!state.open || !(event.target instanceof Element) || event.target.id !== "palette-input") return;
    state = typePalette(state, (event.target as HTMLInputElement).value);
    showList();
  });
  doc.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    if (target.closest("#search-button")) return void open();
    if (!state.open) return;
    if (target.closest("#palette-scrim")) return close();
    const opt = target.closest(".palette-opt");
    const i = opt ? Number((opt.id.match(/^palette-opt-(\d+)$/) ?? [])[1]) : NaN;
    if (Number.isInteger(i) && state.results[i]) go(state.results[i].href);
  });
  // A route change (a link, Back) closes it.
  win.addEventListener("hashchange", () => close());
}
