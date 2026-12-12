// Copying a value the page shows (issue #214): the MCP token and the server
// address on the token card (account.ts). On a phone a long token is hard to
// select by hand.
//
// The copy runs inside the person's click, which is when a browser lets a
// page write to the clipboard: `copier` calls writeText before its first
// await, and the click handlers call it before theirs. When there is no
// clipboard (a page that is not served over https) or the browser refuses,
// the text on the page is selected instead, so the person can copy it by
// hand. Nothing is stored and nothing is logged, and a refusal's own text is
// never shown.
//
// This module has no DOM dependency of its own: it is handed the clipboard
// and the document, so `node --test` can drive it with small fakes.

// "copied": it is on the clipboard. "selected": the browser did not allow
// it, and the text is selected on the page instead.
export type CopyOutcome = "copied" | "selected";

// What AccountViews calls: the text to copy, and the id of the element that
// shows it (selected when the copy is refused).
export type Copy = (text: string, selectId: string) => Promise<CopyOutcome>;

// `clipboard` is navigator.clipboard: undefined where the browser gives the
// page none. `select` selects the text of the element with that id.
export function copier(clipboard: { writeText(text: string): Promise<void> } | undefined | null, select: (id: string) => void): Copy {
  return async (text, selectId) => {
    if (clipboard) {
      try {
        await clipboard.writeText(text);
        return "copied";
      } catch {
        // Refused (no permission, the page lost focus): select it instead.
      }
    }
    select(selectId);
    return "selected";
  };
}

// The parts of a document that selecting text needs.
export type SelectionDoc = {
  getElementById(id: string): unknown;
  createRange(): { selectNodeContents(node: never): void };
  getSelection(): { removeAllRanges(): void; addRange(range: never): void } | null;
};

// Selects the text of one element, as a person would by dragging over it.
// False when the element is not on the page or the browser has no selection.
export function selectText(doc: SelectionDoc, id: string): boolean {
  const el = doc.getElementById(id);
  const selection = doc.getSelection();
  if (!el || !selection) return false;
  const range = doc.createRange();
  range.selectNodeContents(el as never);
  selection.removeAllRanges();
  selection.addRange(range as never);
  return true;
}
