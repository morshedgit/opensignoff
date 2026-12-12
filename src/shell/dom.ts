// Turns a shell node tree (vdom.ts) into DOM nodes. It uses createElement,
// createTextNode, setAttribute, appendChild and addEventListener only and
// never parses HTML, so text stays text.
import { isPreviewPath, isViewPath, safeUrl, type FormValues, type Handlers, type VNode } from "./vdom.ts";

// The attributes a preview frame keeps (vdom.ts previewFrame).
const FRAME_ATTRS = new Set(["title", "class", "referrerpolicy", "loading"]);

// The subset of the DOM this module touches. Typed narrowly so tests can pass
// a small fake document.
export type DocLike = Pick<Document, "createElement" | "createTextNode">;

export function toDom(node: VNode, doc: DocLike): Node {
  if (node.kind === "text") return doc.createTextNode(node.text);
  if (node.tag === "iframe") return isViewPath(node.attrs.src ?? "") ? viewFrameDom(node.attrs, node.on, doc) : previewFrameDom(node.attrs, doc);
  const el = doc.createElement(node.tag);
  for (const [name, value] of Object.entries(node.attrs)) {
    if ((name === "href" || name === "src") && !safeUrl(value)) continue;
    el.setAttribute(name, value);
  }
  for (const child of node.children) el.appendChild(toDom(child, doc));
  const { submit, click, input } = node.on;
  if (input) el.addEventListener("input", () => input((el as HTMLInputElement).value));
  if (submit) {
    el.addEventListener("submit", (event) => {
      event.preventDefault();
      const form = el as HTMLFormElement;
      const submitter = (event as SubmitEvent).submitter as HTMLButtonElement | null;
      setBusy(form, true);
      Promise.resolve(submit(readForm(form, submitter))).finally(() => setBusy(form, false));
    });
  }
  if (click) {
    el.addEventListener("click", (event) => {
      event.preventDefault();
      void click();
    });
  }
  return el;
}

// A page preview frame, checked again here: a same-origin preview path and
// an empty `sandbox`, set before the source so the frame never loads without
// it. Anything else becomes a text note, never a frame.
function previewFrameDom(attrs: Readonly<Record<string, string>>, doc: DocLike): Node {
  const src = attrs.src ?? "";
  if (!isPreviewPath(src)) return doc.createTextNode("(preview not shown: not a page preview address)");
  const el = doc.createElement("iframe");
  el.setAttribute("sandbox", "");
  for (const [name, value] of Object.entries(attrs)) if (FRAME_ATTRS.has(name)) el.setAttribute(name, value);
  el.setAttribute("src", src);
  return el;
}

// A plugin view frame (contract 0.5): sandbox allow-scripts and nothing
// more, set before the source. Its only channel out is a message from this
// frame's own window shaped { opensignoff: "value", value }.
const VIEW_VALUE_MAX = 64 * 1024;
function viewFrameDom(attrs: Readonly<Record<string, string>>, on: Handlers, doc: DocLike): Node {
  const el = doc.createElement("iframe") as HTMLIFrameElement;
  el.setAttribute("sandbox", "allow-scripts");
  for (const [name, value] of Object.entries(attrs)) if (FRAME_ATTRS.has(name)) el.setAttribute(name, value);
  el.setAttribute("src", attrs.src);
  const onValue = on.message;
  if (onValue && typeof globalThis.addEventListener === "function") {
    const listener = (event: MessageEvent) => {
      if (!el.isConnected) return globalThis.removeEventListener("message", listener);
      if (event.source !== el.contentWindow) return;
      const data = event.data as { opensignoff?: unknown; value?: unknown } | null;
      if (!data || data.opensignoff !== "value") return;
      let size = Infinity;
      try {
        size = JSON.stringify(data.value ?? null).length;
      } catch {
        return;
      }
      if (size <= VIEW_VALUE_MAX) onValue(data.value ?? null);
    };
    globalThis.addEventListener("message", listener);
  }
  return el;
}

// Replaces the children of `target` with the rendered node.
export function mount(target: Element, node: VNode, doc: DocLike): void {
  while (target.firstChild) target.removeChild(target.firstChild);
  target.appendChild(toDom(node, doc));
}

// Puts the rendered node in the place of the element under `root` that has
// the node's id, and leaves every other node as it is (issue #221). A search
// box uses it to change the list under it: the box stays the element the
// person is typing in, with its text, its caret and the phone's keyboard,
// which a whole new page would take away. False when the node has no id or
// the page holds no element with it.
type Replaceable = { replaceWith(node: Node): void };
export function replaceById(root: { querySelector(selector: string): Replaceable | null }, node: VNode, doc: DocLike): boolean {
  const id = node.kind === "el" ? node.attrs.id : undefined;
  if (id === undefined || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(id)) return false;
  const old = root.querySelector(`#${id}`);
  if (!old) return false;
  old.replaceWith(toDom(node, doc));
  return true;
}

// A row of tabs scrolls sideways when it is wider than a phone (issue #221).
// After a render each row is moved so that its open tab is in view: only the
// row scrolls, never the page.
type Box = { getBoundingClientRect(): { left: number; right: number } };
type TabRow = Box & { scrollLeft: number; querySelector(selector: string): Box | null };
export function showOpenTabs(root: { querySelectorAll(selector: string): Iterable<unknown> }): void {
  for (const row of root.querySelectorAll(".tabs") as Iterable<TabRow>) {
    const open = row.querySelector(".tab.active");
    if (!open) continue;
    const r = row.getBoundingClientRect();
    const o = open.getBoundingClientRect();
    if (o.left < r.left) row.scrollLeft -= r.left - o.left;
    else if (o.right > r.right) row.scrollLeft += o.right - r.right;
  }
}

// Named control values, like FormData: checkboxes as booleans, everything
// else as the control's string value, plus the submit button's name/value.
export function readForm(form: HTMLFormElement, submitter: HTMLButtonElement | null): FormValues {
  const values: FormValues = {};
  for (const control of Array.from(form.elements) as HTMLInputElement[]) {
    if (!control.name || control.tagName === "BUTTON") continue;
    values[control.name] = control.type === "checkbox" ? control.checked : control.value;
  }
  if (submitter && submitter.name) values[submitter.name] = submitter.value;
  return values;
}

function setBusy(form: HTMLFormElement, busy: boolean): void {
  form.setAttribute("aria-busy", busy ? "true" : "false");
  for (const control of Array.from(form.elements) as HTMLButtonElement[]) {
    if (control.tagName === "BUTTON") control.disabled = busy;
  }
}
