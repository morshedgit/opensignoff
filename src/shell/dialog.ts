// A modal dialog over the page (issue #289): the form an action with input
// asks for before it runs. The store screens draw what is in it; this is
// the glue to the page, as palette.ts is for the command palette.
//
// While it is open the page behind it is inert, Tab and Shift+Tab stay
// inside it (from the last control to the first and back), and Escape or
// the dimmed area closes it. Closing gives focus back to the control that
// opened it, found again by its id, since the row it sat in may have been
// drawn again in the meantime.
import { mount, replaceById, type DocLike } from "./dom.ts";
import type { VNode } from "./vdom.ts";

export type DialogHost = {
  // Shows `node` (drawn again in place when already open). `back` is the id
  // of the control focus returns to; `onClose` runs when the person closes
  // it with Escape or the dimmed area.
  show(node: VNode, o: { back: string; onClose: () => void }): void;
  // Closes it, without onClose, and gives focus back.
  close(): void;
  // Issue #288: puts a node in place of the dialog's element with its id
  // (an image field's picker), leaving the rest as it is, so focus and what
  // is typed stay. False when the dialog holds no such element.
  replace(node: VNode): boolean;
};

// Where Tab moves inside the dialog: from the last control to the first,
// with Shift from the first to the last, and into the dialog from outside
// it. Null leaves the move to the browser.
export function trapTab(count: number, current: number, shift: boolean): number | null {
  if (count === 0) return null;
  if (current < 0) return shift ? count - 1 : 0;
  if (!shift && current === count - 1) return 0;
  if (shift && current === 0) return count - 1;
  return null;
}

// The controls Tab reaches in the dialog, in order. The dimmed area is a
// button with tabindex -1, so it is not one of them.
const FOCUSABLE = "a[href], button, input, select, textarea, [tabindex]";
type Focusable = { focus(): void; getAttribute(name: string): string | null; disabled?: boolean };

export function installDialog(doc: Document, win: Window): DialogHost {
  const host = doc.createElement("div");
  host.id = "dialog-host";
  doc.body.appendChild(host);
  let state: { back: string; onClose: () => void } | null = null;
  // What sits behind it: the page, and the command palette's host
  // (palette.ts), which may not open over it.
  const behind = () => [doc.getElementById("app"), doc.getElementById("palette-host")];
  const setInert = (on: boolean) => {
    for (const e of behind()) if (e) e.inert = on;
  };
  const controls = () => (Array.from(host.querySelectorAll(FOCUSABLE)) as unknown as Focusable[]).filter((e) => !e.disabled && e.getAttribute("tabindex") !== "-1");

  function close(): void {
    if (!state) return;
    const back = state.back;
    state = null;
    while (host.firstChild) host.removeChild(host.firstChild);
    setInert(false);
    doc.getElementById(back)?.focus();
  }

  function dismiss(): void {
    const s = state;
    close();
    s?.onClose();
  }

  function show(node: VNode, o: { back: string; onClose: () => void }): void {
    // Drawn again (a problem to show): it keeps where focus goes back to.
    if (!state) state = o;
    mount(host, node, doc as DocLike);
    setInert(true);
    // The first field with a problem, else the first field, else the first
    // control.
    const first = (host.querySelector('[aria-invalid="true"]') as unknown as Focusable | null) ?? (host.querySelector("input, select, textarea") as unknown as Focusable | null) ?? controls()[0];
    first?.focus();
  }

  // Installed before the palette (app.ts), so its shortcut is stopped here
  // while the dialog is open.
  doc.addEventListener("keydown", (event) => {
    if (!state) return;
    if ((event.key === "k" || event.key === "K") && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      return dismiss();
    }
    if (event.key !== "Tab") return;
    const list = controls();
    const next = trapTab(list.length, list.indexOf(doc.activeElement as unknown as Focusable), event.shiftKey);
    if (next === null) return;
    event.preventDefault();
    list[next].focus();
  });
  doc.addEventListener("click", (event) => {
    const target = event.target as { closest?: (selector: string) => unknown } | null;
    if (state && target?.closest?.("#dialog-scrim")) dismiss();
  });
  // A route change (a link, Back) closes it.
  win.addEventListener("hashchange", () => dismiss());
  return { show, close, replace: (node) => state !== null && replaceById(host as never, node, doc as DocLike) };
}
