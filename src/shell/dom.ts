// Turns a shell node tree (vdom.ts) into DOM nodes. It uses createElement,
// createTextNode, setAttribute, appendChild and addEventListener only and
// never parses HTML, so text stays text.
import { safeUrl, type FormValues, type VNode } from "./vdom.ts";

// The subset of the DOM this module touches. Typed narrowly so tests can pass
// a small fake document.
export type DocLike = Pick<Document, "createElement" | "createTextNode">;

export function toDom(node: VNode, doc: DocLike): Node {
  if (node.kind === "text") return doc.createTextNode(node.text);
  const el = doc.createElement(node.tag);
  for (const [name, value] of Object.entries(node.attrs)) {
    if ((name === "href" || name === "src") && !safeUrl(value)) continue;
    el.setAttribute(name, value);
  }
  for (const child of node.children) el.appendChild(toDom(child, doc));
  const { submit, click } = node.on;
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

// Replaces the children of `target` with the rendered node.
export function mount(target: Element, node: VNode, doc: DocLike): void {
  while (target.firstChild) target.removeChild(target.firstChild);
  target.appendChild(toDom(node, doc));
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
