// Turns a shell node tree (vdom.ts) into DOM nodes. It uses createElement,
// createTextNode, setAttribute, appendChild and addEventListener only and
// never parses HTML, so text stays text.
import { cardContent, EXPERIENCE_SANDBOX, isExperiencePath, isPreviewPath, safeUrl, withMode, type FormFiles, type FormValues, type VElement, type VNode } from "./vdom.ts";
import { cardHost } from "./card-host.ts";
import { partClass } from "./parts.ts";

// The attributes a preview frame keeps (vdom.ts previewFrame).
const FRAME_ATTRS = new Set(["title", "class", "referrerpolicy", "loading"]);

// Issue #296: who answers an experience frame. app.ts sets it to the
// shell's ExperienceHost; the element is handed over before its address is
// set, so the host sees its first load.
export const frameHooks: { experience?: (el: HTMLIFrameElement, key: string) => void } = {};

// The subset of the DOM this module touches. Typed narrowly so tests can pass
// a small fake document.
export type DocLike = Pick<Document, "createElement" | "createTextNode">;

export function toDom(node: VNode, doc: DocLike): Node {
  if (node.kind === "text") return doc.createTextNode(node.text);
  if (node.tag === "iframe") return previewFrameDom(node.attrs, doc);
  if (node.tag === "os-card") return cardDom(node, doc);
  if (node.tag === "os-part") return partDom(node, doc);
  const el = doc.createElement(node.tag);
  for (const [name, value] of Object.entries(node.attrs)) {
    if ((name === "href" || name === "src") && !safeUrl(value)) continue;
    el.setAttribute(name, value);
  }
  // The design kit's name for what this is, beside the app's (parts.ts).
  const cls = partClass(node.tag, node.attrs);
  if (cls && cls !== node.attrs.class) el.setAttribute("class", cls);
  for (const child of node.children) el.appendChild(toDom(child, doc));
  const { submit, click, input, busy, toggle } = node.on;
  if (input) el.addEventListener("input", () => input((el as HTMLInputElement).value));
  if (toggle) el.addEventListener("toggle", () => toggle((el as HTMLDetailsElement).open));
  if (submit) {
    el.addEventListener("submit", (event) => {
      event.preventDefault();
      const form = el as HTMLFormElement;
      const submitter = (event as SubmitEvent).submitter as HTMLButtonElement | null;
      // A second submit while the first runs does nothing.
      if (form.getAttribute("aria-busy") === "true") return;
      const values = readForm(form, submitter);
      const files = readFiles(form);
      setBusy(form, true);
      const label = busy ? relabel(submitter ?? firstSubmit(form), busy) : null;
      // A handler that throws at once still ends busy.
      Promise.resolve()
        .then(() => submit(values, files))
        .finally(() => {
          setBusy(form, false);
          label?.();
        })
        .catch(handlerFailed);
    });
  }
  if (click) {
    el.addEventListener("click", (event) => {
      event.preventDefault();
      if (!busy) return void click();
      // Issue #261: the button says it is working and takes no second
      // press until the request returns.
      const button = el as HTMLButtonElement;
      if (button.disabled) return;
      button.disabled = true;
      button.setAttribute("aria-busy", "true");
      const restore = relabel(button, busy);
      Promise.resolve()
        .then(click)
        .finally(() => {
          button.disabled = false;
          button.setAttribute("aria-busy", "false");
          restore();
        })
        .catch(handlerFailed);
    });
  }
  return el;
}

// Shows `label` on a button (as text) and returns how to put its own label
// back. A button with no text is left as it is.
function relabel(button: HTMLElement | null, label: string): () => void {
  if (!button) return () => {};
  const before = button.textContent;
  if (!before) return () => {};
  button.textContent = label;
  return () => void (button.textContent = before);
}

function firstSubmit(form: HTMLFormElement): HTMLButtonElement | null {
  for (const control of Array.from(form.elements) as HTMLButtonElement[]) if (control.tagName === "BUTTON" && control.type === "submit") return control;
  return null;
}

// A frame, checked again here: a same-origin path from vdom.ts and an empty
// `sandbox` (no scripts, no same origin), set before the source so the frame
// never loads without it. Anything else becomes a text note, never a frame.
function previewFrameDom(attrs: Readonly<Record<string, string>>, doc: DocLike): Node {
  // A View follows the person's light or dark choice (the page root's
  // data-mode, set by app.ts) through its address (issue #280).
  const root = (doc as { documentElement?: { getAttribute?(n: string): string | null } }).documentElement;
  const src = withMode(attrs.src ?? "", root?.getAttribute?.("data-mode"));
  // Issue #296: an experience frame gets scripts and nothing else, and its
  // element goes to the channel that answers it (frameHooks.experience).
  if (isExperiencePath(src)) {
    const key = attrs["data-experience"] ?? "";
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(key)) return doc.createTextNode("(frame not shown: no channel)");
    const el = doc.createElement("iframe");
    el.setAttribute("sandbox", EXPERIENCE_SANDBOX);
    for (const [name, value] of Object.entries(attrs)) if (FRAME_ATTRS.has(name) && name !== "loading") el.setAttribute(name, value);
    frameHooks.experience?.(el as HTMLIFrameElement, key);
    el.setAttribute("src", src);
    return el;
  }
  if (!isPreviewPath(src)) return doc.createTextNode("(preview not shown: not a page preview address)");
  const el = doc.createElement("iframe");
  el.setAttribute("sandbox", "");
  for (const [name, value] of Object.entries(attrs)) if (FRAME_ATTRS.has(name)) el.setAttribute(name, value);
  el.setAttribute("src", src);
  return el;
}

// Issue #301: a plugin's card in its shadow root, or the shell's own text
// card (the node's children) when it cannot be drawn.
function cardDom(node: VElement, doc: DocLike): Node {
  const content = cardContent(node);
  const href = node.attrs.href ?? "";
  const view = (doc as { defaultView?: { location: { hash: string } } | null }).defaultView;
  const host = content && href.startsWith("#/store/") ? cardHost(content, () => void (view ? (view.location.hash = href) : undefined), doc as Document) : null;
  if (host) return host;
  const box = doc.createElement("div");
  box.setAttribute("class", "slot-card-fallback");
  for (const child of node.children) box.appendChild(toDom(child, doc));
  return box;
}

function partDom(node: VElement, doc: DocLike): Node {
  const content = cardContent(node);
  const host = content ? cardHost(content, () => {}, doc as Document, true) : null;
  if (host) return host;
  const box = doc.createElement("div");
  for (const child of node.children) box.appendChild(toDom(child, doc));
  return box;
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
    if (control.type === "file") continue;
    values[control.name] = control.type === "checkbox" ? control.checked : control.value;
  }
  if (submitter && submitter.name) values[submitter.name] = submitter.value;
  return values;
}

// Issue #262: the file chosen in each file input that has one.
export function readFiles(form: HTMLFormElement): FormFiles {
  const files: FormFiles = {};
  for (const control of Array.from(form.elements) as HTMLInputElement[]) {
    const f = control.type === "file" && control.name ? control.files?.[0] : undefined;
    if (f) files[control.name] = f;
  }
  return files;
}

// A handler that throws (a bug: handlers show their own errors) is logged
// for the developer; its control is already free again.
function handlerFailed(err: unknown): void {
  console.error(err);
}

function setBusy(form: HTMLFormElement, busy: boolean): void {
  form.setAttribute("aria-busy", busy ? "true" : "false");
  for (const control of Array.from(form.elements) as HTMLButtonElement[]) {
    if (control.tagName === "BUTTON") control.disabled = busy;
  }
}
